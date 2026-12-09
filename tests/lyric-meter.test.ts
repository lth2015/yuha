/**
 * The hint under a creator's own lyrics: how long each line is in what is
 * sung (Chinese characters, Japanese morae, English syllables), and which
 * lines may not fit (product owner, 2026-12-09: shown by default, never
 * blocking, never changing a word).
 *
 * A line fits in about LYRIC_SECONDS_PER_LINE seconds of song (4.5 by
 * default): 3.5 Chinese characters, 16/3 Japanese morae or 3 English
 * syllables a second — 16, 24 and 14 at 4.5 s. And a line far longer than
 * the others in its section (more than twice the section's median, in a
 * section of three or more lines) is named too: it will be rushed against
 * its neighbours.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { countSyllables, measureLyricLines } from '@yuha/contracts';
import { createHarness, teardown, type Harness } from './helpers/harness.js';

describe('countSyllables', () => {
  it('counts English syllables well enough to size a line', () => {
    expect(countSyllables('rain')).toBe(1);
    expect(countSyllables('station')).toBe(2);
    expect(countSyllables('waited')).toBe(2);
    expect(countSyllables('home')).toBe(1);
    expect(countSyllables('beautiful')).toBe(3);
    expect(countSyllables('the')).toBe(1);
  });
});

describe('measureLyricLines', () => {
  it('counts Chinese in characters and names a line too long to sing', () => {
    const long = '我在凌晨两点的路灯下一个人慢慢走回家想你';
    const m = measureLyricLines(`[verse]\n路灯一盏盏\n${long}`, { secondsPerLine: 4.5 });
    expect(m).toMatchObject({ lang: 'zh', unit: 'char', perLineMax: 16 });
    expect(m.lines).toEqual([
      { line: 1, count: 5, long: false, uneven: false },
      { line: 2, count: [...long].length, long: true, uneven: false },
    ]);
  });

  it('names a line far longer than the rest of its section', () => {
    const m = measureLyricLines('路灯\n回家\n风吹\n一个人慢慢走回家想你', { secondsPerLine: 4.5 });
    expect(m.lines.filter((l) => l.uneven).map((l) => l.line)).toEqual([3]);
  });

  it('counts English in syllables', () => {
    const m = measureLyricLines('rain on the station\nI waited for you', { secondsPerLine: 4.5 });
    expect(m).toMatchObject({ lang: 'en', unit: 'syllable', perLineMax: 14 });
    expect(m.lines.map((l) => l.count)).toEqual([5, 5]);
  });

  it('counts Japanese in morae from the readings it is given, and leaves an unread line uncounted', () => {
    const lines = '雨の駅で\n君を待つ';
    const m = measureLyricLines(lines, { secondsPerLine: 4.5, readings: new Map([['雨の駅で', 'アメノエキデ']]) });
    expect(m).toMatchObject({ lang: 'ja', unit: 'mora', perLineMax: 24 });
    expect(m.lines).toEqual([
      { line: 0, count: 6, long: false, uneven: false },
      { line: 1, count: null, long: false, uneven: false },
    ]);
  });

  it('numbers lines as the box does, skipping blanks and [section] tags', () => {
    const m = measureLyricLines('\n[chorus]\n\n回家', { secondsPerLine: 4.5 });
    expect(m.lines.map((l) => l.line)).toEqual([3]);
  });
});

describe('POST /v1/lyrics/measure', () => {
  let h: Harness;
  beforeAll(async () => { h = await createHarness(); });
  afterAll(async () => { await h?.close(); await teardown(); });

  it('reads Japanese on the server and answers per line', async () => {
    const user = await h.createUser();
    const res = await h.app.inject({
      method: 'POST',
      url: '/v1/lyrics/measure',
      headers: user.authHeader,
      payload: { lyrics: '[verse]\n雨の駅で君を待つ\n傘をひらいて' } as never,
    });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toMatchObject({ lang: 'ja', unit: 'mora', perLineMax: 24, lines: [{ line: 1, count: 11 }, { line: 2, count: 7 }] });
  }, 30_000);

  it('is refused without a session', async () => {
    const res = await h.app.inject({ method: 'POST', url: '/v1/lyrics/measure', payload: { lyrics: '回家' } as never });
    expect(res.statusCode).toBe(401);
  });
});
