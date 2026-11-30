/**
 * A refund made outside Stripe, recorded by an admin (services/manual-refund.ts).
 * A stablecoin refund is a transfer a person sends; until it is recorded, the
 * licence it paid for stayed open (product owner, 2026-11-30).
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { execute, getOrder, query, withTx } from '@yuha/db';
import { grantEntitlementForOrder } from '../apps/api/src/services/fulfilment.js';
import { importOfficialBgm } from '../apps/api/src/services/official-bgm-import.js';
import { createHarness, resetData, seedScanCursor, teardown, verifiedChainStub, type Harness } from './helpers/harness.js';

let h: Harness;
beforeAll(async () => {
  h = await createHarness({ OFFICIAL_BGM_MARKETPLACE: 'all', OFFICIAL_BGM_MARKETPLACE_SALES: 'staff', ADMIN_MFA_REQUIRED: 'false' });
});
beforeEach(async () => await resetData());
afterAll(async () => {
  await h?.close();
  await teardown();
});

const tone = (hz: number) => execFileSync('ffmpeg', ['-hide_banner', '-v', 'error', '-f', 'lavfi', '-i',
  `sine=frequency=${hz}:sample_rate=44100`, '-t', '62', '-b:a', '128k', '-f', 'mp3', 'pipe:1'], { maxBuffer: 8_000_000 });

describe('recording a refund made outside Stripe', () => {
  it('closes a stablecoin-paid licence on the full amount, and refuses card orders, repeats and non-admins', async () => {
    const admin = await h.createUser({ role: 'admin' });
    const support = await h.createUser({ role: 'support', credits: 0 });
    const a = await importOfficialBgm(h.ctx, { sourceKey: 'mr-01', title: '河畔露台', genre: 'lofi', scenario: 'vlog', mood: 'warm' }, tone(440));
    const base = '/v1/admin/marketplace/bgm';
    const { revision } = (await h.app.inject({ url: base, headers: admin.authHeader })).json().pendingPublication;
    await h.app.inject({ method: 'POST', url: `${base}/publish-all`, headers: admin.authHeader, payload: { reason: 'All checked by ear', revision } });
    await h.app.inject({ method: 'POST', url: `${base}/${a.id}/sale-rights`, headers: admin.authHeader,
      payload: { status: 'cleared', basis: 'Generated in-house on ACE-Step 1.5 (MIT)' } });

    // Bought in JPYC by a staff member, and settled.
    const wallet = '0x2222222222222222222222222222222222222222';
    await query(`INSERT INTO verified_wallets (user_id, chain_id, address) VALUES (?, 137, ?)`, [support.id, wallet]);
    await seedScanCursor(1n);
    const ctx = { ...h.ctx, chain: verifiedChainStub(), config: { ...h.ctx.config, STABLECOIN_ENABLED: true, STABLECOIN_JPYC_ENABLED: true,
      STABLECOIN_RECEIVER_ADDRESS: '0x9999999999999999999999999999999999999999' } } as typeof h.ctx;
    const { createStablecoinQuote } = await import('../apps/api/src/services/stablecoin.js');
    const q = await createStablecoinQuote(ctx, { userId: support.id, role: 'support', priceKey: 'official_bgm_license',
      idempotencyKey: 'mr-quote-0001', tokenKey: 'jpyc', payer: wallet, trackId: a.id });
    await execute(`UPDATE orders SET status = 'paid', paid_at = UTC_TIMESTAMP(3) WHERE id = ?`, [q.orderId]);
    await withTx(async (tx) => { await grantEntitlementForOrder((await getOrder(q.orderId, tx))!, tx); });
    const master = () => h.app.inject({ url: `/v1/marketplace/bgm/${a.id}/master`, headers: support.authHeader });
    expect((await master()).statusCode).toBe(200);

    const record = (headers: Record<string, string>, orderId: string, total: number) => h.app.inject({
      method: 'POST', url: `/v1/admin/orders/${orderId}/manual-refund`, headers,
      payload: { totalRefundedMinor: total, evidence: '0xabc123 (JPYC back to the payer)', reason: 'Not downloaded, asked within 7 days' } });

    expect((await record(support.authHeader, q.orderId, 980)).statusCode).toBe(403);
    // Part first: the licence stands.
    const part = await record(admin.authHeader, q.orderId, 300);
    expect(part.json()).toEqual({ status: 'partially_refunded', refundedMinor: 300 });
    expect((await master()).statusCode).toBe(200);
    // The same total again adds nothing.
    expect((await record(admin.authHeader, q.orderId, 300)).json().error.details).toMatchObject({ reason: 'already_recorded' });
    expect((await record(admin.authHeader, q.orderId, 2000)).statusCode).toBe(400);
    // The full amount closes it, and the order and the licence row stay.
    expect((await record(admin.authHeader, q.orderId, 980)).json()).toEqual({ status: 'refunded', refundedMinor: 980 });
    expect((await master()).statusCode).toBe(404);
    const [licence] = await query<{ revoked_at: Date | null }>(`SELECT revoked_at FROM official_bgm_licenses WHERE order_id = ?`, [q.orderId]);
    expect(licence!.revoked_at).not.toBeNull();
    const refunds = await query<{ amount_minor: number }>(`SELECT amount_minor FROM payments WHERE order_id = ? AND kind = 'refund' ORDER BY amount_minor`, [q.orderId]);
    expect(refunds.map((r) => Number(r.amount_minor)).sort((x, y) => x - y)).toEqual([-680, -300]);
    const audit = await query<{ reason: string }>(`SELECT reason FROM audit_logs WHERE action = 'order.manual_refund' AND subject_id = ?`, [q.orderId]);
    expect(audit).toHaveLength(2);
    // Already refunded in full: nothing more to record.
    expect((await record(admin.authHeader, q.orderId, 980)).statusCode).toBe(409);
  }, 120_000);

  it('sends card orders to Stripe instead', async () => {
    const admin = await h.createUser({ role: 'admin' });
    const buyer = await h.createUser({ credits: 0 });
    const res = await h.app.inject({ method: 'POST', url: '/v1/checkout', headers: buyer.authHeader,
      payload: { priceKey: 'drop_5', idempotencyKey: `idem_${Date.now()}_mr_card` } as never });
    const orderId = res.json().orderId as string;
    await execute(`UPDATE orders SET status = 'paid', payment_method = 'card' WHERE id = ?`, [orderId]);
    const refused = await h.app.inject({ method: 'POST', url: `/v1/admin/orders/${orderId}/manual-refund`, headers: admin.authHeader,
      payload: { totalRefundedMinor: 980, evidence: 'n/a here', reason: 'Card refunds belong in Stripe' } });
    expect(refused.statusCode).toBe(409);
    expect(refused.json().error.details).toMatchObject({ reason: 'refund_in_stripe' });
  });
});
