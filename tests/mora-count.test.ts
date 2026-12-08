/**
 * Japanese is sung by the mora, roughly one note each, so a line's mora count
 * says whether it fits its bar (docs/LYRIC_MORA_SPEC.md §3). From a kana
 * reading the count is fixed by rule; these pin every rule the spec lists.
 */
import { describe, expect, it } from 'vitest';
import { countMorae } from '@yuha/contracts';

describe('countMorae', () => {
  it('counts each ordinary kana once, hiragana and katakana alike', () => {
    expect(countMorae('あめ')).toBe(2);
    expect(countMorae('カサ')).toBe(2);
    expect(countMorae('ありがとう')).toBe(5);
  });

  it('folds small ya/yu/yo and small vowels into the kana before them', () => {
    expect(countMorae('きょう')).toBe(2);
    expect(countMorae('しゃしん')).toBe(3);
    expect(countMorae('ティー')).toBe(2);
    expect(countMorae('ファン')).toBe(2);
    expect(countMorae('くゎ')).toBe(1);
  });

  it('counts the small tsu, the moraic n and the long-vowel mark as a mora each', () => {
    expect(countMorae('がっこう')).toBe(4);
    expect(countMorae('しんぶん')).toBe(4);
    expect(countMorae('コーヒー')).toBe(4);
  });

  it('ignores punctuation, spaces and symbols', () => {
    expect(countMorae('あめ、 ふる。')).toBe(4);
    expect(countMorae('「きみ」！？…')).toBe(2);
  });

  it('returns null for anything still not in kana, rather than guessing', () => {
    // A kanji, a Latin letter or a digit left in a reading means the reading
    // failed; a count that skipped it would look right and be wrong.
    expect(countMorae('雨')).toBeNull();
    expect(countMorae('あめ A')).toBeNull();
    expect(countMorae('あめ2')).toBeNull();
  });
});

/*
 * The two rules of docs/LYRIC_MORA_SPEC.md §5, given each sung line's
 * reading: within a section of three or more lines, the longest at most twice
 * the shortest; and every line between 4 morae and what LYRIC_SECONDS_PER_LINE
 * leaves room for (24 at 4.5 s). A line the reader could not read is left out
 * and counted, never guessed.
 */
import { checkMorae } from '@yuha/contracts';

const read = (pairs: Record<string, string>) => new Map(Object.entries(pairs));
const failed = (c: ReturnType<typeof checkMorae>) => c.checks.filter((x) => !x.ok).map((x) => x.check);

describe('checkMorae', () => {
  const even = '[verse]\n雨の駅で\n君を待つ\n傘ひらく';
  const evenReadings = read({ '雨の駅で': 'あめのえきで', '君を待つ': 'きみをまつ', '傘ひらく': 'かさひらく' });

  it('passes a section whose lines are close in morae, and reports each line', () => {
    const c = checkMorae(even, evenReadings, { secondsPerLine: 4.5 });
    expect(failed(c)).toEqual([]);
    expect(c.lines).toEqual([
      { text: '雨の駅で', morae: 6 },
      { text: '君を待つ', morae: 5 },
      { text: '傘ひらく', morae: 5 },
    ]);
    expect(c.unread).toBe(0);
  });

  it('names a section whose longest line is more than twice its shortest', () => {
    const lyrics = '[verse]\n雨\n駅のホームで君をずっと待っていた\n傘ひらく';
    const c = checkMorae(lyrics, read({ '雨': 'あめ', '駅のホームで君をずっと待っていた': 'えきのホームできみをずっとまっていた', '傘ひらく': 'かさひらく' }), { secondsPerLine: 4.5 });
    expect(failed(c)).toContain('even morae');
  });

  it('names a line too long for its time, or too short to be a line', () => {
    const long = 'あ'.repeat(25);
    const c = checkMorae(`[verse]\n${long}\nかさ\nきみ`, read({ [long]: long, 'かさ': 'かさ', 'きみ': 'きみ' }), { secondsPerLine: 4.5 });
    expect(failed(c)).toContain('morae per line');
    // At 6 s a line it has room for 32.
    const roomy = checkMorae(`[verse]\n${long}`, read({ [long]: long }), { secondsPerLine: 6 });
    expect(failed(roomy)).not.toContain('morae per line');
  });

  it('leaves out and counts a line the reader could not read', () => {
    const c = checkMorae(even, read({ '雨の駅で': 'あめのえきで', '君を待つ': '君をまつ' }), { secondsPerLine: 4.5 });
    expect(c.unread).toBe(2);
    expect(c.lines.map((l) => l.morae)).toEqual([6, null, null]);
    // Two measurable lines are not a section to judge.
    expect(failed(c)).toEqual([]);
  });
});
