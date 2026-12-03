import type { VocalMode } from '@yuha/contracts';
import { sungLyrics } from './lyrics';

/**
 * `undefined` means details are still unknown; `null` means we know this is
 * an instrumental.  Keeping those states separate stops a loading vocal song
 * being labelled as an instrumental.
 */
export function resolveNowPlayingLyrics(
  detailLyrics: string | null | undefined,
  carriedLyrics: string | null | undefined,
  vocalMode: VocalMode | undefined,
): string | null | undefined {
  // No voice, or nothing but section tags: no words to follow (lib/lyrics.ts).
  if (vocalMode === 'instrumental') return null;
  const known = detailLyrics !== undefined ? detailLyrics : carriedLyrics;
  if (known !== undefined) return sungLyrics({ vocalMode: vocalMode ?? 'with_vocals', lyrics: known });
  return vocalMode === 'with_vocals' ? undefined : null;
}

/**
 * Why the full-screen player's lines are not lit, or null when they are (or
 * there is nothing to say). The same four states the song page explains; the
 * overlay covers that page, and static lyrics with no word read as broken
 * (product owner, 2026-12-01).
 */
export function nowPlayingSyncNote(state: string | null | undefined): 'syncing' | 'partial' | 'deferred' | 'unavailable' | null {
  return state === 'syncing' || state === 'partial' || state === 'deferred' || state === 'unavailable' ? state : null;
}

/**
 * What to say where the lyrics would be, when there are none.
 *
 * Only an instrumental is 「纯音乐」. A sung song can have no words — the
 * engine sings a wordless line (humming) when it is given no lyrics — and
 * calling that an instrumental contradicts the 「有人声」 badge beside it.
 */
export function noLyricsKey(vocalMode: VocalMode | undefined): 'lyrics.instrumental' | 'lyrics.wordless' {
  return vocalMode === 'with_vocals' ? 'lyrics.wordless' : 'lyrics.instrumental';
}
