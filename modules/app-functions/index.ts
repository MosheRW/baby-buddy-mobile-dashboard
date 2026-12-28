/**
 * Local Expo native module: the app's Android AppFunctions, which let an
 * on-device agent (Gemini and the like) read and log entries without opening the
 * app.
 *
 * The Kotlin side declares the functions and hands each call to JS as a headless
 * task; every rule about what a call may do lives in `src/appFunctions/`. This
 * file is only the typed bridge between the two:
 *
 *   agent → BaseBabyBuddyAppFunctionService.kt → headless task `TASK_KEY`
 *         → src/appFunctions/headlessTask.ts → `respond` / `reject` → agent
 *
 * Android-only and **optional**, like `chronometer-notification`: `null` on web,
 * in Expo Go, and in any build without the native module.
 */
import { requireOptionalNativeModule } from 'expo-modules-core';

/** Must match `TASK_KEY` in AppFunctionBridge.kt. */
export const TASK_KEY = 'BabyBuddyAppFunction';

/** What the headless task receives. Mirrors `AppFunctionBridge.call`. */
export interface AppFunctionTaskData {
  requestId: string;
  /** The Kotlin function's name, e.g. `logFeeding`. */
  name: string;
  /** The arguments as a JSON object, without the ones the agent left out. */
  params: string;
  /** Epoch ms after which Kotlin has answered with a timeout. */
  deadline: number;
}

export interface AppFunctionsNativeModule {
  /** Whether this phone has AppFunctions at all (Android 16 and up). */
  isSupported(): boolean;
  /** Offer or withdraw every function. Android remembers it across restarts. */
  setEnabled(enabled: boolean): Promise<void>;
  /** Answer a call with a JSON object. Ignored if it has already timed out. */
  respond(requestId: string, json: string): void;
  /** Refuse a call. `code` is an `AppFunctionErrorCode`. */
  reject(requestId: string, code: string, message: string): void;
}

export const AppFunctions =
  requireOptionalNativeModule<AppFunctionsNativeModule>('BabyBuddyAppFunctions');
