import { useSyncExternalStore } from 'react';

/**
 * Whether the browser says it is online, as a store React can subscribe to.
 *
 * Nothing read `navigator.onLine` before (OPEN_ITEMS, "No offline story
 * anywhere"): losing the network showed only where a request happened to
 * fail and its catch happened to say so. `navigator.onLine === false` is
 * reliable — the device has no network — while `true` only means it might,
 * so this drives a "you are offline" notice and never a promise of delivery.
 */
export function createOnlineStore(
  target: Pick<EventTarget, 'addEventListener' | 'removeEventListener'>,
  read: () => boolean,
) {
  return {
    subscribe(onChange: () => void): () => void {
      target.addEventListener('online', onChange);
      target.addEventListener('offline', onChange);
      return () => {
        target.removeEventListener('online', onChange);
        target.removeEventListener('offline', onChange);
      };
    },
    getSnapshot: read,
  };
}

const browser =
  typeof window === 'undefined'
    ? null
    : createOnlineStore(window, () => navigator.onLine !== false);

/** True unless the browser reports no network. */
export function useOnline(): boolean {
  return useSyncExternalStore(
    browser ? browser.subscribe : () => () => undefined,
    browser ? browser.getSnapshot : () => true,
    () => true,
  );
}
