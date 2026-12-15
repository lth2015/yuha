import { DeletionQueue } from '../components/admin/DeletionQueue';
import { useCallback, useEffect, useState } from 'react';
import { Link, NavLink, useParams } from 'react-router-dom';
import { apiFetch } from '../lib/api';
import { useI18n } from '../lib/i18n';
import { formatMoney, formatJst, useSession } from '../lib/session';
import { NetxSwitch } from '../components/admin/NetxSwitch';
import { CreditReset } from '../components/admin/CreditReset';
import { LyricRealign } from '../components/admin/LyricRealign';
import { IssueQueue } from '../components/admin/IssueQueue';
import { Badge, ErrorNotice, Loading } from '../components/common';
import { CustomerConsole } from '../components/CustomerConsole';
import { HeldOrderConsole } from '../components/HeldOrderConsole';
import { StablecoinConsole } from '../components/StablecoinConsole';
import { Dashboard } from '../components/admin/Dashboard';
import { OrdersPanel } from '../components/admin/OrdersPanel';
import { AuditPanel } from '../components/admin/AuditPanel';
import { OfficialBgmManager } from '../components/admin/OfficialBgmManager';

/** A staff role in the reader's language; nothing for a role not yet known (still loading) or not staff. */
function roleLabel(role: string | undefined): string | null {
  return role === 'admin' ? 'admin.ops.role.admin' : role === 'support' ? 'admin.ops.role.support' : null;
}

interface Measured {
  value: number | null;
  n: number;
  unavailableReason: string | null;
}

type QualityMetric = { numerator: number; denominator: number; misses: string[] };
type QualityReport = Record<'completion' | 'playable' | 'complete' | 'length' | 'lyricsAligned' | 'approval' | 'lyricCraft', QualityMetric> & {
  /** Why sung songs missed lyricsAligned, by the reason's first word (packages/db/src/quality.ts). */
  lyricsFallback?: Array<{ reason: string; n: number }>;
  lyricProposals?: { asked: number; aligned: number; heardTooLittle: number; failed: number };
  sceneMvs?: { started: number; ready: number; failed: number; cancelled: number; inProgress: number; failures: { reason: string; n: number }[]; medianMinutesToReady: number | null };
  /** AI BGM delivered/failed by the style asked for, most failures first. */
  bgmByGenre?: Array<{ genre: string; delivered: number; failed: number }>;
  /** LYRIC_CRAFT rules broken by model-written lyrics, most often first. */
  lyricCraftBroken?: Array<{ rule: string; n: number }>;
  /** Japanese songs whose morae the worker could not count: neither passing nor failing. */
  lyricCraftUnchecked?: number;
};
/** Failures in a row, with no delivery since, that mean the engine is down rather than unlucky. */
const ENGINE_DOWN_AFTER = 3;
const QUALITY_ROWS = ['completion', 'playable', 'complete', 'length', 'lyricsAligned', 'approval', 'lyricCraft'] as const;

interface Overview {
  mode: string;
  build?: { sha: string | null; startedAt: string };
  /** Which note heads the operations page: simulated data, or estimated costs. */
  disclaimer: 'demo' | 'estimates';
  operations: {
    jobsByState: Record<string, number>;
    oldestPendingOutboxSeconds: number | null;
    webhookBacklog: number;
    staleUnknownJobs: number;
    /** Null when the queue is SQS: its dead letters are not countable from here. */
    deadLetteredMessages: number | null;
    ledgerDiscrepancies: number;
    /** Every feature switch, effective state, and why one is off (config or an operator). */
    switches?: Array<{ name: string; on: boolean; cause: 'config' | 'runtime' | 'both' | null; reason: string | null; changedAt: string | null }>;
    /** Which accounts disagree, on which counter (at most 20 batches). */
    ledgerDrift?: Array<{ userId: string; email: string | null; batchId: string; counter: 'granted' | 'reserved' | 'consumed'; recorded: number; ledger: number }>;
    /** Published songs by plays. Staff only; never on a customer's track view. */
    listening?: { plays7d: number; top: Array<{ trackId: string; title: string; plays: number }> };
    /** Payments a sweep settled because the webhook never came, and failed repairs (7 days). */
    paymentRepairs?: { checkouts7d: number; subscriptions7d: number; failed7d: number };
    /** What crashed in visitors' browsers in the last 7 days, grouped (POST /v1/client-errors). */
    clientErrors?: { total7d: number; groups: Array<{ message: string; route: string; component: string | null; count: number; lastAt: string }> };
    technicalSuccessRate: Measured;
    budgetSpentTodayMinor: number;
    generationFailures: Array<{ code: string; state: string; count: number }>;
    /** Engine failures after the newest delivery (packages/db/src/reporting.ts). */
    failingSinceDelivery?: { count: number; lastDeliveredAt: string | null };
    /** The logic rules (docs/agents/CODEX_COLLABORATION.md). */
    invariants?: Array<{ name: string; rule: string; count: number; sample: string[] }>;
    /** docs/GENERATION_QUEUE_SPEC.md */
    queue?: {
      providerId: string;
      concurrency: number;
      queueDeadlineSeconds: number;
      running: number;
      waiting: number;
      oldestWaitSeconds: number | null;
      timeouts7d: number;
      generation: { samples: number; p50Seconds: number; p90Seconds: number };
      wait: { samples: number; p50Seconds: number; p90Seconds: number };
      byLength: Array<{ durationSeconds: number; samples: number; p50Seconds: number; p90Seconds: number }>;
    };
  };
  /** docs/GENERATION_QUALITY_SPEC.md */
  quality?: {
    build: string | null;
    all: { day: QualityReport; week: QualityReport };
    current: { day: QualityReport; week: QualityReport } | null;
  };
  cost: {
    deliveredCount: number;
    currency: string;
    actualCostMinor: number;
    estimatedCostMinor: number;
    billableFailureCostMinor: number;
    costPerDelivery: Measured;
    costPerAdoptedResult: Measured;
    exportCount: number;
    adoptedCount: number;
  };
  revenue: {
    currency: string;
    grossMinor: number;
    refundedMinor: number;
    paymentFeeMinor: number;
    netMinor: number;
    paidOrderCount: number;
    refundCount: number;
    disputeCount: number;
    ungrantedPaidOrders: number;
  };
  funnel: {
    paidConversion14d: Measured;
    activationDay1: Measured;
    reuseDay7: Measured;
    firstRenewal: Measured;
  };
}

interface RightsCase {
  id: string;
  caseNumber: string;
  trackId: string | null;
  claimType: string;
  status: string;
  reporterEmail: string;
  createdAt: string;
}

/**
 * A metric that may legitimately have no value yet.
 *
 * §11 requires an immature or missing sample to be shown as "not computable"
 * with the reason, never as 0% — a zero would read as a real, bad result.
 */
function Metric({ label, m, percent = true }: { label: string; m: Measured; percent?: boolean }) {
  const { t } = useI18n();
  return (
    <div className="card" style={{ gap: 4 }}>
      <span className="small muted">{label}</span>
      {m.value === null ? (
        <>
          <strong style={{ color: 'var(--muted)' }}>{t('admin.notComputable')}</strong>
          <span className="small muted">{m.unavailableReason}</span>
        </>
      ) : (
        <>
          <strong className="num" style={{ fontSize: 'var(--t-heading)' }}>
            {percent ? `${(m.value * 100).toFixed(1)}%` : m.value.toFixed(1)}
          </strong>
          <span className="small muted">
            {t('admin.sampleSize')}
            <span className="num">{m.n}</span>
          </span>
        </>
      )}
    </div>
  );
}

/**
 * UI-15: the operations console.
 *
 * Support can inspect and compensate; only an admin can resolve rights cases or
 * change feature switches. Every mutation demands a reason, which is written to
 * the audit log with the before/after state.
 */
/**
 * What "succeeded" means, four ways, for this build and for all
 * (docs/GENERATION_QUALITY_SPEC.md). Each cell is the rate and the counts it
 * came from, so three songs are never read as a trend; the week's misses for
 * all builds are listed as job ids to open in the customer view.
 */
function QualityCard({ q }: { q: NonNullable<Overview['quality']> }) {
  const { t } = useI18n();
  const cell = (m: QualityMetric | undefined) =>
    !m || m.denominator === 0 ? '—' : `${Math.round((m.numerator / m.denominator) * 100)}% (${m.numerator}/${m.denominator})`;
  const columns: Array<[string, QualityReport | undefined]> = [
    [t('admin.quality.currentDay'), q.current?.day],
    [t('admin.quality.currentWeek'), q.current?.week],
    [t('admin.quality.allDay'), q.all.day],
    [t('admin.quality.allWeek'), q.all.week],
  ];
  return (
    <div className="card stack">
      <h3>{t('admin.quality.h3')}</h3>
      <div className="table-wrap table-wrap--stack">
        <table>
          <thead>
            <tr>
              <th>{t('admin.quality.metric')}</th>
              {columns.map(([label]) => <th key={label}>{label}</th>)}
            </tr>
          </thead>
          <tbody>
            {QUALITY_ROWS.map((row) => (
              <tr key={row}>
                <td>{t(`admin.quality.${row}`)}</td>
                {columns.map(([label, r]) => <td key={label} className="num">{cell(r?.[row])}</td>)}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {QUALITY_ROWS.some((row) => (q.all.week[row]?.misses.length ?? 0) > 0) && (
        <ul className="small muted" style={{ margin: 0, paddingLeft: 18 }}>
          {QUALITY_ROWS.filter((row) => (q.all.week[row]?.misses.length ?? 0) > 0).map((row) => (
            <li key={row} className="num" style={{ overflowWrap: 'anywhere' }}>
              {t(`admin.quality.${row}`)}:{' '}
              {q.all.week[row]!.misses.map((id, i) => (
                <span key={id}>
                  {i > 0 && ', '}
                  <Link className="miss-link" to={`/admin/users?job=${encodeURIComponent(id)}`}>{id}</Link>
                </span>
              ))}
            </li>
          ))}
        </ul>
      )}
      {/* Why the lyrics were not aligned this week: the first thing to look at
          when a customer says the words run ahead of the voice (docs/LYRIC_ALIGNMENT.md). */}
      {(q.all.week.lyricsFallback?.length ?? 0) > 0 && (
        <p className="small muted num" style={{ margin: 0, overflowWrap: 'anywhere' }}>
          {t('admin.quality.lyricsFallback')}: {q.all.week.lyricsFallback!.map((r) => `${r.reason} × ${r.n}`).join(' · ')}
        </p>
      )}
      {/* Which writing rules the model broke this week (docs/LYRICS_MODEL.md): what to fix in the prompt. */}
      {(q.all.week.lyricCraftBroken?.length ?? 0) > 0 && (
        <p className="small muted num" style={{ margin: 0, overflowWrap: 'anywhere' }}>
          {t('admin.quality.lyricCraftBroken')}: {q.all.week.lyricCraftBroken!.map((r) => `${r.rule} × ${r.n}`).join(' · ')}
        </p>
      )}
      {(q.all.week.lyricCraftUnchecked ?? 0) > 0 && (
        <p className="small muted num" style={{ margin: 0 }}>
          {t('admin.quality.lyricCraftUnchecked', { n: q.all.week.lyricCraftUnchecked! })}
        </p>
      )}
      {/* "Align it again" (docs/LYRIC_ALIGNMENT.md): only once anyone has asked. */}
      {(q.all.week.lyricProposals?.asked ?? 0) > 0 && (
        <p className="small muted num" style={{ margin: 0 }}>
          {t('admin.quality.lyricProposals', {
            asked: q.all.week.lyricProposals!.asked,
            aligned: q.all.week.lyricProposals!.aligned,
            heard: q.all.week.lyricProposals!.heardTooLittle,
            failed: q.all.week.lyricProposals!.failed,
          })}
        </p>
      )}
      {/* The AI scene MV's internal test (docs/AI_SCENE_MV_SPEC.md): only once one has been started. */}
      {(q.all.week.sceneMvs?.started ?? 0) > 0 && (
        <p className="small muted num" style={{ margin: 0 }}>
          {t('admin.quality.sceneMvs', {
            started: q.all.week.sceneMvs!.started,
            ready: q.all.week.sceneMvs!.ready,
            failed: q.all.week.sceneMvs!.failed,
            cancelled: q.all.week.sceneMvs!.cancelled,
            minutes: q.all.week.sceneMvs!.medianMinutesToReady ?? '—',
          })}
          {q.all.week.sceneMvs!.failures.length > 0 && ` (${q.all.week.sceneMvs!.failures.map((f) => `${f.reason} × ${f.n}`).join(' · ')})`}
        </p>
      )}
      {/* One style the engine cannot make fails every time while the overall rate looks fine. */}
      {(q.all.week.bgmByGenre?.length ?? 0) > 0 && (
        <p className="small muted num" style={{ margin: 0 }}>
          {t('admin.quality.bgmByGenre', {
            list: q.all.week.bgmByGenre!.map((g) => `${g.genre} ${g.delivered}/${g.failed}`).join(' · '),
          })}
        </p>
      )}
      <p className="small muted" style={{ margin: 0 }}>
        {q.build ? t('admin.quality.noteBuild', { sha: q.build.slice(0, 7) }) : t('admin.quality.noteNoBuild')}
      </p>
    </div>
  );
}

/**
 * The logic rules over this deployment's data: things that must never be true
 * at once (docs/agents/CODEX_COLLABORATION.md). All holding is one line; a
 * broken one names itself and the ids to look at.
 */
function InvariantsCard({ rules }: { rules: Array<{ name: string; rule: string; count: number; sample: string[] }> }) {
  const { t } = useI18n();
  const broken = rules.filter((r) => r.count > 0);
  return (
    <div className="card stack">
      <h3>{t('admin.invariants.h3')}</h3>
      {broken.length === 0 ? (
        <p style={{ margin: 0, color: 'var(--ok)' }}>{t('admin.invariants.allHold', { n: rules.length })}</p>
      ) : (
        <ul className="stack" style={{ listStyle: 'none', padding: 0, margin: 0, gap: 'var(--s2)' }}>
          {broken.map((r) => (
            <li key={r.name}>
              <strong style={{ color: 'var(--danger)' }}>{r.rule}</strong>{' '}
              <span className="num">× {r.count >= 1000 ? '1000+' : r.count}</span>
              <br />
              <span className="small muted num" style={{ overflowWrap: 'anywhere' }}>
                {r.name} · {r.sample.join(', ')}
              </span>
            </li>
          ))}
        </ul>
      )}
      <p className="small muted" style={{ margin: 0 }}>{t('admin.invariants.note')}</p>
    </div>
  );
}

/**
 * Which features are on, and why one is off. Switches are flipped with curl
 * (docs/OPERATIONS.md §8); this is where the result is seen. Anything an
 * operator turned off comes first, in red, with their reason and when —
 * generation paused for an outage and never resumed otherwise looks exactly
 * like a quiet day.
 */
function SwitchesCard({ switches }: { switches: NonNullable<Overview['operations']['switches']> }) {
  const { t } = useI18n();
  const rank = (s: (typeof switches)[number]) => (s.cause === 'runtime' ? 0 : s.cause === 'both' ? 1 : s.on ? 3 : 2);
  const ordered = [...switches].sort((a, b) => rank(a) - rank(b));
  return (
    <div className="card stack">
      <h3>{t('admin.switches.h3')}</h3>
      <ul className="switch-list">
        {ordered.map((s) => (
          <li key={s.name}>
            <span>{t(`admin.switches.name.${s.name}`)}</span>
            <strong className="small" style={{ color: s.on ? 'var(--ok)' : s.cause === 'runtime' ? 'var(--danger)' : 'var(--muted)' }}>
              {s.on
                ? t('admin.switches.on')
                : s.cause === 'runtime'
                  ? t('admin.switches.offRuntime')
                  : s.cause === 'both'
                    ? t('admin.switches.offBoth')
                    : t('admin.switches.offConfig')}
            </strong>
            {(s.cause === 'runtime' || s.cause === 'both') && (
              <span className="small muted switch-list__why">
                {s.reason ?? '—'}
                {s.changedAt && ` · ${formatJst(s.changedAt, true)}`}
              </span>
            )}
          </li>
        ))}
      </ul>
      <p className="small muted" style={{ margin: 0 }}>{t('admin.switches.note')}</p>
    </div>
  );
}

/**
 * The generation queue as it stands and as it has run (docs/GENERATION_QUEUE_SPEC.md).
 * The concurrency shown is the one this API process was started with: the
 * production ConfigMap is not in the repository, so this is where it is read.
 */
function QueueCard({ q }: { q: NonNullable<Overview['operations']['queue']> }) {
  const { t } = useI18n();
  const dur = (n: number | null) =>
    n === null ? '—' : n < 120 ? t('admin.seconds', { n: Math.round(n) }) : t('admin.queue.minutes', { n: Math.round(n / 60) });
  const pair = (p: { samples: number; p50Seconds: number; p90Seconds: number }) =>
    p.samples ? `${dur(p.p50Seconds)} / ${dur(p.p90Seconds)}` : '—';
  return (
    <div className="card stack">
      <h3>{t('admin.queue.h3')}</h3>
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(140px, 1fr))', gap: 'var(--s3)' }}>
        <div><span className="small muted">{t('admin.queue.concurrency')}</span><br /><strong className="num">{q.concurrency}</strong></div>
        <div><span className="small muted">{t('admin.queue.running')}</span><br /><strong className="num">{q.running}</strong></div>
        <div><span className="small muted">{t('admin.queue.waiting')}</span><br /><strong className="num">{q.waiting}</strong></div>
        <div><span className="small muted">{t('admin.queue.oldest')}</span><br /><strong className="num">{dur(q.oldestWaitSeconds)}</strong></div>
        <div><span className="small muted">{t('admin.queue.gen')}</span><br /><strong className="num">{pair(q.generation)}</strong></div>
        <div><span className="small muted">{t('admin.queue.wait')}</span><br /><strong className="num">{pair(q.wait)}</strong></div>
        <div>
          <span className="small muted">{t('admin.queue.timeouts')}</span><br />
          <strong className="num" style={{ color: q.timeouts7d > 0 ? 'var(--warning)' : undefined }}>{q.timeouts7d}</strong>
        </div>
      </div>
      {q.byLength.length > 0 && (
        <div className="table-wrap table-wrap--stack">
          <table>
            <thead>
              <tr><th>{t('admin.queue.length')}</th><th>{t('admin.queue.samples')}</th><th>{t('admin.queue.gen')}</th></tr>
            </thead>
            <tbody>
              {[...q.byLength].sort((a, b) => a.durationSeconds - b.durationSeconds).map((r) => (
                <tr key={r.durationSeconds}>
                  <td className="num">{t('admin.seconds', { n: r.durationSeconds })}</td>
                  <td className="num">{r.samples}</td>
                  <td className="num">{pair(r)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <p className="small muted" style={{ margin: 0 }}>
        {t('admin.queue.note', { provider: q.providerId, deadline: Math.round(q.queueDeadlineSeconds / 60) })}
      </p>
    </div>
  );
}

/**
 * An engine that has stopped making songs: a run of failures with nothing
 * delivered after it. The seven-day rate barely moves for hours, so this sits
 * above every tab, not inside the health tab nobody opens first.
 */
function EngineDownBanner() {
  const { t } = useI18n();
  const [streak, setStreak] = useState<{ count: number; lastDeliveredAt: string | null } | null>(null);
  useEffect(() => {
    apiFetch<Overview>('/v1/admin/overview').then(
      (o) => setStreak(o.operations.failingSinceDelivery ?? null),
      () => undefined, // the tabs show their own errors
    );
  }, []);
  if (!streak || streak.count < ENGINE_DOWN_AFTER) return null;
  return (
    <div className="alert alert--error" role="alert">
      <p className="alert__title">{t('admin.ops.engineDown', { n: streak.count })}</p>
      <p className="alert__next">
        {streak.lastDeliveredAt
          ? t('admin.ops.engineDown.since', { at: formatJst(streak.lastDeliveredAt, true) })
          : t('admin.ops.engineDown.never')}
      </p>
    </div>
  );
}

function OverviewPanel({ part }: { part: 'ops' | 'review' }) {
  const { t } = useI18n();
  const { me } = useSession();
  const [overview, setOverview] = useState<Overview | null>(null);
  const [cases, setCases] = useState<RightsCase[]>([]);
  const [error, setError] = useState<unknown>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [o, c] = await Promise.all([
        apiFetch<Overview>('/v1/admin/overview'),
        apiFetch<{ items: RightsCase[] }>('/v1/admin/rights-cases'),
      ]);
      setOverview(o);
      setCases(c.items);
    } catch (err) {
      setError(err);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const resolveCase = async (id: string, status: string) => {
    // The reason is mandatory server-side; asking here keeps the UI honest too.
    const reason = window.prompt(
      `この判断の理由を記録します（5文字以上・監査ログに残ります）\n対象: ${status}`,
    );
    if (!reason || reason.trim().length < 5) return;
    setBusy(id);
    setError(null);
    try {
      await apiFetch(`/v1/admin/rights-cases/${id}/resolve`, {
        method: 'POST',
        body: { status, reason: reason.trim() },
      });
      await load();
    } catch (err) {
      setError(err);
    } finally {
      setBusy(null);
    }
  };

  if (loading) return <Loading label={t('admin.loading')} />;
  if (!overview) return <ErrorNotice error={error} onRetry={() => void load()} />;

  const ops = overview.operations;
  const isAdmin = me?.role === 'admin';

  return (
    <div className="stack stack--loose">
      <ErrorNotice error={error} onRetry={() => void load()} />

      {part === 'ops' && (
      <>
      <div className="alert alert--info small">{t(overview.disclaimer === 'demo' ? 'admin.ops.note.demo' : 'admin.ops.note.estimates')}</div>
      <div className="admin-meta">
        <Badge>{t(overview.mode === 'production' ? 'admin.ops.mode.production' : 'admin.ops.mode.other', { mode: overview.mode })}</Badge>
        {roleLabel(me?.role) && <Badge tone={isAdmin ? 'badge--accent' : ''}>{t(roleLabel(me?.role)!)}</Badge>}
        {overview.build && (
          <span className="small muted admin-meta__build">
            {t('admin.ops.build', { sha: overview.build.sha ? overview.build.sha.slice(0, 7) : '—', date: formatJst(overview.build.startedAt, false) })}
          </span>
        )}
      </div>
      <NetxSwitch isAdmin={isAdmin} />
      {isAdmin && <CreditReset />}
      {isAdmin && <LyricRealign />}
      <section className="stack">
        <h2 style={{ fontSize: 18 }}>{t('admin.ops.h2')}</h2>
        <div className="grid">
          <div className="card" style={{ gap: 4 }}>
            <span className="small muted">{t('admin.ops.outbox')}</span>
            <strong className="num" style={{ fontSize: 'var(--t-heading)' }}>
              {ops.oldestPendingOutboxSeconds === null
                ? '—'
                : t('admin.seconds', { n: ops.oldestPendingOutboxSeconds })}
            </strong>
          </div>
          <div className="card" style={{ gap: 4 }}>
            <span className="small muted">{t('admin.ops.webhook')}</span>
            <strong className="num" style={{ fontSize: 'var(--t-heading)' }}>
              {ops.webhookBacklog}
            </strong>
          </div>
          <div className="card" style={{ gap: 4 }}>
            <span className="small muted">{t('admin.ops.stale')}</span>
            <strong
              className="num"
              style={{ fontSize: 'var(--t-heading)', color: ops.staleUnknownJobs > 0 ? 'var(--warning)' : undefined }}
            >
              {ops.staleUnknownJobs}
            </strong>
          </div>
          <div className="card" style={{ gap: 4 }}>
            <span className="small muted">{t('admin.ops.dlq')}</span>
            <strong className="num" style={{ fontSize: 'var(--t-heading)' }}>
              {ops.deadLetteredMessages ?? '—'}
            </strong>
            {ops.deadLetteredMessages === null && <span className="small muted">{t('admin.ops.dlqElsewhere')}</span>}
          </div>
          {ops.paymentRepairs && (() => {
            const r = ops.paymentRepairs;
            const settled = r.checkouts7d + r.subscriptions7d;
            const bad = settled > 0 || r.failed7d > 0;
            return (
              <div className="card" style={{ gap: 4 }}>
                <span className="small muted">{t('admin.ops.repairs')}</span>
                <strong className="num" style={{ fontSize: 'var(--t-heading)', color: bad ? 'var(--warning)' : undefined }}>{settled}</strong>
                <span className="small muted">
                  {t('admin.ops.repairsSplit', { c: r.checkouts7d, s: r.subscriptions7d })}
                  {r.failed7d > 0 && <> · {t('admin.ops.repairsFailed', { n: r.failed7d })}</>}
                </span>
                <span className="small muted">{t(bad ? 'admin.ops.repairsBad' : 'admin.ops.repairsOk')}</span>
              </div>
            );
          })()}
          <div className="card" style={{ gap: 4 }}>
            <span className="small muted">{t('admin.ops.ledger')}</span>
            <strong
              className="num"
              style={{
                fontSize: 'var(--t-heading)',
                color: ops.ledgerDiscrepancies > 0 ? 'var(--danger)' : 'var(--ok)',
              }}
            >
              {ops.ledgerDiscrepancies}
            </strong>
            <span className="small muted">
              {ops.ledgerDiscrepancies > 0 ? t('admin.ops.ledgerBad') : t('admin.ops.ledgerOk')}
            </span>
            {ops.ledgerDrift && ops.ledgerDrift.length > 0 && (
              <ul className="ledger-drift">
                {ops.ledgerDrift.map((d) => (
                  <li key={`${d.batchId}-${d.counter}`} className="small">
                    {d.email ? (
                      <Link to={`/admin/users?email=${encodeURIComponent(d.email)}`}>{d.email}</Link>
                    ) : (
                      <span className="muted">{t('admin.ops.drift.noEmail')}</span>
                    )}
                    <br />
                    <span className="muted num">
                      {t('admin.ops.drift.row', {
                        counter: t(`admin.ops.drift.${d.counter}`),
                        recorded: d.recorded,
                        ledger: d.ledger,
                      })}
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </div>
          <Metric label={t('admin.ops.successRate')} m={ops.technicalSuccessRate} />
        </div>

        <p className="small muted">{t('admin.ops.rateBasis')}</p>
        {overview.quality && <QualityCard q={overview.quality} />}
        {ops.switches && <SwitchesCard switches={ops.switches} />}
        {ops.invariants && <InvariantsCard rules={ops.invariants} />}
        {ops.queue && <QueueCard q={ops.queue} />}
        <div className="card stack">
          <h3>{t('admin.ops.failures')}</h3>
          {ops.generationFailures?.length ? <div className="table-wrap table-wrap--stack"><table>
            <thead><tr><th>{t('admin.ops.reason')}</th><th>{t('admin.jobs.state')}</th><th>{t('admin.jobs.count')}</th></tr></thead>
            <tbody>{ops.generationFailures.map((f) => <tr key={`${f.state}:${f.code}`}>
              <td className="num">{f.code}</td><td>{f.state}</td><td className="num">{f.count}</td>
            </tr>)}</tbody>
          </table></div> : <p className="muted small">{t('admin.ops.noFailures')}</p>}
        </div>

        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>{t('admin.jobs.state')}</th>
                <th>{t('admin.jobs.count')}</th>
              </tr>
            </thead>
            <tbody>
              {Object.entries(ops.jobsByState).map(([state, n]) => (
                <tr key={state}>
                  <td className="num">{state}</td>
                  <td className="num">{n}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>

        {ops.listening && (
          <div className="card stack listening-card">
            <h3>{t('admin.listen.h3')}</h3>
            <p className="small muted" style={{ margin: 0 }}>
              {t('admin.listen.week', { n: ops.listening.plays7d })} {t('admin.listen.note')}
            </p>
            {ops.listening.top.length ? (
              <ol className="listening-card__list">
                {ops.listening.top.map((s) => (
                  <li key={s.trackId}>
                    <Link to={`/song/${s.trackId}`}>{s.title}</Link>
                    <span className="num small muted">{t('admin.listen.plays', { n: s.plays })}</span>
                  </li>
                ))}
              </ol>
            ) : (
              <p className="muted small" style={{ margin: 0 }}>{t('admin.listen.none')}</p>
            )}
          </div>
        )}
        {ops.clientErrors && (
          <div className="card stack client-errors-card">
            <h3>{t('admin.crash.h3')}</h3>
            <p className="small muted" style={{ margin: 0 }}>
              {t('admin.crash.week', { n: ops.clientErrors.total7d })} {t('admin.crash.note')}
            </p>
            {ops.clientErrors.groups.length ? (
              <ol className="client-errors-card__list">
                {ops.clientErrors.groups.map((g) => (
                  <li key={`${g.route}::${g.component ?? ''}::${g.message}`}>
                    <code className="small">{g.message}</code>
                    <span className="small muted">
                      <span className="num">{g.route}</span>
                      {g.component && ` · ${g.component}`}
                      {' · '}
                      {t('admin.crash.times', { n: g.count })}
                      {' · '}
                      {t('admin.crash.last', { when: formatJst(g.lastAt, true) })}
                    </span>
                  </li>
                ))}
              </ol>
            ) : (
              <p className="muted small" style={{ margin: 0 }}>{t('admin.crash.none')}</p>
            )}
          </div>
        )}
      </section>

      <section className="stack">
        <h2 style={{ fontSize: 18 }}>{t('admin.cost.h2')}</h2>
        <div className="grid">
          <div className="card" style={{ gap: 4 }}>
            <span className="small muted">{t('admin.cost.actual')}</span>
            <strong className="num" style={{ fontSize: 'var(--t-heading)' }}>
              {formatMoney(overview.cost.actualCostMinor, overview.cost.currency)}
            </strong>
          </div>
          <div className="card" style={{ gap: 4 }}>
            <span className="small muted">{t('admin.cost.modelled')}</span>
            <strong className="num" style={{ fontSize: 'var(--t-heading)', color: 'var(--muted)' }}>
              {formatMoney(overview.cost.estimatedCostMinor, overview.cost.currency)}
            </strong>
            {/* §11.2: modelled cost is never added to the invoiced figure. */}
            <span className="small muted">{t('admin.cost.notSummed')}</span>
          </div>
          <div className="card" style={{ gap: 4 }}>
            <span className="small muted">{t('admin.cost.failures')}</span>
            <strong className="num" style={{ fontSize: 'var(--t-heading)' }}>
              {formatMoney(overview.cost.billableFailureCostMinor, overview.cost.currency)}
            </strong>
            <span className="small muted">{t('admin.cost.notBilled')}</span>
          </div>
          <Metric label={t('admin.cost.perDelivery')} m={overview.cost.costPerDelivery} percent={false} />
          <Metric label={t('admin.cost.perAdopted')} m={overview.cost.costPerAdoptedResult} percent={false} />
          <div className="card" style={{ gap: 4 }}>
            <span className="small muted">{t('admin.cost.exportsAdopted')}</span>
            <strong className="num" style={{ fontSize: 'var(--t-heading)' }}>
              {overview.cost.exportCount} / {overview.cost.adoptedCount}
            </strong>
            <span className="small muted">{t('admin.cost.downloadNote')}</span>
          </div>
        </div>
      </section>

      <section className="stack">
        <h2 style={{ fontSize: 18 }}>{t('admin.rev.h2')}</h2>
        <div className="grid">
          <div className="card" style={{ gap: 4 }}>
            <span className="small muted">{t('admin.rev.grossLabel')}</span>
            <strong className="num" style={{ fontSize: 'var(--t-title)' }}>
              {formatMoney(overview.revenue.grossMinor, overview.revenue.currency)}
            </strong>
            <span className="small muted num">
              {t('admin.rev.refundFee', {
                refund: formatMoney(overview.revenue.refundedMinor, overview.revenue.currency),
                fee: formatMoney(overview.revenue.paymentFeeMinor, overview.revenue.currency),
              })}
            </span>
          </div>
          <div className="card" style={{ gap: 4 }}>
            <span className="small muted">{t('admin.rev.paidOrders')}</span>
            <strong className="num" style={{ fontSize: 'var(--t-heading)' }}>
              {overview.revenue.paidOrderCount}
            </strong>
          </div>
          <div className="card" style={{ gap: 4 }}>
            <span className="small muted">{t('admin.rev.ungranted')}</span>
            <strong
              className="num"
              style={{
                fontSize: 'var(--t-heading)',
                color: overview.revenue.ungrantedPaidOrders > 0 ? 'var(--danger)' : 'var(--ok)',
              }}
            >
              {overview.revenue.ungrantedPaidOrders}
            </strong>
            <span className="small muted">{t('admin.rev.autoRecover')}</span>
          </div>
          <div className="card" style={{ gap: 4 }}>
            <span className="small muted">{t('admin.rev.refundDispute')}</span>
            <strong className="num" style={{ fontSize: 'var(--t-heading)' }}>
              {overview.revenue.refundCount} / {overview.revenue.disputeCount}
            </strong>
          </div>
        </div>
      </section>

      <section className="stack">
        <h2 style={{ fontSize: 18 }}>{t('admin.funnel.h2')}</h2>
        <div className="grid">
          <Metric label={t('admin.funnel.activation')} m={overview.funnel.activationDay1} />
          <Metric label={t('admin.funnel.conversion')} m={overview.funnel.paidConversion14d} />
          <Metric label={t('admin.funnel.reuse')} m={overview.funnel.reuseDay7} />
          <Metric label={t('admin.funnel.renewal')} m={overview.funnel.firstRenewal} />
        </div>
        <p className="small muted" style={{ margin: 0 }}>
          {t('admin.funnel.note')}
        </p>
      </section>

      </>
      )}

      {part === 'review' && (
      <>
      <IssueQueue />
      <section className="stack">
        <h2 style={{ fontSize: 18 }}>{t('admin.cases.h2')}</h2>
        {cases.length === 0 ? (
          <p className="muted">{t('admin.cases.none')}</p>
        ) : (
          <div className="table-wrap table-wrap--stack">
            <table>
              <thead>
                <tr>
                  <th>{t('rights.caseNumber')}</th>
                  <th>{t('admin.cases.type')}</th>
                  <th>{t('admin.cases.status')}</th>
                  <th>{t('admin.cases.reporter')}</th>
                  <th>{t('admin.cases.received')}</th>
                  <th>{t('export.actions')}</th>
                </tr>
              </thead>
              <tbody>
                {cases.map((c) => (
                  <tr key={c.id}>
                    <td className="num small">{c.caseNumber}</td>
                    <td className="small">{c.claimType}</td>
                    <td>
                      <Badge tone={c.status === 'received' ? 'badge--warn' : ''}>{c.status}</Badge>
                    </td>
                    <td className="small muted">{c.reporterEmail}</td>
                    <td className="small muted">{formatJst(c.createdAt, false)}</td>
                    <td>
                      {isAdmin ? (
                        <div className="row">
                          {/* A claim no longer pauses the song by itself; taking it up does. */}
                          {c.status === 'received' && c.trackId && (
                            <button
                              type="button"
                              className="btn"
                              disabled={busy === c.id}
                              onClick={() => void resolveCase(c.id, 'under_review')}
                            >
                              {t('admin.cases.pause')}
                            </button>
                          )}
                          <button
                            type="button"
                            className="btn btn--ghost"
                            disabled={busy === c.id}
                            onClick={() => void resolveCase(c.id, 'dismissed')}
                          >
                            {t('admin.cases.dismiss')}
                          </button>
                          <button
                            type="button"
                            className="btn btn--danger"
                            disabled={busy === c.id}
                            onClick={() => void resolveCase(c.id, 'upheld')}
                          >
                            {t('admin.cases.uphold')}
                          </button>
                        </div>
                      ) : (
                        <span className="small muted">{t('admin.cases.adminOnly')}</span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        <p className="small muted" style={{ margin: 0 }}>
          {t('admin.cases.auditNote')}
        </p>
      </section>

      {/*
        All three load their own data, deliberately. A failing payment
        endpoint must not blank the job queue and the ledger discrepancies
        above it — and the stablecoin channel is switched off on most
        deployments. ("Both" when there were two of them.)
      */}
      <HeldOrderConsole />
      <StablecoinConsole />
      </>
      )}
    </div>
  );
}

/**
 * The console, in tabs. It was one long page — overview, costs, revenue,
 * funnel, rights cases, customers, held orders, stablecoin review — so the
 * thing an operator came for was always several screens down, and every
 * section's data loaded on every visit. Each tab now loads only its own.
 *
 * The tab is in the URL (/admin/users, /admin/orders …) so a link to "the
 * orders list" is a link, and Back works.
 */
const TABS = [
  { key: 'dashboard', path: '/admin', label: 'admin.tab.dashboard' },
  // Second, and named for what it manages: under the visitor's "BGM 曲库" name
  // and last in the row it was overlooked (product owner, 2026-11-27).
  { key: 'marketplace', path: '/admin/marketplace', label: 'admin.tab.marketplace' },
  { key: 'users', path: '/admin/users', label: 'admin.tab.users' },
  { key: 'orders', path: '/admin/orders', label: 'admin.tab.orders' },
  { key: 'ops', path: '/admin/ops', label: 'admin.tab.ops' },
  { key: 'review', path: '/admin/review', label: 'admin.tab.review' },
  { key: 'audit', path: '/admin/audit', label: 'admin.tab.audit' },
] as const;

export default function Admin() {
  const { t } = useI18n();
  const { me } = useSession();
  const { tab = 'dashboard' } = useParams<{ tab?: string }>();
  const isAdmin = me?.role === 'admin';
  const tabs = TABS.filter((item) => item.key !== 'marketplace' || isAdmin);
  const known = TABS.some((item) => item.key === tab);

  return (
    <div className="stack stack--loose admin">
      <div className="row row--between">
        <h1 style={{ fontSize: 28, margin: 0 }}>{t(tab === 'marketplace' ? 'market.admin.tab' : 'admin.h1')}</h1>
        {roleLabel(me?.role) && <Badge tone={me?.role === 'admin' ? 'badge--accent' : ''}>{t(roleLabel(me?.role)!)}</Badge>}
      </div>
      <nav className="admin-tabs" aria-label={t('admin.tabs.aria')}>
        {tabs.map((x) => (
          <NavLink
            key={x.key}
            to={x.path}
            end
            className={({ isActive }) => `admin-tabs__tab${isActive ? ' is-active' : ''}`}
          >
            {t(x.label)}
          </NavLink>
        ))}
      </nav>
      <EngineDownBanner />
      {(!known || tab === 'dashboard') && <>
        {isAdmin && <section className="market-admin__entry" aria-labelledby="admin-bgm-entry">
          <div>
            <h2 id="admin-bgm-entry">{t('market.catalog')}</h2>
            <p className="small muted">{t('market.admin.entryHelp')}</p>
          </div>
          <NavLink to="/admin/marketplace" className="btn btn--primary">{t('market.admin.tab')}</NavLink>
        </section>}
        <Dashboard />
      </>}
      {tab === 'users' && <><DeletionQueue /><CustomerConsole /></>}
      {tab === 'orders' && <OrdersPanel />}
      {tab === 'ops' && <OverviewPanel part="ops" />}
      {tab === 'review' && <OverviewPanel part="review" />}
      {tab === 'audit' && <AuditPanel />}
      {tab === 'marketplace' && (isAdmin ? <OfficialBgmManager /> : <p className="market-empty">{t('market.admin.restricted')}</p>)}
    </div>
  );
}
