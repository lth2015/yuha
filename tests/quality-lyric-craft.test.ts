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
