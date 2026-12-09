/**
 * Chinese lyrics rhyme at the line end (LYRIC_CRAFT: "Chinese: similar
 * character counts with natural end rhyme"), and nothing checked it. A
 * line's rhyme is its last character's final, grouped as 十三辙 groups them:
 * a song may rhyme ang with iang and uang, but not with an.
 *
 * The rule, measured only (docs/LYRICS_MODEL.md): in each chorus of two or
 * more lines, at least half end in one group. Loose on purpose — a chorus
 * that does not rhyme at all is what it catches.
 */
import { describe, expect, it } from 'vitest';
import { checkRhyme, rhymeGroup } from '@yuha/contracts';

describe('rhymeGroup', () => {
  it('groups finals as 十三辙 does', () => {
    expect(rhymeGroup('ang')).toBe(rhymeGroup('iang'));
    expect(rhymeGroup('ang')).toBe(rhymeGroup('uang'));
    expect(rhymeGroup('an')).toBe(rhymeGroup('ian'));
    expect(rhymeGroup('an')).toBe(rhymeGroup('van'));
    expect(rhymeGroup('eng')).toBe(rhymeGroup('ing'));
    expect(rhymeGroup('eng')).toBe(rhymeGroup('ong'));
    expect(rhymeGroup('i')).toBe(rhymeGroup('v'));
    expect(rhymeGroup('ou')).toBe(rhymeGroup('iu'));
    expect(rhymeGroup('ei')).toBe(rhymeGroup('ui'));
    expect(rhymeGroup('ang')).not.toBe(rhymeGroup('an'));
    expect(rhymeGroup('en')).not.toBe(rhymeGroup('eng'));
  });

  it('knows nothing it was not given', () => {
    expect(rhymeGroup('')).toBeNull();
    expect(rhymeGroup('xyz')).toBeNull();
  });
});

const finals = (pairs: Record<string, string>) => new Map(Object.entries(pairs));
const failed = (c: ReturnType<typeof checkRhyme>) => c.checks.filter((x) => !x.ok).map((x) => x.check);

describe('checkRhyme', () => {
  it('passes a chorus where most lines end in one group', () => {
    const lyrics = '[verse]\n路灯一盏\n[chorus]\n我们回家乡\n风吹过的窗\n月光照着床\n你在远方';
    const c = checkRhyme(lyrics, finals({ '路灯一盏': 'an', '我们回家乡': 'iang', '风吹过的窗': 'uang', '月光照着床': 'uang', '你在远方': 'ang' }));
    expect(failed(c)).toEqual([]);
    expect(c.lines.find((l) => l.text === '我们回家乡')).toEqual({ text: '我们回家乡', final: 'iang', group: rhymeGroup('ang') });
  });

  it('names a chorus whose lines end in no common group', () => {
    const lyrics = '[chorus]\n回家\n下雨天\n灯火\n你的手';
    const c = checkRhyme(lyrics, finals({ '回家': 'ia', '下雨天': 'ian', '灯火': 'uo', '你的手': 'ou' }));
    expect(failed(c)).toEqual(['chorus rhyme']);
  });

  it('does not judge a song with no chorus, or a chorus of one line', () => {
    expect(failed(checkRhyme('[verse]\n回家\n下雨天\n灯火', finals({ '回家': 'ia', '下雨天': 'ian', '灯火': 'uo' })))).toEqual([]);
    expect(failed(checkRhyme('[chorus]\n回家', finals({ '回家': 'ia' })))).toEqual([]);
  });

  it('leaves a line with no known final out, and counts it', () => {
    const lyrics = '[chorus]\n我们回家乡\n风吹过的窗\nOK';
    const c = checkRhyme(lyrics, finals({ '我们回家乡': 'iang', '风吹过的窗': 'uang' }));
    expect(c.unread).toBe(1);
    expect(failed(c)).toEqual([]);
  });
});
