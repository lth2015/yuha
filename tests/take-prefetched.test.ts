/**
 * The gift page takes the gift the inline script already asked for
 * (lib/preload-dictionary.ts), once, and falls back to asking itself when
 * there is nothing taken or the early answer was not a success — so a
 * revoked gift still reaches the page as the 404 it handles.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { takePrefetched } from '../apps/web/src/lib/api';

const g = globalThis as unknown as { window?: { __yuhaPrefetch?: Record<string, Promise<unknown>> } };
afterEach(() => { delete g.window; });

describe('takePrefetched', () => {
  it('hands over what was asked for early, once', async () => {
    g.window = { __yuhaPrefetch: { '/v1/gift/a': Promise.resolve({ title: 'x' }) } };
    await expect(takePrefetched('/v1/gift/a')).resolves.toEqual({ title: 'x' });
    expect(takePrefetched('/v1/gift/a')).toBeNull();
  });

  it('has nothing for a path not asked for, or with no window', () => {
    g.window = { __yuhaPrefetch: {} };
    expect(takePrefetched('/v1/gift/b')).toBeNull();
    delete g.window;
    expect(takePrefetched('/v1/gift/b')).toBeNull();
  });
});
