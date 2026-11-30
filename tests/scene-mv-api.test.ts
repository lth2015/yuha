/**
 * The scene MV API (docs/AI_SCENE_MV_TICKETS.md, T7), as the page Codex is
 * building reads it (docs/agents/CODEX_SCENE_MV_UI.md).
 *
 * Pinned: the owner's alone; off for everyone but staff until the switch is
 * on, and for everyone when no video service is configured; a storyboard to
 * confirm before anything starts; one in progress per person; the whole way
 * through to a download link on the demo service; cancel and delete.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { claimOutboxBatch, createSceneMvDraft, execute, getBalance, queryOne, sceneMvSpendMicros, withTx } from '@yuha/db';
import type { DemoVideoProvider } from '@yuha/providers';
import { runJobStep } from '@yuha/worker/pipeline';
import { sceneMvTick } from '@yuha/worker/scene-mv';
import { composeNextSceneMv } from '@yuha/worker/scene-mv-compose';
import { balanceOf, createHarness, resetData, teardown, type Harness, type TestUser } from './helpers/harness.js';

let on: Harness;
let off: Harness;
let none: Harness;
beforeAll(async () => {
  on = await createHarness({ FEATURE_SCENE_MV_ENABLED: 'true', VIDEO_ADAPTER: 'demo' });
  off = await createHarness({ VIDEO_ADAPTER: 'demo' });
  none = await createHarness({ FEATURE_SCENE_MV_ENABLED: 'true', VIDEO_ADAPTER: 'none' });
});
beforeEach(async () => {
  await resetData();
});
afterAll(async () => {
  await on?.close();
  await off?.close();
  await none?.close();
  await teardown();
});

async function song(h: Harness, user: TestUser): Promise<string> {
  const res = await h.app.inject({
    method: 'POST',
    url: '/v1/generations',
    headers: { ...user.authHeader, 'idempotency-key': `smva-${randomUUID()}` },
    payload: { mode: 'custom', prompt: 'a quiet walk', styles: ['chill'], instrumental: false, durationSeconds: 60, lyrics: '[Verse]\nlo-fi hearts\nslow down' } as never,
  });
  expect(res.statusCode).toBe(202);
  const jobId = res.json().jobId as string;
  const rows = await withTx((tx) => claimOutboxBatch(50, tx));
  for (const row of rows) await h.ctx.queue.send({ body: { ...row.payload, outboxId: row.id, eventType: row.event_type } });
  for (let i = 0; i < 6; i += 1) {
    await runJobStep({ ctx: h.ctx, owner: `a-${i}`, log: () => undefined }, jobId);
    const t = await queryOne<{ id: string }>(`SELECT id FROM tracks WHERE job_id = ?`, [jobId]);
    if (t) return t.id;
  }
  throw new Error('not delivered');
}

const call = (h: Harness, who: TestUser, method: 'GET' | 'POST' | 'PATCH' | 'DELETE', url: string, payload?: unknown) =>
  h.app.inject({ method, url, headers: who.authHeader, ...(payload !== undefined ? { payload: payload as never } : {}) });
const draft = (h: Harness, who: TestUser, track: string, body: Record<string, unknown> = {}) =>
  call(h, who, 'POST', `/v1/tracks/${track}/scene-mvs`, { start: 10, seconds: 15, style: 'neon_rain', ...body });

/** Ticks the worker on the harness's own video service until the MV settles. */
async function make(h: Harness, id: string, who: TestUser) {
  for (let i = 0; i < 300; i += 1) {
    await sceneMvTick({ video: h.ctx.video!, storage: h.ctx.storage, owner: 'w', log: () => undefined });
    await composeNextSceneMv({ storage: h.ctx.storage, owner: 'w', log: () => undefined });
    const v = (await call(h, who, 'GET', `/v1/scene-mvs/${id}`)).json() as { status: string };
    if (['ready', 'failed', 'cancelled'].includes(v.status)) return v;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error('never settled');
}

describe('who can use it', () => {
  it('is offered to everyone when switched on, to staff only when not, and to nobody without a video service', async () => {
    const user = await on.createUser();
    const staff = await off.createUser({ role: 'support' });
    const plain = await off.createUser();
    const runtime = async (h: Harness, who: TestUser) => (await call(h, who, 'GET', '/v1/runtime')).json().features.sceneMv;
    expect(await runtime(on, user)).toBe(true);
    expect(await runtime(off, staff)).toBe(true);
    expect(await runtime(off, plain)).toBe(false);
    expect(await runtime(none, await none.createUser({ role: 'admin' }))).toBe(false);
    // And the routes agree with what the runtime says.
    const track = randomUUID();
    expect((await draft(off, plain, track)).statusCode).toBe(503);
    expect((await draft(none, await none.createUser({ role: 'admin' }), track)).statusCode).toBe(503);
  });

  it('is the owner’s alone', async () => {
    const user = await on.createUser({ credits: 10 });
    const other = await on.createUser({ credits: 10 });
    const track = await song(on, user);
    expect((await draft(on, other, track)).statusCode).toBe(404);
    const id = (await draft(on, user, track)).json().id as string;
    for (const [m, u] of [['GET', ''], ['POST', '/start'], ['POST', '/cancel'], ['GET', '/download'], ['DELETE', '']] as const) {
      expect((await call(on, other, m, `/v1/scene-mvs/${id}${u}`)).statusCode).toBe(404);
    }
    expect((await call(on, other, 'GET', `/v1/tracks/${track}/scene-mvs`)).statusCode).toBe(404);
  }, 60_000);
});

describe('making one', () => {
  it('drafts a storyboard to confirm, takes edits only while it is a draft, and offers 8 or 15 seconds only', async () => {
    const user = await on.createUser({ credits: 10 });
    const track = await song(on, user);
    const res = await draft(on, user, track, { description: 'a lighthouse on a cliff' });
    expect(res.statusCode).toBe(201);
    const body = res.json() as { id: string; status: string; shots: { idx: number; prompt: string }[] };
    expect(body.status).toBe('draft');
    expect(body.shots).toHaveLength(2); // 15 seconds: two eight-second shots
    expect(body.shots.every((s) => s.prompt.includes('a lighthouse on a cliff'))).toBe(true);
    const edited = await call(on, user, 'PATCH', `/v1/scene-mvs/${body.id}`, { shots: ['one', 'two'] });
    expect(edited.statusCode).toBe(200);
    expect((edited.json() as { shots: { prompt: string }[] }).shots.map((s) => s.prompt)).toEqual(['one', 'two']);
    // Rewording is free; a third shot would be a third purchase, and is not on offer.
    expect((await call(on, user, 'PATCH', `/v1/scene-mvs/${body.id}`, { shots: ['one', 'two', 'three'] })).statusCode).toBe(400);
    expect((await draft(on, user, track, { style: 'disco' })).statusCode).toBe(400);
    expect((await draft(on, user, track, { seconds: 30 })).statusCode).toBe(400);
    expect((await draft(on, user, track, { start: 0, seconds: 16 })).statusCode).toBe(400);
    expect((await draft(on, user, track, { start: 50 })).statusCode).toBe(400); // 50 + 15 runs past the song's end
    const eight = await draft(on, user, track, { start: 3, seconds: 8 });
    expect([eight.statusCode, eight.json().shots.length, eight.json().seconds, eight.json().endCard]).toEqual([201, 1, 8, true]);
    // The closing card is the owner's to turn off (docs/VIDEO_BRAND_FRAME.md).
    expect((await draft(on, user, track, { start: 3, seconds: 8, endCard: false })).json().endCard).toBe(false);
    // The older shape is read when it spans one of the lengths.
    const legacy = await call(on, user, 'POST', `/v1/tracks/${track}/scene-mvs`, { clipStart: 20, clipEnd: 28, style: 'neon_rain' });
    expect([legacy.statusCode, legacy.json().shots.length]).toEqual([201, 1]);
    expect((await call(on, user, 'POST', `/v1/tracks/${track}/scene-mvs`, { clipStart: 0, clipEnd: 40, style: 'neon_rain' })).statusCode).toBe(400);
    expect((await call(on, user, 'POST', `/v1/scene-mvs/${body.id}/start`)).statusCode).toBe(202);
    expect((await call(on, user, 'PATCH', `/v1/scene-mvs/${body.id}`, { shots: ['late', 'later'] })).statusCode).toBe(409);
  }, 60_000);

  it('goes the whole way to a download, which lasts a week', async () => {
    const user = await on.createUser({ credits: 10 });
    const track = await song(on, user);
    const id = (await draft(on, user, track)).json().id as string;
    expect((await call(on, user, 'POST', `/v1/scene-mvs/${id}/start`)).statusCode).toBe(202);
    const v = (await make(on, id, user)) as { status: string; drawn: number; total: number; expiresAt: string };
    expect([v.status, v.drawn, v.total]).toEqual(['ready', 2, 2]);
    expect(new Date(v.expiresAt).getTime() - Date.now()).toBeGreaterThan(6.9 * 86_400_000);
    const dl = await call(on, user, 'GET', `/v1/scene-mvs/${id}/download`);
    expect(dl.statusCode).toBe(200);
    expect(dl.json().url).toMatch(/^https?:\/\//);
    // It is found again from the song, newest first.
    const list = (await call(on, user, 'GET', `/v1/tracks/${track}/scene-mvs`)).json() as { items: { id: string; status: string }[] };
    expect(list.items.map((i) => [i.id, i.status])).toEqual([[id, 'ready']]);
    // And never shows what was written for it to anyone but its owner — the view carries no description at all.
    expect(JSON.stringify(v)).not.toContain('description');
  }, 120_000);

  it('lets one be in progress at a time, and says which', async () => {
    const user = await on.createUser({ credits: 10 });
    const track = await song(on, user);
    const a = (await draft(on, user, track)).json().id as string;
    const b = (await draft(on, user, track)).json().id as string;
    await call(on, user, 'POST', `/v1/scene-mvs/${a}/start`);
    const busy = await call(on, user, 'POST', `/v1/scene-mvs/${b}/start`);
    expect(busy.statusCode).toBe(409);
    expect(busy.json().error).toMatchObject({ code: 'CONFLICT', details: { reason: 'busy', activeId: a } });
  }, 60_000);

  it('cancels one in progress but not one finished, and deletes one with its file', async () => {
    const user = await on.createUser({ credits: 10 });
    const track = await song(on, user);
    const a = (await draft(on, user, track)).json().id as string;
    await call(on, user, 'POST', `/v1/scene-mvs/${a}/start`);
    // Its first shot is already waiting at the video service when the owner cancels.
    expect(await sceneMvTick({ video: on.ctx.video!, storage: on.ctx.storage, owner: 'w', log: () => undefined })).toBe('submitted');
    const clip = (await queryOne<{ p: string }>(`SELECT provider_clip_id AS p FROM scene_mv_shots s JOIN scene_mvs m ON m.id = s.scene_mv_id WHERE m.id = ? AND s.idx = 0`, [a]))!.p;
    expect((await call(on, user, 'POST', `/v1/scene-mvs/${a}/cancel`)).statusCode).toBe(200);
    // …and is taken out of the service's queue, not drawn for nobody.
    expect((on.ctx.video as DemoVideoProvider).discarded).toContain(clip);
    expect((await call(on, user, 'GET', `/v1/scene-mvs/${a}`)).json().status).toBe('cancelled');

    const b = (await draft(on, user, track)).json().id as string;
    await call(on, user, 'POST', `/v1/scene-mvs/${b}/start`);
    await make(on, b, user);
    expect((await call(on, user, 'POST', `/v1/scene-mvs/${b}/cancel`)).statusCode).toBe(409);
    const key = (await queryOne<{ output_key: string }>(`SELECT output_key FROM scene_mvs WHERE id = ?`, [b]))!.output_key;
    expect((await call(on, user, 'DELETE', `/v1/scene-mvs/${b}`)).statusCode).toBe(204);
    expect((await call(on, user, 'GET', `/v1/scene-mvs/${b}`)).statusCode).toBe(404);
    await expect(on.ctx.storage.get('delivery', key)).rejects.toThrow();
  }, 120_000);
});

describe('paying for one (docs/AI_VIDEO_LITE_PLAN.md §1)', () => {
  const tickUntil = async (h: Harness, id: string, who: TestUser) => make(h, id, who) as Promise<{ status: string; credit: string; priceUnits: number }>;

  it('holds one song credit when it starts, and spends it once it is ready', async () => {
    const user = await on.createUser({ credits: 3 });
    const track = await song(on, user);
    const before = await balanceOf(user.id);
    const d = (await draft(on, user, track)).json() as { id: string; priceUnits: number; credit: string };
    expect([d.priceUnits, d.credit]).toEqual([1, 'none']);
    const started = await call(on, user, 'POST', `/v1/scene-mvs/${d.id}/start`);
    expect([started.statusCode, started.json().credit]).toEqual([202, 'held']);
    expect((await balanceOf(user.id)).reserved).toBe(before.reserved + 1);
    // A second start of the same MV holds nothing more.
    expect((await call(on, user, 'POST', `/v1/scene-mvs/${d.id}/start`)).statusCode).toBe(409);
    expect((await balanceOf(user.id)).reserved).toBe(before.reserved + 1);
    const done = await tickUntil(on, d.id, user);
    expect([done.status, done.credit]).toEqual(['ready', 'spent']);
    const after = await balanceOf(user.id);
    expect([after.available, after.reserved, after.consumed]).toEqual([before.available - 1, before.reserved, before.consumed + 1]);
    // The credit history says what the credit paid for, under the song's name.
    const history = (await call(on, user, 'GET', '/v1/credits/history')).json() as { items: { jobId?: string; what?: string; trackId: string | null; credit?: string }[] };
    expect(history.items.find((i) => i.jobId === d.id)).toMatchObject({ what: 'scene_mv', trackId: track, credit: 'spent' });
  }, 120_000);

  it('gives back a credit that can be spent, even when its batch expired while the MV was in flight (Codex, PR #206)', async () => {
    const user = await on.createUser({ credits: 2 }); // one for the song, one for the MV
    const track = await song(on, user);
    const id = (await draft(on, user, track)).json().id as string;
    expect((await call(on, user, 'POST', `/v1/scene-mvs/${id}/start`)).statusCode).toBe(202);
    // The batch the reserved credit came from runs out before the MV settles.
    await execute(`UPDATE entitlement_batches SET expires_at = UTC_TIMESTAMP(3) - INTERVAL 1 MINUTE WHERE user_id = ?`, [user.id]);
    const cancelled = await call(on, user, 'POST', `/v1/scene-mvs/${id}/cancel`);
    // Not "returned" into a batch nobody can spend from: a fresh credit, as a failed song gets.
    expect([cancelled.statusCode, cancelled.json().credit]).toEqual([200, 'compensated']);
    expect((await getBalance(user.id)).available).toBe(1);
  }, 120_000);

  it('refuses to start a draft saved under an older plan, before holding anything (Codex, PR #206)', async () => {
    const user = await on.createUser({ credits: 3 });
    const track = await song(on, user);
    // A draft from before the 8/15-second plans: four shots over sixteen seconds.
    const id = await createSceneMvDraft({ ownerId: user.id, trackId: track, style: 'neon_rain', description: null, clipStart: 0, clipEnd: 16, timingsSha: null, shots: ['a', 'b', 'c', 'd'] });
    const before = await balanceOf(user.id);
    const refused = await call(on, user, 'POST', `/v1/scene-mvs/${id}/start`);
    expect([refused.statusCode, refused.json().error.details?.reason]).toEqual([409, 'plan_changed']);
    // Nothing held, nothing reserved at the video service, still a draft to plan again.
    expect(await balanceOf(user.id)).toEqual(before);
    expect(await sceneMvSpendMicros()).toBe(0);
    expect((await call(on, user, 'GET', `/v1/scene-mvs/${id}`)).json().status).toBe('draft');
  }, 120_000);

  it('lets a song of 8 to 15 seconds take the two-shot plan, capped to the song, and starts it (Codex, PR #206)', async () => {
    const user = await on.createUser({ credits: 3 });
    const track = await song(on, user);
    await execute(`UPDATE tracks SET duration_ms = 10000 WHERE id = ?`, [track]);
    const res = await draft(on, user, track, { start: 3, seconds: 15 });
    expect(res.statusCode).toBe(201);
    const mv = res.json() as { id: string; clipStart: number; clipEnd: number; shots: unknown[] };
    // Two eight-second shots, the output the song's own length from its start.
    expect([mv.shots.length, mv.clipStart, mv.clipEnd]).toEqual([2, 0, 10]);
    expect((await call(on, user, 'POST', `/v1/scene-mvs/${mv.id}/start`)).statusCode).toBe(202);
    // Shorter than one shot is still too short.
    await execute(`UPDATE tracks SET duration_ms = 7000 WHERE id = ?`, [track]);
    const short = await draft(on, user, track, { start: 0, seconds: 15 });
    expect([short.statusCode, short.json().error.details?.reason]).toEqual([400, 'too_short']);
  }, 120_000);

  it('starts nothing for someone with no credit left, and reserves no budget for it', async () => {
    const user = await on.createUser({ credits: 1 });
    const track = await song(on, user); // the song took the only credit
    const id = (await draft(on, user, track)).json().id as string;
    const refused = await call(on, user, 'POST', `/v1/scene-mvs/${id}/start`);
    expect([refused.statusCode, refused.json().error.code]).toEqual([402, 'INSUFFICIENT_CREDITS']);
    expect((await call(on, user, 'GET', `/v1/scene-mvs/${id}`)).json().status).toBe('draft');
    expect(await queryOne(`SELECT 1 AS k FROM scene_mv_charges WHERE scene_mv_id = ?`, [id])).toBeUndefined();
  }, 60_000);

  it('gives the credit back when it is cancelled, when it fails, and when it is deleted unfinished', async () => {
    const user = await on.createUser({ credits: 6 });
    const track = await song(on, user);
    const base = await balanceOf(user.id);

    const cancelled = (await draft(on, user, track)).json().id as string;
    await call(on, user, 'POST', `/v1/scene-mvs/${cancelled}/start`);
    const c = (await call(on, user, 'POST', `/v1/scene-mvs/${cancelled}/cancel`)).json();
    expect([c.status, c.credit]).toEqual(['cancelled', 'returned']);
    expect(await balanceOf(user.id)).toEqual(base);

    const failing = (await draft(on, user, track)).json().id as string;
    await call(on, user, 'POST', `/v1/scene-mvs/${failing}/start`);
    (on.ctx.video as DemoVideoProvider).failNext = { count: 10, reason: 'out_of_memory' };
    for (let i = 0; i < 400; i += 1) {
      await sceneMvTick({ video: on.ctx.video!, storage: on.ctx.storage, owner: 'w', log: () => undefined, retryAfterSeconds: 0 });
      if ((await call(on, user, 'GET', `/v1/scene-mvs/${failing}`)).json().status === 'failed') break;
      await new Promise((r) => setTimeout(r, 5));
    }
    (on.ctx.video as DemoVideoProvider).failNext = { count: 0, reason: 'out_of_memory' };
    const f = (await call(on, user, 'GET', `/v1/scene-mvs/${failing}`)).json();
    expect([f.status, f.credit]).toEqual(['failed', 'returned']);
    expect(await balanceOf(user.id)).toEqual(base);

    const deleted = (await draft(on, user, track)).json().id as string;
    await call(on, user, 'POST', `/v1/scene-mvs/${deleted}/start`);
    expect((await call(on, user, 'DELETE', `/v1/scene-mvs/${deleted}`)).statusCode).toBe(204);
    expect(await balanceOf(user.id)).toEqual(base);
  }, 180_000);

  it('costs a staff test nothing', async () => {
    const staff = await off.createUser({ role: 'support', credits: 2 });
    const track = await song(off, staff);
    const before = await balanceOf(staff.id);
    const d = (await draft(off, staff, track)).json() as { id: string; priceUnits: number };
    expect(d.priceUnits).toBe(0);
    await call(off, staff, 'POST', `/v1/scene-mvs/${d.id}/start`);
    const done = await tickUntil(off, d.id, staff);
    expect([done.status, done.credit, done.priceUnits]).toEqual(['ready', 'none', 0]);
    expect(await balanceOf(staff.id)).toEqual(before);
  }, 120_000);
});
