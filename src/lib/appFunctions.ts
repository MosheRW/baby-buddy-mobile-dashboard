/**
 * Pure logic behind the app's Android AppFunctions (the entry points that let an
 * on-device agent such as Gemini read and log entries): checking an agent's
 * arguments, building the entry they describe, and shaping what goes back.
 *
 * Nothing here touches a store or the network; that glue is in
 * `src/appFunctions/handler.ts`. The Kotlin side
 * (`modules/app-functions`) only carries values across, so every rule lives here.
 *
 * Two principles shape the checks:
 *  - **Never invent a value.** The form can prefill a likely amount because a
 *    caregiver sees it before saving. Nobody reviews an agent's call, so a
 *    missing detail is either left off the entry or refused.
 *  - **Say what to fix.** Messages are read by the agent, not shown in the UI, so
 *    they are plain English (like the API errors) and name the bad argument.
 */
import type {
  Child,
  DosageUnit,
  Entry,
  EntryType,
  FeedingEntry,
  FeedingKind,
  FeedingMethod,
  MedicationEntry,
  PooColor,
  SleepType,
  SolidFoodType,
  TemperatureMethod,
} from '../api/types';
import {
  defaultSleepType,
  draftToEntry,
  isDirectBreast,
  methodsForKind,
  SOLID_FOOD_TYPES,
  type FormDraft,
} from './formDraft';
import { eligibleMeds, medBreakdown24h, medLimitSummaries, neededMeds } from './medication';
import { TIMER_TYPES, type RunningTimer, type TimerType } from './timers';
import { visibleChildren, type HiddenState } from './visibility';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** Clocks differ a little between an agent, the phone and the server. */
const FUTURE_TOLERANCE_MS = MINUTE;

// --- Errors -----------------------------------------------------------------

/** Mirrored by `AppFunctionBridge.kt`, which maps each to an AppFunctions exception. */
export type AppFunctionErrorCode =
  | 'invalidArgument'
  | 'notFound'
  | 'alreadyExists'
  | 'notSupported'
  | 'failed';

/** A refusal the calling agent should see, with a message it can act on. */
export class AppFunctionError extends Error {
  constructor(
    readonly code: AppFunctionErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'AppFunctionError';
  }
}

const invalid = (message: string) => new AppFunctionError('invalidArgument', message);

// --- Reading arguments ------------------------------------------------------

/** Arguments as they arrive: a JSON object with the omitted ones left out. */
export type RawParams = Record<string, unknown>;

function optionalString(params: RawParams, key: string): string | undefined {
  const value = params[key];
  if (value == null) return undefined;
  if (typeof value !== 'string') throw invalid(`${key} must be text.`);
  return value.trim() || undefined;
}

function requiredString(params: RawParams, key: string): string {
  const value = optionalString(params, key);
  if (value === undefined) throw invalid(`${key} is required.`);
  return value;
}

/** A number, where 0 and "left out" both mean "not given". */
function optionalNumber(params: RawParams, key: string, max: number): number | undefined {
  const value = params[key];
  if (value == null || value === 0) return undefined;
  if (typeof value !== 'number' || !Number.isFinite(value)) throw invalid(`${key} must be a number.`);
  if (value < 0 || value > max) throw invalid(`${key} must be between 0 and ${max}.`);
  return value;
}

function optionalChoice<T extends string>(
  params: RawParams,
  key: string,
  choices: readonly T[],
): T | undefined {
  const value = optionalString(params, key);
  if (value === undefined) return undefined;
  if (!(choices as readonly string[]).includes(value)) {
    throw invalid(`${key} must be one of: ${choices.join(', ')}.`);
  }
  return value as T;
}

function requiredChoice<T extends string>(
  params: RawParams,
  key: string,
  choices: readonly T[],
): T {
  const value = optionalChoice(params, key, choices);
  if (value === undefined) throw invalid(`${key} is required: ${choices.join(', ')}.`);
  return value;
}

/**
 * A moment that must already have happened. One slightly ahead of the server's
 * clock is pulled back to it, because the server refuses any future time.
 */
function pastTime(params: RawParams, key: string, now: number): number | undefined {
  const raw = optionalString(params, key);
  if (raw === undefined) return undefined;
  const at = Date.parse(raw);
  if (Number.isNaN(at)) throw invalid(`${key} is not a valid time.`);
  if (at > now + FUTURE_TOLERANCE_MS) throw invalid(`${key} is in the future.`);
  return Math.min(at, now);
}

function requiredPastTime(params: RawParams, key: string, now: number): number {
  const at = pastTime(params, key, now);
  if (at === undefined) throw invalid(`${key} is required.`);
  return at;
}

const MAX_DURATION_MINUTES = 24 * 60;

function wholeMinutes(params: RawParams, key: string): number | undefined {
  const minutes = optionalNumber(params, key, MAX_DURATION_MINUTES);
  return minutes === undefined ? undefined : Math.max(1, Math.round(minutes));
}

function checkWindow(start: number, end: number): void {
  if (end <= start) throw invalid('The end time must be after the start time.');
  if (end - start > DAY) throw invalid('An activity can last 24 hours at most.');
}

/**
 * Where an activity of known length sits. With no start it ended just now. With
 * one, the end has to have passed too: an agent that logs a 30 minute nap that
 * began 10 minutes ago has something wrong, and shifting it would hide that.
 */
function windowFromDuration(
  start: number | undefined,
  minutes: number,
  now: number,
): { start: number; end: number } {
  if (start === undefined) return { start: now - minutes * MINUTE, end: now };
  const end = start + minutes * MINUTE;
  if (end > now + FUTURE_TOLERANCE_MS) {
    throw invalid(
      'That start time and duration end in the future. Log it once it has ended, or start a timer.',
    );
  }
  // Within the tolerance: move the whole span back so its length is kept.
  const ahead = Math.max(0, end - now);
  return { start: start - ahead, end: end - ahead };
}

const iso = (ms: number) => new Date(ms).toISOString();

// --- Building entries -------------------------------------------------------

const POO_COLORS: readonly PooColor[] = ['yellow', 'green', 'brown', 'black'];
const TEMPERATURE_METHODS: readonly TemperatureMethod[] = ['oral', 'ear', 'forehead'];
const SLEEP_TYPES: readonly SleepType[] = ['nap', 'night'];
const FEEDING_KINDS: readonly FeedingKind[] = [
  'breastMilk',
  'formula',
  'fortifiedBreastMilk',
  'solidFood',
];
const ALL_METHODS: readonly FeedingMethod[] = [
  'bottle',
  'leftBreast',
  'rightBreast',
  'bothBreasts',
  'selfFed',
  'parentFed',
];

/** The form's own temperature range, in °C. */
const MIN_TEMPERATURE = 30;
const MAX_TEMPERATURE = 45;

/** Far above any real feed; there to catch a wrong unit. */
const MAX_FEED_AMOUNT = 1000;

export interface EntryContext {
  child: Child;
  /** Who the entry is saved as, for the "by …" tag. */
  creator: string;
  /** The server's clock (`serverNow()`). */
  now: number;
  /** The child's usual bottle, frozen onto the entry like the form does. */
  defaultFoodMl: number;
  /** The child's usual minutes for a breast feed by this method, if known. */
  defaultBreastMinutes?: (method: FeedingMethod) => number | null;
}

function base({ child, creator }: EntryContext, params: RawParams, time: number) {
  return {
    // Empty id = create; the server (or the local store) assigns the real one.
    id: '',
    childId: child.id,
    time: iso(time),
    note: optionalString(params, 'note'),
    tags: [{ label: `by ${creator}`, author: true }],
    creator,
  };
}

export function buildDiaper(params: RawParams, ctx: EntryContext): Entry {
  const pee = params.wet === true;
  const poo = params.solid === true;
  if (!pee && !poo) throw invalid('A diaper change must be wet, solid, or both.');
  const color = optionalChoice(params, 'color', POO_COLORS);
  if (color && !poo) throw invalid('color only applies to a solid diaper.');
  const amount = optionalNumber(params, 'amount', 10);
  return {
    ...base(ctx, params, pastTime(params, 'time', ctx.now) ?? ctx.now),
    type: 'diaper',
    pee,
    poo,
    pooColor: color,
    amount: amount === undefined ? undefined : Math.max(1, Math.round(amount)),
  };
}

type FeedingDetails = Pick<
  FeedingEntry,
  'kind' | 'method' | 'amount' | 'solidFoodType' | 'defaultQtyAtEntry' | 'defaultTimeAtEntry'
>;

/** What was fed and how, checked the same way for a logged feed and a stopped timer. */
function feedingDetails(params: RawParams, ctx: EntryContext): FeedingDetails {
  const kind = requiredChoice(params, 'kind', FEEDING_KINDS);
  const method = requiredChoice(params, 'method', ALL_METHODS);
  const fitting = methodsForKind(kind);
  if (!fitting.includes(method)) {
    throw invalid(`method for ${kind} must be one of: ${fitting.join(', ')}.`);
  }

  const amount = optionalNumber(params, 'amount', MAX_FEED_AMOUNT);
  if (method === 'bottle' && amount === undefined) {
    throw invalid('amount is required for a bottle, in ml.');
  }
  if (isDirectBreast(method) && amount !== undefined) {
    throw invalid('A breast feed is logged by its duration. Leave amount out.');
  }

  const solidFoodType = optionalChoice(params, 'solidFoodType', SOLID_FOOD_TYPES);
  if (solidFoodType && kind !== 'solidFood') {
    throw invalid('solidFoodType only applies when kind is solidFood.');
  }

  return {
    kind,
    method,
    amount,
    solidFoodType: solidFoodType as SolidFoodType | undefined,
    defaultQtyAtEntry: method === 'bottle' ? ctx.defaultFoodMl : undefined,
    defaultTimeAtEntry: isDirectBreast(method)
      ? (ctx.defaultBreastMinutes?.(method) ?? undefined)
      : undefined,
  };
}

export function buildFeeding(params: RawParams, ctx: EntryContext): Entry {
  const details = feedingDetails(params, ctx);
  const minutes = wholeMinutes(params, 'durationMinutes');
  const start = pastTime(params, 'startTime', ctx.now);
  const breast = isDirectBreast(details.method);
  if (breast && minutes === undefined) {
    throw invalid('durationMinutes is required for a breast feed.');
  }
  if (minutes === undefined) {
    return { ...base(ctx, params, start ?? ctx.now), type: 'feeding', ...details };
  }
  const span = windowFromDuration(start, minutes, ctx.now);
  return {
    ...base(ctx, params, span.start),
    type: 'feeding',
    ...details,
    endTime: iso(span.end),
    durationMinutes: breast ? minutes : undefined,
  };
}

export function buildSleep(params: RawParams, ctx: EntryContext): Entry {
  const start = requiredPastTime(params, 'startTime', ctx.now);
  const end = requiredPastTime(params, 'endTime', ctx.now);
  checkWindow(start, end);
  return {
    ...base(ctx, params, start),
    type: 'sleep',
    endTime: iso(end),
    ongoing: false,
    sleepType: optionalChoice(params, 'sleepType', SLEEP_TYPES) ?? defaultSleepType(start),
  };
}

export function buildTummyTime(params: RawParams, ctx: EntryContext): Entry {
  const minutes = wholeMinutes(params, 'durationMinutes');
  if (minutes === undefined) throw invalid('durationMinutes is required.');
  const span = windowFromDuration(pastTime(params, 'startTime', ctx.now), minutes, ctx.now);
  return {
    ...base(ctx, params, span.start),
    type: 'tummyTime',
    endTime: iso(span.end),
    durationMinutes: minutes,
  };
}

export function buildTemperature(params: RawParams, ctx: EntryContext): Entry {
  const value = params.temperature;
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw invalid('temperature is required, in degrees Celsius.');
  }
  if (value < MIN_TEMPERATURE || value > MAX_TEMPERATURE) {
    throw invalid(
      `temperature must be between ${MIN_TEMPERATURE} and ${MAX_TEMPERATURE} degrees Celsius. Convert it first if it is in Fahrenheit.`,
    );
  }
  return {
    ...base(ctx, params, pastTime(params, 'time', ctx.now) ?? ctx.now),
    type: 'temperature',
    value: Math.round(value * 10) / 10,
    method: requiredChoice(params, 'method', TEMPERATURE_METHODS),
  };
}

export function buildNote(params: RawParams, ctx: EntryContext): Entry {
  return {
    ...base(ctx, params, pastTime(params, 'time', ctx.now) ?? ctx.now),
    type: 'note',
    note: requiredString(params, 'text'),
  };
}

// --- Timers -----------------------------------------------------------------

export function timerActivity(params: RawParams): TimerType {
  return requiredChoice(params, 'activity', TIMER_TYPES);
}

/** When a stopped timer's activity ended: the given time, or now. */
export function timerEnd(params: RawParams, timer: RunningTimer, now: number): number {
  const end = pastTime(params, 'endTime', now);
  // A timer started on another device can sit a moment ahead of the server's
  // clock, so "now" is never allowed to land before the start.
  if (end === undefined && now <= timer.startedAt) return timer.startedAt + 1000;
  const at = end ?? now;
  if (at <= timer.startedAt) throw invalid('endTime must be after the timer started.');
  if (at - timer.startedAt > DAY) {
    throw invalid(
      'This timer has run for more than 24 hours, which is too long for one entry. Pass the real endTime, or fix the timer in the app.',
    );
  }
  return at;
}

/**
 * The entry a stopped timer becomes, like the log form's stop-and-save: the span
 * comes from the timer and the details from whatever the caregiver stashed with
 * "Save details", with the agent's arguments on top.
 *
 * A feed with neither is refused rather than filled in from the last one.
 */
export function timerEntry(args: {
  params: RawParams;
  timer: RunningTimer;
  end: number;
  saved: FormDraft | undefined;
  ctx: EntryContext;
}): Entry {
  const { params, timer, end, saved, ctx } = args;
  const minutes = Math.max(1, Math.round((end - timer.startedAt) / MINUTE));
  const changesFeed = ['feedingKind', 'feedingMethod', 'amount'].some((k) => !!params[k]);

  if (saved && !(timer.type === 'feeding' && changesFeed)) {
    return draftToEntry({
      draft: {
        ...saved,
        note: optionalString(params, 'note') ?? saved.note,
        time: iso(timer.startedAt),
        endTime: iso(end),
        durationMinutes: minutes,
        tummyMinutes: minutes,
        stillSleeping: false,
      },
      type: timer.type,
      childId: ctx.child.id,
      id: '',
      creator: ctx.creator,
    });
  }

  const entry = { ...base(ctx, params, timer.startedAt), endTime: iso(end) };
  switch (timer.type) {
    case 'sleep':
      return {
        ...entry,
        type: 'sleep',
        ongoing: false,
        sleepType: defaultSleepType(timer.startedAt),
      };
    case 'tummyTime':
      return { ...entry, type: 'tummyTime', durationMinutes: minutes };
    case 'feeding': {
      const kind = optionalString(params, 'feedingKind') ?? saved?.kind;
      const method = optionalString(params, 'feedingMethod') ?? saved?.method;
      if (!kind || !method) {
        throw invalid('Stopping a feeding timer needs feedingKind and feedingMethod.');
      }
      // The stashed amount only still means something for the feed it was typed for.
      const keepsAmount =
        saved && kind === saved.kind && method === saved.method && !isDirectBreast(saved.method);
      const details = feedingDetails(
        { kind, method, amount: params.amount || (keepsAmount ? saved.amount : undefined) },
        ctx,
      );
      return {
        ...entry,
        ...details,
        type: 'feeding',
        note: entry.note ?? (saved?.note.trim() || undefined),
        tags: [...entry.tags, ...(saved?.tags ?? []).map((label) => ({ label }))],
        durationMinutes: isDirectBreast(details.method) ? minutes : undefined,
      };
    }
  }
}

// --- Children ---------------------------------------------------------------

export interface ChildVisibility extends HiddenState {
  defaultVisibility: 'visible' | 'hidden';
  knownChildIds: string[];
}

/**
 * The children an agent may see: what the dashboard shows. The dashboard applies
 * "new children start hidden" from a React effect, which hasn't run on a headless
 * start, so a child it hasn't met yet counts as hidden here when that is the rule.
 */
export function agentChildren(children: Child[], state: ChildVisibility, now: number): Child[] {
  const known = new Set(state.knownChildIds);
  return visibleChildren(children, state, now, false).filter(
    (c) => state.defaultVisibility === 'visible' || known.has(c.id),
  );
}

export function findChild(children: Child[], params: RawParams): Child {
  const id = requiredString(params, 'childId');
  const child = children.find((c) => c.id === id);
  if (!child) {
    throw new AppFunctionError(
      'notFound',
      'There is no child with that childId. Call listChildren to get the current ids.',
    );
  }
  return child;
}

// --- What goes back ---------------------------------------------------------
// These shapes are parsed by `AppFunctionResults.kt`; change both together.

export interface TimerResult {
  activity: TimerType;
  startedAt: string;
}

export interface ChildResult {
  id: string;
  name: string;
  birthDate: string;
  runningTimers: TimerResult[];
}

export interface EntryResult {
  id: string;
  childId: string;
  type: EntryType;
  startTime: string;
  endTime?: string;
  description: string;
  note?: string;
  loggedBy?: string;
}

export interface MedicationResult {
  name: string;
  schedule: 'scheduled' | 'asNeeded';
  lastDose: string;
  lastDoseAt: string;
  nextDoseAt?: string;
  intervalPassed: boolean;
  takenLast24Hours: string;
  limitPer24Hours?: string;
  limitReached: boolean;
}

export function timerResult(timer: RunningTimer): TimerResult {
  return { activity: timer.type, startedAt: iso(timer.startedAt) };
}

export function childResult(child: Child, timers: RunningTimer[]): ChildResult {
  return {
    id: child.id,
    name: child.name,
    birthDate: child.birthDate.slice(0, 10),
    runningTimers: timers.filter((t) => t.childId === child.id).map(timerResult),
  };
}

const KIND_WORDS: Record<FeedingKind, string> = {
  breastMilk: 'breast milk',
  formula: 'formula',
  fortifiedBreastMilk: 'fortified breast milk',
  solidFood: 'solid food',
};

const METHOD_WORDS: Record<FeedingMethod, string> = {
  bottle: 'bottle',
  leftBreast: 'left breast',
  rightBreast: 'right breast',
  bothBreasts: 'both breasts',
  selfFed: 'self fed',
  parentFed: 'fed by a parent',
};

const minutesBetween = (entry: Entry) =>
  entry.endTime
    ? Math.round((Date.parse(entry.endTime) - Date.parse(entry.time)) / MINUTE)
    : undefined;

const doseText = (m: MedicationEntry) =>
  m.doseUnit === 'paste'
    ? ['paste', m.bodyArea].filter(Boolean).join(', ')
    : `${m.dose} ${m.doseUnit}`;

/**
 * What an entry records, in fixed English. The UI's own titles are localized and
 * abbreviated for a phone row; an agent translates better from full words.
 */
export function describeEntry(entry: Entry): string {
  const parts: (string | undefined)[] = [];
  const minutes = minutesBetween(entry);
  const lasted = minutes ? `${minutes} minutes` : undefined;
  switch (entry.type) {
    case 'diaper':
      parts.push(
        entry.pee && entry.poo ? 'wet and solid diaper' : entry.poo ? 'solid diaper' : 'wet diaper',
        entry.pooColor,
        entry.amount == null ? undefined : `amount ${entry.amount} of 10`,
      );
      break;
    case 'feeding':
      parts.push(
        KIND_WORDS[entry.kind],
        METHOD_WORDS[entry.method],
        entry.solidFoodType,
        entry.amount == null
          ? undefined
          : `${entry.amount} ${entry.kind === 'solidFood' ? 'g' : 'ml'}`,
        entry.durationMinutes ? `${entry.durationMinutes} minutes` : lasted,
      );
      break;
    case 'medication':
      parts.push(entry.name, doseText(entry));
      break;
    case 'temperature':
      parts.push(`${entry.value.toFixed(1)} degrees Celsius`, `measured by ${entry.method}`);
      break;
    case 'tummyTime':
      parts.push('tummy time', entry.durationMinutes ? `${entry.durationMinutes} minutes` : lasted);
      break;
    case 'sleep':
      parts.push(
        entry.sleepType === 'nap' ? 'nap' : 'night sleep',
        entry.ongoing ? 'still sleeping' : lasted,
      );
      break;
    case 'note':
      parts.push('note');
      break;
  }
  return parts.filter(Boolean).join(', ');
}

export function entryResult(entry: Entry): EntryResult {
  return {
    id: entry.id,
    childId: entry.childId,
    type: entry.type,
    startTime: iso(Date.parse(entry.time)),
    endTime: entry.endTime ? iso(Date.parse(entry.endTime)) : undefined,
    description: describeEntry(entry),
    note: entry.note,
    loggedBy: entry.creator || undefined,
  };
}

export const ENTRY_TYPES: readonly EntryType[] = [
  'diaper',
  'feeding',
  'medication',
  'temperature',
  'tummyTime',
  'sleep',
  'note',
];

const DEFAULT_LIMIT = 10;
const MAX_LIMIT = 50;

export function activityQuery(params: RawParams): { type?: EntryType; limit: number } {
  const limit = optionalNumber(params, 'limit', MAX_LIMIT) ?? DEFAULT_LIMIT;
  return {
    type: optionalChoice(params, 'type', ENTRY_TYPES),
    limit: Math.max(1, Math.round(limit)),
  };
}

export function recentEntries(entries: Entry[], childId: string, limit: number): Entry[] {
  return entries
    .filter((e) => e.childId === childId)
    .sort((a, b) => Date.parse(b.time) - Date.parse(a.time))
    .slice(0, limit);
}

/** "7.5 ml in 2 doses". Paste has no measured dose, so only its count is given. */
function takenText(row: { taken: number; doses: number } | undefined, unit: DosageUnit): string {
  const doses = row?.doses ?? 0;
  if (doses === 0) return 'none';
  const count = doses === 1 ? '1 dose' : `${doses} doses`;
  return unit === 'paste' ? count : `${row?.taken} ${unit} in ${count}`;
}

/**
 * One row per medicine: everything the dashboard's medication sections show for
 * the child, plus anything given in the last 24 hours, so a one-off dose isn't
 * missing from the answer to "has she had anything today?".
 */
export function medicationResults(
  entries: Entry[],
  childId: string,
  now: number,
): MedicationResult[] {
  const own = entries.filter(
    (e): e is MedicationEntry => e.type === 'medication' && e.childId === childId,
  );
  const key = (name: string) => name.trim().toLowerCase();
  const day = new Map(medBreakdown24h(own, now).map((r) => [key(r.name), r]));
  const limits = new Map(medLimitSummaries(own, now).map((s) => [key(s.name), s]));
  const names = new Set([
    ...neededMeds(own, now).map((s) => key(s.name)),
    ...eligibleMeds(own, now).map((s) => key(s.name)),
    ...limits.keys(),
    ...day.keys(),
  ]);

  return [...names].flatMap((name) => {
    const latest = recentEntries(own, childId, own.length).find(
      (e): e is MedicationEntry => e.type === 'medication' && key(e.name) === name,
    );
    if (!latest) return [];
    const last = Date.parse(latest.time);
    const next = latest.repeatHours > 0 ? last + latest.repeatHours * HOUR : undefined;
    const limit = limits.get(name);
    const unit = latest.doseUnit;
    return [
      {
        name: latest.name,
        schedule: latest.schedule,
        lastDose: doseText(latest),
        lastDoseAt: iso(last),
        nextDoseAt: next === undefined ? undefined : iso(next),
        intervalPassed: next !== undefined && next <= now,
        takenLast24Hours: takenText(day.get(name), unit),
        limitPer24Hours: limit && unit !== 'paste' ? `${limit.limit} ${unit}` : undefined,
        limitReached: limit?.atLimit ?? false,
      },
    ];
  });
}
