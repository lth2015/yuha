import { AppError } from '@yuha/contracts';
import {
  activeSceneMvFor,
  creditOutcomes,
  cancelSceneMv,
  createSceneMvDraft,
  getSceneMv,
  getTrack,
  query,
  queueSceneMv,
  replaceDraftShots,
  type SceneMvBudget,
  type SceneMvRow,
  type SceneMvShotRow,
} from '@yuha/db';
import { checkPrompt, shotSecondsFor } from '@yuha/providers';
import type { AppContext } from '../context.js';
import { discardAtService } from './scene-mv-cleanup.js';
import { writeStoryboard, type SceneMvLook } from './scene-storyboard.js';

/**
 * The AI scene MV, for the song's owner (docs/AI_SCENE_MV_SPEC.md; the page
 * is docs/agents/CODEX_SCENE_MV_UI.md). The records' own rules live in
 * packages/db/src/scene-mvs.ts; this decides who may, and what is shown.
 */
export { SCENE_MV_LOOKS as SCENE_MV_STYLES } from './scene-storyboard.js';
export type SceneMvStyle = SceneMvLook;

/**
 * The two lengths on offer (docs/AI_VIDEO_LITE_PLAN.md §1): 8 seconds from one
 * eight-second shot, or 15 from two (16 drawn, a second trimmed in the cut).
 * Fixed here, not taken from the page: the length decides how many shots are
 * bought, so a request cannot choose a longer or more expensive plan.
 */
const SCENE_MV_LENGTHS = { 8: 1, 15: 2 } as const;
type SceneMvLength = keyof typeof SCENE_MV_LENGTHS;
/** What a finished MV costs its owner, in song credits; a staff test costs nothing (docs/AI_VIDEO_LITE_PLAN.md §1). */
const SCENE_MV_PRICE_UNITS = 1;
const isStaff = (role: string | undefined) => role === 'admin' || role === 'support';
const sceneMvPriceFor = (role: string | undefined): number => (isStaff(role) ? 0 : SCENE_MV_PRICE_UNITS);

/** The plan a request asks for: `{ start, seconds }`, or the older `{ clipStart, clipEnd }` when it spans one of the lengths. */
function sceneMvPlan(body: { start?: number; seconds?: number; clipStart?: number; clipEnd?: number }): { start: number; seconds: SceneMvLength } {
  const start = body.start ?? body.clipStart;
  const asked = body.seconds ?? (body.clipEnd !== undefined && body.clipStart !== undefined ? body.clipEnd - body.clipStart : undefined);
  const seconds = (Object.keys(SCENE_MV_LENGTHS).map(Number) as SceneMvLength[]).find((n) => asked !== undefined && Math.abs(asked - n) < 0.05);
  if (start === undefined || !(start >= 0) || !seconds) {
    throw new AppError('VALIDATION_FAILED', 'an AI scene MV is 8 or 15 seconds from a start inside the song');
  }
  return { start, seconds };
}

/**
 * The span an MV draws: `seconds` from `start`; or, for the two-shot plan on a
 * song of 8 to 15 seconds, the whole song (docs/AI_SCENE_MV_VEO_SPEC.md §1:
 * two eight-second shots, the output capped to the song). Shorter than one
 * shot is too short for either.
 */
function sceneMvSpan(start: number, seconds: SceneMvLength, songSeconds: number): { start: number; end: number } {
  if (songSeconds + 0.5 < 8) throw new AppError('VALIDATION_FAILED', 'the song is shorter than this length', { reason: 'too_short' });
  if (seconds === 15 && songSeconds + 0.5 < 15) return { start: 0, end: Math.round(songSeconds * 1000) / 1000 };
  if (songSeconds + 0.5 < seconds) throw new AppError('VALIDATION_FAILED', 'the song is shorter than this length', { reason: 'too_short' });
  if (start + seconds > songSeconds + 0.5) throw new AppError('VALIDATION_FAILED', 'the span runs past the end of the song');
  return { start, end: start + seconds };
}

/**
 * Whether a saved draft is a plan the current rules would make: one shot over
 * 8 seconds, two over 15, or two over the whole of a song of 8 to 15. A draft
 * saved under an earlier plan (four shots over sixteen, say) is not started —
 * not charged, not sent — until it is planned again (Codex, PR #206).
 */
function planIsCurrent(mv: { clip_start: number; clip_end: number; shots: unknown[] }, songSeconds: number): boolean {
  const start = Number(mv.clip_start);
  const span = Number(mv.clip_end) - start;
  const near = (a: number, b: number) => Math.abs(a - b) < 0.05;
  if (mv.shots.length === 1) return near(span, 8);
  if (mv.shots.length !== 2) return false;
  if (near(span, 15)) return true;
  return songSeconds + 0.5 < 15 && span >= 7.95 && near(start, 0) && Math.abs(span - songSeconds) < 0.6;
}

export interface SceneMvView {
  id: string;
  trackId: string;
  status: SceneMvRow['status'];
  style: string;
  clipStart: number;
  clipEnd: number;
  /** Prompts only while a draft: they are the owner's to confirm or change. */
  /** A failed shot carries its failure code (never words): what refused, e.g. fetch_http_403, refused_by_model. */
  shots: { idx: number; status: SceneMvShotRow['status']; prompt?: string; failure?: string }[];
  drawn: number;
  total: number;
  /** Other people's MVs being made at the same time, sharing the machine. */
  othersInProgress: number;
  /** 8 or 15. */
  seconds: number;
  /** The 1.5 s YUHA closing card after the span (docs/VIDEO_BRAND_FRAME.md); on unless turned off. */
  endCard: boolean;
  /** What it costs this viewer when it is ready, in song credits (0 for a staff test). */
  priceUnits: number;
  /** The owner's credit for it: none until started; held while it is made; spent once ready; returned when it failed or was cancelled. */
  credit: 'none' | 'held' | 'spent' | 'returned' | 'compensated';
  failure: string | null;
  expiresAt: string | null;
  createdAt: string;
}

/** Who may: the switch, or staff before it; and never without a video service. */
export async function assertSceneMvAllowed(ctx: AppContext, role: string | undefined): Promise<void> {
  if (!ctx.video || !((await ctx.features()).sceneMvEnabled || isStaff(role))) {
    throw new AppError('SERVICE_DISABLED', 'the AI scene MV is not available');
  }
}

function screen(text: string, what: string): void {
  const verdict = checkPrompt(text);
  if (!verdict.allowed) throw new AppError('PROMPT_BLOCKED', `the ${what} cannot be used`, { hintKey: verdict.hintKey, appealable: verdict.appealable });
}

export async function draftSceneMv(
  ctx: AppContext,
  ownerId: string,
  trackId: string,
  body: { start?: number; seconds?: number; clipStart?: number; clipEnd?: number; style: SceneMvStyle; description?: string | null; endCard?: boolean },
  role?: string,
): Promise<SceneMvView> {
  const track = await getTrack(trackId);
  if (!track || track.deleted_at || track.owner_id !== ownerId) throw new AppError('NOT_FOUND', 'no such song');
  if (track.state !== 'deliverable') throw new AppError('TRACK_NOT_DELIVERABLE', 'the song is not playable');
  const plan = sceneMvPlan(body);
  const { seconds } = plan;
  const songSeconds = track.duration_ms / 1000;
  const span = sceneMvSpan(plan.start, seconds, songSeconds);
  const start = span.start;
  const description = body.description?.trim() || null;
  if (description) screen(description, 'description');
  const shots = SCENE_MV_LENGTHS[seconds];
  const board = await writeStoryboard(ctx.text, track, {
    look: body.style,
    description,
    start,
    seconds: span.end - start,
    shots,
    shotSeconds: shotSecondsFor(seconds, shots, ctx.video?.durations),
  });
  // Which way the draft was written, and why not by the model: no words of the song or the owner.
  console.log(JSON.stringify({ component: 'scene_mv', event: 'storyboard', source: board.source, reason: board.reason ?? null }));
  const id = await createSceneMvDraft({
    ownerId,
    trackId,
    style: body.style,
    description,
    clipStart: start,
    clipEnd: span.end,
    timingsSha: null,
    shots: board.shots,
    endCard: body.endCard !== false,
  });
  return (await viewSceneMv(id, ownerId, role))!;
}

async function ownMv(id: string, ownerId: string) {
  const mv = await getSceneMv(id);
  if (!mv || mv.owner_id !== ownerId) throw new AppError('NOT_FOUND', 'no such scene MV');
  return mv;
}

export async function viewSceneMv(id: string, ownerId: string, role?: string): Promise<SceneMvView | null> {
  const mv = await getSceneMv(id);
  if (!mv || mv.owner_id !== ownerId) return null;
  const [others, credit] = await Promise.all([
    query<{ n: number }>(`SELECT COUNT(*) AS n FROM scene_mvs WHERE status IN ('queued','generating','composing') AND id <> ?`, [id]),
    creditOutcomes([id]),
  ]);
  return {
    id: mv.id,
    trackId: mv.track_id,
    status: mv.status,
    style: mv.style,
    clipStart: mv.clip_start,
    clipEnd: mv.clip_end,
    shots: mv.shots.map((s) => ({
      idx: s.idx,
      status: s.status,
      ...(mv.status === 'draft' ? { prompt: s.prompt } : {}),
      ...(s.failure ? { failure: s.failure } : {}),
    })),
    drawn: mv.shots.filter((s) => s.status === 'succeeded').length,
    total: mv.shots.length,
    othersInProgress: Number(others[0]?.n ?? 0),
    seconds: Math.round(mv.clip_end - mv.clip_start),
    endCard: mv.end_card !== 0,
    priceUnits: sceneMvPriceFor(role),
    credit: credit.get(id) ?? 'none',
    failure: mv.failure,
    expiresAt: mv.expires_at ? new Date(mv.expires_at).toISOString() : null,
    createdAt: new Date(mv.created_at).toISOString(),
  };
}

export async function editSceneMvShots(id: string, ownerId: string, shots: string[], role?: string): Promise<SceneMvView> {
  const mv = await ownMv(id, ownerId);
  // The number of shots is what is bought; rewording one is free, adding one is not on offer.
  if (shots.length !== mv.shots.length) throw new AppError('VALIDATION_FAILED', `this MV has ${mv.shots.length} shot(s)`);
  for (const s of shots) screen(s, 'shot description');
  if (!(await replaceDraftShots(id, ownerId, shots.map((s) => s.trim())))) throw new AppError('CONFLICT', 'only a draft can be changed', { reason: 'not_draft' });
  return (await viewSceneMv(id, ownerId, role))!;
}

/**
 * The caps and what a second costs, for a paid video service; null for a free
 * one. `secondsPerShot` matters only when starting, where it prices the plan.
 */
export function sceneMvBudget(ctx: AppContext, secondsPerShot = 0): SceneMvBudget | null {
  const price = ctx.video?.pricePerSecondUsd ?? 0;
  if (!ctx.video || price <= 0) return null;
  const micros = (usd: number | undefined) => (usd === undefined ? null : Math.round(usd * 1_000_000));
  return {
    perSecondMicros: Math.round(price * 1_000_000),
    secondsPerShot,
    totalMicros: micros(ctx.config.SCENE_MV_BUDGET_USD_TOTAL),
    dailyMicros: micros(ctx.config.SCENE_MV_BUDGET_USD_DAILY ?? ctx.config.SCENE_MV_BUDGET_USD_TOTAL),
    perUserDaily: ctx.config.SCENE_MV_PER_USER_DAILY,
    siteDaily: ctx.config.SCENE_MV_SITE_DAILY,
  };
}

const BUDGET_MESSAGES = {
  budget: 'the AI scene MV budget is used up for now',
  user_daily_limit: 'you have started today’s AI scene MVs already',
  site_daily_limit: 'today’s AI scene MVs are used up',
} as const;

export async function startSceneMv(ctx: AppContext, id: string, ownerId: string, role?: string): Promise<SceneMvView> {
  const mv = await ownMv(id, ownerId);
  // Checked before anything is held: a credit, or the video budget.
  const track = await getTrack(mv.track_id);
  if (mv.status === 'draft' && (!track || !planIsCurrent(mv, track.duration_ms / 1000))) {
    throw new AppError('CONFLICT', 'this draft was planned under earlier rules; plan it again', { reason: 'plan_changed' });
  }
  const seconds = shotSecondsFor(mv.clip_end - mv.clip_start, mv.shots.length, ctx.video?.durations);
  const budget = sceneMvBudget(ctx, seconds);
  // Two a day guards customers' credits; staff pay none and test more than twice
  // on a day of tuning. The site's daily count and the money still hold them.
  if (budget && isStaff(role)) budget.perUserDaily = Number.MAX_SAFE_INTEGER;
  const r = await queueSceneMv(id, ownerId, budget, sceneMvPriceFor(role));
  if (!r.ok) {
    if (r.reason === 'insufficient_credits') throw new AppError('INSUFFICIENT_CREDITS', 'an AI scene MV needs one song credit', { reason: 'insufficient_credits' });
    if (r.reason === 'budget' || r.reason === 'user_daily_limit' || r.reason === 'site_daily_limit') {
      throw new AppError('RATE_LIMITED', BUDGET_MESSAGES[r.reason], { reason: r.reason });
    }
    if (r.reason === 'busy') throw new AppError('CONFLICT', 'another scene MV is being made', { reason: 'busy', activeId: await activeSceneMvFor(ownerId) });
    if (r.reason === 'not_draft') throw new AppError('CONFLICT', 'this scene MV has already started', { reason: 'not_draft' });
    throw new AppError('NOT_FOUND', 'no such scene MV');
  }
  return (await viewSceneMv(id, ownerId, role))!;
}

export async function cancelOwnSceneMv(ctx: AppContext, id: string, ownerId: string, role?: string): Promise<SceneMvView> {
  await ownMv(id, ownerId);
  if (!(await cancelSceneMv(id, ownerId))) throw new AppError('CONFLICT', 'this scene MV has already finished', { reason: 'finished' });
  // A shot still waiting in the service's queue is taken out of it; one already on the GPU finishes there.
  await discardAtService(ctx.video, [id]);
  return (await viewSceneMv(id, ownerId, role))!;
}

export async function downloadSceneMv(ctx: AppContext, id: string, ownerId: string): Promise<{ url: string; expiresAt: string }> {
  const mv = await ownMv(id, ownerId);
  if (mv.status !== 'ready' || !mv.output_key) throw new AppError('CONFLICT', 'this scene MV is not ready', { reason: 'not_ready' });
  const signed = await ctx.storage.signedUrl({ zone: 'delivery', key: mv.output_key, ttlSeconds: 600, filename: 'yuha-scene-mv.mp4' });
  return { url: signed.url, expiresAt: signed.expiresAt.toISOString() };
}
