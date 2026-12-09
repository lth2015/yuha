import { checkLyricCraft } from '@yuha/contracts';
import { query } from './pool.js';

/**
 * What "a generation succeeded" means, measured four ways
 * (docs/GENERATION_QUALITY_SPEC.md).
 *
 * The console had one figure, delivered ÷ finished, so a song half as long
 * as asked for, with its lyrics on an estimated timeline, deleted by its
 * owner a minute later, counted as a success. These separate the provider
 * answering from the song being whole from the person keeping it.
 */
export interface QualityMetric {
  numerator: number;
  denominator: number;
  /** Up to five job ids that missed, newest first. */
  misses: string[];
}

export interface QualityReport {
  /** Delivered ÷ (delivered + failed + refused). A person's cancellation is not a generation outcome. */
  completion: QualityMetric;
  /** Delivered with a master file of non-zero size and length ÷ delivered. */
  playable: QualityMetric;
  /** Both of the next two (instrumentals need only the first) ÷ delivered. */
  complete: QualityMetric;
  /** Master at least 90% of the asked length ÷ delivered. */
  length: QualityMetric;
  /** Sung songs whose timeline is aligned or corrected ÷ sung songs delivered. */
  lyricsAligned: QualityMetric;
  /** Delivered at least 24 h ago and still kept, with no problem report ÷ those delivered at least 24 h ago. */
  approval: QualityMetric;
  /**
   * Why the sung songs that missed `lyricsAligned` missed it, by the first
   * word of the aligner's reason (the rest — a coverage figure, a status
   * body — differs per song). `deleted`: the song was deleted (its words go
   * with it). `no_lyrics`: sung with no words to align — the text model wrote
   * none, or they failed screening, and the song was sung wordless.
   * `no_timing`: there were words, and nothing could be stored at all.
   * Past the eighth reason the rest are summed as `other`, so the counts
   * always add up to the misses.
   * `not_recorded`: an estimate with no reason, which is a song made before
   * reasons were kept, or the estimator being the only aligner configured.
   */
  lyricsFallback: Array<{ reason: string; n: number }>;
  /**
   * "Align it again" (migration 0035) over the same span: how often owners
   * asked, and how the aligner did with the song's own audio — what turning
   * it on is supposed to buy, measured rather than assumed.
   */
  lyricProposals: { asked: number; aligned: number; heardTooLittle: number; failed: number };
  /**
   * The AI scene MV (migration 0036), for watching the internal test: started
   * in the window, how they ended, why the failures failed, and the median
   * minutes from start to ready. Drafts nobody started are not counted.
   */
  sceneMvs: {
    started: number;
    ready: number;
    failed: number;
    cancelled: number;
    inProgress: number;
    failures: { reason: string; n: number }[];
    medianMinutesToReady: number | null;
  };
  /**
   * AI BGM (jobs with `input.bgm`) by the style asked for: delivered and
   * failed-or-refused, most failures first. One style the engine cannot make
   * fails every time while the others pass, and the overall completion figure
   * hides that.
   */
  bgmByGenre: Array<{ genre: string; delivered: number; failed: number }>;
  /**
   * Delivered sung songs whose words the model wrote (simple mode, no lyrics
   * from the creator) that follow every LYRIC_CRAFT rule ÷ those songs. The
   * creator's own lyrics are never judged. Measured on the words the song
   * was delivered with; nothing is refused on its account.
   */
  lyricCraft: QualityMetric;
  /** The rules those songs broke, most often first. */
  lyricCraftBroken: Array<{ rule: string; n: number }>;
  /**
   * Songs the worker could not fully check (its Japanese or Chinese reader
   * failed; `generation_jobs.lyric_check.unchecked`). In neither side of
   * `lyricCraft`: what it could not read is unknown, not passing.
   */
  lyricCraftUnchecked: number;
}

/** How long a song must have existed before keeping it says anything. */
const SETTLE_HOURS = 24;
const LENGTH_FLOOR = 0.9;
/** The rules only the worker can judge (it holds the Japanese and Chinese readers); read from the kept result. */
const WORKER_RULES = new Set(['even morae', 'morae per line', 'chorus rhyme']);

/** The worker's kept check; a row that does not parse is read as none, not allowed to blank the whole card. */
function keptCheck(v: unknown): { failed?: string[]; unchecked?: string } | null {
  if (v == null) return null;
  if (typeof v !== 'string') return v as { failed?: string[]; unchecked?: string };
  try {
    return JSON.parse(v) as { failed?: string[]; unchecked?: string };
  } catch {
    return null;
  }
}

interface Row {
  id: string;
  state: string;
  input: unknown;
  finished_at: Date;
  track_id: string | null;
  deleted_at: Date | null;
  timing: string | null;
  fallback: string | null;
  has_lyrics: number;
  lyrics: string | null;
  lyric_check: unknown;
  byte_size: number | null;
  duration_ms: number | null;
  reports: number;
}

function metric(): QualityMetric {
  return { numerator: 0, denominator: 0, misses: [] };
}

function count(m: QualityMetric, ok: boolean, id: string): void {
  m.denominator += 1;
  if (ok) m.numerator += 1;
  else if (m.misses.length < 5) m.misses.push(id);
}

/**
 * The report over jobs that ended in the last `hours`. With `buildSha`, only
 * jobs that build created; `null` is "all", whatever made them. Approval looks
 * at songs delivered between `hours + 24` and 24 hours ago, the same span
 * shifted back by the time it takes for keeping a song to mean something.
 */
export async function qualityReport(params: {
  hours: number;
  buildSha?: string | null;
  /** LYRIC_SECONDS_PER_LINE, which sizes the lyric length rule. */
  lyricSecondsPerLine?: number;
}): Promise<QualityReport> {
  const build = params.buildSha ? `AND j.build_sha = ?` : '';
  const rows = await query<Row>(
    `SELECT j.id, j.state, j.input, j.finished_at, t.id AS track_id, t.deleted_at,
            JSON_UNQUOTE(JSON_EXTRACT(t.lyric_timings, '$.source')) AS timing,
            JSON_UNQUOTE(JSON_EXTRACT(t.lyric_timings, '$.fallbackReason')) AS fallback,
            (t.lyrics IS NOT NULL AND t.lyrics <> '') AS has_lyrics, t.lyrics, j.lyric_check,
            a.byte_size, a.duration_ms,
            (SELECT COUNT(*) FROM issue_reports r WHERE r.track_id = t.id) AS reports
       FROM generation_jobs j
       LEFT JOIN tracks t ON t.id = j.track_id
       LEFT JOIN (SELECT track_id, MAX(byte_size) AS byte_size, MAX(duration_ms) AS duration_ms
                    FROM asset_versions WHERE kind = 'master' GROUP BY track_id) a ON a.track_id = t.id
      WHERE j.state IN ('DELIVERED','FAILED','REJECTED')
        AND j.finished_at >= UTC_TIMESTAMP(3) - INTERVAL ? HOUR
        ${build}
      ORDER BY j.finished_at DESC
      LIMIT 20000`,
    params.buildSha ? [params.hours + SETTLE_HOURS, params.buildSha] : [params.hours + SETTLE_HOURS],
  );

  const now = Date.now();
  const windowStart = now - params.hours * 3_600_000;
  const settled = now - SETTLE_HOURS * 3_600_000;
  const report: QualityReport = {
    completion: metric(),
    playable: metric(),
    complete: metric(),
    length: metric(),
    lyricsAligned: metric(),
    approval: metric(),
    lyricsFallback: [],
    lyricProposals: { asked: 0, aligned: 0, heardTooLittle: 0, failed: 0 },
    sceneMvs: { started: 0, ready: 0, failed: 0, cancelled: 0, inProgress: 0, failures: [], medianMinutesToReady: null },
    bgmByGenre: [],
    lyricCraft: metric(),
    lyricCraftBroken: [],
    lyricCraftUnchecked: 0,
  };
  const reasons = new Map<string, number>();
  const broken = new Map<string, number>();

  for (const r of rows) {
    const finished = r.finished_at.getTime();
    const delivered = r.state === 'DELIVERED';
    const input = (typeof r.input === 'string' ? JSON.parse(r.input) : r.input) as {
      durationSeconds?: number;
      instrumental?: boolean;
      mode?: string;
      prompt?: string;
      title?: string | null;
      lyrics?: string | null;
    };

    // Approval runs on its own, shifted window.
    if (delivered && finished <= settled && finished >= windowStart - SETTLE_HOURS * 3_600_000) {
      count(report.approval, !!r.track_id && !r.deleted_at && Number(r.reports) === 0, r.id);
    }
    if (finished < windowStart) continue;

    count(report.completion, delivered, r.id);
    if (!delivered) continue;

    const playable = Number(r.byte_size ?? 0) > 0 && Number(r.duration_ms ?? 0) > 0;
    count(report.playable, playable, r.id);

    const asked = (input.durationSeconds ?? 0) * 1000;
    const longEnough = playable && (asked === 0 || Number(r.duration_ms) >= asked * LENGTH_FLOOR);
    count(report.length, longEnough, r.id);

    const sung = input.instrumental === false;
    const aligned = r.timing === 'aligned' || r.timing === 'corrected';
    if (sung) count(report.lyricsAligned, aligned, r.id);
    if (sung && !aligned) {
      // A recorded reason first; then a song whose words went with its
      // deletion (an account deleted, an unclaimed trial expired).
      const why = r.fallback
        ? r.fallback.split(/[\s:=]/)[0]!
        : !r.track_id || r.deleted_at
          ? 'deleted'
          : !Number(r.has_lyrics)
            ? 'no_lyrics'
            : r.timing == null
              ? 'no_timing'
              : 'not_recorded';
      reasons.set(why, (reasons.get(why) ?? 0) + 1);
    }

    count(report.complete, longEnough && (!sung || aligned), r.id);

    const modelWrote = sung && input.mode !== 'custom' && !input.lyrics?.trim() && !!r.lyrics?.trim() && !r.deleted_at;
    if (modelWrote) {
      const failed = checkLyricCraft(
        { prompt: input.prompt?.trim() || (input.title ?? ''), durationSeconds: input.durationSeconds ?? 0 },
        r.lyrics!,
        params.lyricSecondsPerLine,
      ).filter((c) => !c.ok).map((c) => c.check as string);
      // Morae are not re-read here: the worker read them once and kept the
      // result on the job (docs/LYRIC_MORA_SPEC.md §6).
      const kept = keptCheck(r.lyric_check);
      if (kept?.unchecked) {
        report.lyricCraftUnchecked += 1;
        continue;
      }
      for (const rule of kept?.failed ?? []) if (WORKER_RULES.has(rule)) failed.push(rule);
      count(report.lyricCraft, failed.length === 0, r.id);
      for (const rule of failed) broken.set(rule, (broken.get(rule) ?? 0) + 1);
    }
  }
  report.lyricCraftBroken = [...broken]
    .map(([rule, n]) => ({ rule, n }))
    .sort((a, b) => b.n - a.n || a.rule.localeCompare(b.rule));
  const asked = await query<{ status: string; failure: string | null; n: number }>(
    `SELECT status, failure, COUNT(*) AS n FROM lyric_proposals
      WHERE created_at >= UTC_TIMESTAMP(3) - INTERVAL ? HOUR GROUP BY status, failure`,
    [params.hours],
  );
  const sum = (pick: (r: { status: string; failure: string | null }) => boolean) =>
    asked.filter(pick).reduce((n, r) => n + Number(r.n), 0);
  report.lyricProposals = {
    asked: sum(() => true),
    aligned: sum((r) => r.status === 'ready'),
    heardTooLittle: sum((r) => r.failure === 'low_coverage'),
    failed: sum((r) => r.status === 'failed' && r.failure !== 'low_coverage'),
  };

  const mvs = await query<{ status: string; failure: string | null; minutes: number | null }>(
    `SELECT status, failure,
            CASE WHEN status = 'ready' THEN TIMESTAMPDIFF(SECOND, queued_at, finished_at) / 60 END AS minutes
       FROM scene_mvs WHERE queued_at IS NOT NULL AND queued_at >= UTC_TIMESTAMP(3) - INTERVAL ? HOUR`,
    [params.hours],
  );
  const failures = new Map<string, number>();
  for (const m of mvs) if (m.status === 'failed') failures.set(m.failure ?? 'unknown', (failures.get(m.failure ?? 'unknown') ?? 0) + 1);
  const minutes = mvs.filter((m) => m.status === 'ready' && m.minutes !== null).map((m) => Number(m.minutes)).sort((a, b) => a - b);
  const mid = minutes.length ? (minutes[(minutes.length - 1) >> 1]! + minutes[minutes.length >> 1]!) / 2 : null;
  report.sceneMvs = {
    started: mvs.length,
    ready: mvs.filter((m) => m.status === 'ready').length,
    failed: mvs.filter((m) => m.status === 'failed').length,
    cancelled: mvs.filter((m) => m.status === 'cancelled').length,
    inProgress: mvs.filter((m) => ['queued', 'generating', 'composing'].includes(m.status)).length,
    failures: [...failures].map(([reason, n]) => ({ reason, n })).sort((a, b) => b.n - a.n || a.reason.localeCompare(b.reason)),
    medianMinutesToReady: mid === null ? null : Math.round(mid),
  };

  const bgm = await query<{ genre: string | null; delivered: number; failed: number }>(
    `SELECT JSON_UNQUOTE(JSON_EXTRACT(input, '$.bgm.genre')) AS genre,
            SUM(state = 'DELIVERED') AS delivered, SUM(state IN ('FAILED', 'REJECTED')) AS failed
       FROM generation_jobs
      WHERE JSON_TYPE(JSON_EXTRACT(input, '$.bgm')) = 'OBJECT'
        AND state IN ('DELIVERED', 'FAILED', 'REJECTED')
        AND finished_at >= UTC_TIMESTAMP(3) - INTERVAL ? HOUR
      GROUP BY genre`,
    [params.hours],
  );
  report.bgmByGenre = bgm
    .map((b) => ({ genre: b.genre ?? 'unknown', delivered: Number(b.delivered), failed: Number(b.failed) }))
    .sort((a, b) => b.failed - a.failed || a.genre.localeCompare(b.genre));

  const ranked = [...reasons].map(([reason, n]) => ({ reason, n })).sort((a, b) => b.n - a.n || a.reason.localeCompare(b.reason));
  report.lyricsFallback = ranked.slice(0, 8);
  const rest = ranked.slice(8).reduce((sum, r) => sum + r.n, 0);
  if (rest) report.lyricsFallback.push({ reason: 'other', n: rest });
  return report;
}
