/**
 * Runs one AppFunction call against the app's real state: the stores, and the
 * same `dataSource` the UI uses, so a server account and offline mode behave the
 * same here as on screen. The rules themselves are pure and live in
 * `src/lib/appFunctions.ts`.
 *
 * Calls can arrive with no UI at all (Android starts the app in the background),
 * so nothing here may rely on React: the stores are awaited, timers are
 * reconciled by hand as `runScheduledNotificationSync` does, and data is read
 * straight from the source. That also means an answer is never a stale cache.
 */
import {
  ApiError,
  AuthError,
  errorMessage,
  NetworkError,
  ParseError,
  serverNow,
} from '../api/client';
import type { Child, Entry, EntryType } from '../api/types';
import { dataSource } from '../data/dataSource';
import { useLocalDataStore } from '../data/localDataStore';
import { queryKeys } from '../data/queries';
import { queryClient, signOutIfRejected } from '../data/queryClient';
import {
  activityQuery,
  agentChildren,
  AppFunctionError,
  buildDiaper,
  buildFeeding,
  buildNote,
  buildSleep,
  buildTemperature,
  buildTummyTime,
  childResult,
  ENTRY_TYPES,
  entryResult,
  findChild,
  medicationResults,
  recentEntries,
  timerActivity,
  timerEnd,
  timerEntry,
  timerResult,
  type EntryContext,
  type RawParams,
} from '../lib/appFunctions';
import { defaultTimeForMethod } from '../lib/feed';
import { findTimer, reconcileTimers, type RunningTimer } from '../lib/timers';
import { useAuthStore, useKidsStore, useSettingsStore, useTimerStore } from '../stores';

export interface AppFunctionCall {
  name: string;
  params: RawParams;
  /** Epoch ms after which the caller has stopped waiting. */
  deadline: number;
}

/**
 * A write only starts while a full request timeout still fits before the
 * deadline. Otherwise the agent could be told the call timed out, retry, and
 * leave two entries behind.
 */
const WRITE_BUDGET_MS = 16_000;

/** How long to wait for the persisted stores on a cold start. */
const HYDRATION_TIMEOUT_MS = 5_000;

/** Kept back so a reply always gets out before the deadline. */
const REPLY_MARGIN_MS = 1_500;

// --- Readiness --------------------------------------------------------------

interface PersistedStore {
  persist: { hasHydrated: () => boolean; onFinishHydration: (fn: () => void) => () => void };
}

function hydrated(store: PersistedStore): Promise<void> {
  if (store.persist.hasHydrated()) return Promise.resolve();
  return new Promise((resolve) => {
    const stop = store.persist.onFinishHydration(() => {
      stop();
      resolve();
    });
  });
}

/** Resolves to undefined if `promise` hasn't settled in time. */
async function within<T>(promise: Promise<T>, ms: number): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), Math.max(0, ms));
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Wait for every store a call reads. If one can't be restored the call is
 * refused: its defaults would show hidden children, or overwrite saved timers.
 */
async function storesReady(): Promise<void> {
  const stores: PersistedStore[] = [
    useAuthStore,
    useSettingsStore,
    useKidsStore,
    useTimerStore,
    useLocalDataStore,
  ];
  const ready = await within(
    Promise.all(stores.map(hydrated)).then(() => true),
    HYDRATION_TIMEOUT_MS,
  );
  if (!ready) {
    throw new AppFunctionError('failed', "The app's saved data could not be loaded. Try again.");
  }
}

function assertAllowed(): void {
  // The native functions are switched off too; this covers the moment between a
  // change here and Android catching up.
  if (!useSettingsStore.getState().appFunctionsEnabled) {
    throw new AppFunctionError(
      'notSupported',
      'Access for AI agents is off. The user can turn it on in the Baby Buddy app, under Settings.',
    );
  }
  if (useAuthStore.getState().session === null) {
    throw new AppFunctionError(
      'notSupported',
      'Nobody is signed in. The user has to open the Baby Buddy app and sign in first.',
    );
  }
}

// --- Reading ----------------------------------------------------------------

async function loadChildren(): Promise<Child[]> {
  const children = await dataSource.getChildren();
  return agentChildren(children, useKidsStore.getState(), Date.now());
}

/** The server's timers merged into the local ones, as `useTimerSync` does. */
async function loadTimers(): Promise<RunningTimer[]> {
  const server = await dataSource.getTimers();
  const { timers, stopping, setTimers } = useTimerStore.getState();
  const merged = reconcileTimers(timers, server, stopping);
  setTimers(merged);
  return merged;
}

async function listChildren() {
  const [children, timers] = await Promise.all([loadChildren(), loadTimers()]);
  return { children: children.map((c) => childResult(c, timers)) };
}

async function getRecentActivity(params: RawParams) {
  const { type, limit } = activityQuery(params);
  const types: readonly EntryType[] = type ? [type] : ENTRY_TYPES;
  const [children, ...reads] = await Promise.all([
    loadChildren(),
    // Each settles on its own: an older server without one endpoint still gives
    // an answer, and the agent is told what is missing from it.
    ...types.map((t) =>
      dataSource.getEntriesOfType(t).then(
        (entries) => ({ type: t, entries, error: undefined as unknown }),
        (error: unknown) => ({ type: t, entries: [] as Entry[], error }),
      ),
    ),
  ]);
  const child = findChild(children, params);
  const failed = reads.filter((r) => r.error !== undefined);
  if (failed.length === reads.length) throw failed[0].error;
  const entries = reads.flatMap((r) => r.entries);
  return {
    entries: recentEntries(entries, child.id, limit).map(entryResult),
    unavailableTypes: failed.map((r) => r.type),
  };
}

async function getMedicationStatus(params: RawParams) {
  const [children, entries] = await Promise.all([
    loadChildren(),
    dataSource.getEntriesOfType('medication'),
  ]);
  const child = findChild(children, params);
  return { medications: medicationResults(entries, child.id, serverNow()) };
}

// --- Writing ----------------------------------------------------------------

async function entryContext(
  params: RawParams,
  needsFeedingHistory: boolean,
): Promise<EntryContext> {
  const [children, feeds] = await Promise.all([
    loadChildren(),
    // Only the baseline of the feed's gauge depends on this, so a failed read
    // costs that baseline and not the entry.
    needsFeedingHistory
      ? dataSource.getEntriesOfType('feeding').catch(() => [] as Entry[])
      : ([] as Entry[]),
  ]);
  const child = findChild(children, params);
  const own = feeds.filter((e) => e.childId === child.id);
  const now = serverNow();
  return {
    child,
    creator: useAuthStore.getState().session?.userName ?? 'you',
    now,
    defaultFoodMl: useSettingsStore.getState().defaultFoodMl[child.id] ?? child.defaultFoodMl,
    defaultBreastMinutes: (method) => defaultTimeForMethod(own, method, now),
  };
}

function assertTimeToWrite(deadline: number): void {
  if (Date.now() + WRITE_BUDGET_MS > deadline) {
    throw new AppFunctionError(
      'failed',
      'The app took too long to get ready, so nothing was saved. Try again.',
    );
  }
}

/** Failures of the write itself, where "was it saved?" is the thing to answer. */
function writeError(error: unknown): unknown {
  if (error instanceof AuthError) return error;
  if (error instanceof ParseError) {
    return new AppFunctionError(
      'failed',
      'The server accepted this but answered in an unexpected way. Check getRecentActivity or listChildren before trying again.',
    );
  }
  const refused = error instanceof ApiError && error.status < 500;
  if (!refused && (error instanceof ApiError || error instanceof NetworkError)) {
    return new AppFunctionError(
      'failed',
      `${errorMessage(error)} This may or may not have been saved. Check getRecentActivity or listChildren before trying again.`,
    );
  }
  return error;
}

async function createEntry(entry: Entry, deadline: number): Promise<Entry> {
  assertTimeToWrite(deadline);
  try {
    return await dataSource.createEntry(entry);
  } catch (error) {
    throw writeError(error);
  } finally {
    void queryClient.invalidateQueries({ queryKey: queryKeys.entries });
  }
}

type Builder = (params: RawParams, ctx: EntryContext) => Entry;

function logEntry(build: Builder, needsFeedingHistory = false) {
  return async (params: RawParams, deadline: number) => {
    const ctx = await entryContext(params, needsFeedingHistory);
    return { entry: entryResult(await createEntry(build(params, ctx), deadline)) };
  };
}

async function startTimer(params: RawParams, deadline: number) {
  const type = timerActivity(params);
  const [children, timers] = await Promise.all([loadChildren(), loadTimers()]);
  const child = findChild(children, params);
  if (findTimer(timers, type, child.id)) {
    throw new AppFunctionError(
      'alreadyExists',
      `A ${type} timer is already running for ${child.name}. Stop it before starting another.`,
    );
  }

  assertTimeToWrite(deadline);
  // The app itself starts the timer locally first, because a caregiver is
  // watching it and can see that it didn't sync. An agent can't, so here the
  // server has to agree before the timer exists.
  let started: RunningTimer;
  try {
    started = await dataSource.startTimer(type, child.id, serverNow());
  } catch (error) {
    throw writeError(error);
  } finally {
    void queryClient.invalidateQueries({ queryKey: queryKeys.timers });
  }
  const store = useTimerStore.getState();
  store.startTimer(type, child.id, started.startedAt);
  if (started.serverTimerId !== undefined) {
    store.attachServerId(type, child.id, started.serverTimerId);
  }
  return { timer: timerResult(started) };
}

/** Deletes a server timer; false if that failed or didn't finish in time. */
async function removeServerTimer(id: number, deadline: number): Promise<boolean> {
  const { markStopping, clearStopping } = useTimerStore.getState();
  markStopping(id);
  const removal = dataSource
    .stopTimer(id)
    .then(
      () => true,
      (error: unknown) => {
        signOutIfRejected(error);
        return false;
      },
    )
    .finally(() => {
      clearStopping(id);
      void queryClient.invalidateQueries({ queryKey: queryKeys.timers });
    });
  return (await within(removal, deadline - REPLY_MARGIN_MS - Date.now())) ?? false;
}

async function stopTimer(params: RawParams, deadline: number) {
  const type = timerActivity(params);
  const [ctx, timers] = await Promise.all([entryContext(params, type === 'feeding'), loadTimers()]);
  const timer = findTimer(timers, type, ctx.child.id);
  if (!timer) {
    throw new AppFunctionError('notFound', `No ${type} timer is running for ${ctx.child.name}.`);
  }
  const entry = timerEntry({
    params,
    timer,
    end: timerEnd(params, timer, ctx.now),
    saved: useTimerStore.getState().getDraft(type, ctx.child.id),
    ctx,
  });

  // Same order as the form: the timer goes only once its entry is safely saved.
  const saved = await createEntry(entry, deadline);
  useTimerStore.getState().stopTimer(type, ctx.child.id);
  const timerStopped =
    timer.serverTimerId === undefined || (await removeServerTimer(timer.serverTimerId, deadline));
  return { entry: entryResult(saved), timerStopped };
}

// --- Dispatch ---------------------------------------------------------------

type Handler = (params: RawParams, deadline: number) => Promise<object>;

const READS: Record<string, Handler> = { listChildren, getRecentActivity, getMedicationStatus };

const WRITES: Record<string, Handler> = {
  logDiaperChange: logEntry(buildDiaper),
  logFeeding: logEntry(buildFeeding, true),
  logSleep: logEntry(buildSleep),
  logTummyTime: logEntry(buildTummyTime),
  logTemperature: logEntry(buildTemperature),
  logNote: logEntry(buildNote),
  startTimer,
  stopTimer,
};

export const isWrite = (name: string): boolean => name in WRITES;

/** Writes run one at a time, so two calls at once can't both start a timer. */
let lastWrite: Promise<unknown> = Promise.resolve();

function inTurn<T>(run: () => Promise<T>): Promise<T> {
  const turn = lastWrite.then(run, run);
  lastWrite = turn.catch(() => undefined);
  return turn;
}

/** Everything leaves as an `AppFunctionError`, so the agent always gets a reason. */
function toAppFunctionError(error: unknown): AppFunctionError {
  if (error instanceof AppFunctionError) return error;
  if (error instanceof AuthError) {
    return new AppFunctionError(
      'notSupported',
      'The sign-in has expired and nothing was saved. The user has to open the Baby Buddy app and sign in again.',
    );
  }
  if (error instanceof ApiError && (error.status === 400 || error.status === 422)) {
    return new AppFunctionError('invalidArgument', `The server refused this: ${error.message}`);
  }
  return new AppFunctionError('failed', errorMessage(error));
}

export async function handleAppFunction(call: AppFunctionCall): Promise<object> {
  const { name, params, deadline } = call;
  try {
    const handler = READS[name] ?? WRITES[name];
    if (!handler) throw new AppFunctionError('notSupported', `Unknown function ${name}.`);
    await storesReady();
    const run = () => {
      assertAllowed();
      return handler(params, deadline);
    };
    return await (isWrite(name) ? inTurn(run) : run());
  } catch (error) {
    signOutIfRejected(error);
    throw toAppFunctionError(error);
  }
}
