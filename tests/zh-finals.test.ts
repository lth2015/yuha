/**
 * The final of each Chinese line's last character, for the end-rhyme rule.
 * Read with pinyin-pro over the whole line, so a character with more than one
 * reading is read in its context: 快乐 ends in le, 音乐 in yue; 银行 in hang,
 * 前行 in xing. A line that does not end in a Han character has no final.
 */
import { describe, expect, it } from 'vitest';
import { chineseLineFinals } from '@yuha/providers';

describe('chineseLineFinals', () => {
  it('reads the last character’s final, tone and initial dropped, ü as v', async () => {
    expect(await chineseLineFinals(['我们回家乡', '风吹过的窗', '下雨天', '走过一段路', '听见雨'])).toEqual(['iang', 'uang', 'ian', 'u', 'v']);
  });

  it('reads a many-reading character by its context', async () => {
    expect(await chineseLineFinals(['祝你生日快乐', '耳边的音乐', '门口的银行', '我们一起前行'])).toEqual(['e', 've', 'ang', 'ing']);
  });

  it('ignores trailing punctuation, and has nothing for a line that ends in no Han character', async () => {
    expect(await chineseLineFinals(['我们回家乡，', '一起唱 OK'])).toEqual(['iang', null]);
  });
});
