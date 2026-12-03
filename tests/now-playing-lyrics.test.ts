import { describe, expect, it } from 'vitest';
import { nowPlayingSyncNote, resolveNowPlayingLyrics } from '../apps/web/src/lib/now-playing-lyrics.js';
import { noLyricsKey } from '../apps/web/src/lib/now-playing-lyrics.js';
import { loadAllLangs, textIn } from '../apps/web/src/lib/i18n.js';

describe('resolveNowPlayingLyrics', () => {
  it('keeps a vocal track in a loading state until its lyrics arrive', () => {
    expect(resolveNowPlayingLyrics(undefined, undefined, 'with_vocals')).toBeUndefined();
  });

  it('uses lyrics carried from song detail before the detail refetch returns', () => {
    expect(resolveNowPlayingLyrics(undefined, 'Words already loaded', 'with_vocals')).toBe('Words already loaded');
  });

  it('only calls a track instrumental when that is confirmed by its mode', () => {
    expect(resolveNowPlayingLyrics(undefined, undefined, 'instrumental')).toBeNull();
  });
  it('shows no words for an instrumental, even when its record carries text', () => {
    expect(resolveNowPlayingLyrics('[verse]\nhello', undefined, 'instrumental')).toBeNull();
    expect(resolveNowPlayingLyrics(undefined, '[verse]\nhello', 'instrumental')).toBeNull();
  });
  it('shows no words for a song whose lyrics are only section tags', () => {
    expect(resolveNowPlayingLyrics('[intro]\n[outro]', undefined, 'with_vocals')).toBeNull();
  });
});

describe('nowPlayingSyncNote', () => {
  it('explains every state in which the lines stay unlit, in all three languages, and says nothing otherwise', async () => {
    // "歌词没自动点亮也没自动滚动" (product owner, 2026-12-01): the timeline was not verified, and the overlay said nothing.
    await loadAllLangs();
    for (const state of ['syncing', 'partial', 'deferred', 'unavailable'] as const) {
      expect(nowPlayingSyncNote(state)).toBe(state);
      for (const lang of ['zh', 'ja', 'en'] as const) expect(textIn(lang, `lyrics.sync.${state}`)).not.toBe(`lyrics.sync.${state}`);
    }
    for (const state of ['synced', 'idle', null, undefined]) expect(nowPlayingSyncNote(state)).toBeNull();
  });
});

/*
 * A sung song with no words — the engine hums when it is given no lyrics —
 * was told 「纯音乐——没有歌词可以显示」 under a badge that says 「有人声」.
 * Both cannot be true; the badge is, so the empty-lyrics line must say so.
 */
describe('noLyricsKey', () => {
  it('calls an instrumental instrumental', () => {
    expect(noLyricsKey('instrumental')).toBe('lyrics.instrumental');
  });
  it('never calls a sung song without words an instrumental', () => {
    expect(noLyricsKey('with_vocals')).toBe('lyrics.wordless');
  });
});
