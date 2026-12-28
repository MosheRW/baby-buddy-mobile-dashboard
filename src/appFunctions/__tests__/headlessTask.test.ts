import { AppFunctionError } from '../../lib/appFunctions';
import { AppFunctions } from '../../../modules/app-functions';
import { runScheduledNotificationSync } from '../../notifications/rebuild';
import { handleAppFunction } from '../handler';
import { runAppFunctionTask } from '../headlessTask';

jest.mock('../../../modules/app-functions', () => ({
  TASK_KEY: 'BabyBuddyAppFunction',
  AppFunctions: { respond: jest.fn(), reject: jest.fn() },
}));
jest.mock('../../notifications/rebuild', () => ({
  runScheduledNotificationSync: jest.fn(async () => true),
}));
jest.mock('../handler', () => ({
  handleAppFunction: jest.fn(),
  isWrite: (name: string) => name !== 'listChildren',
}));

const handle = handleAppFunction as jest.Mock;
const task = (name: string, params = '{}') =>
  runAppFunctionTask({ requestId: 'r1', name, params, deadline: 5 });

beforeEach(() => jest.clearAllMocks());

it('answers with the result as JSON', async () => {
  handle.mockResolvedValue({ children: [] });
  await task('listChildren', '{"a":1}');
  expect(handle).toHaveBeenCalledWith({ name: 'listChildren', params: { a: 1 }, deadline: 5 });
  expect(AppFunctions?.respond).toHaveBeenCalledWith('r1', '{"children":[]}');
  expect(runScheduledNotificationSync).not.toHaveBeenCalled();
});

it('refreshes the reminders after answering a write, even if that fails', async () => {
  handle.mockResolvedValue({ entry: {} });
  (runScheduledNotificationSync as jest.Mock).mockImplementation(async () => {
    expect(AppFunctions?.respond).toHaveBeenCalled();
    throw new Error('no scheduler');
  });
  const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
  await task('logNote');
  expect(warn).toHaveBeenCalled();
  expect(AppFunctions?.reject).not.toHaveBeenCalled();
  warn.mockRestore();
});

it('passes a refusal on with its code', async () => {
  handle.mockRejectedValue(new AppFunctionError('notFound', 'No such child.'));
  await task('logNote');
  expect(AppFunctions?.reject).toHaveBeenCalledWith('r1', 'notFound', 'No such child.');
  expect(runScheduledNotificationSync).not.toHaveBeenCalled();
});

it('answers even when the arguments cannot be parsed', async () => {
  await task('logNote', '{');
  expect(AppFunctions?.reject).toHaveBeenCalledWith('r1', 'failed', expect.any(String));
});
