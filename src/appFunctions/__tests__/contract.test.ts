/**
 * The Kotlin side can't be compiled or run by Jest, but it can be read. These
 * checks catch the mismatches the compiler can't see: names that travel between
 * Kotlin and TypeScript as plain strings.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const root = join(__dirname, '../../..');
const kotlin = (file: string) =>
  readFileSync(
    join(root, 'modules/app-functions/android/src/main/java/expo/modules/appfunctions', file),
    'utf8',
  );
const service = kotlin('BaseBabyBuddyAppFunctionService.kt');
const handler = readFileSync(join(root, 'src/appFunctions/handler.ts'), 'utf8');
const rules = readFileSync(join(root, 'src/lib/appFunctions.ts'), 'utf8');

const all = (text: string, pattern: RegExp) => [...text.matchAll(pattern)].map((m) => m[1]);

const declared = all(service, /^ {2}suspend fun (\w+)\(/gm);

it('declares the functions that were agreed on, each off by default', () => {
  expect(declared).toEqual([
    'listChildren',
    'getRecentActivity',
    'getMedicationStatus',
    'logDiaperChange',
    'logFeeding',
    'logSleep',
    'logTummyTime',
    'logTemperature',
    'logNote',
    'startTimer',
    'stopTimer',
  ]);
  const annotations = all(service, /@AppFunctionDeclaration\((.*)\)/g);
  expect(annotations).toEqual(declared.map(() => 'isEnabled = false, isDescribedByKDoc = true'));
});

it('sends each function to a handler of the same name', () => {
  expect(all(service, /(?:call|log)\(\s*"(\w+)"/g)).toEqual(declared);
  for (const name of declared) {
    expect(handler).toMatch(new RegExp(`(function ${name}\\(|^ {2}${name}: )`, 'm'));
  }
});

it('can switch every function on', () => {
  const ids = all(service, /ServiceIds\.(\w+)_ID/g);
  expect(ids).toEqual(declared.map((n) => n.replace(/[A-Z]/g, '_$&').toUpperCase()));
});

it('only sends arguments the rules read', () => {
  const sent = new Set(all(service, /"(\w+)" to /g));
  for (const key of sent) {
    expect(rules).toMatch(new RegExp(`('${key}'|params\\.${key}\\b)`));
  }
});

it('offers agents only values the rules accept', () => {
  const offered = all(service, /enumValues = \[([^\]]*)\]/g).flatMap((list) =>
    all(list, /"(\w+)"/g),
  );
  const formDraft = readFileSync(join(root, 'src/lib/formDraft.ts'), 'utf8');
  const timers = readFileSync(join(root, 'src/lib/timers.ts'), 'utf8');
  expect(offered.length).toBeGreaterThan(0);
  for (const value of offered) expect(rules + formDraft + timers).toContain(`'${value}'`);
});

it('maps every error code the rules can throw', () => {
  const codes = all(rules.split('export type AppFunctionErrorCode =')[1].split(';')[0], /'(\w+)'/g);
  const mapped = all(kotlin('AppFunctionBridge.kt'), /"(\w+)" -> AppFunction/g);
  // "failed" is Kotlin's `else`.
  expect([...mapped, 'failed']).toEqual(codes);
});
