/**
 * Receives AppFunction calls from the native module as headless JS tasks.
 *
 * A headless task rather than a native event because the app may not be running:
 * React Native only fires JS timers in the background while such a task is active,
 * and both request timeouts and this feature's own deadlines depend on them.
 */
import { AppRegistry, AppState, Platform } from 'react-native';
import { AppFunctions, TASK_KEY, type AppFunctionTaskData } from '../../modules/app-functions';
import type { AppFunctionError, RawParams } from '../lib/appFunctions';
import { runScheduledNotificationSync } from '../notifications/rebuild';
import { handleAppFunction, isWrite } from './handler';

export async function runAppFunctionTask(data: AppFunctionTaskData): Promise<void> {
  if (!AppFunctions) return;
  const { requestId, name, params, deadline } = data;
  try {
    const result = await handleAppFunction({
      name,
      params: JSON.parse(params) as RawParams,
      deadline,
    });
    AppFunctions.respond(requestId, JSON.stringify(result));
  } catch (error) {
    const { code = 'failed', message } = error as Partial<AppFunctionError>;
    AppFunctions.reject(requestId, code, message ?? 'Something went wrong.');
    return;
  }

  // A new feed or a stopped timer moves the reminders. On screen
  // `useNotificationSync` takes care of that; in the background nobody would.
  if (isWrite(name) && AppState.currentState !== 'active') {
    try {
      await runScheduledNotificationSync();
    } catch (error) {
      console.warn('[appFunctions] could not refresh the reminders:', error);
    }
  }
}

/**
 * Register the task with React Native. Called at module scope from `index.ts`,
 * since on a background start no component ever mounts.
 */
export function registerAppFunctionTask(): void {
  if (Platform.OS !== 'android' || !AppFunctions) return;
  AppRegistry.registerHeadlessTask(TASK_KEY, () => runAppFunctionTask);
}
