/**
 * The custom metrics `infra/terraform/monitoring.tf` alarms on, computed from
 * the database and published to CloudWatch (OPEN_ITEMS, "CloudWatch metric
 * publication"). The alarms were written with `treat_missing_data =
 * "breaching"`, so a metric nobody sends fails loudly rather than reading
 * healthy — which is also why every metric is always sent, zero included.
 *
 * Off by default (`METRICS_PUBLISH=off`). The account production runs in has
 * neither the alarms nor `cloudwatch:PutMetricData` for the worker yet; the
 * Terraform that defines them describes an account that was never built
 * (CLAUDE.md). Turning this on is the SRE's step after granting both.
 */
import { CloudWatchClient, PutMetricDataCommand, type PutMetricDataCommandInput } from '@aws-sdk/client-cloudwatch';
import type { AppContext } from '@yuha/api';
import { describeError } from '@yuha/contracts';
import { listUngrantedPaidOrders, queryOne, reconcileBalances, reporting } from '@yuha/db';
import type { LoopLog } from './loops.js';

export interface AlarmMetrics {
  /** Engine failures over engine outcomes, last hour; 0 when nothing finished. */
  UpstreamFailureRate: number;
  /** Today's billable provider spend over DAILY_BUDGET_MINOR. */
  DailyBudgetConsumedRatio: number;
  WebhookBacklog: number;
  LedgerDiscrepancies: number;
  UngrantedPaidOrders: number;
  StaleUnknownJobs: number;
  /** Payments a sweep settled because no webhook told us, last hour. */
  PaymentsSettledBySweep: number;
  /** Sweep repairs that themselves failed, last hour. */
  PaymentRepairFailures: number;
}

const COUNTS: ReadonlySet<keyof AlarmMetrics> = new Set([
  'WebhookBacklog',
  'LedgerDiscrepancies',
  'UngrantedPaidOrders',
  'StaleUnknownJobs',
  'PaymentsSettledBySweep',
  'PaymentRepairFailures',
]);

export async function collectAlarmMetrics(ctx: Pick<AppContext, 'config'>): Promise<AlarmMetrics> {
  const [ops, discrepancies, ungranted, engine, repairs] = await Promise.all([
    reporting.operationsSnapshot(),
    reconcileBalances(),
    listUngrantedPaidOrders(),
    /*
     * The alarm evaluates five-minute periods, so the board's seven-day rate
     * would take days to move. A content refusal (REJECTED) is the request's
     * outcome, not the engine's, and is left out of both sides.
     */
    queryOne<{ failed: unknown; finished: unknown }>(
      `SELECT SUM(state = 'FAILED') AS failed, COUNT(*) AS finished
         FROM generation_jobs
        WHERE state IN ('DELIVERED', 'FAILED')
          AND finished_at >= DATE_SUB(UTC_TIMESTAMP(3), INTERVAL 1 HOUR)`,
    ),
    /*
     * A repair is a webhook that never arrived (OPEN_ITEMS, "An alarm on
     * settlement-by-sweep"); none of the six above can see one. The last hour,
     * so the alarm clears once deliveries resume.
     */
    queryOne<{ settled: unknown; failed: unknown }>(
      `SELECT SUM(name = 'payment_settled_by_sweep') AS settled,
              SUM(name IN ('reconcile_checkout_failed', 'reconcile_subscription_failed')) AS failed
         FROM analytics_events
        WHERE name IN ('payment_settled_by_sweep', 'reconcile_checkout_failed', 'reconcile_subscription_failed')
          AND is_internal = 0
          AND occurred_at >= DATE_SUB(UTC_TIMESTAMP(3), INTERVAL 1 HOUR)`,
    ),
  ]);
  const finished = Number(engine?.finished ?? 0);
  const budget = ctx.config.DAILY_BUDGET_MINOR;
  return {
    UpstreamFailureRate: finished > 0 ? Number(engine?.failed ?? 0) / finished : 0,
    DailyBudgetConsumedRatio: budget > 0 ? ops.budgetSpentTodayMinor / budget : 0,
    WebhookBacklog: ops.webhookBacklog,
    LedgerDiscrepancies: discrepancies.length,
    UngrantedPaidOrders: ungranted.length,
    StaleUnknownJobs: ops.staleUnknownJobs,
    PaymentsSettledBySweep: Number(repairs?.settled ?? 0),
    PaymentRepairFailures: Number(repairs?.failed ?? 0),
  };
}

export function cloudWatchMetricData(namespace: string, metrics: AlarmMetrics, at: Date): PutMetricDataCommandInput {
  return {
    Namespace: namespace,
    MetricData: (Object.keys(metrics) as Array<keyof AlarmMetrics>).map((name) => ({
      MetricName: name,
      Value: metrics[name],
      Unit: COUNTS.has(name) ? 'Count' : 'None',
      Timestamp: at,
    })),
  };
}

export type MetricSink = (input: PutMetricDataCommandInput) => Promise<void>;

function cloudWatchSink(region: string | undefined): MetricSink {
  const client = new CloudWatchClient(region ? { region } : {});
  return async (input) => {
    await client.send(new PutMetricDataCommand(input));
  };
}

/** One round: false (and nothing computed) while publishing is off. */
export async function publishAlarmMetrics(ctx: Pick<AppContext, 'config'>, sink: MetricSink, at = new Date()): Promise<boolean> {
  if (ctx.config.METRICS_PUBLISH === 'off') return false;
  await sink(cloudWatchMetricData(ctx.config.METRICS_NAMESPACE, await collectAlarmMetrics(ctx), at));
  return true;
}

/** Every five minutes, the alarms' period. Returns at once while off. */
export async function metricsLoop(
  deps: { ctx: Pick<AppContext, 'config'>; log: LoopLog; stopped: () => boolean },
  intervalMs = 300_000,
): Promise<void> {
  const { ctx, log } = deps;
  if (ctx.config.METRICS_PUBLISH === 'off') return;
  const sink = cloudWatchSink(ctx.config.METRICS_REGION);
  log('info', 'publishing alarm metrics', { namespace: ctx.config.METRICS_NAMESPACE });
  while (!deps.stopped()) {
    try {
      await publishAlarmMetrics(ctx, sink);
    } catch (err) {
      // A missed round is a gap the alarm reads as breaching, which is the point.
      log('error', 'could not publish alarm metrics', { err: describeError(err) });
    }
    for (let waited = 0; waited < intervalMs && !deps.stopped(); waited += 1000) {
      await new Promise((r) => setTimeout(r, Math.min(1000, intervalMs - waited)));
    }
  }
}
