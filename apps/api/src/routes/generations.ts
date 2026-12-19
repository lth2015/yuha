import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import {
  AppError,
  IDEMPOTENCY_HEADER,
  LYRICS_MAX_CODEPOINTS,
  PROMPT_MAX_CODEPOINTS,
  createGenerationRequest,
  idempotencyKeySchema,
  VoiceChoice,
  createGenerationResponse,
  jobView,
  cancelJobResponse,
} from '@yuha/contracts';
import { dismissUnfinishedJob, getBalance, getJob, getTrackForUser, listOpenJobs, listUnfinishedJobs, trackEvent } from '@yuha/db';
import type { AppContext } from '../context.js';
import { cancelGeneration, createGeneration, getJobDraft, getJobViews, getJobView } from '../services/generation.js';
import { withInput } from './input.js';

export default async function generationRoutes(app: FastifyInstance, opts: { ctx: AppContext }) {
  const { ctx } = opts;

  /**
   * POST /v1/generations — 202 with a job id (§10).
   * The idempotency key is mandatory: without it a network retry would create a
   * second job and a second charge.
   */
  app.post(
    '/v1/generations',
    {
      preHandler: app.requireAgeConfirmed,
      config: {
        // A trial's one song (docs/GROWTH_SPEC.md, part three).
        guestAllowed: true,
        rateLimit: {
          max: ctx.config.GENERATION_RATE_LIMIT_PER_HOUR,
          timeWindow: '1 hour',
          keyGenerator: (req: { user?: { id: string }; ip: string }) => req.user?.id ?? req.ip,
        },
      },
    },
    withInput({ response: createGenerationResponse, body: createGenerationRequest }, async (req, reply, input) => {
      const rawKey = req.headers[IDEMPOTENCY_HEADER];
      const parsedKey = idempotencyKeySchema.safeParse(Array.isArray(rawKey) ? rawKey[0] : rawKey);
      if (!parsedKey.success) {
        // Zod's own message, so the reason is on screen: the old line named
        // no rule, and a 7-character key read as an unexplained 400.
        throw new AppError(
          'VALIDATION_FAILED',
          parsedKey.error.issues[0]?.message ?? `a valid ${IDEMPOTENCY_HEADER} header is required`,
        );
      }
      const body = input.body();

      const result = await createGeneration(ctx, {
        userId: req.user!.id,
        idempotencyKey: parsedKey.data,
        request: body,
        guest: req.user!.role === 'guest',
      });

      // The full job view, so the client can render the progress screen without
      // an immediate follow-up GET.
      return reply.status(202).send({
        ...await getJobView(ctx, result.job.id, req.user!.id),
        deduplicated: result.deduplicated,
      });
    }),
  );

  /**
   * Jobs that ended without a song in the last 30 days, so one that failed
   * while the page was closed can be found again (docs/TASK_RECOVERY_SPEC.md).
   * Registered before `/v1/jobs/:id` only for readability: find-my-way
   * prefers the static segment either way.
   */
  app.get('/v1/jobs/unfinished', { preHandler: app.requireAuth, config: { guestAllowed: true } }, async (req) => {
    const rows = await listUnfinishedJobs(req.user!.id);
    return { items: await getJobViews(ctx, rows) };
  });

  /**
   * 「不要了」: take a generation that ended without a song off its owner's
   * lists. The job and its ledger stay on record (docs/TASK_RECOVERY_SPEC.md).
   */
  app.post('/v1/jobs/:id/dismiss', { preHandler: app.requireAuth, config: { guestAllowed: true } }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const res = await dismissUnfinishedJob(req.user!.id, id);
    if (!res.found) throw new AppError('NOT_FOUND', 'no such generation');
    if (!res.ended) throw new AppError('CONFLICT', 'only a generation that ended without a song can be dismissed');
    return reply.status(204).send();
  });

  /** The settings a job was submitted with, for its owner to try again. */
  app.get('/v1/jobs/:id/draft', { preHandler: app.requireAuth, config: { guestAllowed: true } }, async (req) => {
    const { id } = req.params as { id: string };
    return getJobDraft(id, req.user!.id);
  });

  /** GET /v1/jobs/:id — owner-scoped status polling with backoff hints. */
  app.get('/v1/jobs/:id', { preHandler: app.requireAuth, config: { guestAllowed: true } }, withInput({ response: jobView }, async (req) => {
    const { id } = req.params as { id: string };
    return getJobView(ctx, id, req.user!.id);
  }));

  app.post('/v1/jobs/:id/cancel', { preHandler: app.requireAuth, config: { guestAllowed: true } }, withInput({ response: cancelJobResponse }, async (req) => {
    const { id } = req.params as { id: string };
    return cancelGeneration(ctx, { jobId: id, userId: req.user!.id });
  }));

  /**
   * Open jobs for the current user, so the studio can restore in-flight work
   * after a refresh or a re-login (GEN-10).
   */
  app.get('/v1/jobs', { preHandler: app.requireAuth, config: { guestAllowed: true } }, withInput({ response: z.object({ items: z.array(jobView) }) }, async (req) => {
    const rows = await listOpenJobs(req.user!.id);
    return { items: await getJobViews(ctx, rows) };
  }));

  const editRequestSchema = z.object({
    /**
     * The creator's change instructions, screened like any prompt — and they
     * become the new take's prompt, so they share its limit, in code points,
     * as the counter beside the field does. This was `.max(300)`: UTF-16, and
     * lower than the "N / 500" the studio shows. Optional when the lyrics changed.
     */
    instructions: z
      .string()
      .trim()
      .refine((v) => [...v].length <= PROMPT_MAX_CODEPOINTS, { message: `instructions must be at most ${PROMPT_MAX_CODEPOINTS} Unicode code points` })
      .default(''),
    /**
     * The lyrics as the creator left them in the editor, when they changed
     * them. Their words are sung as written: a description changes the rest.
     */
    lyrics: z
      .string()
      .trim()
      .refine((v) => [...v].length <= LYRICS_MAX_CODEPOINTS, { message: `lyrics must be at most ${LYRICS_MAX_CODEPOINTS} Unicode code points` })
      .optional(),
  });

  /**
   * POST /v1/tracks/:id/edit — GPT-assisted track editing.
   *
   * Loads the owner's delivered song, has the text provider rewrite lyrics and
   * styles per the instructions, then submits a NEW generation (1 credit, same
   * idempotency guarantees) seeded from the revision. The original is never
   * mutated — an edit is a new take.
   */
  app.post(
    '/v1/tracks/:id/edit',
    { preHandler: app.requireAgeConfirmed },
    withInput({ body: editRequestSchema }, async (req, reply, input) => {
      const { id } = req.params as { id: string };
      const rawKey = req.headers[IDEMPOTENCY_HEADER];
      const parsedKey = idempotencyKeySchema.safeParse(Array.isArray(rawKey) ? rawKey[0] : rawKey);
      if (!parsedKey.success) {
        // Zod's own message, so the reason is on screen: the old line named
        // no rule, and a 7-character key read as an unexplained 400.
        throw new AppError(
          'VALIDATION_FAILED',
          parsedKey.error.issues[0]?.message ?? `a valid ${IDEMPOTENCY_HEADER} header is required`,
        );
      }
      const body = input.body();

      const track = await getTrackForUser(id, req.user!.id);
      if (!track) throw new AppError('NOT_FOUND', 'track not found');
      if (track.state !== 'deliverable') throw new AppError('TRACK_NOT_DELIVERABLE', 'only finished songs can be edited');

      // What the creator changed: a description, the lyrics, or both. Lyrics
      // only count on a sung song and only when they differ from what it has.
      const sung = track.vocal_mode === 'with_vocals';
      const ownLyrics = sung && body.lyrics && body.lyrics !== (track.lyrics ?? '').trim() ? body.lyrics : null;
      if (!body.instructions && !ownLyrics) {
        throw new AppError('VALIDATION_FAILED', 'describe a change or change the lyrics');
      }

      const { checkLyrics, checkPrompt } = await import('@yuha/providers');
      for (const verdict of [body.instructions ? checkPrompt(body.instructions) : null, ownLyrics ? checkLyrics(ownLyrics) : null]) {
        if (verdict && !verdict.allowed) {
          throw new AppError('PROMPT_BLOCKED', `rejected: ${verdict.reason}`, {
            reason: verdict.reason,
            hintKey: verdict.hintKey,
            appealable: verdict.appealable,
          });
        }
      }

      // A lyrics-only change asks nothing of the model: the title, styles and
      // description carry over, and the creator's lyrics are sung.
      const unchanged = { status: 'ok' as const, title: track.title, styles: track.styles ?? [], lyrics: ownLyrics, usage: { costMinor: 0, costIsEstimate: true } };
      if (body.instructions && !ctx.text.reviseSong) {
        throw new AppError('UNSUPPORTED_CAPABILITY', 'the configured text provider cannot edit songs');
      }
      const revision = body.instructions
        ? await ctx.text.reviseSong!({
            instructions: body.instructions,
            original: {
              title: track.title,
              styles: track.styles ?? [],
              // The model is shown the creator's version, not the one they replaced.
              lyrics: ownLyrics ?? track.lyrics,
              instrumental: track.vocal_mode === 'instrumental',
              durationSeconds: Math.round(track.duration_ms / 1000),
            },
          })
        : unchanged;
      // The job the song was made from: what it is about, for a change with no
      // description of its own, and the choices the edit screen does not show.
      const source = await getJob(track.job_id);
      const made = (source?.input ?? {}) as { prompt?: string; voice?: unknown; energy?: unknown; durationSeconds?: unknown };
      const aboutSong = made.prompt?.trim() || track.title || '';

      await trackEvent({
        name: 'song_edit_requested',
        userRef: req.user!.id,
        props: { track_id: track.id, revision_status: revision.status, own_lyrics: !!ownLyrics, described: !!body.instructions },
        runMode: ctx.config.mode,
        isInternal: ctx.config.isDemo,
      }).catch(() => undefined);

      if (revision.status !== 'ok') {
        throw new AppError('GENERATION_FAILED', `the editor could not process these instructions: ${revision.reason}`);
      }

      const kept = keptChoices(made, track.duration_ms, body.instructions);
      const result = await createGeneration(ctx, {
        userId: req.user!.id,
        idempotencyKey: parsedKey.data,
        request: {
          mode: 'custom',
          ...(revision.title ? { title: `${revision.title}` } : {}),
          prompt: body.instructions || aboutSong,
          // The creator's own lyrics win over anything the model rewrote.
          ...((ownLyrics ?? revision.lyrics) && sung ? { lyrics: (ownLyrics ?? revision.lyrics)! } : {}),
          styles: revision.styles,
          instrumental: track.vocal_mode === 'instrumental',
          ...kept,
          visibility: track.visibility,
        },
      });

      return reply.status(202).send({
        ...await getJobView(ctx, result.job.id, req.user!.id),
        deduplicated: result.deduplicated,
        revision: { title: revision.title, styles: revision.styles, hasLyrics: !!revision.lyrics },
      });
    }),
  );

  /**
   * UI-03 requires the create screen to show the real remaining balance before
   * submission, not an optimistic client-side number.
   */
  app.get('/v1/entitlements/summary', { preHandler: app.requireAuth }, async (req) => {
    const balance = await getBalance(req.user!.id);
    return {
      availableUnits: balance.available,
      reservedUnits: balance.reserved,
      costOfNextGeneration: 1,
    };
  });
}

const LENGTHS = [30, 60, 120, 180, 240] as const;
type Length = (typeof LENGTHS)[number];

/**
 * Words that mean a description is about who sings. Looser than the music
 * service's own detector (engine-tags.ts), which needs a word boundary that
 * running Chinese or Japanese text never has: here a false positive only
 * hands the voice back to the description, which is what `auto` did for every
 * edit before this.
 */
const NAMES_A_VOICE = /女声|男声|女性|男性|女生|男生|女歌手|男歌手|人声|嗓|唱腔|合唱|对唱|對唱|デュエット|ボーカル|ボイス|歌声|コーラス|vocal|voice|singer|female|\bmale\b|\bman\b|\bwoman\b|duet|choir/i;

/**
 * What an edit keeps from the song it starts from (docs/OPEN_ITEMS.md §4).
 * The edit screen shows a description and the lyrics; everything it does not
 * show is the creator's earlier choice and is carried over, because an edit
 * that changes one line should not also change the singer. The one exception
 * is a description that talks about the voice: then the description decides,
 * since the old choice, named first in the brief, would overrule it.
 *
 * Read from the source job's stored input, which is what the song was made
 * from. A job stored before `voice` existed was made with `auto`; one with no
 * stored length falls back to the delivered duration, then to two minutes.
 */
function keptChoices(
  made: { voice?: unknown; energy?: unknown; durationSeconds?: unknown },
  deliveredMs: number,
  instructions: string | undefined,
): { voice: VoiceChoice; energy: number; durationSeconds: Length } {
  const stored = VoiceChoice.safeParse(made.voice);
  const voice = instructions && NAMES_A_VOICE.test(instructions) ? 'auto' : stored.success ? stored.data : 'auto';
  const energy = typeof made.energy === 'number' && made.energy >= 0 && made.energy <= 1 ? made.energy : 0.5;
  const asked = LENGTHS.find((n) => n === made.durationSeconds);
  const delivered = LENGTHS.find((n) => n === Math.round(deliveredMs / 1000));
  return { voice, energy, durationSeconds: asked ?? delivered ?? 120 };
}

