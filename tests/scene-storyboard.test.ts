/**
 * The AI scene MV's storyboard, written from the song (docs/AI_VIDEO_STORYBOARD.md).
 * The first production MV had the same street and an unrelated cat that every
 * song in its look would get: nothing from the lyrics, no shared subject, no
 * camera move. These pin the opposite.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { claimOutboxBatch, execute, queryOne, withTx } from '@yuha/db';
import { STORYBOARD_SYSTEM, parseStoryboard, scenePrompt, type StoryboardRequest, type StoryboardResult, type TextProvider } from '@yuha/providers';
import { runJobStep } from '@yuha/worker/pipeline';
import { createHarness, resetData, teardown, type Harness, type TestUser } from './helpers/harness.js';
import { excerptLines, shotText, writeStoryboard } from '../apps/api/src/services/scene-storyboard.js';

const PLAN = {
  subject: 'a paper boat',
  setting: 'a rain gutter beside a quiet lane',
  palette: 'slate blue, amber, wet grey',
  mood: 'small, brave',
  shots: [
    { scene: 'a rain gutter beside a quiet lane, close on the water', action: 'the boat bobs along the running water', camera: 'low tracking shot alongside' },
    { scene: 'a wide puddle under a streetlamp at dusk, seen from above', action: 'the boat drifts out into the reflected light', camera: 'slow crane up' },
  ],
};
const usage = { costMinor: 0, costIsEstimate: true };
const reply = (plan: unknown) => JSON.stringify(plan);

function scripted(answer: (req: StoryboardRequest) => StoryboardResult) {
  const asked: StoryboardRequest[] = [];
  const text = {
    providerId: 't',
    model: 't',
    extractIntent: async () => { throw new Error('unused'); },
    writeStoryboard: async (req: StoryboardRequest) => { asked.push(req); return answer(req); },
  } as unknown as TextProvider;
  return { text, asked };
}

const TRACK = {
  title: '纸船',
  styles: ['acoustic'],
  lyrics: '[Verse]\n雨落在小巷\n纸船慢慢走\n[Chorus]\n我就在你身边',
  vocal_mode: 'vocal',
  mood: 'warm',
  scene: 'rainy',
  lyric_timings: {
    source: 'aligned',
    lines: [
      { text: '雨落在小巷', start: 2, end: 5, confidence: 0.95 },
      { text: '纸船慢慢走', start: 9, end: 12, confidence: 0.95 },
      { text: '我就在你身边', start: 20, end: 24, confidence: 0.95 },
    ],
  },
} as never;

describe('the storyboard plan a model writes', () => {
  it('is taken only in the shape asked for, with as many shots as asked', () => {
    expect(parseStoryboard(reply(PLAN), 2)).toEqual(PLAN);
    expect(parseStoryboard('```json\n' + reply(PLAN) + '\n```', 1)!.shots).toHaveLength(1);
    expect(parseStoryboard(reply(PLAN), 3)).toBeNull();
    expect(parseStoryboard(reply({ ...PLAN, subject: ' ' }), 2)).toBeNull();
    expect(parseStoryboard(reply({ ...PLAN, shots: [{ action: 'x' }, { action: 'y' }] }), 2)).toBeNull();
    expect(parseStoryboard('not json', 1)).toBeNull();
    // A plan written before shots had their own scene still reads, on the shared setting.
    const old = { ...PLAN, shots: PLAN.shots.map(({ action, camera }) => ({ action, camera })) };
    expect(parseStoryboard(reply(old), 2)!.shots[0]).toEqual({ action: PLAN.shots[0]!.action, camera: PLAN.shots[0]!.camera });
    expect(shotText(parseStoryboard(reply(old), 2)!, 1)).toContain('A paper boat, a rain gutter beside a quiet lane.');
  });
});

describe('what the planner is asked for', () => {
  it('asks for a scene per shot that changes place, scale or light, keeping one subject', () => {
    const system = STORYBOARD_SYSTEM.join('\n');
    expect(system).toContain('"scene"');
    expect(system).toMatch(/at least two of/i);
    expect(system).toMatch(/wide/i);
    expect(system).toMatch(/close/i);
  });
});

describe('a shot', () => {
  it('reads as the shared subject in its own scene, what moves, the camera, then light and mood, within 300 characters', () => {
    const t = shotText(PLAN, 1);
    expect(t).toBe('A paper boat, a wide puddle under a streetlamp at dusk, seen from above. The boat drifts out into the reflected light. Camera: slow crane up. Slate blue, amber, wet grey; small, brave.');
    const long = { ...PLAN, subject: 'a paper boat '.repeat(12), shots: [{ action: 'it bobs '.repeat(20), camera: 'slow push in' }] };
    expect([...shotText(long, 0)].length).toBeLessThanOrEqual(300);
  });

  it('never cuts the camera move mid-phrase: a long plan loses words from what moves, then light and mood, not the camera', () => {
    // The shape of a real production plan (2026-11-29) that was cut to "Camera: Slow push toward the table from."
    const long = {
      subject: 'Two adults seen from behind, seated close together at a small table',
      setting: 'A quiet room beside a rain-streaked window, with a teacup and coat by the chair',
      palette: 'Soft grey, warm amber, pale blue', mood: 'Tender, quiet',
      shots: [{ action: 'Rain trails down the window as one adult slides a steaming teacup closer; their shoulders draw together', camera: 'Slow push toward the table from the side' }],
    };
    const t = shotText(long, 0);
    expect([...t].length).toBeLessThanOrEqual(300);
    expect(t).toContain('Camera: Slow push toward the table from the side.');
    expect(t).toContain('Two adults seen from behind');
  });

  it('lower-cases a model’s sentence-case setting after the comma, but not an acronym', () => {
    const own = (scene: string) => ({ ...PLAN, shots: [{ ...PLAN.shots[0]!, scene }] });
    expect(shotText(own('A quiet room'), 0)).toMatch(/^A paper boat, a quiet room\. /);
    expect(shotText(own('NYC rooftops at dusk'), 0)).toMatch(/^A paper boat, NYC rooftops at dusk\. /);
    // And the shared setting, for a plan whose shots carry none.
    expect(shotText({ ...PLAN, setting: 'A quiet room', shots: [{ action: 'x', camera: 'y' }] }, 0)).toMatch(/^A paper boat, a quiet room\. /);
  });

  it('leads with the owner’s own description when there is no planner', () => {
    expect(shotText(PLAN, 0, 'a lighthouse on a cliff')).toMatch(/^a lighthouse on a cliff\. The boat bobs/);
  });

  it('goes to the video model with the look first and the constraints last, whatever the owner wrote', () => {
    const p = scenePrompt('soft_watercolor', 'A cat on a wall.');
    expect(p.startsWith('Hand-painted 2D watercolour animation')).toBe(true);
    expect(p.indexOf('A cat on a wall')).toBeGreaterThan(0);
    expect(p.endsWith('no recognisable faces.')).toBe(true);
    expect(p.indexOf('Pastel watercolour washes')).toBeGreaterThan(p.indexOf('A cat on a wall'));
    // A look the code does not know still gets the constraints.
    expect(scenePrompt('unknown', 'A cat.')).toMatch(/^A cat\. Vertical 9:16/);
  });
});

describe('the lines a storyboard is drawn from', () => {
  it('are the trusted lines sung inside the excerpt', () => {
    expect(excerptLines((TRACK as { lyric_timings: never }).lyric_timings, 8, 23)).toEqual(['纸船慢慢走', '我就在你身边']);
    expect(excerptLines(null, 0, 30)).toEqual([]);
  });
});

describe('writing a storyboard', () => {
  const p = { look: 'soft_watercolor' as const, description: null, start: 8, seconds: 15, shots: 2, shotSeconds: 8 };

  it('asks the model with the song’s title, the excerpt’s lines and the look, and builds every shot on one subject', async () => {
    const { text, asked } = scripted(() => ({ status: 'ok', plan: PLAN, requestId: null, usage }));
    const board = await writeStoryboard(text, TRACK, p);
    expect(board.source).toBe('model');
    expect(asked[0]).toMatchObject({ title: '纸船', excerpt: ['纸船慢慢走', '我就在你身边'], shots: 2, shotSeconds: 8 });
    expect(asked[0]!.look).toMatch(/watercolour/);
    expect(board.shots).toHaveLength(2);
    // One subject, two places: the first production MV held one window and one cup for
    // both shots and read as the same picture twice (product owner, 2026-12-01).
    expect(board.shots[0]).toContain('A paper boat, a rain gutter beside a quiet lane, close on the water');
    expect(board.shots[1]).toContain('A paper boat, a wide puddle under a streetlamp at dusk, seen from above');
    expect(board.shots[0]).toContain('Camera: low tracking shot alongside');
    expect(board.shots[1]).toContain('Camera: slow crane up');
  });

  it('sends no lyrics for an instrumental', async () => {
    const { text, asked } = scripted(() => ({ status: 'ok', plan: PLAN, requestId: null, usage }));
    await writeStoryboard(text, { ...(TRACK as object), vocal_mode: 'instrumental' } as never, p);
    expect(asked[0]).toMatchObject({ excerpt: [], lyrics: null });
  });

  it('falls back to the look’s own plan — still one subject, still a camera move — when the model fails, refuses, throws, is absent or writes something blocked', async () => {
    const cases: Array<TextProvider | null> = [
      scripted(() => ({ status: 'failed', reason: 'x', requestId: null, usage })).text,
      scripted(() => ({ status: 'refused', reason: 'x', requestId: null, usage })).text,
      scripted(() => { throw new Error('boom'); }).text,
      scripted(() => ({ status: 'ok', plan: { ...PLAN, subject: 'a singer in the style of Beyonce' }, requestId: null, usage })).text,
      null,
    ];
    for (const text of cases) {
      const board = await writeStoryboard(text, TRACK, p);
      expect(board.source).toBe('template');
      expect(board.shots).toHaveLength(2);
      for (const s of board.shots) {
        expect(s).toContain('A small orange cat');
        expect(s).toMatch(/Camera: /);
      }
      // The look's own plan moves on too: a street, then a windowsill.
      expect(board.shots[0]).toContain('cobbled street');
      expect(board.shots[1]).toContain('windowsill');
    }
  });
});

describe('a new draft', () => {
  let h: Harness;
  beforeAll(async () => {
    h = await createHarness({ FEATURE_SCENE_MV_ENABLED: 'true', VIDEO_ADAPTER: 'demo' });
  });
  beforeEach(async () => {
    await resetData();
  });
  afterAll(async () => {
    await h?.close();
    await teardown();
  });

  async function song(user: TestUser): Promise<string> {
    const res = await h.app.inject({
      method: 'POST',
      url: '/v1/generations',
      headers: { ...user.authHeader, 'idempotency-key': `sb-${randomUUID()}` },
      payload: { mode: 'custom', prompt: 'a quiet walk', styles: ['chill'], instrumental: false, durationSeconds: 60, lyrics: '[Verse]\nlo-fi hearts\nslow down' } as never,
    });
    const jobId = res.json().jobId as string;
    const rows = await withTx((tx) => claimOutboxBatch(50, tx));
    for (const row of rows) await h.ctx.queue.send({ body: { ...row.payload, outboxId: row.id, eventType: row.event_type } });
    for (let i = 0; i < 6; i += 1) {
      await runJobStep({ ctx: h.ctx, owner: `s-${i}`, log: () => undefined }, jobId);
      const t = await queryOne<{ id: string }>(`SELECT id FROM tracks WHERE job_id = ?`, [jobId]);
      if (t) return t.id;
    }
    throw new Error('not delivered');
  }

  it('is drafted from the song by the text model, and the owner sees those prompts to edit', async () => {
    const user = await h.createUser({ credits: 10 });
    const track = await song(user);
    await execute(`UPDATE tracks SET title = ? WHERE id = ?`, ['纸船', track]);
    const { text, asked } = scripted(() => ({ status: 'ok', plan: PLAN, requestId: null, usage }));
    const original = h.ctx.text;
    h.ctx.text = text;
    try {
      const res = await h.app.inject({
        method: 'POST',
        url: `/v1/tracks/${track}/scene-mvs`,
        headers: user.authHeader,
        payload: { start: 10, seconds: 15, style: 'soft_watercolor' } as never,
      });
      expect(res.statusCode).toBe(201);
      expect(asked[0]!.title).toBe('纸船');
      const shots = (res.json() as { shots: { prompt: string }[] }).shots;
      expect(shots).toHaveLength(2);
      for (const s of shots) expect(s.prompt).toContain('A paper boat');
    } finally {
      h.ctx.text = original;
    }
  }, 60_000);
});
