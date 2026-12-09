/**
 * The quality card counts how often model-written lyrics follow the rules the
 * model was given (LYRIC_CRAFT), not only the worker's log line.
 *
 * A log line is read by whoever goes looking; the quality card is the page
 * an operator opens. Counted over delivered, sung songs whose words the model
 * wrote — the creator's own lyrics are theirs, and an instrumental has none.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { claimOutboxBatch, execute, getJob, qualityReport, withTx } from '@yuha/db';
import { runJobStep } from '@yuha/worker/pipeline';
import { createHarness, resetData, teardown, type Harness, type TestUser } from './helpers/harness.js';

let h: Harness;
beforeAll(async () => { h = await createHarness({ ADMIN_MFA_REQUIRED: 'false' }); });
beforeEach(resetData);
afterAll(async () => { await h?.close(); await teardown(); });

async function song(user: TestUser, body: Record<string, unknown>): Promise<{ jobId: string; trackId: string }> {
  const res = await h.app.inject({
    method: 'POST',
    url: '/v1/generations',
    headers: { ...user.authHeader, 'idempotency-key': `lc-${randomUUID()}` },
    payload: { mode: 'simple', prompt: '雨の日の駅', durationSeconds: 30, ...body } as never,
  });
  expect(res.statusCode, res.body).toBe(202);
  const jobId = res.json().jobId as string;
  const rows = await withTx((tx) => claimOutboxBatch(50, tx));
  for (const row of rows) await h.ctx.queue.send({ body: { ...row.payload, outboxId: row.id, eventType: row.event_type } });
  for (let i = 0; i < 8; i += 1) {
    await runJobStep({ ctx: h.ctx, owner: `lc-${i}`, log: () => undefined }, jobId);
    const job = await getJob(jobId);
    if (job?.state === 'DELIVERED') return { jobId, trackId: job.track_id! };
  }
  throw new Error('not delivered');
}

const words = (trackId: string, lyrics: string) => execute(`UPDATE tracks SET lyrics = ? WHERE id = ?`, [lyrics, trackId]);

const CLEAN = '[verse]\nあめのえきで\nきみをまってた\nかさをひらいて\nはしるでんしゃ\nまどにうつる\nふたりのかげ';
const DIGITS = '[verse]\n2時のえきで\nきみをまってた\nかさをひらいて\nはしるでんしゃ\nまどにうつる\nふたりのかげ';

describe('model-written lyrics on the quality card', () => {
  it('counts only model-written sung songs, and names the rules broken', async () => {
    const u = await h.createUser({ credits: 12 });
    const clean = await song(u, { instrumental: false });
    await words(clean.trackId, CLEAN);
    const digits = await song(u, { instrumental: false });
    await words(digits.trackId, DIGITS);
    // The creator's own words, digits and all, are not the model's to be judged on.
    await song(u, { mode: 'custom', instrumental: false, lyrics: DIGITS });
    await song(u, { instrumental: true });

    const r = await qualityReport({ hours: 24 });
    expect(r.lyricCraft).toMatchObject({ numerator: 1, denominator: 2, misses: [digits.jobId] });
    expect(r.lyricCraftBroken).toEqual([{ rule: 'no digits', n: 1 }]);
  });
});

/*
 * Japanese morae are read once, by the worker, and kept on the job
 * (generation_jobs.lyric_check); the report counts the kept result rather
 * than reading Japanese again on every visit. A job the reader could not
 * check is counted as unchecked, never as passing.
 */
describe('Japanese morae on the quality card', () => {
  const keep = (jobId: string, record: unknown) =>
    execute(`UPDATE generation_jobs SET lyric_check = ? WHERE id = ?`, [JSON.stringify(record), jobId]);

  it('fails a song whose kept check broke a mora rule, and counts unchecked ones apart', async () => {
    const u = await h.createUser({ credits: 12 });
    const tight = await song(u, { instrumental: false });
    await words(tight.trackId, CLEAN);
    await keep(tight.jobId, { version: 1, source: 'intent', lang: 'ja', failed: ['morae per line'], morae: { reader: 'x', lines: [], unread: 0 } });
    const unread = await song(u, { instrumental: false });
    await words(unread.trackId, CLEAN);
    await keep(unread.jobId, { version: 1, source: 'intent', lang: 'ja', failed: [], unchecked: 'japanese reader failed: x' });

    const r = await qualityReport({ hours: 24 });
    // The unchecked song is in neither side of the rate: its morae are unknown.
    expect(r.lyricCraft).toMatchObject({ numerator: 0, denominator: 1, misses: [tight.jobId] });
    expect(r.lyricCraftBroken).toEqual([{ rule: 'morae per line', n: 1 }]);
    expect(r.lyricCraftUnchecked).toBe(1);
  });
});

describe('Chinese end rhyme on the quality card', () => {
  it('fails a song whose kept check found a chorus that does not rhyme', async () => {
    const u = await h.createUser({ credits: 12 });
    const flat = await song(u, { instrumental: false, prompt: '夜班回家' });
    await words(flat.trackId, '[verse]\n路灯一盏盏\n照着回家路\n[chorus]\n回家\n下雨天\n灯火\n你的手');
    await execute(`UPDATE generation_jobs SET lyric_check = ? WHERE id = ?`, [
      JSON.stringify({ version: 1, source: 'intent', lang: 'zh', failed: ['chorus rhyme'], rhyme: { reader: 'x', lines: [], unread: 0 } }),
      flat.jobId,
    ]);
    const r = await qualityReport({ hours: 24 });
    expect(r.lyricCraftBroken.find((b) => b.rule === 'chorus rhyme')).toEqual({ rule: 'chorus rhyme', n: 1 });
    expect(r.lyricCraft.misses).toContain(flat.jobId);
  });
});
