/**
 * The Japanese reader gives the mora count a person would sing
 * (docs/LYRIC_MORA_SPEC.md §4, option B: kuromoji with IPADIC, plus a short
 * table of words whose sung reading is fixed).
 *
 * Measured on 2026-12-08 against the two labelled sets: kuromoji alone got
 * 94% and 93% of lines exactly right, fugashi + unidic-lite 90% and 93%; the
 * misses were 明日 as あす, 一人/二人 as いちにん/ににん, 二十歳 as にじゅうさい,
 * N時 read on'yomi, and 雨 on its own as う. With the table both sets read
 * 100%. That figure is optimistic — the table was drawn from the first set's
 * misses, and the second was written knowing them — so this pins it as a floor
 * against regressions, not as a claim about production lyrics.
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { countMorae } from '@yuha/contracts';
import { readJapaneseLines } from '@yuha/providers';

const load = (name: string) =>
  JSON.parse(readFileSync(new URL(`../docs/quality/${name}`, import.meta.url), 'utf8')).lines as Array<{ text: string; reading: string }>;

describe('readJapaneseLines', () => {
  for (const set of ['ja-mora-truth.json', 'ja-mora-heldout.json']) {
    it(`reads every line of ${set} to the labelled mora count`, async () => {
      const lines = load(set);
      const got = await readJapaneseLines(lines.map((l) => l.text));
      const wrong = lines
        .map((l, i) => ({ text: l.text, want: countMorae(l.reading), have: countMorae(got[i]!), reading: got[i] }))
        .filter((r) => r.want !== r.have);
      expect(wrong).toEqual([]);
    }, 30_000);
  }

  it('keeps kana as it is and returns one reading per line', async () => {
    expect(await readJapaneseLines(['ありがとう', 'コーヒー'])).toEqual(['アリガトウ', 'コーヒー']);
  });

  it('leaves what it cannot read unread, so the count says so instead of guessing', async () => {
    const [reading] = await readJapaneseLines(['YUHAの歌']);
    expect(countMorae(reading!)).toBeNull();
  });
});
