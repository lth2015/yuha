/**
 * What the recording band draws while a song is being made
 * (apps/web/src/lib/score-text.ts).
 *
 * The band was fed `job.prompt`, plus the composer's lyrics only while the
 * composer still held the same prompt. A song written as lyrics with no
 * description — or any song watched after a reload, or resumed from 「生成中」
 * — reached the band as an empty string, and an empty score is the resting
 * state: nine still ticks, no notes, nothing moving, on the one screen whose
 * job is to show a song being recorded. The product owner reported exactly
 * that on a three-minute sung song.
 */
import { describe, expect, it } from 'vitest';
import { scoreTextForJob } from '../apps/web/src/lib/score-text.js';
import { scoreFromText } from '../apps/web/src/lib/score.js';

const base = { prompt: '', lyrics: null, title: null, styles: [], instrumental: false };

describe('scoreTextForJob', () => {
  it('draws a lyrics-only song from the lyrics the engine is singing', () => {
    const text = scoreTextForJob({ ...base, title: '花落听春雨', lyrics: '花落无声\n听雨到天明' });
    expect(text).toContain('花落无声');
    expect(scoreFromText(text).notes.length).toBeGreaterThan(0);
  });

  it('uses the composer lyrics before the engine has them, and never on an instrumental', () => {
    expect(scoreTextForJob({ ...base }, '春雨细细')).toContain('春雨细细');
    expect(scoreTextForJob({ ...base, instrumental: true, prompt: '夜雨' }, '春雨细细')).not.toContain('春雨细细');
  });

  it('falls back to the title and styles when nothing else was written', () => {
    const text = scoreTextForJob({ ...base, title: '花落听春雨', styles: ['中国风'] });
    expect(text).toContain('花落听春雨');
    expect(scoreFromText(text).notes.length).toBeGreaterThan(0);
  });

  it('keeps the description first when there is one', () => {
    expect(scoreTextForJob({ ...base, prompt: '下雨的夜晚', lyrics: '花落无声' }).startsWith('下雨的夜晚')).toBe(true);
  });
});
