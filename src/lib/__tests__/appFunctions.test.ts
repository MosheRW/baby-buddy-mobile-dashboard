import type { Child, Entry, MedicationEntry } from '../../api/types';
import { emptyDraft } from '../formDraft';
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
  describeEntry,
  entryResult,
  findChild,
  medicationResults,
  recentEntries,
  timerEnd,
  timerEntry,
  type ChildVisibility,
  type EntryContext,
} from '../appFunctions';
import type { RunningTimer } from '../timers';

const NOW = Date.parse('2026-12-28T12:00:00.000Z');
const ago = (minutes: number) => new Date(NOW - minutes * 60_000).toISOString();
const ahead = (seconds: number) => new Date(NOW + seconds * 1000).toISOString();

const emma: Child = {
  id: '1',
  name: 'Emma',
  initial: 'E',
  hue: 10,
  birthDate: '2026-08-01',
  age: '',
  defaultFoodMl: 120,
};
const noah: Child = { ...emma, id: '2', name: 'Noah' };

const ctx: EntryContext = { child: emma, creator: 'Dana', now: NOW, defaultFoodMl: 150 };

/** The code and message an agent would get back. */
function refusal(run: () => unknown): { code: string; message: string } {
  try {
    run();
  } catch (err) {
    if (err instanceof AppFunctionError) return { code: err.code, message: err.message };
    throw err;
  }
  throw new Error('expected a refusal');
}

describe('buildDiaper', () => {
  it('records only what was said', () => {
    const entry = buildDiaper({ childId: '1', wet: true, solid: false, amount: 0 }, ctx);
    expect(entry).toMatchObject({
      id: '',
      childId: '1',
      type: 'diaper',
      time: ago(0),
      pee: true,
      poo: false,
      creator: 'Dana',
      tags: [{ label: 'by Dana', author: true }],
    });
    // The form's defaults (yellow, 5 of 10) must not be made up here.
    expect(entry).toMatchObject({ amount: undefined, pooColor: undefined, note: undefined });
  });

  it('keeps the colour, amount, time and note it was given', () => {
    expect(
      buildDiaper(
        { wet: true, solid: true, color: 'green', amount: 7, time: ago(30), note: ' leaked ' },
        ctx,
      ),
    ).toMatchObject({ pooColor: 'green', amount: 7, time: ago(30), note: 'leaked' });
  });

  it('refuses an empty diaper, a colour without contents, and unknown values', () => {
    expect(refusal(() => buildDiaper({}, ctx)).code).toBe('invalidArgument');
    expect(refusal(() => buildDiaper({ wet: true, color: 'green' }, ctx)).message).toMatch(/color/);
    expect(refusal(() => buildDiaper({ solid: true, color: 'red' }, ctx)).message).toMatch(
      /yellow, green, brown, black/,
    );
    expect(refusal(() => buildDiaper({ wet: true, amount: 11 }, ctx)).message).toMatch(/amount/);
  });
});

describe('times', () => {
  it('pulls a slightly early clock back to now and refuses the real future', () => {
    expect(buildNote({ text: 'hi', time: ahead(30) }, ctx).time).toBe(ago(0));
    expect(refusal(() => buildNote({ text: 'hi', time: ahead(90) }, ctx)).message).toMatch(
      /future/,
    );
    expect(refusal(() => buildNote({ text: 'hi', time: 'yesterday' }, ctx)).message).toMatch(
      /valid time/,
    );
  });

  it('normalizes an offset time to UTC', () => {
    expect(buildNote({ text: 'hi', time: '2026-12-28T13:30:00+02:00' }, ctx).time).toBe(ago(30));
  });
});

describe('buildFeeding', () => {
  it('logs a bottle at a point in time with its usual-amount baseline', () => {
    const entry = buildFeeding({ kind: 'formula', method: 'bottle', amount: 90 }, ctx);
    expect(entry).toMatchObject({
      type: 'feeding',
      time: ago(0),
      kind: 'formula',
      method: 'bottle',
      amount: 90,
      defaultQtyAtEntry: 150,
    });
    expect(entry.endTime).toBeUndefined();
  });

  it('ends a breast feed now when no start is given', () => {
    const entry = buildFeeding(
      { kind: 'breastMilk', method: 'leftBreast', durationMinutes: 20 },
      { ...ctx, defaultBreastMinutes: () => 12 },
    );
    expect(entry).toMatchObject({
      time: ago(20),
      endTime: ago(0),
      durationMinutes: 20,
      defaultTimeAtEntry: 12,
      amount: undefined,
    });
  });

  it('refuses what it would otherwise have to guess', () => {
    const message = (params: Record<string, unknown>) =>
      refusal(() => buildFeeding(params, ctx)).message;
    expect(message({ method: 'bottle' })).toMatch(/kind is required/);
    expect(message({ kind: 'formula', method: 'leftBreast' })).toMatch(/bottle/);
    expect(message({ kind: 'formula', method: 'bottle' })).toMatch(/amount is required/);
    expect(message({ kind: 'breastMilk', method: 'leftBreast' })).toMatch(/durationMinutes/);
    expect(
      message({ kind: 'breastMilk', method: 'leftBreast', durationMinutes: 5, amount: 60 }),
    ).toMatch(/Leave amount out/);
    expect(
      message({ kind: 'formula', method: 'bottle', amount: 60, solidFoodType: 'fruits' }),
    ).toMatch(/solidFood/);
  });

  it('refuses a start and duration that end in the future', () => {
    expect(
      refusal(() =>
        buildFeeding(
          { kind: 'breastMilk', method: 'leftBreast', startTime: ago(10), durationMinutes: 30 },
          ctx,
        ),
      ).message,
    ).toMatch(/end in the future/);
  });

  it('does not make up a solid food type', () => {
    expect(buildFeeding({ kind: 'solidFood', method: 'selfFed' }, ctx)).toMatchObject({
      solidFoodType: undefined,
      amount: undefined,
    });
  });
});

describe('buildSleep and buildTummyTime', () => {
  it('logs a finished sleep', () => {
    expect(
      buildSleep({ startTime: ago(90), endTime: ago(10), sleepType: 'night' }, ctx),
    ).toMatchObject({ time: ago(90), endTime: ago(10), ongoing: false, sleepType: 'night' });
  });

  it('refuses reversed and day-long windows', () => {
    expect(
      refusal(() => buildSleep({ startTime: ago(10), endTime: ago(90) }, ctx)).message,
    ).toMatch(/after the start/);
    expect(
      refusal(() => buildSleep({ startTime: ago(25 * 60), endTime: ago(0) }, ctx)).message,
    ).toMatch(/24 hours/);
    expect(refusal(() => buildSleep({ startTime: ago(25) }, ctx)).message).toMatch(/endTime/);
  });

  it('places tummy time by its duration', () => {
    expect(buildTummyTime({ durationMinutes: 5 }, ctx)).toMatchObject({
      time: ago(5),
      endTime: ago(0),
      durationMinutes: 5,
    });
    expect(buildTummyTime({ durationMinutes: 5, startTime: ago(60) }, ctx)).toMatchObject({
      time: ago(60),
      endTime: ago(55),
    });
    expect(refusal(() => buildTummyTime({ durationMinutes: 0 }, ctx)).message).toMatch(/required/);
  });

  it('keeps the length when a span overshoots now by seconds', () => {
    const entry = buildTummyTime({ durationMinutes: 5, startTime: ahead(-270) }, ctx);
    expect(entry).toMatchObject({ time: ago(5), endTime: ago(0) });
  });
});

describe('buildTemperature and buildNote', () => {
  it('rounds to the one decimal the form uses', () => {
    expect(buildTemperature({ temperature: 37.849998, method: 'ear' }, ctx)).toMatchObject({
      value: 37.8,
      method: 'ear',
    });
  });

  it('catches Fahrenheit and a missing method', () => {
    expect(
      refusal(() => buildTemperature({ temperature: 100.4, method: 'ear' }, ctx)).message,
    ).toMatch(/Fahrenheit/);
    expect(refusal(() => buildTemperature({ temperature: 37 }, ctx)).message).toMatch(/method/);
  });

  it('needs text for a note', () => {
    expect(buildNote({ text: 'First smile' }, ctx)).toMatchObject({ note: 'First smile' });
    expect(refusal(() => buildNote({ text: '  ' }, ctx)).message).toMatch(/text is required/);
  });
});

describe('stopping a timer', () => {
  const timer = (type: RunningTimer['type'], minutes: number): RunningTimer => ({
    type,
    childId: '1',
    startedAt: NOW - minutes * 60_000,
  });

  it('ends now or at an earlier given time', () => {
    expect(timerEnd({}, timer('sleep', 60), NOW)).toBe(NOW);
    expect(timerEnd({ endTime: ago(15) }, timer('sleep', 60), NOW)).toBe(NOW - 15 * 60_000);
    expect(refusal(() => timerEnd({ endTime: ago(90) }, timer('sleep', 60), NOW)).message).toMatch(
      /after the timer started/,
    );
    expect(refusal(() => timerEnd({}, timer('sleep', 25 * 60), NOW)).message).toMatch(/24 hours/);
  });

  it('never ends before a timer that started a moment ahead of our clock', () => {
    const early = { ...timer('sleep', 0), startedAt: NOW + 2000 };
    expect(timerEnd({}, early, NOW)).toBeGreaterThan(early.startedAt);
  });

  it('turns sleep and tummy time into finished entries', () => {
    expect(
      timerEntry({ params: {}, timer: timer('sleep', 60), end: NOW, saved: undefined, ctx }),
    ).toMatchObject({ type: 'sleep', time: ago(60), endTime: ago(0), ongoing: false });
    expect(
      timerEntry({ params: {}, timer: timer('tummyTime', 8), end: NOW, saved: undefined, ctx }),
    ).toMatchObject({ type: 'tummyTime', durationMinutes: 8 });
  });

  it('refuses a feed nobody described', () => {
    expect(
      refusal(() =>
        timerEntry({ params: {}, timer: timer('feeding', 10), end: NOW, saved: undefined, ctx }),
      ).message,
    ).toMatch(/feedingKind and feedingMethod/);
  });

  it('uses the details the caregiver saved on the timer', () => {
    const saved = {
      ...emptyDraft(NOW),
      kind: 'formula' as const,
      method: 'bottle' as const,
      amount: 110,
      note: 'sleepy',
      tags: ['spit up'],
    };
    const base = { timer: timer('feeding', 10), end: NOW, saved, ctx };
    expect(timerEntry({ params: {}, ...base })).toMatchObject({
      amount: 110,
      note: 'sleepy',
      time: ago(10),
      endTime: ago(0),
    });
    // An argument wins over the stash; the rest of the stash stays.
    expect(timerEntry({ params: { amount: 80 }, ...base })).toMatchObject({
      kind: 'formula',
      method: 'bottle',
      amount: 80,
      note: 'sleepy',
      tags: [{ label: 'by Dana', author: true }, { label: 'spit up' }],
    });
    // The stashed bottle amount says nothing about a breast feed.
    expect(
      timerEntry({
        params: { feedingKind: 'breastMilk', feedingMethod: 'leftBreast' },
        ...base,
      }),
    ).toMatchObject({ method: 'leftBreast', amount: undefined, durationMinutes: 10 });
  });
});

describe('children', () => {
  const open: ChildVisibility = {
    hidden: {},
    childGroupId: {},
    groups: {},
    childSchedule: {},
    defaultVisibility: 'visible',
    knownChildIds: [],
  };
  const ids = (state: ChildVisibility) => agentChildren([emma, noah], state, NOW).map((c) => c.id);

  it('shows what the dashboard shows', () => {
    expect(ids(open)).toEqual(['1', '2']);
    expect(ids({ ...open, hidden: { '1': true } })).toEqual(['2']);
  });

  it('leaves out a child the app has not met when new children start hidden', () => {
    expect(ids({ ...open, defaultVisibility: 'hidden', knownChildIds: ['2'] })).toEqual(['2']);
  });

  it('answers an unknown and a missing id differently', () => {
    expect(findChild([emma], { childId: '1' })).toBe(emma);
    expect(refusal(() => findChild([emma], { childId: '2' })).code).toBe('notFound');
    expect(refusal(() => findChild([emma], {})).code).toBe('invalidArgument');
  });

  it('lists only the timers of that child', () => {
    const timers: RunningTimer[] = [
      { type: 'sleep', childId: '1', startedAt: NOW },
      { type: 'feeding', childId: '2', startedAt: NOW },
    ];
    expect(childResult({ ...emma, birthDate: '2026-08-01T00:00:00.000Z' }, timers)).toEqual({
      id: '1',
      name: 'Emma',
      birthDate: '2026-08-01',
      runningTimers: [{ activity: 'sleep', startedAt: ago(0) }],
    });
  });
});

describe('reading entries', () => {
  const bottle = buildFeeding({ kind: 'formula', method: 'bottle', amount: 90 }, ctx);

  it('describes entries in full words', () => {
    expect(describeEntry(bottle)).toBe('formula, bottle, 90 ml');
    expect(
      describeEntry(buildDiaper({ wet: true, solid: true, color: 'green', amount: 7 }, ctx)),
    ).toBe('wet and solid diaper, green, amount 7 of 10');
    expect(
      describeEntry(
        buildSleep({ startTime: ago(90), endTime: ago(10), sleepType: 'nap' }, ctx),
      ),
    ).toBe('nap, 80 minutes');
    expect(describeEntry(buildTemperature({ temperature: 38, method: 'ear' }, ctx))).toBe(
      '38.0 degrees Celsius, measured by ear',
    );
  });

  it('shapes an entry for the agent', () => {
    expect(entryResult({ ...bottle, id: 'feeding:4' })).toMatchObject({
      id: 'feeding:4',
      startTime: ago(0),
      endTime: undefined,
      loggedBy: 'Dana',
    });
  });

  it('defaults and bounds the query', () => {
    expect(activityQuery({ limit: 0 })).toEqual({ type: undefined, limit: 10 });
    expect(activityQuery({ limit: 3, type: 'sleep' })).toEqual({ type: 'sleep', limit: 3 });
    expect(refusal(() => activityQuery({ limit: 51 })).message).toMatch(/50/);
    expect(refusal(() => activityQuery({ type: 'pumping' })).message).toMatch(/diaper/);
  });

  it('returns one child, newest first', () => {
    const at = (childId: string, minutes: number): Entry => ({
      ...bottle,
      childId,
      time: ago(minutes),
    });
    expect(
      recentEntries([at('1', 50), at('2', 5), at('1', 10), at('1', 90)], '1', 2).map((e) => e.time),
    ).toEqual([ago(10), ago(50)]);
  });
});

describe('medicationResults', () => {
  const med = (patch: Partial<MedicationEntry>): MedicationEntry => ({
    id: 'medication:1',
    childId: '1',
    type: 'medication',
    time: ago(60),
    tags: [],
    creator: 'Dana',
    name: 'Tylenol',
    dose: 2.5,
    doseUnit: 'ml',
    schedule: 'asNeeded',
    repeatHours: 6,
    ...patch,
  });

  it('reports doses, the next time and the limit', () => {
    const rows = medicationResults(
      [med({ maxDose24h: 5 }), med({ name: 'tylenol', time: ago(8 * 60) })],
      '1',
      NOW,
    );
    expect(rows).toEqual([
      {
        name: 'Tylenol',
        schedule: 'asNeeded',
        lastDose: '2.5 ml',
        lastDoseAt: ago(60),
        nextDoseAt: ahead(5 * 3600),
        intervalPassed: false,
        takenLast24Hours: '5 ml in 2 doses',
        limitPer24Hours: '5 ml',
        limitReached: true,
      },
    ]);
  });

  it('includes a one-off dose from today, with no next time', () => {
    const [row] = medicationResults([med({ repeatHours: 0, schedule: 'scheduled' })], '1', NOW);
    expect(row).toMatchObject({ takenLast24Hours: '2.5 ml in 1 dose', intervalPassed: false });
    expect(row.nextDoseAt).toBeUndefined();
  });

  it("never mixes in another child's medicine", () => {
    expect(medicationResults([med({ childId: '2', maxDose24h: 5 })], '1', NOW)).toEqual([]);
  });

  it('counts paste instead of measuring it', () => {
    const [row] = medicationResults([med({ doseUnit: 'paste', bodyArea: 'left cheek' })], '1', NOW);
    expect(row).toMatchObject({ lastDose: 'paste, left cheek', takenLast24Hours: '1 dose' });
  });
});
