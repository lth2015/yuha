/**
 * Whether the browser is online, as the app-level banner reads it
 * (apps/web/src/lib/online.ts). OPEN_ITEMS: "No offline story anywhere" —
 * nothing read navigator.onLine, so losing the network was visible only
 * where some request happened to fail and a catch happened to say so.
 */
import { describe, expect, it } from 'vitest';
import { createOnlineStore } from '../apps/web/src/lib/online.js';

function fakeWindow(online: boolean) {
  const target = new EventTarget();
  const nav = { onLine: online };
  return {
    target,
    nav,
    go(next: boolean) {
      nav.onLine = next;
      target.dispatchEvent(new Event(next ? 'online' : 'offline'));
    },
  };
}

describe('the online store', () => {
  it('reads the browser and tells subscribers when it changes', () => {
    const w = fakeWindow(true);
    const store = createOnlineStore(w.target, () => w.nav.onLine);
    const seen: boolean[] = [];
    const stop = store.subscribe(() => seen.push(store.getSnapshot()));
    expect(store.getSnapshot()).toBe(true);
    w.go(false);
    w.go(true);
    expect(seen).toEqual([false, true]);
    stop();
    w.go(false);
    expect(seen).toEqual([false, true]);
  });

  it('starts offline when the page loads offline', () => {
    const w = fakeWindow(false);
    expect(createOnlineStore(w.target, () => w.nav.onLine).getSnapshot()).toBe(false);
  });
});
