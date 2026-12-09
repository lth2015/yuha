import type { AppContext } from '@yuha/api';
import { alignerFor, deliver, failJob, handleLateResult, quarantineKey } from '@yuha/api';
import { bgmIntent, bgmRequest, checkMorae, checkRhyme, lyricLanguage, musicIntent, withDedication, type Dedication, type MusicIntent, type VoiceChoice } from '@yuha/contracts';
import {
  extendLease,
  deferJobStep,
  startMusicDispatch,
  withTxRetry,
  getJob,
  insertAttempt,
  incrementAttempt,
  latestAttempt,
  query,
  recordCostEvent,
  releaseLease,
  releaseReservation,
  enqueueLyricSync,
  execute,
  getMasterAsset,
  getUser,
  storeDeliveredLyricTimings,
  transitionJob,
  updateAttempt,
  withTx,
  type JobRow,
} from '@yuha/db';
import { checkLyricCraft, checkLyrics, checkPrompt, chineseLineFinals, fetchAudio, readJapaneseLines, sungLyricLines, HttpMusicProvider, type MusicAudioRef } from '@yuha/providers';

export interface PipelineDeps {
  ctx: AppContext;
  owner: string;
  log: (level: 'info' | 'warn' | 'error', msg: string, fields?: Record<string, unknown>) => void;
  /** Kana readings of Japanese lines (docs/LYRIC_MORA_SPEC.md); a test stands in a failing one. */
  readJapanese?: (lines: string[]) => Promise<string[]>;
}

/**
 * Runs one step of a job's lifecycle.
 *
 * The function is written so that being invoked twice for the same job — a
 * duplicated SQS message, a redelivery after a crash — is safe: every state
 * change goes through `transitionJob` with the version the worker read, so the
 * loser of a race simply does nothing (GEN-04/GEN-05/GEN-08).
 */
export async function runJobStep(deps: PipelineDeps, jobId: string): Promise<void> {
  const { ctx, owner, log } = deps;

  let job = await getJob(jobId);
  if (!job) {
    log('warn', 'job not found', { jobId });
    return;
  }
  if (['DELIVERED', 'FAILED', 'REJECTED', 'CANCELLED'].includes(job.state)) return;

  if (job.state !== 'QUEUED' && job.next_run_at && job.next_run_at.getTime() > Date.now()) return;
  if (job.state === 'QUEUED' && !job.cancel_requested_at) {
    const admitted = await withTxRetry((tx) => startMusicDispatch({
      jobId, owner, providerId: ctx.music.capabilities().providerId,
      limit: ctx.music.capabilities().maxConcurrency, leaseSeconds: ctx.config.JOB_LEASE_SECONDS,
      queueDeadlineSeconds: ctx.config.JOB_QUEUE_DEADLINE_SECONDS,
    }, tx));
    if (!admitted) return;
    job = admitted;
  }
  const heartbeat = setInterval(() => {
    void extendLease({ jobId, owner, leaseSeconds: ctx.config.JOB_LEASE_SECONDS })
      .catch((err) => log('warn', 'could not renew generation lease', { jobId, error: String(err) }));
  }, Math.max(1000, ctx.config.JOB_LEASE_SECONDS * 1000 / 3));
  heartbeat.unref();
  try {
    switch (job.state) {
      case 'QUEUED':
        if (!job.cancel_requested_at && Date.now() - job.created_at.getTime() >= ctx.config.JOB_QUEUE_DEADLINE_SECONDS * 1000) {
          await failJob(ctx, { job, to: 'FAILED', errorCode: 'queue_wait_timeout' });
          log('warn', 'queue wait deadline exceeded; credit released', { jobId });
          break;
        }
        await submitJob(deps, job);
        break;
      case 'SUBMITTED':
      case 'PROCESSING':
      case 'UNKNOWN':
        await pollJob(deps, job);
        break;
      default:
        log('warn', 'job in unexpected state for worker', { jobId, state: job.state });
    }
  } finally {
    clearInterval(heartbeat);
    await releaseLease(jobId, owner).catch(() => undefined);
  }
}

/** Cost accounting for one upstream interaction (AI-06). */
async function recordMusicCost(
  ctx: AppContext,
  params: {
    job: JobRow;
    attemptId: string | null;
    eventType: 'success' | 'failure' | 'rejected' | 'retry' | 'late_success' | 'cancelled';
  },
): Promise<void> {
  const caps = ctx.music.capabilities();
  // Whether a failure is billable comes from the configured contract. It is
  // never assumed to be free just because it failed.
  const billable = params.eventType === 'success' || params.eventType === 'late_success' || caps.billFailedRequests;
  await recordCostEvent({
    jobId: params.job.id,
    attemptId: params.attemptId,
    providerId: caps.providerId,
    providerKind: 'music',
    eventType: params.eventType,
    billable,
    costMinor: billable ? caps.costPerRequestMinor : 0,
    isEstimate: caps.costIsEstimate,
    contractVersion: caps.contractVersion,
  });
}

async function cancelQueuedBeforeSubmission(ctx: AppContext, job: JobRow): Promise<boolean> {
  return withTx(async (tx) => {
    const moved = await transitionJob(
      {
        jobId: job.id,
        expectedVersion: job.version,
        from: 'QUEUED',
        to: 'CANCELLED',
        patch: { errorCode: 'cancelled_by_user', clearLease: true },
      },
      tx,
    );
    if (!moved) return false;
    await releaseReservation({ userId: job.user_id, jobId: job.id, reason: 'cancelled_by_user' }, tx);
    return true;
  });
}

/**
 * QUEUED → SUBMITTED. Resolves the creative intent, then hands a request to
 * the music provider under a stable idempotency key.
 */
async function submitJob(deps: PipelineDeps, job: JobRow): Promise<void> {
  const { ctx, log } = deps;
  log('info', 'generation job started', { jobId: job.id });

  // GEN-12: the user asked to cancel and the provider has not been called yet,
  // so the cancellation wins. The version guard means only one of the two
  // outcomes can happen — never "cancelled" *and* a charge.
  if (job.cancel_requested_at) {
    const cancelled = await cancelQueuedBeforeSubmission(ctx, job);
    if (cancelled) {
      log('info', 'job cancelled before submission', { jobId: job.id });
      return;
    }
  }

  const input = job.input as {
    mode?: 'simple' | 'custom';
    prompt: string;
    lyrics?: string | null;
    styles?: string[];
    instrumental?: boolean;
    title?: string | null;
    energy: number;
    durationSeconds: number;
    voice?: VoiceChoice;
    dedication?: Dedication | null;
    bgm?: unknown;
  };

  /*
   * Background music (docs/BGM_STUDIO_PLAN.md): its choices make the intent
   * through a fixed template. The text model is asked only when the creator
   * added a note, and then only for English words to append — the template's
   * choices are never the model's to change.
   */
  const bgmParsed = input.bgm ? bgmRequest.safeParse(input.bgm) : null;
  const bgm = bgmParsed?.success ? bgmParsed.data : null;
  const template = bgm ? bgmIntent(bgm) : null;

  // ---- text model: turn the creator's description into validated parameters
  const cached = musicIntent.safeParse(job.resolved_params);
  const askText = !cached.success && !(template && !bgm!.note.trim());
  const intentResult = cached.success
    ? { status: 'ok' as const, intent: cached.data, requestId: null, repaired: false,
        usage: { costMinor: 0, costIsEstimate: true } }
    : !askText
      ? { status: 'ok' as const, intent: template!, requestId: null, repaired: false,
          usage: { costMinor: 0, costIsEstimate: true } }
    : await ctx.text.extractIntent({
    scene: 'daily_log', // The provider derives the real scene from styles.
    mode: input.mode ?? 'simple',
    // A song for somebody: the writer is told who and why, in the creator's
    // language (docs/GIFT_AND_SHARE_SPEC.md).
    prompt: withDedication(input.prompt, input.dedication),
    lyrics: input.mode === 'custom' ? (input.lyrics ?? null) : null,
    styles: input.styles ?? [],
    instrumental: input.instrumental ?? true,
    title: input.title ?? null,
    energy: input.energy,
    durationSeconds: input.durationSeconds,
  });

  if (askText) await recordCostEvent({
    jobId: job.id,
    providerId: ctx.text.providerId,
    providerKind: 'text',
    eventType: intentResult.status === 'ok' ? 'success' : 'failure',
    billable: true,
    costMinor: intentResult.usage.costMinor,
    isEstimate: intentResult.usage.costIsEstimate,
    usage: {
      promptTokens: intentResult.usage.promptTokens ?? null,
      completionTokens: intentResult.usage.completionTokens ?? null,
      requestId: intentResult.requestId,
    },
  });

  if (intentResult.status !== 'ok') {
    log('warn', 'intent extraction failed', {
      jobId: job.id,
      status: intentResult.status,
    });
    await failJob(ctx, {
      job,
      to: intentResult.status === 'refused' ? 'REJECTED' : 'FAILED',
      errorCode: intentResult.status === 'refused' ? 'text_model_refused' : 'text_model_failed',
      errorDetail: intentResult.status === 'failed' ? intentResult.code : intentResult.reason,
    });
    return;
  }

  // Server-side re-validation. AI-03: the model's output is data, and it never
  // reaches the music provider without passing our own schema. The creator's
  // own choices (duration, vocal mode, title) are re-imposed here rather than
  // trusted from the model.
  // Lyrics the model wrote (simple mode, vocals on) are the model's text, not
  // the creator's: they pass the same screen the creator's own lyrics pass at
  // the API. A refusal drops them rather than failing the job — the song is
  // still sung, the music service falls back to a wordless vocal line.
  let resolvedLyrics = input.instrumental === false ? (input.lyrics ?? intentResult.intent.lyrics ?? null) : null;
  if (resolvedLyrics && !input.lyrics && !checkPrompt(resolvedLyrics).allowed) {
    log('warn', 'model-written lyrics failed screening; dropped', { jobId: job.id });
    resolvedLyrics = null;
  }
  let lyricSource: 'intent' | 'retry' | null = resolvedLyrics && !input.lyrics ? 'intent' : null;
  /*
   * Vocals asked for and no words to sing: the intent came back without
   * lyrics, or its lyrics failed the screen. The engine would hum — a
   * 「有人声」 song with nothing to read (「花落听春雨」, product owner,
   * 2026-12-03). Ask the lyric writer once more, on its own, and hold its
   * words to the same screen a creator's lyrics pass. Only on a fresh intent:
   * a cached one already had its chance, and a retried job must not pay
   * twice. If this fails too, the song is still made, hummed, as before.
   */
  if (askText && input.instrumental === false && !resolvedLyrics && !input.lyrics && ctx.text.writeLyrics) {
    resolvedLyrics = await writeMissingLyrics(deps, job.id, {
      prompt: withDedication(input.prompt, input.dedication).trim() || (input.title ?? '').trim(),
      styles: input.styles ?? [],
      durationSeconds: input.durationSeconds,
    });
    if (resolvedLyrics) lyricSource = 'retry';
  }
  /*
   * What the model wrote for this person, held against the rules it was given
   * (LYRIC_CRAFT): digits, a missing or unreturned chorus, the wrong language,
   * lyrics sized for a different song. Measured, not enforced — the words are
   * sung either way — so how often production's models break each rule is a
   * count in the logs rather than a guess from the comparison briefs. Only on
   * a fresh intent, so a retried job is not counted twice; never the
   * creator's own words.
   */
  if (askText && resolvedLyrics && lyricSource) {
    await checkModelLyrics(deps, job.id, {
      lyrics: resolvedLyrics,
      source: lyricSource,
      // The language is the description's; a song described only by its title is asked in that.
      prompt: input.prompt.trim() || (input.title ?? ''),
      durationSeconds: input.durationSeconds,
    });
  }
  // A BGM keeps its template; a note's English words are appended to the brief.
  const base =
    template && !cached.success
      ? askText
        ? { ...template, brief: `${template.brief} ${intentResult.intent.brief}`.slice(0, 400) }
        : template
      : intentResult.intent;
  const parsed = musicIntent.safeParse({
    ...base,
    durationSeconds: input.durationSeconds,
    vocalMode: input.instrumental === false ? 'with_vocals' : 'instrumental',
    // The creator picked the voice; the model does not get a say in it. It is
    // not asked for one either, but a model that volunteered a different
    // value would otherwise quietly win over the person who chose.
    voice: input.voice ?? 'auto',
    lyrics: resolvedLyrics,
    title: input.title ?? base.title ?? null,
  });
  if (!parsed.success) {
    await failJob(ctx, { job, to: 'FAILED', errorCode: 'intent_schema_invalid' });
    return;
  }
  const intent = parsed.data;
  log('info', 'intent resolved', { jobId: job.id });

  // Cancellation may have arrived while the text model was running.
  const current = await getJob(job.id);
  if (!current || current.state !== 'QUEUED' || current.version !== job.version) return;
  if (current.cancel_requested_at) {
    await cancelQueuedBeforeSubmission(ctx, current);
    return;
  }

  // ---- music provider
  const attemptNo = await withTx(async (tx) => incrementAttempt(job.id, tx));
  const attempt = await withTx(async (tx) =>
    insertAttempt(
      {
        jobId: job.id,
        attemptNo,
        providerId: ctx.music.capabilities().providerId,
        providerModel: ctx.music.capabilities().model,
        // Redacted envelope: the brief, not the user's raw text (SEC-06).
        requestPayload: { intent: { ...intent, brief: intent.brief.slice(0, 200) } },
      },
      tx,
    ),
  );

  const result = await ctx.music.submit({
    intent,
    requestKey: job.provider_request_key,
    format: 'mp3',
  });

  switch (result.status) {
    case 'submitted': {
      await updateAttempt({
        attemptId: attempt.id,
        status: 'submitted',
        providerRequestId: result.providerRequestId,
      });
      await withTx(async (tx) => {
        await transitionJob(
          {
            jobId: job.id,
            expectedVersion: job.version,
            from: 'QUEUED',
            to: 'SUBMITTED',
            patch: { resolvedParams: intent as unknown as Record<string, unknown> },
          },
          tx,
        );
      });
      log('info', 'submitted to music provider', { jobId: job.id, attemptNo });
      break;
    }
    case 'completed': {
      await updateAttempt({
        attemptId: attempt.id,
        status: 'succeeded',
        providerRequestId: result.providerRequestId,
        finished: true,
      });
      const moved = await withTx(async (tx) =>
        transitionJob(
          {
            jobId: job.id,
            expectedVersion: job.version,
            from: 'QUEUED',
            to: 'SUBMITTED',
            patch: { resolvedParams: intent as unknown as Record<string, unknown> },
          },
          tx,
        ),
      );
      if (moved) {
        log('info', 'music provider completed', { jobId: job.id });
        await processAudio(deps, moved, intent, result.audio, attempt.id);
      }
      break;
    }
    case 'rejected': {
      await updateAttempt({ attemptId: attempt.id, status: 'rejected', errorCode: result.code, finished: true });
      await recordMusicCost(ctx, { job, attemptId: attempt.id, eventType: 'rejected' });
      // §6.1: a provider rejection is not the user's fault and costs no credit.
      await failJob(ctx, { job, to: 'REJECTED', errorCode: 'upstream_rejected', errorDetail: result.code });
      log('warn', 'music provider rejected', { jobId: job.id, code: result.code });
      break;
    }
    case 'failed': {
      await updateAttempt({ attemptId: attempt.id, status: 'failed', errorCode: result.code, finished: true });
      await recordMusicCost(ctx, { job, attemptId: attempt.id, eventType: 'failure' });
      await failJob(ctx, { job, to: 'FAILED', errorCode: 'upstream_failed', errorDetail: `${result.code}: ${result.message}`.slice(0, 500) });
      log('warn', 'music provider failed', { jobId: job.id, code: result.code, message: result.message.slice(0, 300) });
      break;
    }
    case 'unknown': {
      // GEN-06: the request may well have been accepted. Move to UNKNOWN and
      // verify by querying; never re-submit a possibly-billable request blind.
      await updateAttempt({ attemptId: attempt.id, status: 'unknown', errorCode: result.code });
      await withTx(async (tx) => {
        await transitionJob(
          {
            jobId: job.id,
            expectedVersion: job.version,
            from: 'QUEUED',
            to: 'UNKNOWN',
            patch: {
              resolvedParams: intent as unknown as Record<string, unknown>,
              errorCode: result.code,
            },
          },
          tx,
        );
      });
      log('warn', 'submission outcome unknown, entering verification', { jobId: job.id, code: result.code });
      break;
    }
  }
}

/**
 * SUBMITTED / UNKNOWN / PROCESSING → terminal.
 *
 * Always queries by the stable request key, so verifying an UNKNOWN job cannot
 * accidentally start a second generation.
 */
async function pollJob(deps: PipelineDeps, job: JobRow): Promise<void> {
  const { ctx, log } = deps;
  const caps = ctx.music.capabilities();

  if (!caps.supportsStatusQuery) {
    // Without a status query there is nothing safe to do but wait for the
    // provider's webhook; the reconciler will time the job out eventually.
    await deferJobStep(job, 30);
    return;
  }

  const attempt = await latestAttempt(job.id);
  const result = await ctx.music.poll({
    requestKey: job.provider_request_key,
    providerRequestId: attempt?.provider_request_id ?? null,
  });

  const intent = job.resolved_params
    ? (musicIntent.safeParse(job.resolved_params).data ?? null)
    : null;

  switch (result.status) {
    case 'pending':
      await deferJobStep(job, 5);
      return;

    case 'not_found': {
      if (job.state === 'UNKNOWN' && job.error_code === 'upstream_429' && caps.supportsIdempotencyKey &&
          Date.now() - job.created_at.getTime() < ctx.config.JOB_UPSTREAM_DEADLINE_SECONDS * 1000) {
        // Only retry after the provider confirms absence, with the SAME key.
        // A timeout/5xx remains ambiguous and keeps its existing verification policy.
        await withTx((tx) => transitionJob({
          jobId: job.id, expectedVersion: job.version, from: 'UNKNOWN', to: 'QUEUED',
          patch: { errorCode: 'capacity_wait', nextRunInSeconds: Math.min(120, 15 * 2 ** Math.min(3, job.attempt_count - 1)) },
        }, tx));
        if (attempt) await updateAttempt({ attemptId: attempt.id, status: 'failed', errorCode: 'upstream_429', finished: true });
        log('info', 'upstream busy; verified absent and queued for retry', { jobId: job.id });
        return;
      }
      if (job.state === 'UNKNOWN') {
        // Verified: the provider never accepted it. Safe to fail and refund —
        // this is exactly the evidence GEN-06 requires before acting.
        await failJob(ctx, {
          job,
          to: 'FAILED',
          errorCode: 'upstream_no_record',
          errorDetail: 'provider has no record of this request key',
        });
        log('info', 'verification found no upstream record; credit released', { jobId: job.id });
      }
      await deferJobStep(job, 10);
      return;
    }

    case 'completed': {
      log('info', 'music provider completed', { jobId: job.id });
      if (!intent) {
        await failJob(ctx, { job, to: 'FAILED', errorCode: 'missing_resolved_params' });
        log('warn', 'generation failed', { jobId: job.id, code: 'missing_resolved_params' });
        return;
      }
      if (attempt) {
        await updateAttempt({ attemptId: attempt.id, status: 'succeeded', finished: true });
      }
      await processAudio(deps, job, intent, result.audio, attempt?.id ?? null);
      return;
    }

    case 'rejected': {
      if (attempt) await updateAttempt({ attemptId: attempt.id, status: 'rejected', errorCode: result.code, finished: true });
      await recordMusicCost(ctx, { job, attemptId: attempt?.id ?? null, eventType: 'rejected' });
      await failJob(ctx, { job, to: 'REJECTED', errorCode: 'upstream_rejected', errorDetail: result.code });
      log('warn', 'music provider rejected', { jobId: job.id, code: result.code });
      return;
    }

    case 'failed': {
      if (attempt) await updateAttempt({ attemptId: attempt.id, status: 'failed', errorCode: result.code, finished: true });
      await recordMusicCost(ctx, { job, attemptId: attempt?.id ?? null, eventType: 'failure' });
      await failJob(ctx, { job, to: 'FAILED', errorCode: 'upstream_failed', errorDetail: `${result.code}: ${result.message}`.slice(0, 500) });
      log('warn', 'music provider failed', { jobId: job.id, code: result.code, message: result.message.slice(0, 300) });
      return;
    }
  }
}

/**
 * Fetch → quarantine → verify → deliver.
 *
 * Audio is written to the quarantine zone and checked before anything reaches
 * the user's library (AI-07). A file that fails the checks never becomes
 * downloadable and never consumes a credit.
 */
async function processAudio(
  deps: PipelineDeps,
  job: JobRow,
  intent: MusicIntent,
  audioRef: MusicAudioRef,
  attemptId: string | null,
): Promise<void> {
  const { ctx, owner, log } = deps;

  const processing = await withTx(async (tx) =>
    transitionJob({ jobId: job.id, expectedVersion: job.version, from: job.state, to: 'PROCESSING' }, tx),
  );
  // Another worker or a webhook already took this job forward.
  if (!processing) return;

  // The download and the audio checks can take a while; keep the lease alive
  // rather than holding a database transaction open (GEN-05).
  await extendLease({ jobId: job.id, owner, leaseSeconds: ctx.config.JOB_LEASE_SECONDS });

  let buffer: Buffer;
  try {
    if (audioRef.kind === 'buffer') {
      buffer = audioRef.buffer!;
    } else {
      // SEC-05: only the provider's allow-listed hosts, https only, size and
      // time capped, redirects refused.
      const hosts =
        ctx.music instanceof HttpMusicProvider
          ? ctx.music.allowedAudioHosts()
          : [];
      const maxBytes = ctx.music instanceof HttpMusicProvider ? ctx.music.maxAudioBytes() : 25 * 1024 * 1024;
      buffer = await fetchAudio(audioRef.url!, {
        allowedHosts: hosts,
        maxBytes,
        timeoutMs: ctx.config.MUSIC_TIMEOUT_MS,
        // Production permits HTTP only to the configured Spark IP, never private addresses.
        allowInsecureSelfHosted: ctx.config.MUSIC_ALLOW_INSECURE_SELF_HOSTED,
        allowPrivateAddresses: ctx.config.mode !== 'production',
      });
    }
  } catch (err) {
    await recordMusicCost(ctx, { job: processing, attemptId, eventType: 'failure' });
    await failJob(ctx, {
      job: processing,
      to: 'FAILED',
      errorCode: 'audio_fetch_failed',
      errorDetail: (err as Error).message,
    });
    log('warn', 'audio fetch failed', { jobId: job.id, code: 'audio_fetch_failed' });
    return;
  }

  // Raw provider output lands in the quarantine zone first — a bucket the
  // delivery path cannot read from.
  const attempt = await latestAttempt(job.id);
  await ctx.storage.put({
    zone: 'quarantine',
    key: quarantineKey(job.id, attempt?.attempt_no ?? 1),
    body: buffer,
    contentType: audioRef.format === 'wav' ? 'audio/wav' : 'audio/mpeg',
  });
  log('info', 'audio quarantined', { jobId: job.id });

  const check = await ctx.audio.checkOutput(buffer, {
    expectedDurationSeconds: intent.durationSeconds,
    durationToleranceMs: ctx.config.AUDIO_DURATION_TOLERANCE_MS,
    minMeanVolumeDb: ctx.config.AUDIO_MIN_MEAN_VOLUME_DB,
    minBytes: ctx.config.AUDIO_MIN_BYTES,
  });

  if (!check.ok) {
    log('warn', 'output check failed', { jobId: job.id, failures: check.failures });
    // The upstream call still cost money even though we will not deliver it.
    await recordMusicCost(ctx, { job: processing, attemptId, eventType: 'failure' });
    await failJob(ctx, {
      job: processing,
      to: 'REJECTED',
      errorCode: 'output_check_failed',
      errorDetail: check.failures.join(','),
    });
    return;
  }
  log('info', 'audio verified', { jobId: job.id });

  // GEN-09: the credit was already given back (a verification timeout, or a
  // failure the user was refunded for) and the result has only now arrived.
  // The user must not be charged a second time.
  const refunded = await query<{ id: string }>(
    `SELECT id FROM ledger_entries
      WHERE job_id = ? AND entry_type IN ('release', 'compensate') LIMIT 1`,
    [job.id],
  );
  if (refunded.length > 0) {
    await recordMusicCost(ctx, { job: processing, attemptId, eventType: 'late_success' });
    await handleLateResult(ctx, { job: processing, trackId: processing.track_id });
    log('warn', 'late upstream success after compensation; user not re-charged', { jobId: job.id });
    return;
  }

  const delivered = await deliver(ctx, {
    job: processing,
    intent,
    audio: buffer,
    format: audioRef.format,
    durationMs: check.probe?.durationMs ?? intent.durationSeconds * 1000,
    providerRequestId: audioRef.providerRequestId,
  });

  if (delivered) {
    await recordMusicCost(ctx, { job: processing, attemptId, eventType: 'success' });
    log('info', 'delivered', { jobId: job.id, trackId: delivered.trackId });

    // Automatic sync: a durable job aligns the song after delivery and
    // applies the result itself (lyric-sync.ts), so delivery does not wait
    // for the aligner and a pod roll does not lose the alignment. If the job
    // cannot be queued, the song is aligned here as before: the song is
    // already delivered, and nothing about its sync may undo that.
    if (intent.lyrics && intent.vocalMode === 'with_vocals' && (await autoSyncFor(ctx, job.user_id))) {
      const queued = await (async () => {
        const master = await getMasterAsset(delivered.trackId);
        if (!master) return false;
        await enqueueLyricSync({ trackId: delivered.trackId, masterSha: master.sha256, lyrics: intent.lyrics!, trigger: 'delivery' });
        return true;
      })().catch((err) => {
        log('warn', 'lyric sync could not be queued', { jobId: job.id, error: (err as Error).message });
        return false;
      });
      if (queued) {
        log('info', 'lyric sync queued', { jobId: job.id, trackId: delivered.trackId });
        return;
      }
      log('warn', 'aligning during delivery instead', { jobId: job.id, trackId: delivered.trackId });
    }

    // Synced lyrics: line timings for songs with lyrics. With no real
    // vocal-sync model configured this is the estimator, labelled as such;
    // failure never affects delivery itself.
    if (intent.lyrics && intent.vocalMode === 'with_vocals') {
      const method = await alignerFor(ctx, job.user_id);
      const alignment = await ctx.alignment.align({
        ...(method ? { method } : {}),
        lyrics: intent.lyrics,
        /*
         * The probed length of the file, not the length that was requested.
         *
         * `deliver` above already uses `check.probe` for exactly this reason —
         * the encoder cannot land on 120.000s, and the pipeline accepts
         * anything within AUDIO_DURATION_TOLERANCE_MS (750ms) of the request.
         * The estimator lays the lines across whatever length it is handed, so
         * handing it the request meant the whole lyric timeline was scaled to
         * a song of a slightly different length than the one playing, drifting
         * further out the longer the song ran.
         */
        durationSeconds: (check.probe?.durationMs ?? intent.durationSeconds * 1000) / 1000,
        providerRequestId: audioRef.providerRequestId,
      });
      if (alignment.status === 'ok') {
        if (alignment.fallbackReason) {
          log('warn', 'lyric alignment fell back to an estimate', {
            jobId: job.id,
            trackId: delivered.trackId,
            reason: alignment.fallbackReason,
          });
        }
        // Why it is an estimate stays with the song (the log is kept 15 days;
        // a customer reports a song weeks later): docs/LYRIC_ALIGNMENT.md.
        const timings = alignment.fallbackReason
          ? { ...alignment.timings, fallbackReason: alignment.fallbackReason.slice(0, 200) }
          : alignment.timings;
        // Not unconditional: the owner may have saved a correction, or deleted
        // the song, while the aligner was busy (storeDeliveredLyricTimings).
        const written = await storeDeliveredLyricTimings({ trackId: delivered.trackId, lyrics: intent.lyrics, timings }).catch(
          (err) => {
            log('warn', 'lyric timing storage failed', { jobId: job.id, error: (err as Error).message });
            return null;
          },
        );
        if (written === false) {
          log('info', 'lyric timing kept: the song changed while it was aligned', { jobId: job.id, trackId: delivered.trackId });
        }
      } else {
        log('warn', 'lyric alignment failed; lyrics will display unsynced', {
          jobId: job.id,
          reason: alignment.reason,
        });
      }
    }
  }
}

/** Whether this owner's new songs go through the automatic sync queue (LYRIC_AUTO_SYNC). */
async function autoSyncFor(ctx: AppContext, ownerId: string): Promise<boolean> {
  const mode = ctx.config.LYRIC_AUTO_SYNC;
  if (mode === 'all') return true;
  if (mode !== 'staff') return false;
  const role = (await getUser(ownerId).catch(() => undefined))?.role;
  // Unknown (the lookup failed) is not staff: the song is aligned during delivery, as for anyone.
  return role === 'admin' || role === 'support';
}

/** Which reader counted a Japanese line's morae; stored with every result it made. */
const JA_READER = 'kuromoji-ipadic+lyric-table-1';
/** Which reader gave a Chinese line's last final (zh-finals.ts); stored likewise. */
const ZH_READER = 'pinyin-pro-3.29+syllable-finals-1';

/**
 * The writing-rule check on lyrics a model wrote (see the call site), logged
 * and kept on the job as `lyric_check` (migration 0049). Japanese lyrics are
 * also counted in morae (docs/LYRIC_MORA_SPEC.md), Chinese checked for end
 * rhyme (docs/LYRICS_MODEL.md); a reader that fails leaves
 * the result marked unchecked, with why, rather than guessed. Never throws:
 * a measurement must not cost anyone their song.
 */
async function checkModelLyrics(
  { ctx, log, readJapanese = readJapaneseLines }: PipelineDeps,
  jobId: string,
  req: { lyrics: string; source: 'intent' | 'retry'; prompt: string; durationSeconds: number },
): Promise<void> {
  const secondsPerLine = ctx.config.LYRIC_SECONDS_PER_LINE;
  const lines = sungLyricLines(req.lyrics);
  const lang = lyricLanguage(lines.join('\n'));
  const failed = checkLyricCraft({ prompt: req.prompt, durationSeconds: req.durationSeconds }, req.lyrics, secondsPerLine)
    .filter((c) => !c.ok)
    .map((c) => c.check as string);
  const record: Record<string, unknown> = { version: 1, source: req.source, lang, failed };
  if (lang === 'ja') {
    try {
      const readings = await readJapanese(lines);
      const morae = checkMorae(req.lyrics, new Map(lines.map((l, i) => [l, readings[i] ?? ''])), { secondsPerLine });
      failed.push(...morae.checks.filter((c) => !c.ok).map((c) => c.check));
      record['morae'] = { reader: JA_READER, lines: morae.lines, unread: morae.unread };
    } catch (err) {
      record['unchecked'] = `japanese reader failed: ${String(err).slice(0, 200)}`;
      log('warn', 'japanese lyrics not counted in morae', { jobId, error: String(err) });
    }
  }
  if (lang === 'zh') {
    // Chinese end rhyme (LYRIC_CRAFT: "natural end rhyme"), by 十三辙 group.
    try {
      const finals = await chineseLineFinals(lines);
      const known = new Map<string, string>();
      lines.forEach((l, i) => {
        const f = finals[i];
        if (f) known.set(l, f);
      });
      const rhyme = checkRhyme(req.lyrics, known);
      failed.push(...rhyme.checks.filter((c) => !c.ok).map((c) => c.check));
      record['rhyme'] = { reader: ZH_READER, lines: rhyme.lines, unread: rhyme.unread };
    } catch (err) {
      record['unchecked'] = `chinese reader failed: ${String(err).slice(0, 200)}`;
      log('warn', 'chinese lyrics not checked for rhyme', { jobId, error: String(err) });
    }
  }
  if (failed.length) {
    log('info', 'model-written lyrics break craft rules', { jobId, source: req.source, lines: lines.length, failed });
  }
  await execute(`UPDATE generation_jobs SET lyric_check = ? WHERE id = ?`, [JSON.stringify(record), jobId]).catch(
    (err: unknown) => log('warn', 'lyric check not recorded', { jobId, error: String(err) }),
  );
}

/** The second ask for words (see the call site). Null on any failure; never throws. */
async function writeMissingLyrics(
  { ctx, log }: Pick<PipelineDeps, 'ctx' | 'log'>,
  jobId: string,
  req: { prompt: string; styles: string[]; durationSeconds: number },
): Promise<string | null> {
  if (!req.prompt || !ctx.text.writeLyrics) return null;
  let result: Awaited<ReturnType<NonNullable<typeof ctx.text.writeLyrics>>>;
  try {
    result = await ctx.text.writeLyrics(req);
  } catch (err) {
    log('warn', 'lyric retry threw; the song will be hummed', { jobId, error: String(err) });
    return null;
  }
  const words = result.status === 'ok' ? result.lyrics.trim() : '';
  const clean = words !== '' && checkLyrics(words).allowed;
  // The ledger of spend is not worth the song: a failed write is logged, not thrown.
  await recordCostEvent({
    jobId,
    providerId: ctx.text.providerId,
    providerKind: 'text',
    eventType: clean ? 'success' : result.status === 'failed' ? 'failure' : 'rejected',
    billable: true,
    costMinor: result.usage.costMinor,
    isEstimate: result.usage.costIsEstimate,
    usage: {
      purpose: 'lyric_retry',
      promptTokens: result.usage.promptTokens ?? null,
      completionTokens: result.usage.completionTokens ?? null,
      requestId: result.requestId,
    },
  }).catch((err: unknown) => log('warn', 'lyric retry cost not recorded', { jobId, error: String(err) }));
  log(clean ? 'info' : 'warn', clean ? 'lyrics written on retry' : 'lyric retry gave no usable words; the song will be hummed', {
    jobId,
    status: result.status,
  });
  return clean ? words : null;
}
