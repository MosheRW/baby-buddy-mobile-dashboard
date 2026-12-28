/**
 * The handler against the real stores and the real offline data source, plus a
 * spied `dataSource` for the failures only a server can produce.
 */
import { ApiError, AuthError, NetworkError } from '../../api/client';
import type { Session } from '../../api/types';
import { dataSource } from '../../data/dataSource';
import { useLocalDataStore } from '../../data/localDataStore';
import type { AppFunctionError } from '../../lib/appFunctions';
import { emptyDraft } from '../../lib/formDraft';
import { useAuthStore, useKidsStore, useSettingsStore, useTimerStore } from '../../stores';
import { handleAppFunction } from '../handler';

jest.mock('@react-native-async-storage/async-storage', () =>
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  require('@react-native-async-storage/async-storage/jest/async-storage-mock'),
);
jest.mock('expo-secure-store', () => ({
  getItemAsync: jest.fn(async () => null),
  setItemAsync: jest.fn(async () => undefined),
  deleteItemAsync: jest.fn(async () => undefined),
}));

const session: Session = { mode: 'local', baseUrl: 'local', userName: 'Dana', token: '' };

const call = (name: string, params: Record<string, unknown> = {}, ms = 40_000) =>
  handleAppFunction({ name, params, deadline: Date.now() + ms }) as Promise<any>;

async function refusal(promise: Promise<unknown>): Promise<AppFunctionError> {
  return promise.then(
    () => {
      throw new Error('expected a refusal');
    },
    (error: AppFunctionError) => error,
  );
}

let emma: string;
let noah: string;

beforeEach(() => {
  useLocalDataStore.getState().reset();
  useKidsStore.setState(useKidsStore.getInitialState(), true);
  useTimerStore.setState(useTimerStore.getInitialState(), true);
  useSettingsStore.setState({ appFunctionsEnabled: true, defaultFoodMl: {} });
  useAuthStore.setState({ session });
  const { addChild } = useLocalDataStore.getState();
  emma = addChild({ name: 'Emma', birthDate: '2026-08-01' }).id;
  noah = addChild({ name: 'Noah', birthDate: '2026-08-01' }).id;
});

afterEach(() => jest.restoreAllMocks());

describe('who may call', () => {
  it('refuses while the switch is off, which is the default', async () => {
    expect(useSettingsStore.getInitialState().appFunctionsEnabled).toBe(false);
    useSettingsStore.setState({ appFunctionsEnabled: false });
    expect(await refusal(call('listChildren'))).toMatchObject({ code: 'notSupported' });
  });

  it('refuses when signed out', async () => {
    useAuthStore.setState({ session: null });
    expect((await refusal(call('listChildren'))).message).toMatch(/sign in/);
  });

  it('refuses when the saved settings never load', async () => {
    jest.useFakeTimers();
    jest.spyOn(useKidsStore.persist, 'hasHydrated').mockReturnValue(false);
    const result = refusal(call('listChildren'));
    await jest.advanceTimersByTimeAsync(5_000);
    jest.useRealTimers();
    expect((await result).message).toMatch(/could not be loaded/);
  });

  it('refuses a function it does not know', async () => {
    expect((await refusal(call('deleteEntry'))).code).toBe('notSupported');
  });
});

describe('hidden children', () => {
  beforeEach(() => useKidsStore.getState().setHidden(noah, true));

  it('are neither listed nor reachable by id', async () => {
    expect((await call('listChildren')).children).toEqual([
      { id: emma, name: 'Emma', birthDate: '2026-08-01', runningTimers: [] },
    ]);
    for (const [name, params] of [
      ['getRecentActivity', {}],
      ['getMedicationStatus', {}],
      ['logDiaperChange', { wet: true }],
      ['startTimer', { activity: 'sleep' }],
    ] as const) {
      expect((await refusal(call(name, { childId: noah, ...params }))).code).toBe('notFound');
    }
    expect(useLocalDataStore.getState().entries).toEqual([]);
  });
});

describe('logging and reading back', () => {
  it('saves an entry as the signed-in user', async () => {
    const { entry } = await call('logFeeding', {
      childId: emma,
      kind: 'formula',
      method: 'bottle',
      amount: 90,
    });
    expect(entry).toMatchObject({ childId: emma, description: 'formula, bottle, 90 ml' });
    expect(useLocalDataStore.getState().entries).toEqual([
      expect.objectContaining({ id: entry.id, creator: 'Dana', amount: 90 }),
    ]);

    const recent = await call('getRecentActivity', { childId: emma });
    expect(recent).toEqual({ entries: [entry], unavailableTypes: [] });
    expect((await call('getRecentActivity', { childId: noah })).entries).toEqual([]);
  });

  it('saves nothing when an argument is wrong', async () => {
    const error = await refusal(call('logTemperature', { childId: emma, temperature: 99 }));
    expect(error.code).toBe('invalidArgument');
    expect(useLocalDataStore.getState().entries).toEqual([]);
  });

  it('names the entry types that could not be read', async () => {
    const real = dataSource.getEntriesOfType;
    jest
      .spyOn(dataSource, 'getEntriesOfType')
      .mockImplementation((type) =>
        type === 'medication' ? Promise.reject(new ApiError(404, 'Not found')) : real(type),
      );
    expect(await call('getRecentActivity', { childId: emma })).toEqual({
      entries: [],
      unavailableTypes: ['medication'],
    });
    // "No medicine" and "couldn't read the medicine" must not look the same.
    expect((await refusal(call('getMedicationStatus', { childId: emma }))).code).toBe('failed');
  });
});

describe('timers', () => {
  it('starts one, shows it, and stops it into an entry', async () => {
    const { timer } = await call('startTimer', { childId: emma, activity: 'sleep' });
    expect(timer.activity).toBe('sleep');
    expect(useTimerStore.getState().getTimer('sleep', emma)?.serverTimerId).toBeDefined();
    expect((await call('listChildren')).children[0].runningTimers).toEqual([timer]);

    const stopped = await call('stopTimer', { childId: emma, activity: 'sleep' });
    expect(stopped).toMatchObject({ entry: { type: 'sleep' }, timerStopped: true });
    expect(useTimerStore.getState()).toMatchObject({ timers: [], stopping: [] });
    expect(useLocalDataStore.getState()).toMatchObject({ timers: [] });
    expect(useLocalDataStore.getState().entries).toHaveLength(1);
  });

  it('starts only one when two calls arrive together', async () => {
    const both = await Promise.allSettled([
      call('startTimer', { childId: emma, activity: 'sleep' }),
      call('startTimer', { childId: emma, activity: 'sleep' }),
    ]);
    expect(both.map((r) => r.status)).toEqual(['fulfilled', 'rejected']);
    expect((both[1] as PromiseRejectedResult).reason.code).toBe('alreadyExists');
  });

  it('keeps the timer when its entry cannot be saved', async () => {
    await call('startTimer', { childId: emma, activity: 'sleep' });
    jest.spyOn(dataSource, 'createEntry').mockRejectedValue(new ApiError(400, 'Overlaps.'));
    const error = await refusal(call('stopTimer', { childId: emma, activity: 'sleep' }));
    expect(error).toMatchObject({ code: 'invalidArgument' });
    expect(error.message).toMatch(/Overlaps/);
    expect(useTimerStore.getState().getTimer('sleep', emma)).toBeDefined();
  });

  it('still reports the saved entry when the timer cannot be removed', async () => {
    await call('startTimer', { childId: emma, activity: 'sleep' });
    jest.spyOn(dataSource, 'stopTimer').mockRejectedValue(new NetworkError());
    expect(await call('stopTimer', { childId: emma, activity: 'sleep' })).toMatchObject({
      entry: { type: 'sleep' },
      timerStopped: false,
    });
    expect(useTimerStore.getState().stopping).toEqual([]);
  });

  it('uses the details saved on a feeding timer', async () => {
    await call('startTimer', { childId: emma, activity: 'feeding' });
    const stop = () => call('stopTimer', { childId: emma, activity: 'feeding' });
    expect((await refusal(stop())).message).toMatch(/feedingKind/);

    useTimerStore
      .getState()
      .saveDraft('feeding', emma, { ...emptyDraft(), kind: 'formula', amount: 70 });
    expect((await stop()).entry.description).toMatch(/^formula, bottle, 70 ml/);
  });

  it('says so when nothing is running', async () => {
    const error = await refusal(call('stopTimer', { childId: emma, activity: 'sleep' }));
    expect(error.code).toBe('notFound');
  });
});

describe('failures', () => {
  const log = (ms?: number) => call('logDiaperChange', { childId: emma, wet: true }, ms);

  it('warns that an unanswered write may have been saved', async () => {
    jest.spyOn(dataSource, 'createEntry').mockRejectedValue(new NetworkError());
    expect(await refusal(log())).toMatchObject({
      code: 'failed',
      message: expect.stringMatching(/may or may not have been saved/),
    });
  });

  it('does not start a write the caller would not hear back from', async () => {
    expect((await refusal(log(10_000))).message).toMatch(/nothing was saved/);
    expect(useLocalDataStore.getState().entries).toEqual([]);
  });

  it('signs out on a rejected token, like the rest of the app', async () => {
    jest.spyOn(dataSource, 'createEntry').mockRejectedValue(new AuthError());
    expect((await refusal(log())).code).toBe('notSupported');
    expect(useAuthStore.getState().session).toBeNull();
  });
});
