/**
 * One set of lyric craft checks, used by the comparison script and by
 * production alike.
 *
 * LYRIC_CRAFT tells every lyric model how to write (begin with a verse, a
 * chorus that returns, numbers as words, no Latin abbreviations in Chinese or
 * Japanese, about one line per few seconds). Until now only
 * `scripts/lyric-compare.mjs` checked whether a model did, on twelve fixed
 * briefs; what production's models wrote for real people was never looked
 * at. The checks now live in the providers package, so the worker can count
 * what it is actually given, and the script imports the same function rather
 * than a copy that could drift.
 */
import { describe, expect, it } from 'vitest';
import { checkLyricCraft, lyricLanguage } from '@yuha/providers';
import * as script from '../scripts/lib/lyric-checks.mjs';

const failed = (lyrics: string, brief: { prompt: string; durationSeconds: number; lang?: string }) =>
  checkLyricCraft(brief, lyrics).filter((c) => !c.ok).map((c) => c.check);

const zh = (n: number, s: string) => Array.from({ length: n }, (_, i) => `${s}${'一二三四五六七八九十'[i % 10]}`).join('\n');

describe('checkLyricCraft', () => {
  it('passes a song that follows the rules', () => {
    const song = `[verse]\n${zh(5, '路灯')}\n[chorus]\n${zh(4, '回家')}\n[verse]\n${zh(3, '风')}\n[chorus]\n${zh(4, '回家')}`;
    expect(failed(song, { prompt: '夜班回家', durationSeconds: 60 })).toEqual([]);
  });

  it('takes the expected language from the description when none is given', () => {
    const song = `[verse]\n${zh(5, '路灯')}\n[chorus]\n${zh(4, '回家')}\n[chorus]\n${zh(4, '回家')}`;
    expect(failed(song, { prompt: '夜勤の帰り道', durationSeconds: 60 })).toContain('language');
    expect(failed(song, { prompt: '夜班回家', durationSeconds: 60 })).not.toContain('language');
  });

  it('names digits and Latin letters the creator did not write', () => {
    const song = '[verse]\n第1次见面\n在KTV门口\n[chorus]\n回家\n[chorus]\n回家';
    const f = failed(song, { prompt: '夜班', durationSeconds: 30 });
    expect(f).toContain('no digits');
    expect(f).toContain('no Latin letters');
  });

  /*
   * LYRIC_CRAFT: "within a section, keep lines close in length and rhythm".
   * Measured for Chinese by characters and English by words; not for
   * Japanese, where a kanji's length in sung syllables cannot be read off
   * the text (a guess would flag good lyrics).
   */
  it('names a section whose lines are far apart in length (Chinese characters, English words)', () => {
    const even = `[verse]\n路灯一盏盏\n照着回家路\n风吹过窗台\n[chorus]\n${zh(4, '回家')}\n[chorus]\n${zh(4, '回家')}`;
    const ragged = `[verse]\n灯\n照着回家的路上没有人陪我一起走\n风吹过窗台\n[chorus]\n${zh(4, '回家')}\n[chorus]\n${zh(4, '回家')}`;
    expect(failed(even, { prompt: '夜班回家', durationSeconds: 60 })).not.toContain('even lines');
    expect(failed(ragged, { prompt: '夜班回家', durationSeconds: 60 })).toContain('even lines');
    const en = '[verse]\nrain on the station\nI waited for you there\nsilence\n[chorus]\ngo home\ngo home';
    expect(failed(en, { prompt: 'rainy station', durationSeconds: 30 })).toContain('even lines');
  });

  it('does not judge Japanese line lengths, and ignores sections of fewer than three lines', () => {
    const ja = '[verse]\n雨\n駅のホームで君をずっと待っていた\n傘を開いて\n[chorus]\nかえろう\nかえろう';
    expect(failed(ja, { prompt: '雨の駅', durationSeconds: 30 })).not.toContain('even lines');
    const short = '[verse]\n灯\n照着回家的路上没有人陪我一起走\n[chorus]\n回家\n回家';
    expect(failed(short, { prompt: '夜班回家', durationSeconds: 30 })).not.toContain('even lines');
  });

  it('is the function the comparison script uses, not a copy of it', () => {
    expect(script.checkLyrics).toBe(checkLyricCraft);
    expect(script.lyricLanguage).toBe(lyricLanguage);
  });
});
