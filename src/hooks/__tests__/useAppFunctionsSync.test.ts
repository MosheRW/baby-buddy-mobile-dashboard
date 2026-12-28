import { act, renderHook } from '@testing-library/react-native';
import { AppFunctions } from '../../../modules/app-functions';
import type { Session } from '../../api/types';
import { useAuthStore, useSettingsStore } from '../../stores';
import { useAppFunctionsSync } from '../useAppFunctionsSync';

jest.mock('@react-native-async-storage/async-storage', () =>
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  require('@react-native-async-storage/async-storage/jest/async-storage-mock'),
);
jest.mock('expo-secure-store', () => ({
  getItemAsync: jest.fn(async () => null),
  setItemAsync: jest.fn(async () => undefined),
  deleteItemAsync: jest.fn(async () => undefined),
}));
jest.mock('../../../modules/app-functions', () => ({
  AppFunctions: { isSupported: jest.fn(() => true), setEnabled: jest.fn(async () => undefined) },
}));

const native = AppFunctions as unknown as { isSupported: jest.Mock; setEnabled: jest.Mock };
const session: Session = { mode: 'local', baseUrl: 'local', userName: 'Dana', token: '' };

beforeEach(() => {
  jest.clearAllMocks();
  useAuthStore.setState({ session, hydrated: true });
  useSettingsStore.setState({ appFunctionsEnabled: false });
});

it('offers the functions only while the switch is on and someone is signed in', async () => {
  await renderHook(() => useAppFunctionsSync());
  await act(async () => useSettingsStore.getState().setAppFunctionsEnabled(true));
  await act(async () => useAuthStore.setState({ session: null }));
  expect(native.setEnabled.mock.calls).toEqual([[false], [true], [false]]);
});

it('leaves phones without AppFunctions alone', async () => {
  native.isSupported.mockReturnValue(false);
  await renderHook(() => useAppFunctionsSync());
  expect(native.setEnabled).not.toHaveBeenCalled();
});

it('keeps going after Android refuses an update', async () => {
  native.isSupported.mockReturnValue(true);
  const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
  native.setEnabled.mockRejectedValueOnce(new Error('not indexed yet'));
  await renderHook(() => useAppFunctionsSync());
  await act(async () => useSettingsStore.getState().setAppFunctionsEnabled(true));
  expect(warn).toHaveBeenCalledTimes(1);
  expect(native.setEnabled).toHaveBeenLastCalledWith(true);
  warn.mockRestore();
});
