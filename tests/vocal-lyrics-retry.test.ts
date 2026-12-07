/**
 * A song asked for with vocals gets words, when it can.
 *
 * The lyrics come back inside the intent. When the model wrote none, or what
 * it wrote failed screening, the engine was handed `lyrics: null` and sang a
 * wordless line — a 「有人声」 song with nothing to read, which the product
 * owner found on 「花落听春雨」 (2026-12-03). What is pinned: the pipeline
 * asks the lyric writer once more, on its own; screened words go on the
 * song; when that fails too the song is still made, hummed, as before; and
 * nothing extra is asked for when the intent already had words, the creator
 * wrote their own, or the song is instrumental.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { claimOutboxBatch, queryOne, withTx } from '@yuha/db';
import type { IntentResult, LyricsRequest, LyricsResult, TextProvider } from '@yuha/providers';
import { runJobStep } from '@yuha/worker/pipeline';
import { createHarness, resetData, teardown, type Harness, type TestUser } from './helpers/harness.js';

let h: Harness;
let text: TextProvider;
let extract: TextProvider['extractIntent'];
let asked: LyricsRequest[] = [];
let intentLyrics: 'keep' | 'drop' = 'drop';
let answer: (req: LyricsRequest) => LyricsResult;

const usage = { costMinor: 0, costIsEstimate: true };
const WRITTEN = '花落无声\n听雨到天明\n春风吹过旧窗棂';

beforeAll(async () => {
  h = await createHarness();
  text = h.ctx.text as TextProvider;
  extract = text.extractIntent.bind(text);
  text.extractIntent = async (req): Promise<IntentResult> => {
    const r = await extract(req);
    if (r.status !== 'ok' || req.instrumental) return r;
    return { ...r, intent: { ...r.intent, lyrics: intentLyrics === 'keep' ? '模型写的歌词\n第二行' : null } };
  };
  text.writeLyrics = async (req) => {
    asked.push(req);
    return answer(req);
  };
});
beforeEach(async () => {
  await resetData();
  asked = [];
  logged = [];
  intentLyrics = 'drop';
  answer = () => ({ status: 'ok', lyrics: WRITTEN, requestId: null, usage });
});
afterAll(async () => {
  await h?.close();
  await teardown();
});

type Logged = { level: string; msg: string; fields?: Record<string, unknown> };
let logged: Logged[] = [];
const craft = () => logged.filter((l) => l.msg === 'model-written lyrics break craft rules');

async function make(user: TestUser, body: Record<string, unknown> = {}) {
  const res = await h.app.inject({
    method: 'POST',
    url: '/v1/generations',
    headers: { ...user.authHeader, 'idempotency-key': `lr-${randomUUID()}` },
    payload: { mode: 'simple', prompt: '花落听春雨', instrumental: false, durationSeconds: 30, ...body } as never,
  });
  expect(res.statusCode).toBe(202);
  const jobId = res.json().jobId as string;
  const rows = await withTx((tx) => claimOutboxBatch(50, tx));
  for (const row of rows) await h.ctx.queue.send({ body: { ...row.payload, outboxId: row.id, eventType: row.event_type } });
  for (let i = 0; i < 6; i += 1) {
    await runJobStep({ ctx: h.ctx, owner: `lr-${i}`, log: (level, msg, fields) => void logged.push({ level, msg, fields }) }, jobId);
    const t = await queryOne<{ lyrics: string | null }>(`SELECT lyrics FROM tracks WHERE job_id = ?`, [jobId]);
    if (t) return t;
  }
  throw new Error('not delivered');
}

describe('a sung song whose intent came back without words', () => {
  it('asks the lyric writer once more and sings what it wrote', async () => {
    const user = await h.createUser({ credits: 3 });
    const track = await make(user);
    expect(asked).toHaveLength(1);
    expect(asked[0]!.prompt).toContain('花落听春雨');
    expect(track.lyrics).toBe(WRITTEN);
  });

  it('is still made, hummed, when the second attempt fails or is not screened clean', async () => {
    const user = await h.createUser({ credits: 3 });
    answer = () => ({ status: 'failed', reason: 'timeout', requestId: null, usage });
    expect((await make(user)).lyrics ?? null).toBeNull();
    answer = () => ({ status: 'ok', lyrics: 'call 090-1234-5678 now', requestId: null, usage });
    expect((await make(user)).lyrics ?? null).toBeNull();
    expect(asked).toHaveLength(2);
  });
});

describe('asks nothing extra', () => {
  it('when the intent already had words', async () => {
    intentLyrics = 'keep';
    const user = await h.createUser({ credits: 3 });
    await make(user);
    expect(asked).toHaveLength(0);
  });

  it('when the creator wrote their own, or the song is instrumental', async () => {
    const user = await h.createUser({ credits: 3 });
    await make(user, { mode: 'custom', lyrics: '我自己写的歌词\n第二行' });
    await make(user, { instrumental: true });
    expect(asked).toHaveLength(0);
  });
});

/*
 * What the models write for real people is measured against the rules they
 * are given (LYRIC_CRAFT), so the rate of digits, missing choruses and
 * wrong-sized lyrics is a number in the logs rather than a guess from twelve
 * fixed briefs. Measured only: nothing is changed or refused on its account.
 */
describe('model-written lyrics are checked against the craft rules', () => {
  it('logs the rules broken by what the intent wrote, and still sings it', async () => {
    intentLyrics = 'keep';
    const user = await h.createUser({ credits: 3 });
    const track = await make(user);
    expect(track.lyrics).toBe('模型写的歌词\n第二行');
    expect(craft()).toHaveLength(1);
    expect(craft()[0]!.fields).toMatchObject({ source: 'intent', lines: 2 });
    expect(craft()[0]!.fields!['failed']).toContain('sections');
  });

  it('marks lyrics from the second attempt as the retry', async () => {
    const user = await h.createUser({ credits: 3 });
    await make(user);
    expect(craft().map((l) => l.fields!['source'])).toEqual(['retry']);
  });

  it('does not judge what the creator wrote', async () => {
    const user = await h.createUser({ credits: 3 });
    await make(user, { mode: 'custom', lyrics: '我自己写的歌词\n第2行' });
    expect(craft()).toEqual([]);
  });
});
