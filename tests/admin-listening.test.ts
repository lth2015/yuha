/**
 * `tracks.play_count` is kept because "operations needs to know what gets
 * listened to" (CLAUDE.md). Until this, nothing read it. The operations board
 * now does — staff only, and still never on any track view a customer gets.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { query } from '@yuha/db';
import { createHarness, resetData, teardown, type Harness, type TestUser } from './helpers/harness';

let h: Harness;
beforeAll(async () => { h = await createHarness({ ADMIN_MFA_REQUIRED: 'false' }); });
beforeEach(resetData);
afterAll(async () => { await h?.close(); await teardown(); });

const log = () => undefined;

async function deliverSong(user: TestUser, key: string, visibility: 'private' | 'public'): Promise<string> {
  const res = await h.app.inject({
    method: 'POST',
    url: '/v1/generations',
    headers: { ...user.authHeader, 'idempotency-key': key },
    payload: { mode: 'simple', prompt: `a quiet walk ${key}`, styles: ['chill'], instrumental: true, energy: 0.4, durationSeconds: 30, visibility } as never,
  });
  expect(res.statusCode).toBe(202);
  const { jobId } = res.json();
  const { runJobStep } = await import('@yuha/worker/pipeline');
  for (let i = 0; i < 6; i += 1) {
    const job = await query<{ state: string; track_id: string | null }>(`SELECT state, track_id FROM generation_jobs WHERE id = ?`, [jobId]);
    if (job[0]!.state === 'DELIVERED') return job[0]!.track_id!;
    await runJobStep({ ctx: h.ctx, owner: `test-${i}`, log }, jobId);
  }
  throw new Error('song did not reach DELIVERED');
}

const play = (id: string) => h.app.inject({ method: 'POST', url: `/v1/explore/${id}/plays` });

describe('what gets listened to', () => {
  it('ranks published songs by plays, and counts the last seven days', async () => {
    const owner = await h.createUser({ credits: 5 });
    const a = await deliverSong(owner, 'listen-a', 'public');
    const b = await deliverSong(owner, 'listen-b', 'public');
    const hidden = await deliverSong(owner, 'listen-c', 'private');
    for (let i = 0; i < 3; i += 1) await play(b);
    await play(a);
    await play(hidden);
    await play('not-a-track');
    // The harness runs in demo mode, where every event is internal. Treat the
    // plays so far as production's, then add one internal play that must not count.
    await query(`UPDATE analytics_events SET is_internal = 0 WHERE name = 'song_played'`);
    await play(a);

    const admin = await h.createUser({ role: 'admin' });
    const res = await h.app.inject({ method: 'GET', url: '/v1/admin/overview', headers: admin.authHeader });
    expect(res.statusCode, res.body).toBe(200);
    const listening = res.json().operations.listening;
    expect(listening.top.map((t: { trackId: string; plays: number }) => [t.trackId, t.plays])).toEqual([[b, 3], [a, 2]]);
    expect(typeof listening.top[0].title).toBe('string');
    // A private song and an id that names nothing do not count as listening.
    expect(listening.plays7d).toBe(4);
  });

  it('is not on the track a customer receives', async () => {
    const owner = await h.createUser({ credits: 5 });
    const id = await deliverSong(owner, 'listen-view', 'public');
    await play(id);
    const res = await h.app.inject({ method: 'GET', url: `/v1/tracks/${id}`, headers: owner.authHeader });
    expect(res.statusCode).toBe(200);
    expect(JSON.stringify(res.json())).not.toMatch(/play_?count|"plays"/i);
  });
});
