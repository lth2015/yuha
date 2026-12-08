/**
 * Kana readings of Japanese lyric lines, for counting morae
 * (docs/LYRIC_MORA_SPEC.md §4, option B).
 *
 * kuromoji with its IPADIC dictionary, in this process. Not the music engine's
 * own reading: ACE-Step 1.5 hands lyrics to its text encoder as written and
 * has no reader to borrow (checked 2026-12-08). Not the DGX aligner's fugashi
 * either, which read fewer of the labelled lines correctly (90% against 94%)
 * and would have made the check depend on the DGX being up.
 *
 * Before analysis, a short table replaces words whose sung reading is fixed
 * and which the dictionary reads otherwise: 明日 is あした in a lyric, not あす;
 * 一人 and 二人 are ひとり and ふたり, which IPADIC splits into 一 + 人 and
 * reads いちにん; 二十歳 is はたち; an hour is read as a clock says it (九時 くじ).
 * After it, 雨 standing alone is あめ (IPADIC reads the lone token う, a reading
 * only compounds use). The table is drawn from real misses
 * (docs/quality/ja-mora-truth.json) and grows the same way, one measured miss
 * at a time — never from a guess.
 *
 * The dictionary (about 18 MB) is loaded once, on the first Japanese line, and
 * the same promise answers every caller; a load that failed is retried on the
 * next call rather than cached.
 */
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import kuromoji from 'kuromoji';

const BEFORE: Array<[string, string]> = [
  ['二十歳', 'はたち'],
  ['明日', 'あした'],
  ['一人', 'ひとり'],
  ['二人', 'ふたり'],
  ['一時', 'いちじ'],
  ['二時', 'にじ'],
  ['三時', 'さんじ'],
  ['四時', 'よじ'],
  ['五時', 'ごじ'],
  ['六時', 'ろくじ'],
  ['七時', 'しちじ'],
  ['八時', 'はちじ'],
  ['九時', 'くじ'],
  ['十時', 'じゅうじ'],
];
const ALONE: Record<string, string> = { 雨: 'アメ' };

type Tokenizer = kuromoji.Tokenizer<kuromoji.IpadicFeatures>;
let tokenizer: Promise<Tokenizer> | null = null;

function load(): Promise<Tokenizer> {
  if (!tokenizer) {
    const dicPath = join(dirname(createRequire(import.meta.url).resolve('kuromoji/package.json')), 'dict');
    tokenizer = new Promise<Tokenizer>((resolve, reject) => {
      kuromoji.builder({ dicPath }).build((err, built) => (err ? reject(err) : resolve(built)));
    }).catch((err: unknown) => {
      tokenizer = null;
      throw err;
    });
  }
  return tokenizer;
}

/**
 * One katakana reading per line, in order. A token the dictionary has no
 * reading for (a Latin word, a symbol) is kept as written, so countMorae
 * returns null for the line rather than a count that skipped it.
 */
export async function readJapaneseLines(lines: string[]): Promise<string[]> {
  const tk = await load();
  return lines.map((line) => {
    let text = line;
    for (const [word, reading] of BEFORE) text = text.split(word).join(reading);
    return tk
      .tokenize(text)
      .map((t) => ALONE[t.surface_form] ?? (t.reading && t.reading !== '*' ? t.reading : t.surface_form))
      .join('');
  });
}
