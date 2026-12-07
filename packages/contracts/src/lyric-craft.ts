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
