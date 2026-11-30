import type { AppContext } from '@yuha/api';
import { draftOfficialBgmCopy, officialBgmCopyMissing, enabledTokensOn, expireStaleIntents, needsOperator, readerFor, runStablecoinScanPass, verifyConfiguredTokens } from '@yuha/api';
import { describeError } from '@yuha/contracts';
import {
  processWebhookEvent,
  recoverUngrantedOrders,
  reconcilePendingCheckouts,
  reconcileUngrantedSubscriptions,
  sweepExpiredTrackAudio,
  purgeExpiredGuestTrials,
} from '@yuha/api';
import {
  deleteOldPageViews,
  claimJob,
  claimJobById,
  claimOutboxBatch,
  claimWebhookEvents,
  expireBatches,
  listStaleUnknownJobs,
  listStaleUpstreamJobs,
  markDispatchFailed,
  markDispatched,
  reconcileBalances,
  withTx,
} from '@yuha/db';
import { runJobStep, type PipelineDeps } from './pipeline.js';
import { failAbandonedJob, failStaleUnknownJob } from './reconcile.js';

export interface LoopDeps extends PipelineDeps {
  stopped: () => boolean;
}

export type LoopLog = (
  level: 'info' | 'warn' | 'error',
  msg: string,
  fields?: Record<string, unknown>,
) => void;

/**
 * One sweep's failure, kept to that sweep.
 *
 * The eight maintenance sweeps ran inside a single `try`, so a throw anywhere
 * skipped everything after it — and skipped it again every minute, because the
 * input that threw was still there on the next pass. The reachable version is
 * not hypothetical: `reconcilePendingCheckouts` calls `handleCheckoutCompleted`,
 * which throws by design when a charge disagrees with the catalogue, and its
 * query is `ORDER BY created_at`, so one order at the front of the queue
 * silenced the subscription recovery sweep, the retention sweep and the ledger
 * reconciliation for good. Nothing would have said so either: the catch logged
 * `maintenance loop error` without naming the step, and the three alarms that
 * depend on those sweeps read the only thing they could, which is zero.
 *
 * This was a closure inside the loop until a test wanted to inject a throwing
 * sweep and could not reach it — so the fix for a silent, permanent,
 * money-and-compliance failure rested on reading the code.
 * tests/maintenance-isolation.test.ts.
 */
export function isolatedStep(log: LoopLog) {
  return async (name: string, run: () => Promise<void>): Promise<void> => {
    try {
      await run();
    } catch (err) {
      log('error', 'maintenance step failed', { step: name, err: describeError(err) });
    }
  };
}

export function makeLogger(component: string) {
  return (level: 'info' | 'warn' | 'error', msg: string, fields: Record<string, unknown> = {}) => {
    // Provider and RPC errors can embed credentials in URLs; keep the error, not the URL.
    console.log(JSON.stringify({ level, component, msg, ts: new Date().toISOString(), ...fields }, (_key, value) =>
      typeof value === 'string' ? value.replace(/https?:\/\/[^\s"']+/g, '[redacted-url]') : value,
    ));
  };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** How long a page view is kept (docs/legal/PRIVACY_CHANGES_2026-11.md, section 6). */
const VISIT_RETENTION_MONTHS = 13;

/**
 * Outbox dispatcher.
 *
 * Moves committed domain events onto the queue. §4.2: the outbox row was
 * written in the same transaction as the job, so a dispatch failure here only
 * delays work — it never loses a reservation. Repeated failures back off and
 * eventually mark the row failed for alerting.
 */
/**
 * Watches the chain for incoming stablecoin payments.
 *
 * Does nothing at all unless the feature is switched on, which is the shipping
 * state. The pass itself is a pure-ish function over a `DualChainReader` and
 * is tested against fake nodes; this is only the thing that calls it on a
 * timer and builds the reader from configuration.
 *
 * The interval is deliberately unhurried. Polygon finality is 2–5 seconds but
 * nothing here is racing: a customer watching the page sees "waiting for the
 * network", and a scan every fifteen seconds costs a fraction of a free tier
 * where every two seconds would not.
 */
export async function stablecoinScanLoop(deps: LoopDeps): Promise<void> {
  const { ctx } = deps;
  if (!ctx.config.STABLECOIN_ENABLED) return;
  /*
   * One loop per chain that has a currency switched on: Polygon for JPYC and
   * USDC, BNB Smart Chain for NETX. Each has its own reader, cursor and
   * expiry sweep, so one chain's outage does not stop — or expire quotes
   * on — the other.
   */
  const chains = [ctx.config.STABLECOIN_CHAIN_ID, ...ctx.otherChains.keys()].filter(
    (id, i, all) => all.indexOf(id) === i && enabledTokensOn(ctx.config, id).length > 0,
  );
  await Promise.all(chains.map((chainId) => chainScanLoop(deps, chainId)));
}

async function chainScanLoop(deps: LoopDeps, chainId: number): Promise<void> {
  const { ctx } = deps;
  const log: LoopDeps['log'] = (level, msg, extra) => deps.log(level, msg, { chainId, ...extra });
  const reader = readerFor(ctx, chainId);
  if (!reader) {
    // Configuration refuses to start without both endpoints, so reaching this
    // means the refusal was bypassed rather than that they are optional.
    log('error', 'stablecoin scan not started: two RPC endpoints are required');
    return;
  }
  if (reader.mode === 'single_secondary') {
    log('warn', 'stablecoin single-provider mode active: reads on this chain trust only the secondary RPC');
  }

  /*
   * Ask the contracts what they are before watching for payments.
   *
   * A wrong address or a mistyped `decimals` in the whitelist is worth a
   * factor of a trillion on every quote, and nothing downstream can notice:
   * the amount is just a number. Refusing to scan is the right failure — the
   * money is not lost, it is simply not being collected, and that is visible.
   *
   * Inside the loop, and retried, which it was not. The check ran once before
   * the loop and `return`ed on ANY problem — including a timeout or a 429 from
   * a public endpoint at the moment the worker happened to boot. One of those
   * permanently stopped the scanner, the quote-expiry sweep and the scan
   * cursor for the life of the process, while the API went on selling. A
   * build whose constants disagree with the chain is a permanent refusal; not
   * being able to ask is a retry. They were the same code path.
   */
  let tokensVerified = false;
  const spanReported = new Map<string, string>();

  while (!deps.stopped()) {
    try {
      if (!tokensVerified) {
        const problems = await verifyConfiguredTokens(ctx, reader, chainId).catch((err) => [
          { token: 'chain' as const, kind: 'unavailable' as const, reason: describeError(err) },
        ]);
        for (const p of problems) {
          log('error', 'stablecoin token check failed', { token: p.token, kind: p.kind, reason: p.reason });
        }
        if (problems.some((p) => p.kind === 'mismatch')) {
          log('error', 'stablecoin scan not started: the configured tokens are not what the chain says they are');
          return;
        }
        if (problems.length > 0) {
          log('warn', 'stablecoin scan waiting: the token check could not be completed');
          await sleep(SCAN_INTERVAL_MS);
          continue;
        }
        tokensVerified = true;
      }

      const pass = await runStablecoinScanPass(ctx, reader, log, chainId);
      // Said once per change: a node that caps eth_getLogs is now scanned in
      // pieces, which is fine, and worth one line rather than a mystery.
      for (const node of [reader.primary, reader.secondary]) {
        const limit = node.logSpanLimit?.toString() ?? null;
        if (limit !== null && spanReported.get(node.label) !== limit) {
          spanReported.set(node.label, limit);
          log('info', 'stablecoin scan: node caps eth_getLogs, scanning in pieces', { node: node.label, blocks: limit });
        }
      }
      if (pass.found > 0) {
        log('info', 'stablecoin scan pass', {
          fromBlock: pass.window?.fromBlock.toString(),
          toBlock: pass.window?.toBlock.toString(),
          found: pass.found,
          settled: pass.settled.map((s) => s.kind),
          needsOperator: pass.settled.filter(needsOperator).length,
        });
      }

      /*
       * The sweep runs AFTER the scan, not before it.
       *
       * Before, it closed the intent of a quote that had just expired and the
       * scan in the same iteration then found that quote's on-time payment with
       * nothing open to attribute it to. The grace period is the real fix; the
       * ordering is free and removes the worst instance of the race.
       */
      const freed = await expireStaleIntents({ graceSeconds: ctx.config.STABLECOIN_INTENT_GRACE_SECONDS, chainId });
      if (freed > 0) log('info', 'stablecoin quotes expired', { intents: freed });
    } catch (err) {
      // Never fatal: an RPC outage must not take the worker down, and the
      // overlap re-read means nothing is lost by missing a pass.
      log('error', 'stablecoin scan pass failed', { err: describeError(err) });
    }
    await sleep(SCAN_INTERVAL_MS);
  }
}

/** One pass every fifteen seconds; the expiry grace period must exceed it. */
const SCAN_INTERVAL_MS = 15_000;

export async function outboxLoop(deps: LoopDeps): Promise<void> {
  const { ctx, log } = deps;
  while (!deps.stopped()) {
    let dispatched = 0;
    try {
      const rows = await withTx(async (tx) => claimOutboxBatch(20, tx));
      for (const row of rows) {
        try {
          await ctx.queue.send({ body: { ...row.payload, outboxId: row.id, eventType: row.event_type } });
          await markDispatched(row.id);
          log('info', 'outbox dispatched', { outboxId: row.id, jobId: row.aggregate_id, eventType: row.event_type });
          dispatched += 1;
        } catch (err) {
          await markDispatchFailed({
            id: row.id,
            error: describeError(err),
            // Exponential-ish backoff, capped.
            retryInSeconds: Math.min(300, 2 ** Math.min(row.attempts, 8)),
            maxAttempts: 10,
          });
          log('error', 'outbox dispatch failed', { outboxId: row.id, err: describeError(err) });
        }
      }
    } catch (err) {
      log('error', 'outbox loop error', { err: describeError(err) });
    }
    await sleep(dispatched > 0 ? 100 : 1000);
  }
}

/**
 * Queue consumer.
 *
 * At-least-once delivery is assumed: a duplicate message re-enters
 * `runJobStep`, which is idempotent through the job version guard. The message
 * is deleted after the step completes; if the worker dies first, the message
 * becomes visible again and the job's lease expires, so it is retried.
 */
export async function generationLoop(deps: LoopDeps): Promise<void> {
  const { ctx, owner, log } = deps;
  const visibility = ctx.config.JOB_LEASE_SECONDS;

  while (!deps.stopped()) {
    try {
      const messages = await ctx.queue.receive({
        max: 5,
        visibilityTimeoutSeconds: visibility,
        waitSeconds: 5,
      });
      if (!messages.length) {
        await sleep(500);
        continue;
      }

      for (const msg of messages) {
        const jobId = typeof msg.body['jobId'] === 'string' ? msg.body['jobId'] : null;
        if (!jobId) {
          await ctx.queue.deleteMessage(msg.receiptHandle);
          continue;
        }
        try {
          /*
           * Claim the job this message names, or do nothing.
           *
           * This used to call `claimJob`, which ignores the id and takes the
           * oldest unleased job, and then fell back to `runJobStep(jobId)` when
           * the claim came back empty — stepping a job **nobody held the lease
           * on**. `submitJob` calls the text model and the music provider
           * before its first state transition, so two workers in that window
           * both pay for a generation and only one of them can win the
           * transition. `claimJobById` has existed for this since the lease was
           * written and had no callers.
           *
           * An empty claim now means somebody else holds it or it is already
           * terminal. Either way this message has nothing to do: the lease
           * holder will finish it, and `pollingLoop` picks up anything stalled.
           */
          const claimed = await withTx(async (tx) =>
            claimJobById({ jobId, owner, leaseSeconds: visibility }, tx),
          );
          if (!claimed) {
            await ctx.queue.deleteMessage(msg.receiptHandle);
            continue;
          }
          await runJobStep(deps, claimed.id);
          await ctx.queue.deleteMessage(msg.receiptHandle);
        } catch (err) {
          log('error', 'job step failed', { jobId, err: describeError(err) });
          if (msg.receiveCount >= 5) {
            // Retry cap: park it rather than looping forever on a persistent
            // upstream fault (§12.3).
            await ctx.queue.deadLetter(msg.receiptHandle, describeError(err));
          } else {
            await ctx.queue.changeVisibility(msg.receiptHandle, Math.min(300, 5 * 2 ** msg.receiveCount));
          }
        }
      }
    } catch (err) {
      log('error', 'generation loop error', { err: describeError(err) });
      await sleep(2000);
    }
  }
}

/**
 * Sweeper for jobs whose queue message was lost, or which are in SUBMITTED /
 * UNKNOWN and need a status query. GEN-10 depends on this: a job always makes
 * progress from persisted state, even if nothing is left on the queue.
 */
export async function pollingLoop(deps: LoopDeps): Promise<void> {
  const { ctx, owner, log } = deps;
  while (!deps.stopped()) {
    let jobId: string | null = null;
    try {
      const job = await withTx(async (tx) =>
        claimJob({ owner, leaseSeconds: ctx.config.JOB_LEASE_SECONDS }, tx),
      );
      if (!job) {
        await sleep(2000);
        continue;
      }
      jobId = job.id;
      await runJobStep(deps, job.id);
    } catch (err) {
      log('error', 'polling loop error', { jobId, err: describeError(err) });
      await sleep(2000);
    }
  }
}

/**
 * Webhook processor.
 *
 * The HTTP handler only verifies and stores; the actual work happens here so a
 * slow grant cannot make Stripe time out and retry (§4.2/PAY-04).
 */
export async function webhookLoop(deps: LoopDeps): Promise<void> {
  const { ctx, log } = deps;
  while (!deps.stopped()) {
    let processed = 0;
    try {
      const events = await withTx(async (tx) => claimWebhookEvents(10, tx));
      for (const ev of events) {
        try {
          await processWebhookEvent(ctx, ev);
          processed += 1;
        } catch (err) {
          log('error', 'webhook processing failed', {
            eventId: ev.event_id,
            type: ev.event_type,
            err: describeError(err),
          });
        }
      }
    } catch (err) {
      log('error', 'webhook loop error', { err: describeError(err) });
    }
    await sleep(processed > 0 ? 100 : 1000);
  }
}

/**
 * Periodic maintenance (§12.3):
 *   - expire credit batches past their validity;
 *   - time out jobs stuck in UNKNOWN and compensate the user;
 *   - recover paid orders whose entitlement never landed (PAY-11);
 *   - cross-check the ledger against its derived counters and alert on drift.
 */
/** When each official BGM track whose words failed may be tried again (maintenance, below). */
const copyRetryAt = new Map<string, number>();

export async function maintenanceLoop(deps: LoopDeps, intervalMs = 60_000): Promise<void> {
  const { ctx, log } = deps;

  // One try per sweep, not one around all of them. Why, and what it cost when
  // it was the other way, is at `isolatedStep`.
  const step = isolatedStep(log);

  while (!deps.stopped()) {
    await step('expire-batches', async () => {
      const expired = await expireBatches();
      if (expired) log('info', 'expired entitlement batches', { count: expired });
    });

    await step('stale-unknown-jobs', async () => {
      const stale = await listStaleUnknownJobs(ctx.config.JOB_VERIFY_DEADLINE_SECONDS);
      for (const job of stale) {
        // Per job as well: one job whose compensation fails must not leave the
        // rest of the batch stuck in UNKNOWN until someone notices.
        try {
          await failStaleUnknownJob(ctx, job, log);
        } catch (err) {
          log('error', 'could not time out stale job', { jobId: job.id, err: describeError(err) });
        }
      }
    });

    /*
     * Jobs the provider accepted and never finished. Separate from the sweep
     * above because it is a different deadline measured from a different
     * column: that one starts at `verify_started_at`, this one at
     * `submitted_at`. Until this existed, two of these ended an account's
     * ability to generate for good — see JOB_UPSTREAM_DEADLINE_SECONDS.
     */
    await step('abandoned-upstream-jobs', async () => {
      const abandoned = await listStaleUpstreamJobs(ctx.config.JOB_UPSTREAM_DEADLINE_SECONDS);
      for (const job of abandoned) {
        try {
          await failAbandonedJob(ctx, job, log);
        } catch (err) {
          log('error', 'could not time out abandoned job', {
            jobId: job.id,
            err: describeError(err),
          });
        }
      }
      if (abandoned.length) {
        log('warn', 'released credits for jobs abandoned upstream', { count: abandoned.length });
      }
    });

    /*
     * The official catalogue's words in zh/ja/en, drafted without anyone
     * pressing the button (product owner, 2026-11-30: titles still did not
     * switch language). A few tracks a minute; one that fails waits an hour
     * before it is tried again, so a model outage costs one call per track
     * per hour, not one a minute. Only empty languages are filled.
     */
    await step('official-bgm-copy', async () => {
      const { available, items } = await officialBgmCopyMissing(ctx);
      if (!available) return;
      const now = Date.now();
      let drafted = 0;
      for (const item of items) {
        if (drafted >= 3) break;
        if ((copyRetryAt.get(item.id) ?? 0) > now) continue;
        // Any attempt waits an hour before the next: a draft that still left a
        // language empty must not be asked for again every minute.
        copyRetryAt.set(item.id, now + 3_600_000);
        try {
          await draftOfficialBgmCopy(ctx, item.id, null);
          drafted++;
        } catch (err) {
          log('warn', 'could not draft official BGM words', { bgmId: item.id, err: describeError(err) });
        }
      }
      if (drafted) log('info', 'drafted official BGM words', { count: drafted });
    });

    await step('recover-ungranted-orders', async () => {
      const recovered = await recoverUngrantedOrders(ctx);
      if (recovered) log('warn', 'recovered paid orders with missing entitlements', { count: recovered });
    });

    /*
     * Orders the provider settled and never told us about. The sweep above
     * cannot see these — it starts from `status = 'paid'`, which an order
     * only reaches because an event said so, and the missing thing here is
     * the event. Ten minutes is well past a normal delivery (seconds) and
     * well inside Stripe's own retry window, so a webhook that is merely
     * slow is never raced.
     *
     * Logged at `warn` even on success: settling by sweep means a delivery
     * was lost, and a silent repair would hide that the endpoint is broken.
     */
    await step('reconcile-pending-checkouts', async () => {
      const reconciled = await reconcilePendingCheckouts(ctx, 600);
      if (reconciled) {
        log('warn', 'settled paid checkouts whose webhook never arrived', { count: reconciled });
      }
    });

    /*
     * Subscribers settled by the sweep above, or by a checkout webhook, still
     * have nothing: their credits come from `invoice.paid`, and the sweep
     * above cannot grant them (PAY-06). Neither could anything else — the
     * PAY-11 sweep skips every product that is not one_time — so a lost
     * invoice meant a subscriber paid monthly and received nothing, forever.
     *
     * `warn` for the same reason as above: reaching this means a delivery was
     * lost, and repairing it quietly would hide that.
     */
    await step('reconcile-ungranted-subscriptions', async () => {
      const subscriptions = await reconcileUngrantedSubscriptions(ctx);
      if (subscriptions) {
        log('warn', 'granted subscription periods whose invoice never arrived', { count: subscriptions });
      }
    });

    /*
     * Audio of songs their owners deleted more than TRACK_RETENTION_DAYS ago.
     *
     * `info`, not `warn`: unlike the two sweeps above, reaching this is not
     * the symptom of anything. It is the retention promise being kept on
     * schedule, and a warning would teach whoever reads these logs to ignore
     * the word.
     */
    await step('retention-sweep', async () => {
      const purged = await sweepExpiredTrackAudio(ctx, {
        log: { error: (obj, msg) => log('error', msg, obj as Record<string, unknown>) },
      });
      if (purged.removed || purged.failed) {
        log('info', 'removed audio past the retention window', purged as unknown as Record<string, unknown>);
      }
    });

    // Trials nobody claimed within seven days go, audio and all (docs/GROWTH_SPEC.md, part three).
    await step('guest-trial-purge', async () => {
      const purged = await purgeExpiredGuestTrials(ctx, {
        log: { error: (obj, msg) => log('error', msg, obj as Record<string, unknown>) },
      });
      if (purged) log('info', 'purged expired guest trials', { count: purged });
    });

    // Visit data is kept thirteen months (docs/legal/PRIVACY_CHANGES_2026-11.md).
    await step('visit-retention', async () => {
      const cutoff = new Date();
      cutoff.setUTCMonth(cutoff.getUTCMonth() - VISIT_RETENTION_MONTHS);
      const removed = await deleteOldPageViews(cutoff);
      if (removed) log('info', 'deleted page views past the retention window', { count: removed });
    });

    await step('reconcile-balances', async () => {
      const drift = await reconcileBalances();
      if (drift.length) {
        // Never auto-corrected: a discrepancy is a bug to investigate, and
        // silently "fixing" it would destroy the evidence.
        log('error', 'ledger reconciliation found discrepancies', {
          count: drift.length,
          batches: drift.slice(0, 5).map((d) => d.batch_id),
        });
      }
    });

    await sleep(intervalMs);
  }
}
