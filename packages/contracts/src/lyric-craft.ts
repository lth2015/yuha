/**
 * Whether written lyrics follow the rules every lyric model is given
 * (LYRIC_CRAFT in @yuha/providers, docs/LYRICS_MODEL.md). Pure, so the worker,
 * the comparison script and the quality report all count the same thing.
 */

/** The language a text is in, as far as these rules care: kana is Japanese, Han without kana Chinese. */
export function lyricLanguage(text: string): 'ja' | 'zh' | 'en' {
  if (/[぀-ヿ]/.test(text)) return 'ja';
  if (/[一-鿿]/.test(text)) return 'zh';
  return 'en';
}

/** The lines that are sung: no blank lines, no [section] tags. */
export function sungLyricLines(lyrics: string): string[] {
  return lyrics
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !/^\[[^\]]*\]$/.test(l));
}

/** Sung lines grouped under the [tag] above them (`''` before any tag). */
function lyricSections(lyrics: string): Array<{ tag: string; lines: string[] }> {
  const out: Array<{ tag: string; lines: string[] }> = [{ tag: '', lines: [] }];
  for (const raw of lyrics.split(/\r?\n/)) {
    const l = raw.trim();
    if (!l) continue;
    const tag = /^\[([^\]]*)\]$/.exec(l);
    if (tag) out.push({ tag: tag[1]!.trim().toLowerCase(), lines: [] });
    else out[out.length - 1]!.lines.push(l);
  }
  return out.filter((s) => s.lines.length > 0);
}

export interface LyricCraftCheck {
  check: 'language' | 'length' | 'sections' | 'hook returns' | 'even lines' | 'no digits' | 'no Latin letters';
  ok: boolean;
  detail: string;
}

/**
 * Whether written lyrics follow LYRIC_CRAFT, rule by rule, without a person.
 *
 * Each check is something that goes wrong in a sung, aligned song: digits and
 * Latin abbreviations are where the aligner loses its place, a missing or
 * unrepeated chorus is a song with no hook, and lyrics far longer or shorter
 * than the song are rushed or padded by the singer. Whether the words are any
 * good needs a reader.
 *
 * `lang` is the language the lyrics should be in; left out, it is the
 * language of the description, which is what LYRIC_CRAFT tells the model.
 */
export function checkLyricCraft(
  brief: { prompt: string; durationSeconds: number; lang?: string },
  lyrics: string,
  secondsPerLine = 4.5,
): LyricCraftCheck[] {
  const lang = brief.lang ?? lyricLanguage(brief.prompt);
  const lines = sungLyricLines(lyrics);
  const tags = (lyrics.match(/^\s*\[([^\]]+)\]\s*$/gm) ?? []).map((t) => t.trim().slice(1, -1).toLowerCase());
  const target = brief.durationSeconds / secondsPerLine;
  const checks: LyricCraftCheck[] = [];
  const written = lyricLanguage(lines.join('\n'));
  checks.push({ check: 'language', ok: written === lang, detail: written });
  checks.push({
    check: 'length',
    ok: lines.length >= target * 0.6 && lines.length <= target * 1.6,
    detail: `${lines.length} lines for ~${Math.round(target)}`,
  });
  checks.push({
    check: 'sections',
    ok: tags.includes('verse') && (brief.durationSeconds < 60 || tags.includes('chorus')),
    detail: tags.join(' ') || 'none',
  });
  const choruses = tags.filter((t) => t === 'chorus').length;
  const repeated = lines.length !== new Set(lines).size;
  checks.push({
    check: 'hook returns',
    // The rule is for a song of a minute or more; a shorter one may be a single verse.
    ok: brief.durationSeconds < 60 || choruses >= 2 || repeated,
    detail: `${choruses} chorus tag(s)${repeated ? ', repeated lines' : ''}`,
  });
  /*
   * "Within a section, keep lines close in length and rhythm." Chinese is
   * measured in characters and English in words. Japanese is not measured:
   * how many sung syllables a kanji takes cannot be read off the text, so
   * any count would flag good lyrics. A section of fewer than three lines
   * has no pattern to break; one line more than 2.5 times another is the
   * threshold, set loose on purpose like the length rule's 0.6-1.6.
   */
  if (lang === 'zh' || lang === 'en') {
    const measure = (l: string) =>
      lang === 'zh' ? (l.match(/\p{Script=Han}/gu) ?? []).length : l.split(/\s+/).filter(Boolean).length;
    const ragged: string[] = [];
    for (const section of lyricSections(lyrics)) {
      const sizes = section.lines.map(measure).filter((n) => n > 0);
      if (sizes.length < 3) continue;
      const lo = Math.min(...sizes);
      const hi = Math.max(...sizes);
      if (hi > lo * 2.5) ragged.push(`${section.tag || 'untagged'} ${lo}-${hi}`);
    }
    checks.push({ check: 'even lines', ok: ragged.length === 0, detail: ragged.length ? ragged.slice(0, 2).join(' / ') : 'none' });
  }
  const digits = lines.filter((l) => /[0-9０-９]/.test(l));
  checks.push({ check: 'no digits', ok: digits.length === 0, detail: digits.length ? digits.slice(0, 2).join(' / ') : 'none' });
  if (lang !== 'en') {
    const latin = lines.filter((l) => /[A-Za-z]{2,}/.test(l));
    const asked = /[A-Za-z]{2,}/.test(brief.prompt);
    checks.push({
      check: 'no Latin letters',
      ok: asked || latin.length === 0,
      detail: latin.length ? latin.slice(0, 2).join(' / ') : 'none',
    });
  }
  return checks;
}

/*
 * Japanese is sung by the mora (docs/LYRIC_MORA_SPEC.md §3): roughly one
 * note per mora, so a line's count says whether it fits its bar. From a kana
 * reading the count is fixed by rule: each kana is one, the small ya/yu/yo
 * and small vowels fold into the kana before them, and the small tsu, the
 * moraic n and the long-vowel mark are one each.
 */
const SMALL_KANA = /[ゃゅょぁぃぅぇぉゎャュョァィゥェォヮ]/;
const KANA = /[ぁ-ゖァ-ヺー]/;
const IGNORED = /[\s\p{P}\p{S}]/u;

/**
 * Morae in a kana reading, or null when anything is left that is not kana
 * (a kanji, a Latin letter, a digit): that means the reading failed, and a
 * count that skipped it would look right and be wrong.
 */
export function countMorae(reading: string): number | null {
  let n = 0;
  for (const ch of reading) {
    if (SMALL_KANA.test(ch)) continue;
    if (KANA.test(ch)) n += 1;
    else if (!IGNORED.test(ch)) return null;
  }
  return n;
}

export interface MoraeCheck {
  checks: Array<{ check: 'even morae' | 'morae per line'; ok: boolean; detail: string }>;
  /** Every sung line in order, with its morae, or null when it could not be read. */
  lines: Array<{ text: string; morae: number | null }>;
  /** Lines the reader could not read: left out of both rules, never guessed. */
  unread: number;
}

/**
 * The two Japanese rules of docs/LYRIC_MORA_SPEC.md §5, given each sung
 * line's kana reading (`readings`, keyed by the line as written):
 *
 * - even morae: in a section of three or more read lines, the longest is at
 *   most twice the shortest;
 * - morae per line: every line between 4 morae and what one line's time
 *   (LYRIC_SECONDS_PER_LINE) leaves room for, 16/3 a second (24 at 4.5 s).
 *
 * Both thresholds are first guesses, loose on purpose, to be set from a
 * week of production data.
 */
export function checkMorae(lyrics: string, readings: Map<string, string>, opts: { secondsPerLine: number }): MoraeCheck {
  const sections = lyricSections(lyrics).map((s) => ({
    tag: s.tag,
    lines: s.lines.map((text) => {
      const reading = readings.get(text);
      return { text, morae: reading === undefined ? null : countMorae(reading) };
    }),
  }));
  const lines = sections.flatMap((s) => s.lines);
  const most = Math.round((opts.secondsPerLine * 16) / 3);
  const ragged: string[] = [];
  for (const s of sections) {
    const sizes = s.lines.map((l) => l.morae).filter((n): n is number => n !== null && n > 0);
    if (sizes.length < 3) continue;
    const lo = Math.min(...sizes);
    const hi = Math.max(...sizes);
    if (hi > lo * 2) ragged.push(`${s.tag || 'untagged'} ${lo}-${hi}`);
  }
  const outside = lines.filter((l) => l.morae !== null && (l.morae < 4 || l.morae > most));
  return {
    checks: [
      { check: 'even morae', ok: ragged.length === 0, detail: ragged.length ? ragged.slice(0, 2).join(' / ') : 'none' },
      {
        check: 'morae per line',
        ok: outside.length === 0,
        detail: outside.length ? outside.slice(0, 2).map((l) => `${l.morae}: ${l.text}`).join(' / ') : `4-${most}`,
      },
    ],
    lines,
    unread: lines.filter((l) => l.morae === null).length,
  };
}

/*
 * Chinese end rhyme (LYRIC_CRAFT: "natural end rhyme"). A line rhymes by its
 * last character's final, grouped as 十三辙 groups them, so ang, iang and
 * uang rhyme and an does not. Finals are pinyin without tone, ü written v.
 */
const RHYME_GROUPS: Record<string, string[]> = {
  发花: ['a', 'ia', 'ua'],
  梭波: ['o', 'uo', 'e'],
  乜斜: ['ie', 've', 'üe', 'ue'],
  一七: ['i', 'v', 'ü', 'er'],
  姑苏: ['u'],
  怀来: ['ai', 'uai'],
  灰堆: ['ei', 'ui', 'uei'],
  遥条: ['ao', 'iao'],
  油求: ['ou', 'iu', 'iou'],
  言前: ['an', 'ian', 'uan', 'van', 'üan'],
  人辰: ['en', 'in', 'un', 'uen', 'vn', 'ün'],
  江阳: ['ang', 'iang', 'uang'],
  中东: ['eng', 'ing', 'ong', 'iong', 'ueng'],
};
const FINAL_GROUP = new Map(Object.entries(RHYME_GROUPS).flatMap(([group, finals]) => finals.map((f) => [f, group] as const)));

/** The 十三辙 group of a pinyin final (no tone, ü as v), or null for one it does not know. */
export function rhymeGroup(final: string): string | null {
  return FINAL_GROUP.get(final) ?? null;
}

export interface RhymeCheck {
  checks: Array<{ check: 'chorus rhyme'; ok: boolean; detail: string }>;
  /** Every sung line, with its last character's final and group, or null when unknown. */
  lines: Array<{ text: string; final: string | null; group: string | null }>;
  /** Lines with no known final (no Han character at the end, say): left out, never guessed. */
  unread: number;
}

/**
 * In each [chorus] of two or more lines with a known final, at least half
 * end in one rhyme group. `finals` maps each sung line, as written, to its
 * last character's final (the worker reads them with a pinyin library).
 * Loose on purpose: a chorus that does not rhyme at all is what it catches.
 */
export function checkRhyme(lyrics: string, finals: Map<string, string>): RhymeCheck {
  const sections = lyricSections(lyrics).map((s) => ({
    tag: s.tag,
    lines: s.lines.map((text) => {
      const final = finals.get(text) ?? null;
      return { text, final, group: final === null ? null : rhymeGroup(final) };
    }),
  }));
  const lines = sections.flatMap((s) => s.lines);
  const flat: string[] = [];
  for (const s of sections) {
    if (s.tag !== 'chorus') continue;
    const groups = s.lines.map((l) => l.group).filter((g): g is string => g !== null);
    if (groups.length < 2) continue;
    const counts = new Map<string, number>();
    for (const g of groups) counts.set(g, (counts.get(g) ?? 0) + 1);
    const most = Math.max(...counts.values());
    if (most / groups.length < 0.5) flat.push(groups.join(' '));
  }
  return {
    checks: [{ check: 'chorus rhyme', ok: flat.length === 0, detail: flat.length ? flat.slice(0, 2).join(' / ') : 'none' }],
    lines,
    unread: lines.filter((l) => l.group === null).length,
  };
}

/**
 * English syllables in one word, by vowel groups: good enough to size a
 * line, not a dictionary. A silent final e is dropped (home, time), but not
 * in -le after a consonant (table) or a word of three letters or fewer.
 */
export function countSyllables(word: string): number {
  const w = word.toLowerCase().replace(/[^a-z]/g, '');
  if (!w) return 0;
  if (w.length <= 3) return 1;
  const trimmed = w.replace(/(?:[^laeiouy]es|[^laeiouy]e)$/, (m) => m.slice(0, 1)).replace(/^y/, '');
  return Math.max(1, (trimmed.match(/[aeiouy]+/g) ?? []).length);
}

export interface LyricMeter {
  lang: 'zh' | 'ja' | 'en';
  /** What a line is counted in: what is sung, per language. */
  unit: 'char' | 'mora' | 'syllable';
  /** About what one line has room for (LYRIC_SECONDS_PER_LINE seconds of song). */
  perLineMax: number;
  /**
   * Each sung line, by its index among the box's lines (blank lines and
   * [section] tags are skipped but still counted, so `line` is the line the
   * person sees). `count` is null when a Japanese line could not be read.
   * `long`: over perLineMax. `uneven`: more than twice its section's median,
   * in a section of three or more counted lines.
   */
  lines: Array<{ line: number; count: number | null; long: boolean; uneven: boolean }>;
}

/** Per second of song: 3.5 Chinese characters, 16/3 Japanese morae, 3 English syllables. */
const PER_SECOND = { zh: 3.5, ja: 16 / 3, en: 3 } as const;
const UNIT = { zh: 'char', ja: 'mora', en: 'syllable' } as const;

/**
 * The hint under a creator's own lyrics (docs/LYRICS_MODEL.md): how long each
 * line is in what is sung, and which lines may not fit. Never refuses or
 * changes anything. Japanese needs `readings` (line → kana), which only the
 * server has; a line without one is left uncounted.
 */
export function measureLyricLines(
  lyrics: string,
  opts: { secondsPerLine: number; readings?: Map<string, string> },
): LyricMeter {
  const lang = lyricLanguage(sungLyricLines(lyrics).join('\n'));
  const perLineMax = Math.round(opts.secondsPerLine * PER_SECOND[lang]);
  const sections: Array<Array<{ line: number; count: number | null }>> = [[]];
  lyrics.split(/\r?\n/).forEach((raw, line) => {
    const text = raw.trim();
    if (!text) return;
    if (/^\[[^\]]*\]$/.test(text)) {
      sections.push([]);
      return;
    }
    const count =
      lang === 'zh'
        ? (text.match(/\p{Script=Han}/gu) ?? []).length + (text.match(/[A-Za-z]+/g) ?? []).length
        : lang === 'en'
          ? text.split(/\s+/).reduce((n, w) => n + countSyllables(w), 0)
          : (() => {
              const reading = opts.readings?.get(text);
              return reading === undefined ? null : countMorae(reading);
            })();
    sections[sections.length - 1]!.push({ line, count });
  });
  const lines: LyricMeter['lines'] = [];
  for (const s of sections) {
    const sizes = s.map((l) => l.count).filter((n): n is number => n !== null && n > 0).sort((a, b) => a - b);
    const median = sizes.length ? (sizes[(sizes.length - 1) >> 1]! + sizes[sizes.length >> 1]!) / 2 : 0;
    for (const l of s) {
      lines.push({
        line: l.line,
        count: l.count,
        long: l.count !== null && l.count > perLineMax,
        uneven: sizes.length >= 3 && l.count !== null && l.count > median * 2,
      });
    }
  }
  return { lang, unit: UNIT[lang], perLineMax, lines };
}
