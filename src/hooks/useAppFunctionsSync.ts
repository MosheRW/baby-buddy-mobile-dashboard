/**
 * Keeps Android's view of the app's AppFunctions in step with the app: offered to
 * agents only while the Settings switch is on and somebody is signed in. Withdrawn
 * functions don't show up in an agent's list at all.
 *
 * Mount once, at the root. It runs on every launch as well as on each change, so a
 * failed update (Android may still be indexing a fresh install) heals itself. The
 * handler checks both conditions again, so a stale "on" never leaks anything.
 */
import { useEffect, useSyncExternalStore } from 'react';
import { AppFunctions } from '../../modules/app-functions';
import { useAuthStore, useSettingsStore } from '../stores';

/** Whether this phone can offer the app to agents at all (Android 16 and up). */
export const appFunctionsSupported = (): boolean => AppFunctions?.isSupported() ?? false;

/** Updates run in order, so quick flips of the switch can't finish out of turn. */
let lastUpdate: Promise<void> = Promise.resolve();

function offerToAgents(offer: boolean): void {
  lastUpdate = lastUpdate
    .then(() => AppFunctions?.setEnabled(offer))
    .catch((error: unknown) => {
      console.warn('[appFunctions] could not update what agents may use:', error);
    });
}

const settingsHydrated = () => useSettingsStore.persist.hasHydrated();
const onSettingsHydrated = (notify: () => void) =>
  useSettingsStore.persist.onFinishHydration(notify);

export function useAppFunctionsSync(): void {
  const enabled = useSettingsStore((s) => s.appFunctionsEnabled);
  const signedIn = useAuthStore((s) => s.session !== null);
  const authHydrated = useAuthStore((s) => s.hydrated);
  // Until the saved settings are back, "off" may only mean "not read yet".
  const settingsReady = useSyncExternalStore(onSettingsHydrated, settingsHydrated);
  const ready = settingsReady && authHydrated;

  useEffect(() => {
    if (!ready || !appFunctionsSupported()) return;
    offerToAgents(enabled && signedIn);
  }, [enabled, signedIn, ready]);
}
