/**
 * The final of each Chinese lyric line's last Han character, for the
 * end-rhyme rule (checkRhyme in @yuha/contracts). pinyin-pro reads the whole
 * line, so a character with several readings is read in its context (快乐 le,
 * 音乐 yue). Tone and initial are dropped and ü is written v, the spelling
 * rhymeGroup expects. A line whose last Han character is not its last
 * letter (`一起唱 OK`) has no final: it is left unread, never guessed.
 *
 * The final is derived from the whole syllable, not taken from pinyin-pro's
 * `final` pattern: that gives the spelling, and the spelling hides ü after
 * y, j, q and x (雨 yu, 乐 yue, 军 jun), which would put 雨 in 姑苏 instead
 * of 一七 — the wrong rhyme.
 *
 * Async for the same shape as readJapaneseLines, though nothing here waits.
 */
import { pinyin } from 'pinyin-pro';

const HAN = /\p{Script=Han}/u;
const TRAILING = /[\s\p{P}\p{S}]+$/u;

export async function chineseLineFinals(lines: string[]): Promise<Array<string | null>> {
  return lines.map((line) => {
    const text = line.replace(TRAILING, '');
    const last = [...text].at(-1);
    if (!last || !HAN.test(last)) return null;
    const syllable = pinyin(text, { toneType: 'none', type: 'array', v: true }).at(-1);
    return syllable ? finalOf(syllable) : null;
  });
}

/** Zero-initial spellings (y-, w-) to their finals. */
const Y: Record<string, string> = {
  yi: 'i', ya: 'ia', ye: 'ie', yao: 'iao', you: 'iu', yan: 'ian', yin: 'in', yang: 'iang', ying: 'ing', yong: 'iong',
  yo: 'o', yu: 'v', yue: 've', yuan: 'van', yun: 'vn',
};
const W: Record<string, string> = {
  wu: 'u', wa: 'ua', wo: 'uo', wai: 'uai', wei: 'ui', wan: 'uan', wen: 'un', wang: 'uang', weng: 'ueng',
};

/** The final of a toneless pinyin syllable (ü as v), as rhymeGroup expects it. */
function finalOf(syllable: string): string | null {
  const s = syllable.toLowerCase();
  if (Y[s]) return Y[s]!;
  if (W[s]) return W[s]!;
  const initial = /^(zh|ch|sh|[bpmfdtnlgkhjqxrzcs])/.exec(s)?.[1] ?? '';
  let final = s.slice(initial.length);
  // After j, q and x a written u is always ü.
  if (/^[jqx]$/.test(initial) && final.startsWith('u')) final = 'v' + final.slice(1);
  return final || null;
}
