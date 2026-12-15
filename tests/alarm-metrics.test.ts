/**
 * The alarm metrics (OPEN_ITEMS, "CloudWatch metric publication").
 *
 * `infra/terraform/monitoring.tf` alarms on eight custom metrics, and nothing
 * ever published one. The worker now computes them every five minutes and,
 * when `METRICS_PUBLISH=cloudwatch`, sends them with PutMetricData. Off by
 * default: the account production runs in has neither the permission nor the
 * alarms yet, and an alarm on a metric nobody sends is set to breach.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { execute, insertJob, insertProject, withTx } from '@yuha/db';
import { collectAlarmMetrics, cloudWatchMetricData, publishAlarmMetrics } from '@yuha/worker/metrics';
import { allowInvariantBreach } from './helpers/invariant-guard.js';
import { createHarness, resetData, teardown, type Harness, type TestUser } from './helpers/harness.js';

let h: Harness;

beforeAll(async () => {
  h = await createHarness({ DAILY_BUDGET_MINOR: '1000' });
});
beforeEach(resetData);
afterAll(async () => {
  await h?.close();
  await teardown();
});

async function finishedJob(user: TestUser, state: 'DELIVERED' | 'FAILED' | 'REJECTED', minutesAgo = 1): Promise<void> {
  const id = await withTx(async (tx) => {
    const project = await insertProject({ ownerId: user.id, title: 't', scene: 'night_walk' }, tx);
    const job = await insertJob(
      { userId: user.id, projectId: project.id, idempotencyKey: `m-${randomUUID()}`, requestHash: 'h', providerRequestKey: 'k', input: {} },
      tx,
    );
    return job.id;
  });
  await execute(
    `UPDATE generation_jobs SET state = ?, finished_at = UTC_TIMESTAMP(3) - INTERVAL ? MINUTE WHERE id = ?`,
    [state, minutesAgo, id],
  );
}

const ZERO = {
  UpstreamFailureRate: 0,
  DailyBudgetConsumedRatio: 0,
  WebhookBacklog: 0,
  LedgerDiscrepancies: 0,
  UngrantedPaidOrders: 0,
  StaleUnknownJobs: 0,
  PaymentsSettledBySweep: 0,
  PaymentRepairFailures: 0,
};

async function event(name: string, props: object, minutesAgo = 1): Promise<void> {
  await execute(
    `INSERT INTO analytics_events (id, name, user_ref, props, run_mode, is_internal, occurred_at)
     VALUES (?, ?, NULL, ?, 'production', 0, UTC_TIMESTAMP(3) - INTERVAL ? MINUTE)`,
    [randomUUID(), name, JSON.stringify(props), minutesAgo],
  );
}

describe('the alarm metrics', () => {
  it('are all zero on a quiet system — every one is sent, none is left missing', async () => {
    expect(await collectAlarmMetrics(h.ctx)).toEqual(ZERO);
  });

  /*
   * The alarm looks at five-minute periods, so a seven-day rate (the board's)
   * would take days to move. The last hour: engine failures over engine
   * outcomes. A content refusal is the request's fault, not the engine's.
   */
  it('reads the engine’s failure rate over the last hour, refusals aside', async () => {
    // Bare jobs with a final state and no song behind them: the rate reads
    // only state and finished_at.
    allowInvariantBreach('delivered-job-has-a-song');
    const u = await h.createUser();
    await finishedJob(u, 'DELIVERED');
    await finishedJob(u, 'DELIVERED');
    await finishedJob(u, 'DELIVERED');
    await finishedJob(u, 'FAILED');
    await finishedJob(u, 'REJECTED');
    await finishedJob(u, 'FAILED', 120); // outside the hour
    expect((await collectAlarmMetrics(h.ctx)).UpstreamFailureRate).toBe(0.25);
  });

  it('reads today’s spend against DAILY_BUDGET_MINOR', async () => {
    await execute(
      `INSERT INTO provider_cost_events (id, provider_id, provider_kind, event_type, billable, cost_minor, usage_data, occurred_at)
       VALUES (?, 'demo', 'music', 'success', 1, 250, '{}', UTC_TIMESTAMP(3))`,
      [randomUUID()],
    );
    expect((await collectAlarmMetrics(h.ctx)).DailyBudgetConsumedRatio).toBe(0.25);
  });

  /*
   * OPEN_ITEMS, "An alarm on settlement-by-sweep": a repair is the symptom of
   * a webhook that never arrived, and none of the six can see it. Last hour,
   * like the failure rate, so the alarm clears on its own once deliveries
   * resume.
   */
  it('counts payments the sweep had to settle, and repairs that failed, over the last hour', async () => {
    await event('payment_settled_by_sweep', { kind: 'checkout', order_id: 'a' });
    await event('payment_settled_by_sweep', { kind: 'subscription', order_id: 'b' });
    await event('payment_settled_by_sweep', { kind: 'checkout', order_id: 'c' }, 90); // outside the hour
    await event('reconcile_checkout_failed', { order_id: 'd' });
    await event('reconcile_subscription_failed', { order_id: 'e' });
    const m = await collectAlarmMetrics(h.ctx);
    expect(m.PaymentsSettledBySweep).toBe(2);
    expect(m.PaymentRepairFailures).toBe(2);
  });

  it('turns them into PutMetricData input, one datum per metric', () => {
    const at = new Date('2026-12-12T00:00:00Z');
    expect(cloudWatchMetricData('YUHA/production', { ...ZERO, WebhookBacklog: 3 }, at)).toEqual({
      Namespace: 'YUHA/production',
      MetricData: [
        { MetricName: 'UpstreamFailureRate', Value: 0, Unit: 'None', Timestamp: at },
        { MetricName: 'DailyBudgetConsumedRatio', Value: 0, Unit: 'None', Timestamp: at },
        { MetricName: 'WebhookBacklog', Value: 3, Unit: 'Count', Timestamp: at },
        { MetricName: 'LedgerDiscrepancies', Value: 0, Unit: 'Count', Timestamp: at },
        { MetricName: 'UngrantedPaidOrders', Value: 0, Unit: 'Count', Timestamp: at },
        { MetricName: 'StaleUnknownJobs', Value: 0, Unit: 'Count', Timestamp: at },
        { MetricName: 'PaymentsSettledBySweep', Value: 0, Unit: 'Count', Timestamp: at },
        { MetricName: 'PaymentRepairFailures', Value: 0, Unit: 'Count', Timestamp: at },
      ],
    });
  });

  it('sends nothing while METRICS_PUBLISH is off, and the computed set when it is on', async () => {
    const sent: unknown[] = [];
    const sink = async (input: unknown) => { sent.push(input); };
    expect(h.ctx.config.METRICS_PUBLISH).toBe('off');
    expect(await publishAlarmMetrics(h.ctx, sink)).toBe(false);
    expect(sent).toEqual([]);

    const on = { ...h.ctx, config: { ...h.ctx.config, METRICS_PUBLISH: 'cloudwatch' as const } };
    expect(await publishAlarmMetrics(on, sink)).toBe(true);
    expect(sent).toHaveLength(1);
    expect((sent[0] as { Namespace: string }).Namespace).toBe(h.ctx.config.METRICS_NAMESPACE);
  });
});
