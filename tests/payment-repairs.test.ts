/**
 * A repair is a symptom (OPEN_ITEMS, "An alarm on settlement-by-sweep").
 *
 * Two sweeps settle money whose webhook never came: `reconcilePendingCheckouts`
 * and `reconcileUngrantedSubscriptions`. Each one that succeeds means a Stripe
 * delivery was lost, and until now that left only a log line. Nothing an
 * operator looks at could tell "Stripe is reaching us" from "the sweep is
 * quietly doing the webhook's job". Each repair is now an event, and the
 * operations board counts them — and the repairs that failed — for a week.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { reconcilePendingCheckouts, reconcileUngrantedSubscriptions } from '@yuha/api';
import { execute, query } from '@yuha/db';
import { SimulatedPaymentsAdapter } from '@yuha/providers';
import { createHarness, resetData, teardown, type Harness, type TestUser } from './helpers/harness.js';

let h: Harness;
let sim: SimulatedPaymentsAdapter;

beforeAll(async () => {
  h = await createHarness({ FEATURE_SUBSCRIPTIONS_ENABLED: 'true', ADMIN_MFA_REQUIRED: 'false' });
  sim = h.ctx.payments as SimulatedPaymentsAdapter;
});
beforeEach(resetData);
afterAll(async () => { await h?.close(); await teardown(); });

/** Pays at the provider and tells us nothing: the state a lost webhook leaves. */
async function payWithoutTellingUs(user: TestUser, priceKey: string) {
  const res = await h.app.inject({
    method: 'POST',
    url: '/v1/checkout',
    headers: user.authHeader,
    payload: { priceKey, idempotencyKey: `idem_${Math.random().toString(36).slice(2)}` } as never,
  });
  expect(res.statusCode, res.body).toBe(200);
  const sessionId = new URL(res.json().checkoutUrl).searchParams.get('session_id')!;
  sim.settle(sessionId, 'paid');
}

async function repairs() {
  // The harness runs in demo mode, where every event is internal; the board
  // counts production's. Treat this test's as production's.
  await execute(`UPDATE analytics_events SET is_internal = 0`, []);
  const admin = await h.createUser({ role: 'admin' });
  const res = await h.app.inject({ method: 'GET', url: '/v1/admin/overview', headers: admin.authHeader });
  expect(res.statusCode, res.body).toBe(200);
  return res.json().operations.paymentRepairs as { checkouts7d: number; subscriptions7d: number; failed7d: number };
}

describe('payments settled by a sweep', () => {
  it('reads zero when every payment arrived by webhook', async () => {
    expect(await repairs()).toEqual({ checkouts7d: 0, subscriptions7d: 0, failed7d: 0 });
  });

  it('counts a checkout the sweep settled', async () => {
    await payWithoutTellingUs(await h.createUser(), 'drop_5');
    expect(await reconcilePendingCheckouts(h.ctx, 0)).toBe(1);
    expect(await repairs()).toEqual({ checkouts7d: 1, subscriptions7d: 0, failed7d: 0 });
  });

  it('counts a subscription period the sweep granted, apart from its checkout', async () => {
    await payWithoutTellingUs(await h.createUser(), 'pro_monthly');
    await reconcilePendingCheckouts(h.ctx, 0);
    expect(await reconcileUngrantedSubscriptions(h.ctx)).toBe(1);
    const r = await repairs();
    expect(r.subscriptions7d).toBe(1);
    expect(r.checkouts7d).toBe(1);
  });

  it('counts a repair that failed', async () => {
    await payWithoutTellingUs(await h.createUser(), 'drop_5');
    const was = h.ctx.payments.retrieveCheckoutSession;
    h.ctx.payments.retrieveCheckoutSession = async () => { throw new Error('provider down'); };
    try {
      expect(await reconcilePendingCheckouts(h.ctx, 0)).toBe(0);
    } finally {
      h.ctx.payments.retrieveCheckoutSession = was;
    }
    expect((await repairs()).failed7d).toBe(1);
  });

  it('records which order was repaired, so the board can be followed back to it', async () => {
    await payWithoutTellingUs(await h.createUser(), 'drop_5');
    await reconcilePendingCheckouts(h.ctx, 0);
    const rows = await query<{ props: string | { order_id: string } }>(
      `SELECT props FROM analytics_events WHERE name = 'payment_settled_by_sweep'`,
    );
    expect(rows).toHaveLength(1);
    const props = typeof rows[0]!.props === 'string' ? JSON.parse(rows[0]!.props) : rows[0]!.props;
    expect(props).toMatchObject({ kind: 'checkout' });
    expect(typeof props.order_id).toBe('string');
  });
});
