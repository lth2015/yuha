import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { apiFetch } from '../../lib/api';
import { useI18n } from '../../lib/i18n';
import { LOCALES, formatMoney } from '../../lib/money';
import { ErrorNotice } from '../common';
import { BarChart, compact } from './BarChart';
import { rollup, type FunnelRow } from '../../lib/funnel';

/**
 * The numbers an operator checks first: visits, sign-ups, songs made, money
 * taken, credits moved — by day, week, month or year, in Japan time.
 *
 * Every figure comes from GET /v1/admin/stats, and what each one counts is
 * written once, in packages/db/src/admin-stats.ts. This screen adds nothing
 * to them but arithmetic for the comparison line.
 */
type Granularity = 'day' | 'week' | 'month' | 'year';

interface Bucket {
  key: string;
  pageViews: number;
  visitors: number;
  crawlerViews: number;
  signups: number;
  generations: { submitted: number; delivered: number; failed: number };
  paidOrders: { count: number; card: number; jpyc: number; usdc: number; netx: number };
  revenueJpy: { total: number; card: number; jpyc: number; usdc: number; netx: number };
  refundsJpy: number;
  creditsGranted: { total: number; purchased: number; subscription: number; trial: number; gift: number; compensation: number; other: number };
  creditsConsumed: number;
}
type Totals = Omit<Bucket, 'key'>;
interface Report {
  granularity: Granularity;
  from: string;
  to: string;
  buckets: Bucket[];
  totals: Totals;
  previous: Totals;
  sources: {
    arrivals: { visitors: number; fromOtherSites: number };
    referrers: { host: string | null; visitors: number }[];
    paths: { path: string; views: number; visitors: number }[];
    campaigns: Array<FunnelRow & { source: string }>;
  };
  /** Songs without an account (docs/GROWTH_SPEC.md, part three). */
  trials: { opened: number; made: number; claimed: number };
  /** Absent from an API older than the count. */
  videos?: { cover: number; photo: number };
  /** The three numbers watched this phase (2026-11-28); absent from an older API. */
  phase?: {
    firstSong: { started: number; completed: number; pending: number };
    lyrics: { sung: number; automatic: number; corrected: number; unsynced: number };
    videos: {
      made: { cover: number; photo: number }; failed: { cover: number; photo: number }; busy: number;
      /** Absent from an API older than the count. */
      taken?: { download: number; shareOpened: number; shared: number };
    };
  };
}

/* Categorical slots 1–3 of the validated palette (blue, orange, aqua), in
   fixed order; "in progress" is the neutral "other". */
const C1 = '#2a78d6';
const C2 = '#eb6834';
const C3 = '#1baf7a';
// Categorical slot 4 (yellow). Validated adjacent to slot 3 in the stack (CVD ΔE 9.1); below 3:1 on the light surface, so the legend and table view carry it (relief rule).
const C4 = '#eda100';
const OTHER = '#a9aba4';

/**
 * The four buttons choose WHICH days are counted (product owner, 2026-11-30):
 * 日 is yesterday, 周 the last 7 days, 月 the last 30, 年 this year, all in
 * Japan time. They used to choose only how a fixed month was grouped, which
 * read as a range and was not one. The chart's grouping follows the range.
 */
type Preset = 'yesterday' | 'week' | 'month' | 'year';
const PRESETS: Preset[] = ['yesterday', 'week', 'month', 'year'];
/** Literal keys, so `check:i18n` sees each one in use. */
const PRESET_LABEL: Record<Preset, string> = {
  yesterday: 'admin.dash.p.yesterday',
  week: 'admin.dash.p.week',
  month: 'admin.dash.p.month',
  year: 'admin.dash.p.year',
};

/** Today in Japan, as YYYY-MM-DD; the server's buckets are Japan days too. */
function jstToday(): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Tokyo', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
}
function shiftDays(ymd: string, days: number): string {
  return new Date(Date.parse(`${ymd}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
}
function presetQuery(preset: Preset): StatsQuery {
  const today = jstToday();
  if (preset === 'yesterday') { const y = shiftDays(today, -1); return { granularity: 'day', from: y, to: y, preset }; }
  if (preset === 'week') return { granularity: 'day', from: shiftDays(today, -6), to: today, preset };
  if (preset === 'month') return { granularity: 'day', from: shiftDays(today, -29), to: today, preset };
  return { granularity: 'month', from: `${today.slice(0, 4)}-01-01`, to: today, preset };
}
/** A range picked by hand: by day up to about two months, by month beyond. */
function granularityFor(from: string, to: string): Granularity {
  return (Date.parse(to) - Date.parse(from)) / 86_400_000 > 62 ? 'month' : 'day';
}

function shortLabel(key: string, g: Granularity): string {
  if (g === 'day' || g === 'week') return key.slice(5); // MM-DD
  return key;
}

interface StatsQuery {
  granularity: Granularity;
  from?: string;
  to?: string;
  /** Which button chose this range; absent for dates picked by hand. */
  preset?: Preset;
}

type StatsResult = { query: StatsQuery } & ({ report: Report; error?: never } | { report?: never; error: unknown });

export function Dashboard() {
  const { t, lang } = useI18n();
  const locale = LOCALES[lang] ?? 'ja-JP';
  const [query, setQuery] = useState<StatsQuery>(() => presetQuery('week'));
  const [result, setResult] = useState<StatsResult | null>(null);
  const dateToggle = useRef<HTMLButtonElement>(null);
  const [dates, setDates] = useState<{ from: string; to: string } | null>(null);
  const [view, setView] = useState<'charts' | 'table'>('charts');
  const current = result?.query === query ? result : null;
  const report = current?.report ?? null;
  const loading = current === null;

  useEffect(() => {
    const controller = new AbortController();
    const params = new URLSearchParams({ granularity: query.granularity });
    if (query.from) params.set('from', query.from);
    if (query.to) params.set('to', query.to);
    void apiFetch<Report>(`/v1/admin/stats?${params}`, { signal: controller.signal })
      .then((report) => {
        if (!controller.signal.aborted) setResult({ query, report });
      })
      .catch((error) => {
        if (!controller.signal.aborted) setResult({ query, error });
      });
    return () => controller.abort();
  }, [query]);

  const num = useCallback((n: number) => new Intl.NumberFormat(locale).format(n), [locale]);
  const yen = useCallback((n: number) => formatMoney(n, 'jpy', locale), [locale]);

  const labels = useMemo(() => report?.buckets.map((b) => shortLabel(b.key, report.granularity)) ?? [], [report]);
  const fullLabels = useMemo(() => report?.buckets.map((b) => b.key) ?? [], [report]);

  const exportCsv = () => {
    if (!report) return;
    const head = [
      'bucket', 'page_views', 'visitors', 'crawler_views', 'signups', 'generations_submitted', 'generations_delivered',
      'generations_failed', 'paid_orders', 'paid_orders_card', 'paid_orders_jpyc', 'paid_orders_usdc', 'paid_orders_netx',
      'revenue_jpy', 'revenue_card_jpy', 'revenue_jpyc_jpy', 'revenue_usdc_jpy', 'revenue_netx_jpy', 'refunds_jpy',
      'credits_granted', 'credits_consumed',
    ];
    const rows = report.buckets.map((b) => [
      b.key, b.pageViews, b.visitors, b.crawlerViews, b.signups, b.generations.submitted, b.generations.delivered,
      b.generations.failed, b.paidOrders.count, b.paidOrders.card, b.paidOrders.jpyc, b.paidOrders.usdc, b.paidOrders.netx,
      b.revenueJpy.total, b.revenueJpy.card, b.revenueJpy.jpyc, b.revenueJpy.usdc, b.revenueJpy.netx, b.refundsJpy,
      b.creditsGranted.total, b.creditsConsumed,
    ]);
    const csv = [head, ...rows].map((r) => r.join(',')).join('\n');
    const url = URL.createObjectURL(new Blob([`﻿${csv}`], { type: 'text/csv;charset=utf-8' }));
    const a = document.createElement('a');
    a.href = url;
    a.download = `yuha-stats-${report.granularity}-${report.from}_${report.to}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const tiles = report
    ? [
        { label: t('admin.dash.pageViews'), now: report.totals.pageViews, prev: report.previous.pageViews, fmt: num },
        { label: t('admin.dash.visitors'), now: report.totals.visitors, prev: report.previous.visitors, fmt: num },
        { label: t('admin.dash.signups'), now: report.totals.signups, prev: report.previous.signups, fmt: num },
        {
          label: t('admin.dash.generations'),
          now: report.totals.generations.submitted,
          prev: report.previous.generations.submitted,
          fmt: num,
          sub:
            report.totals.generations.submitted > 0
              ? t('admin.dash.successRate', {
                  pct: String(Math.round((report.totals.generations.delivered / report.totals.generations.submitted) * 100)),
                })
              : null,
        },
        { label: t('admin.dash.paidOrders'), now: report.totals.paidOrders.count, prev: report.previous.paidOrders.count, fmt: num },
        { label: t('admin.dash.revenue'), now: report.totals.revenueJpy.total, prev: report.previous.revenueJpy.total, fmt: yen },
        { label: t('admin.dash.creditsGranted'), now: report.totals.creditsGranted.total, prev: report.previous.creditsGranted.total, fmt: num },
        { label: t('admin.dash.creditsConsumed'), now: report.totals.creditsConsumed, prev: report.previous.creditsConsumed, fmt: num },
      ]
    : [];

  const delta = (now: number, prev: number) => {
    if (prev === 0) return now === 0 ? t('admin.dash.noChange') : t('admin.dash.newVsPrev');
    const pct = Math.round(((now - prev) / prev) * 100);
    return t('admin.dash.vsPrev', { pct: `${pct > 0 ? '+' : ''}${pct}` });
  };

  return (
    <section className="stack dash">
      <div className="panel dash__filters">
        <div className="dash__controls">
          <div className="dash__group">
            <span className="small muted" id="dash-granularity">{t('admin.dash.granularity')}</span>
            <div className="seg" role="group" aria-labelledby="dash-granularity">
              {PRESETS.map((preset) => (
                <button
                  key={preset}
                  type="button"
                  className={`seg__btn${query.preset === preset ? ' is-active' : ''}`}
                  aria-pressed={query.preset === preset}
                  onClick={() => {
                    setDates(null);
                    setQuery(presetQuery(preset));
                  }}
                >
                  {t(PRESET_LABEL[preset])}
                </button>
              ))}
            </div>
          </div>
          <div className="dash__actions">
            <button type="button" className="btn btn--ghost btn--sm" onClick={() => setView(view === 'charts' ? 'table' : 'charts')}>
              {view === 'charts' ? t('admin.dash.showTable') : t('admin.dash.showCharts')}
            </button>
            <button type="button" className="btn btn--ghost btn--sm" onClick={exportCsv} disabled={!report}>
              {t('admin.dash.csv')}
            </button>
          </div>
        </div>
        <div className="dash__range-row">
          <p className="small muted" role="status">
            {loading ? t('admin.loading') : report ? t('admin.dash.range', { from: report.from, to: report.to }) : null}
          </p>
          <button
            type="button"
            className="btn btn--ghost btn--sm"
            ref={dateToggle}
            aria-expanded={dates !== null}
            aria-controls={dates ? 'dash-range-form' : undefined}
            aria-disabled={loading}
            onClick={() => {
              if (!loading) setDates(dates ? null : { from: query.from ?? report?.from ?? '', to: query.to ?? report?.to ?? '' });
            }}
          >
            {t('admin.dash.customDates')}
          </button>
        </div>
        {dates && (
          <form id="dash-range-form" className="dash__range"
            onSubmit={(e) => {
              e.preventDefault();
              setQuery({ granularity: granularityFor(dates.from, dates.to), ...dates });
              setDates(null);
              dateToggle.current?.focus();
            }}
          >
            <label>{t('admin.dash.from')}
              <input type="date" required max={dates.to || undefined} value={dates.from}
                onChange={(e) => setDates({ ...dates, from: e.target.value })} />
            </label>
            <label>{t('admin.dash.to')}
              <input type="date" required min={dates.from || undefined} value={dates.to}
                onChange={(e) => setDates({ ...dates, to: e.target.value })} />
            </label>
            <button type="submit" className="btn btn--sm">{t('admin.dash.apply')}</button>
          </form>
        )}
      </div>

      <ErrorNotice error={current?.error} onRetry={() => setQuery({ ...query })} />

      {report && (
        <>
          <div className="dash__tiles">
            {tiles.map((tile) => (
              <div key={tile.label} className="dash__tile">
                <span className="dash__tilelabel">{tile.label}</span>
                <span className="dash__tilevalue num">{tile.fmt(tile.now)}</span>
                <span className="dash__tiledelta small">{delta(tile.now, tile.prev)}</span>
                {'sub' in tile && tile.sub && <span className="small muted">{tile.sub}</span>}
              </div>
            ))}
          </div>

          {/* Where the outside visits came from: the question "is anyone out there" asks first. */}
          <section className="dash__sources" aria-labelledby="dash-sources-h">
            <h3 id="dash-sources-h">{t('admin.dash.sources.h')}</h3>
            <p className="small muted">
              {t('admin.dash.sources.summary', {
                visitors: num(report.sources.arrivals.visitors),
                other: num(report.sources.arrivals.fromOtherSites),
                crawlers: num(report.totals.crawlerViews),
              })}
            </p>
            {report.sources.arrivals.visitors > 0 && (
              <div className="dash__sourcelists">
                <table className="small">
                  <thead>
                    <tr>
                      <th>{t('admin.dash.sources.site')}</th>
                      <th className="num">{t('admin.dash.visitors')}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {report.sources.referrers.map((r) => (
                      <tr key={r.host ?? '-'}>
                        <td className="dash__sourcename">{r.host ?? t('admin.dash.sources.direct')}</td>
                        <td className="num">{num(r.visitors)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
                <table className="small">
                  <thead>
                    <tr>
                      <th>{t('admin.dash.sources.page')}</th>
                      <th className="num">{t('admin.dash.pageViews')}</th>
                      <th className="num">{t('admin.dash.visitors')}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {report.sources.paths.map((r) => (
                      <tr key={r.path}>
                        <td className="dash__sourcename">{r.path}</td>
                        <td className="num">{num(r.views)}</td>
                        <td className="num">{num(r.visitors)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
            {/*
              Each ?src= tag followed from visit to money (docs/ATTRIBUTION_SPEC.md):
              what a campaign brought, to hold against what it cost.
            */}
            <h3 className="dash__subhead">{t('admin.dash.campaigns.h')}</h3>
            {report.sources.campaigns.length === 0 ? (
              <p className="small muted">{t('admin.dash.campaigns.none')}</p>
            ) : (
              // Wider than a phone, so it scrolls sideways: focusable for a keyboard, named for a screen reader.
              <div className="table-wrap" tabIndex={0} role="region" aria-label={t('admin.dash.campaigns.h')}>
                <table className="small">
                  <thead>
                    <tr>
                      <th>{t('admin.dash.campaigns.source')}</th>
                      <FunnelHead />
                    </tr>
                  </thead>
                  <tbody>
                    {report.sources.campaigns.map((r) => (
                      <tr key={r.source}>
                        <td className="dash__sourcename">{r.source}</td>
                        <FunnelCells r={r} />
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
            {/* Totals by language and by scene, from names written <channel>-<scene>-<lang>-<n>. */}
            {report.sources.campaigns.length > 0 &&
              (['lang', 'scene'] as const).map((by) => (
                <div
                  className="table-wrap"
                  key={by}
                  tabIndex={0}
                  role="region"
                  aria-label={t(by === 'lang' ? 'admin.dash.campaigns.byLang' : 'admin.dash.campaigns.byScene')}
                >
                  <table className="small">
                    <thead>
                      <tr>
                        <th>{t(by === 'lang' ? 'admin.dash.campaigns.byLang' : 'admin.dash.campaigns.byScene')}</th>
                        <FunnelHead />
                      </tr>
                    </thead>
                    <tbody>
                      {rollup(report.sources.campaigns, by).map((r) => (
                        <tr key={r.key ?? '-'}>
                          <td className="dash__sourcename">{r.key ?? t('admin.dash.campaigns.unnamed')}</td>
                          <FunnelCells r={r} />
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              ))}

            {report.phase && <PhaseLines phase={report.phase} num={num} />}
            <h3 className="dash__subhead">{t('admin.dash.trials.h')}</h3>
            <p className="small">
              {t('admin.dash.trials.line', { opened: num(report.trials.opened), made: num(report.trials.made), claimed: num(report.trials.claimed) })}
            </p>
            <h3 className="dash__subhead">{t('admin.dash.videos.h')}</h3>
            <p className="small">
              {t('admin.dash.videos.line', { cover: num(report.videos?.cover ?? 0), photo: num(report.videos?.photo ?? 0) })}
            </p>
          </section>

          {view === 'charts' ? (
            <div className="dash__charts">
              <BarChart
                title={t('admin.dash.chart.visits')}
                labels={labels}
                tooltipLabels={fullLabels}
                locale={locale}
                series={[
                  { key: 'views', label: t('admin.dash.pageViews'), color: C1, values: report.buckets.map((b) => b.pageViews) },
                  { key: 'visitors', label: t('admin.dash.visitors'), color: C2, values: report.buckets.map((b) => b.visitors) },
                ]}
              />
              <BarChart
                title={t('admin.dash.chart.generations')}
                labels={labels}
                tooltipLabels={fullLabels}
                locale={locale}
                stacked
                series={[
                  { key: 'delivered', label: t('admin.dash.delivered'), color: C1, values: report.buckets.map((b) => b.generations.delivered) },
                  { key: 'failed', label: t('admin.dash.failed'), color: C2, values: report.buckets.map((b) => b.generations.failed) },
                  {
                    key: 'open',
                    label: t('admin.dash.inProgress'),
                    color: OTHER,
                    values: report.buckets.map((b) => Math.max(0, b.generations.submitted - b.generations.delivered - b.generations.failed)),
                  },
                ]}
              />
              <BarChart
                title={t('admin.dash.chart.revenue')}
                labels={labels}
                tooltipLabels={fullLabels}
                locale={locale}
                stacked
                format={yen}
                series={[
                  { key: 'card', label: t('admin.dash.card'), color: C1, values: report.buckets.map((b) => b.revenueJpy.card) },
                  { key: 'jpyc', label: 'JPYC', color: C2, values: report.buckets.map((b) => b.revenueJpy.jpyc) },
                  { key: 'usdc', label: 'USDC', color: C3, values: report.buckets.map((b) => b.revenueJpy.usdc) },
                  { key: 'netx', label: 'NETX', color: C4, values: report.buckets.map((b) => b.revenueJpy.netx) },
                ]}
              />
              <BarChart
                title={t('admin.dash.chart.signups')}
                labels={labels}
                tooltipLabels={fullLabels}
                locale={locale}
                series={[{ key: 'signups', label: t('admin.dash.signups'), color: C1, values: report.buckets.map((b) => b.signups) }]}
              />
              <BarChart
                title={t('admin.dash.chart.credits')}
                labels={labels}
                tooltipLabels={fullLabels}
                locale={locale}
                series={[
                  { key: 'granted', label: t('admin.dash.creditsGranted'), color: C1, values: report.buckets.map((b) => b.creditsGranted.total) },
                  { key: 'consumed', label: t('admin.dash.creditsConsumed'), color: C2, values: report.buckets.map((b) => b.creditsConsumed) },
                ]}
              />
            </div>
          ) : (
            <div className="table-wrap">
              <table className="small">
                <thead>
                  <tr>
                    <th>{t('admin.dash.col.bucket')}</th>
                    <th>{t('admin.dash.pageViews')}</th>
                    <th>{t('admin.dash.visitors')}</th>
                    <th>{t('admin.dash.signups')}</th>
                    <th>{t('admin.dash.generations')}</th>
                    <th>{t('admin.dash.delivered')}</th>
                    <th>{t('admin.dash.failed')}</th>
                    <th>{t('admin.dash.paidOrders')}</th>
                    <th>{t('admin.dash.card')}</th>
                    <th>JPYC</th>
                    <th>USDC</th>
                    <th>NETX</th>
                    <th>{t('admin.dash.refunds')}</th>
                    <th>{t('admin.dash.creditsGranted')}</th>
                    <th>{t('admin.dash.creditsConsumed')}</th>
                  </tr>
                </thead>
                <tbody>
                  {report.buckets.map((b) => (
                    <tr key={b.key}>
                      <td>{b.key}</td>
                      <td className="num">{num(b.pageViews)}</td>
                      <td className="num">{num(b.visitors)}</td>
                      <td className="num">{num(b.signups)}</td>
                      <td className="num">{num(b.generations.submitted)}</td>
                      <td className="num">{num(b.generations.delivered)}</td>
                      <td className="num">{num(b.generations.failed)}</td>
                      <td className="num">{num(b.paidOrders.count)}</td>
                      <td className="num">{yen(b.revenueJpy.card)}</td>
                      <td className="num">{yen(b.revenueJpy.jpyc)}</td>
                      <td className="num">{yen(b.revenueJpy.usdc)}</td>
                      <td className="num">{yen(b.revenueJpy.netx)}</td>
                      <td className="num">{yen(b.refundsJpy)}</td>
                      <td className="num">{num(b.creditsGranted.total)}</td>
                      <td className="num">{num(b.creditsConsumed)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          <p className="small muted" style={{ margin: 0 }}>
            {t('admin.dash.note', { refunds: compact(report.totals.refundsJpy, locale) })}
          </p>
        </>
      )}
    </section>
  );
}

/** The funnel's columns, in its order: visit → trial → sign-up → song → video → paid. */
function FunnelHead() {
  const { t } = useI18n();
  return (
    <>
      <th className="num">{t('admin.dash.visitors')}</th>
      <th className="num">{t('admin.dash.campaigns.trials')}</th>
      <th className="num">{t('admin.dash.signups')}</th>
      <th className="num">{t('admin.dash.campaigns.madeASong')}</th>
      <th className="num">{t('admin.dash.campaigns.madeAVideo')}</th>
      <th className="num">{t('admin.dash.campaigns.paid')}</th>
      <th className="num">{t('admin.dash.revenue')}</th>
    </>
  );
}

function FunnelCells({ r }: { r: FunnelRow }) {
  const { lang } = useI18n();
  const num = (n: number) => n.toLocaleString(LOCALES[lang]);
  return (
    <>
      <td className="num">{num(r.visitors)}</td>
      <td className="num">{num(r.trials ?? 0)}</td>
      <td className="num">{num(r.signups)}</td>
      <td className="num">{num(r.madeASong)}</td>
      <td className="num">{num(r.madeAVideo ?? 0)}</td>
      <td className="num">{num(r.paid)}</td>
      <td className="num">{formatMoney(r.revenueJpy, 'jpy', LOCALES[lang])}</td>
    </>
  );
}

/**
 * The phase's three numbers, each as a rate with what it was taken over, so a
 * rate is never read without its denominator. Undecided cases (a first song
 * still inside its 24 hours, a video refused because another was encoding)
 * are shown beside the rate, not inside it.
 */
function PhaseLines({ phase, num }: { phase: NonNullable<Report['phase']>; num: (n: number) => string }) {
  const { t } = useI18n();
  const rate = (part: number, whole: number) => (whole > 0 ? `${Math.round((part / whole) * 100)}%` : '—');
  const decided = phase.firstSong.started - phase.firstSong.pending;
  const made = phase.videos.made.cover + phase.videos.made.photo;
  const failed = phase.videos.failed.cover + phase.videos.failed.photo;
  return (
    <>
      <h3 className="dash__subhead">{t('admin.dash.phase.h')}</h3>
      <p className="small">
        {t('admin.dash.phase.firstSong', {
          rate: rate(phase.firstSong.completed, decided),
          completed: num(phase.firstSong.completed),
          decided: num(decided),
          pending: num(phase.firstSong.pending),
        })}
      </p>
      <p className="small">
        {t('admin.dash.phase.lyrics', {
          rate: rate(phase.lyrics.automatic, phase.lyrics.sung),
          automatic: num(phase.lyrics.automatic),
          sung: num(phase.lyrics.sung),
          corrected: num(phase.lyrics.corrected),
          unsynced: num(phase.lyrics.unsynced),
        })}
      </p>
      <p className="small">
        {t('admin.dash.phase.videos', {
          rate: rate(made, made + failed),
          made: num(made),
          failed: num(failed),
          failedPhoto: num(phase.videos.failed.photo),
          busy: num(phase.videos.busy),
        })}
      </p>
      {phase.videos.taken && (
        <p className="small">
          {t('admin.dash.phase.taken', {
            download: num(phase.videos.taken.download),
            opened: num(phase.videos.taken.shareOpened),
            shared: num(phase.videos.taken.shared),
          })}
        </p>
      )}
    </>
  );
}
