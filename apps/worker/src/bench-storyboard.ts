/**
 * The storyboard comparison (docs/AI_VIDEO_STORYBOARD.md §4), run by hand in a
 * production worker pod by the "Scene MV storyboard comparison" workflow:
 *
 *   kubectl exec deployment/yuha-worker -- node worker/dist/bench-storyboard.js <public-key-b64>
 *
 * The baseline is the last finished AI scene MV, made with the old fixed
 * prompts. This makes the same excerpt of the same song in the same look again
 * with the new storyboard, then two more of the same owner's songs in the
 * other looks, through the product's own path (draft → start → the worker
 * loop draws and composes), so what comes back is what a customer would get.
 *
 * Staff only: the owner must be staff, who pay no credit; the site budget
 * still counts every second. One at a time, as the product allows.
 *
 * The repository is public and so are its workflow logs, while the shots are
 * written from someone's lyrics and the links open their song. Nothing of
 * either is printed: the report is sealed to the public key given (RSA-OAEP
 * for an AES-256-GCM key) and only the ciphertext reaches the log.
 */
import { constants, createCipheriv, publicEncrypt, randomBytes } from 'node:crypto';
import { ConfigError, createContext, draftSceneMv, loadConfig, startSceneMv, viewSceneMv } from '@yuha/api';
import { closeDb, query, queryOne } from '@yuha/db';

const LOOKS = ['soft_watercolor', 'seaside_sunset', 'neon_rain'] as const;
const WAIT_MS = 25 * 60_000;

function seal(publicKeyPem: string, report: unknown): string {
  const key = randomBytes(32);
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const body = Buffer.concat([cipher.update(JSON.stringify(report), 'utf8'), cipher.final()]);
  const wrapped = publicEncrypt({ key: publicKeyPem, padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha256' }, key);
  return [wrapped, iv, cipher.getAuthTag(), body].map((b) => b.toString('base64')).join('.');
}

const publicKey = Buffer.from(process.argv[2] ?? '', 'base64').toString('utf8');
if (!publicKey.includes('BEGIN PUBLIC KEY')) {
  console.error('usage: bench-storyboard.js <base64 of a PEM public key>');
  process.exit(2);
}

let config;
try {
  config = loadConfig();
} catch (err) {
  if (err instanceof ConfigError) {
    console.error(err.message);
    process.exit(1);
  }
  throw err;
}
const ctx = createContext(config);

const base = await queryOne<{ id: string; owner_id: string; track_id: string; style: string; clip_start: number; clip_end: number; role: string }>(
  `SELECT m.id, m.owner_id, m.track_id, m.style, m.clip_start, m.clip_end, u.role
     FROM scene_mvs m JOIN users u ON u.id = m.owner_id
    WHERE m.status = 'ready' ORDER BY m.created_at DESC LIMIT 1`,
);
if (!base) {
  console.error('no finished AI scene MV to compare with');
  process.exit(1);
}
if (base.role !== 'admin' && base.role !== 'support') {
  console.error('the last finished MV is not a staff member’s; this comparison spends no customer’s credit');
  process.exit(1);
}
const span = Number(base.clip_end) - Number(base.clip_start);
const seconds = span > 12 ? 15 : 8;
const others = await query<{ id: string; duration_ms: number }>(
  `SELECT id, duration_ms FROM tracks
    WHERE owner_id = ? AND id <> ? AND state = 'deliverable' AND deleted_at IS NULL AND kind = 'song'
      AND vocal_mode <> 'instrumental' AND lyric_timings IS NOT NULL AND duration_ms >= 60000
    ORDER BY created_at DESC LIMIT 2`,
  [base.owner_id, base.track_id],
);
const restLooks = LOOKS.filter((l) => l !== base.style);
const cases = [
  { label: 'same song, same excerpt, same look as the baseline', track: base.track_id, start: Number(base.clip_start), style: base.style },
  // From a third of the way in: past the intro, usually in a verse or the first chorus.
  ...others.map((t, i) => ({ label: `another song, ${restLooks[i]}`, track: t.id, start: Math.round(t.duration_ms / 3000), style: restLooks[i]! })),
];

const report: Array<Record<string, unknown>> = [];
for (const c of cases) {
  const started = Date.now();
  try {
    const draft = await draftSceneMv(ctx, base.owner_id, c.track, { start: c.start, seconds, style: c.style as never, endCard: true }, base.role);
    await startSceneMv(ctx, draft.id, base.owner_id, base.role);
    let view = draft;
    while (Date.now() - started < WAIT_MS) {
      await new Promise((r) => setTimeout(r, 15_000));
      view = (await viewSceneMv(draft.id, base.owner_id, base.role))!;
      if (['ready', 'failed', 'cancelled'].includes(view.status)) break;
    }
    const row = await queryOne<{ output_key: string | null }>(`SELECT output_key FROM scene_mvs WHERE id = ?`, [draft.id]);
    const url = view.status === 'ready' && row?.output_key
      ? (await ctx.storage.signedUrl({ zone: 'delivery', key: row.output_key, ttlSeconds: 6 * 3600, filename: `compare-${report.length + 1}.mp4` })).url
      : null;
    report.push({ label: c.label, style: c.style, start: c.start, seconds, id: draft.id, status: view.status, shots: draft.shots.map((s) => s.prompt), failure: view.failure, url, minutes: Math.round((Date.now() - started) / 6000) / 10 });
    console.log(`case ${report.length}: ${view.status} in ${Math.round((Date.now() - started) / 1000)} s`);
  } catch (err) {
    report.push({ label: c.label, style: c.style, error: (err as Error).message });
    console.log(`case ${report.length + 0}: error ${(err as { code?: string }).code ?? 'internal'}`);
  }
}
const baseRow = await queryOne<{ output_key: string | null }>(`SELECT output_key FROM scene_mvs WHERE id = ?`, [base.id]);
const baseline = baseRow?.output_key
  ? (await ctx.storage.signedUrl({ zone: 'delivery', key: baseRow.output_key, ttlSeconds: 6 * 3600, filename: 'baseline.mp4' })).url
  : null;
console.log('SEALED-REPORT ' + seal(publicKey, { baseline: { id: base.id, style: base.style, start: Number(base.clip_start), url: baseline }, cases: report }));
await closeDb().catch(() => undefined);
process.exit(report.every((r) => r.status === 'ready') ? 0 : 1);
