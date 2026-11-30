/**
 * The end card on the cover and photo videos (docs/VIDEO_BRAND_FRAME.md §2, §4):
 * the browser draws the card, the server appends it for 1.5 s after the
 * excerpt the person chose, fades it in over the last picture, and lets the
 * song run on underneath — padded with silence where the song itself ends.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { claimOutboxBatch, queryOne, withTx } from '@yuha/db';
import { runJobStep } from '@yuha/worker/pipeline';
import { createHarness, resetData, teardown, type Harness, type TestUser } from './helpers/harness.js';

let h: Harness;

beforeAll(async () => {
  h = await createHarness({ FEATURE_PHOTO_VIDEO_ENABLED: 'true' });
});
beforeEach(async () => {
  await resetData();
});
afterAll(async () => {
  await h?.close();
  await teardown();
});

async function song(user: TestUser): Promise<{ id: string; seconds: number }> {
  const res = await h.app.inject({
    method: 'POST',
    url: '/v1/generations',
    headers: { ...user.authHeader, 'idempotency-key': `card-${randomUUID()}` },
    payload: { mode: 'simple', prompt: '海边的傍晚', instrumental: false, durationSeconds: 30 } as never,
  });
  expect(res.statusCode).toBe(202);
  const jobId = res.json().jobId as string;
  const rows = await withTx((tx) => claimOutboxBatch(50, tx));
  for (const row of rows) await h.ctx.queue.send({ body: { ...row.payload, outboxId: row.id, eventType: row.event_type } });
  for (let i = 0; i < 6; i += 1) {
    await runJobStep({ ctx: h.ctx, owner: `c-${i}`, log: () => undefined }, jobId);
    const t = await queryOne<{ id: string; duration_ms: number }>(`SELECT id, duration_ms FROM tracks WHERE job_id = ?`, [jobId]);
    if (t) return { id: t.id, seconds: t.duration_ms / 1000 };
  }
  throw new Error('not delivered');
}

function jpeg(color: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'frame-'));
  const out = join(dir, 'f.jpg');
  execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', `color=c=${color}:s=720x1280`, '-frames:v', '1', out]);
  const b64 = readFileSync(out).toString('base64');
  rmSync(dir, { recursive: true, force: true });
  return b64;
}

/** Container and per-stream durations, and the top-left luma at given moments. */
function inspect(mp4: Buffer, at: string[]) {
  const dir = mkdtempSync(join(tmpdir(), 'card-'));
  try {
    const path = join(dir, 'v.mp4');
    writeFileSync(path, mp4);
    const info = JSON.parse(
      execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'stream=codec_type,duration:format=duration', '-of', 'json', path]).toString(),
    ) as { streams: Array<{ codec_type: string; duration: string }>; format: { duration: string } };
    const luma = at.map((s) =>
      execFileSync('ffmpeg', ['-v', 'error', '-ss', s, '-i', path, '-frames:v', '1', '-vf', 'crop=8:8:0:0,format=gray', '-f', 'rawvideo', 'pipe:1'])[0]!,
    );
    const stream = (k: string) => Number(info.streams.find((x) => x.codec_type === k)!.duration);
    return { total: Number(info.format.duration), video: stream('video'), audio: stream('audio'), luma };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * Loudness of the soundtrack over [from, to) seconds: decoded to mono 16-bit
 * PCM and measured as RMS (0..1). The claims below are about what is heard,
 * not how long the stream is (Codex, PR #217).
 */
function rms(mp4: Buffer, from: number, to: number): number {
  const dir = mkdtempSync(join(tmpdir(), 'pcm-'));
  try {
    const path = join(dir, 'v.mp4');
    writeFileSync(path, mp4);
    const pcm = execFileSync('ffmpeg', ['-v', 'error', '-ss', String(from), '-t', String(to - from), '-i', path, '-vn', '-ac', '1', '-ar', '8000', '-f', 's16le', 'pipe:1'], { maxBuffer: 1 << 24 });
    let sum = 0;
    const n = Math.floor(pcm.length / 2);
    for (let i = 0; i < n; i += 1) sum += (pcm.readInt16LE(i * 2) / 32768) ** 2;
    return n ? Math.sqrt(sum / n) : 0;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const routes = [
  { path: 'share-video', extra: {} },
  { path: 'photo-video', extra: { rightsConfirmed: true } },
] as const;

describe.each(routes)('the end card on POST /v1/tracks/:id/$path', ({ path, extra }) => {
  const post = (user: TestUser, id: string, body: Record<string, unknown>) =>
    h.app.inject({ method: 'POST', url: `/v1/tracks/${id}/${path}`, headers: user.authHeader, payload: { ...extra, ...body } as never });

  it('is appended for 1.5 s after the excerpt, faded in over the last picture, with the song running on', async () => {
    const user = await h.createUser({ credits: 3 });
    const { id } = await song(user);
    const res = await post(user, id, { start: 2, duration: 6, frames: [{ at: 0, jpeg: jpeg('black') }], ending: jpeg('white') });
    expect(res.statusCode).toBe(200);
    const v = inspect(res.rawPayload, ['5.8', '6.12', '7.2']);
    expect(v.total).toBeGreaterThan(7.35);
    expect(v.total).toBeLessThan(7.7);
    expect(v.video).toBeGreaterThan(7.35);
    expect(v.audio).toBeGreaterThan(7.35);
    // The excerpt is untouched, the card fades in (0.3 s), then holds.
    expect(v.luma[0]).toBeLessThan(30);
    expect(v.luma[1]).toBeGreaterThan(30);
    expect(v.luma[1]).toBeLessThan(220);
    expect(v.luma[2]).toBeGreaterThan(220);
    // The song runs on under the card, and fades: heard after the excerpt, quieter toward the end.
    const before = rms(res.rawPayload, 5.0, 5.9);
    const early = rms(res.rawPayload, 6.05, 6.5);
    const late = rms(res.rawPayload, 7.0, 7.45);
    expect(before).toBeGreaterThan(0.005);
    expect(early).toBeGreaterThan(0.005);
    expect(late).toBeLessThan(early);
  }, 60_000);

  it('pads with silence when the excerpt ends where the song does', async () => {
    const user = await h.createUser({ credits: 3 });
    const { id, seconds } = await song(user);
    const res = await post(user, id, { start: seconds - 5, duration: 5, frames: [{ at: 0, jpeg: jpeg('black') }], ending: jpeg('white') });
    expect(res.statusCode).toBe(200);
    const v = inspect(res.rawPayload, []);
    expect(v.audio).toBeGreaterThan(6.35);
    expect(v.video).toBeGreaterThan(6.35);
    // Before the song ends there is sound; after it, under the card, silence.
    expect(rms(res.rawPayload, 3.5, 4.5)).toBeGreaterThan(0.005);
    expect(rms(res.rawPayload, 5.3, 6.4)).toBeLessThan(0.001);
  }, 60_000);

  it('is not added when no card was sent, and must be a JPEG when one is', async () => {
    const user = await h.createUser({ credits: 3 });
    const { id } = await song(user);
    const plain = await post(user, id, { start: 0, duration: 5, frames: [{ at: 0, jpeg: jpeg('black') }] });
    expect(plain.statusCode).toBe(200);
    expect(inspect(plain.rawPayload, []).total).toBeLessThan(5.3);
    const png = await post(user, id, {
      start: 0,
      duration: 5,
      frames: [{ at: 0, jpeg: jpeg('black') }],
      ending: Buffer.from('\x89PNG\r\n\x1a\n0000').toString('base64'),
    });
    expect(png.statusCode).toBe(400);
  }, 60_000);
});
