/**
 * The official BGM licence, before anything is sold (docs/PAYMENTS_DESIGN.md
 * §1, "The official BGM licence"): a product that exists but cannot be bought
 * through the generic routes, can never turn into generation credits, a sales
 * switch separate from the listening one, and a sale-rights decision made per
 * track that publishing never makes for you.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { claimWebhookEvents, getBalance, query, recordWebhookEvent, withTx, type OrderRow } from '@yuha/db';
import { processWebhookEvent } from '../apps/api/src/services/webhooks.js';
import { grantEntitlementForOrder } from '../apps/api/src/services/fulfilment.js';
import { importOfficialBgm } from '../apps/api/src/services/official-bgm-import.js';
import { createHarness, resetData, seedScanCursor, teardown, verifiedChainStub, type Harness } from './helpers/harness.js';

let h: Harness;
let closed: Harness;
beforeAll(async () => {
  h = await createHarness({ OFFICIAL_BGM_MARKETPLACE: 'all', OFFICIAL_BGM_MARKETPLACE_SALES: 'staff', ADMIN_MFA_REQUIRED: 'false' });
  closed = await createHarness({ OFFICIAL_BGM_MARKETPLACE: 'all' });
});
beforeEach(async () => await resetData());
afterAll(async () => {
  await Promise.all([h?.close(), closed?.close()]);
  await teardown();
});

const tone = (hz: number) => execFileSync('ffmpeg', ['-hide_banner', '-v', 'error', '-f', 'lavfi', '-i',
  `sine=frequency=${hz}:sample_rate=44100`, '-t', '62', '-b:a', '128k', '-f', 'mp3', 'pipe:1'], { maxBuffer: 8_000_000 });

describe('the official BGM licence product', () => {
  it('cannot be bought through the generic checkout, which carries no track', async () => {
    const buyer = await h.createUser({ credits: 0 });
    const res = await h.app.inject({ method: 'POST', url: '/v1/checkout', headers: buyer.authHeader,
      payload: { priceKey: 'official_bgm_license', idempotencyKey: `idem_${Date.now()}_official` } as never });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.message).toMatch(/BGM library/);
    expect(await query(`SELECT id FROM orders WHERE user_id = ?`, [buyer.id])).toEqual([]);
  });

  it('is never fulfilled as generation credits', async () => {
    const buyer = await h.createUser({ credits: 0 });
    const order = { id: randomUUID(), user_id: buyer.id, price_key: 'official_bgm_license', price_version: 1, metadata: {} } as unknown as OrderRow;
    // An order that names no track cannot be delivered, and never falls through to a credit.
    await expect(withTx((tx) => grantEntitlementForOrder(order, tx))).rejects.toThrow(/bgm_id/);
    expect((await getBalance(buyer.id)).available).toBe(0);
  });
});

describe('who may buy', () => {
  it('is its own switch, off by default and separate from who may listen', async () => {
    const support = await h.createUser({ role: 'support' });
    const runtime = async (hh: Harness, headers: Record<string, string> = {}) =>
      (await hh.app.inject({ url: '/v1/runtime', headers })).json().features;
    expect(await runtime(closed)).toMatchObject({ officialBgmMarketplace: true, officialBgmSales: false });
    expect(await runtime(h)).toMatchObject({ officialBgmMarketplace: true, officialBgmSales: false });
    expect(await runtime(h, support.authHeader)).toMatchObject({ officialBgmSales: true });
  });
});

describe('sale rights', () => {
  it('can be cleared for every published, unreviewed track at once, with one basis (product owner, 2026-12-01)', async () => {
    const admin = await h.createUser({ role: 'admin' });
    const support = await h.createUser({ role: 'support' });
    const base = '/v1/admin/marketplace/bgm';
    const a = await importOfficialBgm(h.ctx, { sourceKey: 'bulk-01', title: 'One', genre: 'jazz', scenario: 'travel', mood: 'warm' }, tone(330));
    const b = await importOfficialBgm(h.ctx, { sourceKey: 'bulk-02', title: 'Two', genre: 'ambient', scenario: 'vlog', mood: 'calm' }, tone(440));
    const c = await importOfficialBgm(h.ctx, { sourceKey: 'bulk-03', title: 'Three', genre: 'pop', scenario: 'ad', mood: 'cheerful' }, tone(550));
    const { revision: pub } = (await h.app.inject({ url: base, headers: admin.authHeader })).json().pendingPublication;
    await h.app.inject({ method: 'POST', url: `${base}/publish-all`, headers: admin.authHeader, payload: { reason: 'All checked by ear', revision: pub } });
    // Decided by hand already: a bulk clearance must not overturn it.
    await h.app.inject({ method: 'POST', url: `${base}/${c.id}/sale-rights`, headers: admin.authHeader,
      payload: { status: 'refused', basis: 'Sample in the intro is not ours' } });
    // A draft is not for sale whatever its rights say, and is not swept in.
    const d = await importOfficialBgm(h.ctx, { sourceKey: 'bulk-04', title: 'Four', genre: 'lofi', scenario: 'pet', mood: 'warm' }, tone(660));

    const queue = (await h.app.inject({ url: `${base}/sale-rights-queue`, headers: admin.authHeader })).json();
    expect(queue.count).toBe(2);
    expect((await h.app.inject({ url: `${base}/sale-rights-queue`, headers: support.authHeader })).statusCode).toBe(403);
    const clear = (body: unknown, headers = admin.authHeader) =>
      h.app.inject({ method: 'POST', url: `${base}/sale-rights-all`, headers, payload: body as never });
    const basis = 'Generated in-house on ACE-Step 1.5 (Apache-2.0), batch-01';
    expect((await clear({ basis, revision: queue.revision }, support.authHeader)).statusCode).toBe(403);
    expect((await clear({ basis: 'ok', revision: queue.revision })).statusCode).toBe(400);
    expect((await clear({ basis, revision: 'f'.repeat(64) })).statusCode).toBe(409);

    const done = await clear({ basis, revision: queue.revision });
    expect([done.statusCode, done.json()]).toEqual([200, { cleared: 2 }]);
    const rights = Object.fromEntries((await query<{ id: string; sale_rights: string; sale_rights_basis: string | null }>(
      `SELECT id, sale_rights, sale_rights_basis FROM official_bgm`)).map((r) => [r.id, [r.sale_rights, r.sale_rights_basis]]));
    expect(rights[a.id]).toEqual(['cleared', basis]);
    expect(rights[b.id]).toEqual(['cleared', basis]);
    expect(rights[c.id]).toEqual(['refused', 'Sample in the intro is not ours']);
    expect(rights[d.id]![0]).toBe('unreviewed');
    // Each track carries its own audit row, as by hand.
    const audit = await query<{ subject_id: string }>(
      `SELECT subject_id FROM audit_logs WHERE action = 'official_bgm.sale_rights' AND reason = ?`, [basis]);
    expect(audit.map((r) => r.subject_id).sort()).toEqual([a.id, b.id].sort());
    expect((await h.app.inject({ url: `${base}/sale-rights-queue`, headers: admin.authHeader })).json().count).toBe(0);
  });

  it('are decided per track with a basis, by an admin, and never by publishing', async () => {
    const admin = await h.createUser({ role: 'admin' });
    const support = await h.createUser({ role: 'support' });
    const a = await importOfficialBgm(h.ctx, { sourceKey: 'sale-01', title: 'Harbour', genre: 'jazz', scenario: 'travel', mood: 'warm' }, tone(330));
    const b = await importOfficialBgm(h.ctx, { sourceKey: 'sale-02', title: 'Lanterns', genre: 'ambient', scenario: 'vlog', mood: 'calm' }, tone(550));
    const base = '/v1/admin/marketplace/bgm';
    const decide = (id: string, body: unknown, headers = admin.authHeader) =>
      h.app.inject({ method: 'POST', url: `${base}/${id}/sale-rights`, headers, payload: body as never });

    // Publishing opens listening only.
    const { revision } = (await h.app.inject({ url: base, headers: admin.authHeader })).json().pendingPublication;
    expect((await h.app.inject({ method: 'POST', url: `${base}/publish-all`, headers: admin.authHeader,
      payload: { reason: 'All checked by ear', revision } })).json()).toEqual({ published: 2, failed: [] });
    const listed = (await h.app.inject({ url: base, headers: admin.authHeader })).json().items as Array<{ id: string; saleRights: string; onSale: boolean }>;
    expect(listed.map((i) => [i.saleRights, i.onSale])).toEqual([['unreviewed', false], ['unreviewed', false]]);

    expect((await decide(a.id, { status: 'cleared', basis: 'ok' })).statusCode).toBe(400);
    expect((await decide(a.id, { status: 'cleared', basis: 'Generated in-house on ACE-Step 1.5 (MIT)' }, support.authHeader)).statusCode).toBe(403);
    const cleared = await decide(a.id, { status: 'cleared', basis: 'Generated in-house on ACE-Step 1.5 (MIT)' });
    expect(cleared.statusCode).toBe(200);
    expect(cleared.json()).toMatchObject({ saleRights: 'cleared', saleRightsBasis: 'Generated in-house on ACE-Step 1.5 (MIT)', onSale: true });
    expect((await decide(b.id, { status: 'refused', basis: 'Prompt quotes a third-party title' })).json()).toMatchObject({ saleRights: 'refused', onSale: false });
    const audit = await query<{ subject_id: string; reason: string }>(
      `SELECT subject_id, reason FROM audit_logs WHERE action = 'official_bgm.sale_rights' ORDER BY created_at`, []);
    expect(audit).toEqual([
      { subject_id: a.id, reason: 'Generated in-house on ACE-Step 1.5 (MIT)' },
      { subject_id: b.id, reason: 'Prompt quotes a third-party title' },
    ]);
    // Back to unreviewed clears the basis; the visitor view never carries any of it.
    expect((await decide(a.id, { status: 'unreviewed' })).json()).toMatchObject({ saleRights: 'unreviewed', saleRightsBasis: null, onSale: false });
    const visitor = (await h.app.inject({ url: '/v1/marketplace/bgm' })).json().items as Array<Record<string, unknown>>;
    expect(visitor).toHaveLength(2);
    for (const item of visitor) {
      expect(item).not.toHaveProperty('saleRights');
      expect(item).not.toHaveProperty('saleRightsBasis');
    }
  }, 120_000);
});

/** Settles a simulated checkout through the signed webhook pipeline, as the worker does. */
async function pay(checkoutUrl: string, headers: Record<string, string>) {
  const sessionId = new URL(checkoutUrl).searchParams.get('session_id')!;
  const settled = await h.app.inject({ method: 'POST', url: '/v1/dev/simulate-payment', headers, payload: { sessionId, outcome: 'paid' } as never });
  expect([200, 201, 202]).toContain(settled.statusCode);
  const events = await withTx(async (tx) => claimWebhookEvents(10, tx));
  for (const ev of events) await processWebhookEvent(h.ctx, ev);
}

describe('buying a licence for one track', () => {
  it('sells only a cleared, published track to someone the switch admits, then hands over the master once', async () => {
    const admin = await h.createUser({ role: 'admin' });
    const staff = await h.createUser({ role: 'support', credits: 0 });
    const visitor = await h.createUser({ credits: 0 });
    const a = await importOfficialBgm(h.ctx, { sourceKey: 'buy-01', title: '归途余光', genre: 'electronic', scenario: 'vlog', mood: 'energetic' }, tone(330));
    const base = '/v1/admin/marketplace/bgm';
    const { revision } = (await h.app.inject({ url: base, headers: admin.authHeader })).json().pendingPublication;
    await h.app.inject({ method: 'POST', url: `${base}/publish-all`, headers: admin.authHeader, payload: { reason: 'All checked by ear', revision } });
    let n = 0;
    const buy = (headers: Record<string, string>) => h.app.inject({ method: 'POST', url: `/v1/marketplace/bgm/${a.id}/purchase`,
      headers: { ...headers, 'idempotency-key': `idem_${Date.now()}_${n++}_buy` } });
    const shop = async (headers: Record<string, string>) =>
      ((await h.app.inject({ url: '/v1/marketplace/bgm', headers })).json().items as Array<{ id: string; onSale: boolean; licensed: boolean }>)[0];

    // Published but sale rights unreviewed: not on sale for anyone.
    expect(await shop(staff.authHeader)).toMatchObject({ onSale: false, licensed: false });
    expect((await buy(staff.authHeader)).json().error.details).toMatchObject({ reason: 'not_on_sale' });
    await h.app.inject({ method: 'POST', url: `${base}/${a.id}/sale-rights`, headers: admin.authHeader,
      payload: { status: 'cleared', basis: 'Generated in-house on ACE-Step 1.5 (MIT)' } });

    // The switch is "staff": a member of the public neither sees it on sale nor can buy it.
    expect(await shop(visitor.authHeader)).toMatchObject({ onSale: false });
    expect((await buy(visitor.authHeader)).statusCode).toBe(404);
    expect(await shop(staff.authHeader)).toMatchObject({ onSale: true, licensed: false });
    expect((await h.app.inject({ url: `/v1/marketplace/bgm/${a.id}/master`, headers: staff.authHeader })).statusCode).toBe(404);

    const started = await buy(staff.authHeader);
    expect(started.statusCode).toBe(202);
    const success = new URL(started.json().checkoutUrl).searchParams;
    expect(success.get('session_id')).toBeTruthy();
    await pay(started.json().checkoutUrl, staff.authHeader);

    const licences = await query<{ bgm_id: string; buyer_id: string; price_paid: number; currency: string }>(
      `SELECT bgm_id, buyer_id, price_paid, currency FROM official_bgm_licenses`, []);
    expect(licences).toEqual([{ bgm_id: a.id, buyer_id: staff.id, price_paid: 980, currency: 'jpy' }]);
    // A licence, never generation credits.
    expect((await getBalance(staff.id)).available).toBe(0);
    expect(await shop(staff.authHeader)).toMatchObject({ licensed: true });
    const master = await h.app.inject({ url: `/v1/marketplace/bgm/${a.id}/master`, headers: staff.authHeader });
    expect(master.statusCode).toBe(200);
    expect(master.json().url).toBeTruthy();
    // Someone else's licence opens nothing for you, and a second purchase is refused before any money moves.
    expect((await h.app.inject({ url: `/v1/marketplace/bgm/${a.id}/master`, headers: visitor.authHeader })).statusCode).toBe(404);
    expect((await buy(staff.authHeader)).json().error.details).toMatchObject({ reason: 'already_licensed' });
    const orders = await query<{ entitlement_granted_at: Date | null }>(`SELECT entitlement_granted_at FROM orders WHERE user_id = ?`, [staff.id]);
    expect(orders).toHaveLength(1);
    expect(orders[0]!.entitlement_granted_at).not.toBeNull();
  }, 120_000);
});

describe('paying for an official BGM licence in stablecoin', () => {
  it('takes the card path\'s checks, names the track on the order, and delivers the licence', async () => {
    const admin = await h.createUser({ role: 'admin' });
    const staff = await h.createUser({ role: 'support', credits: 0 });
    const a = await importOfficialBgm(h.ctx, { sourceKey: 'sc-01', title: '河畔露台', genre: 'lofi', scenario: 'vlog', mood: 'warm' }, tone(440));
    const base = '/v1/admin/marketplace/bgm';
    const { revision } = (await h.app.inject({ url: base, headers: admin.authHeader })).json().pendingPublication;
    await h.app.inject({ method: 'POST', url: `${base}/publish-all`, headers: admin.authHeader, payload: { reason: 'All checked by ear', revision } });
    const wallet = '0x2222222222222222222222222222222222222222';
    await query(`INSERT INTO verified_wallets (user_id, chain_id, address) VALUES (?, 137, ?)`, [staff.id, wallet]);
    await seedScanCursor(1n);
    const ctx = { ...h.ctx, chain: verifiedChainStub(), config: { ...h.ctx.config, STABLECOIN_ENABLED: true, STABLECOIN_JPYC_ENABLED: true,
      STABLECOIN_RECEIVER_ADDRESS: '0x9999999999999999999999999999999999999999' } } as typeof h.ctx;
    const { createStablecoinQuote } = await import('../apps/api/src/services/stablecoin.js');
    const quote = (key: string, extra: Record<string, unknown>) => createStablecoinQuote(ctx, {
      userId: staff.id, priceKey: 'official_bgm_license', idempotencyKey: key, tokenKey: 'jpyc', payer: wallet, ...extra });

    await expect(quote('sc-bgm-0001', { role: 'support' })).rejects.toThrow(/BGM library/);
    // Sale rights still unreviewed: refused as the card path refuses it.
    await expect(quote('sc-bgm-0002', { role: 'support', trackId: a.id })).rejects.toThrow(/not on sale/);
    await h.app.inject({ method: 'POST', url: `${base}/${a.id}/sale-rights`, headers: admin.authHeader,
      payload: { status: 'cleared', basis: 'Generated in-house on ACE-Step 1.5 (MIT)' } });
    // The switch admits staff only.
    await expect(quote('sc-bgm-0003', { trackId: a.id })).rejects.toThrow(/not on sale/);

    const q = await quote('sc-bgm-0004', { role: 'support', trackId: a.id });
    const order = await query<{ metadata: Record<string, unknown> }>(`SELECT metadata FROM orders WHERE id = ?`, [q.orderId]);
    expect(order[0]!.metadata['bgm_id']).toBe(a.id);
    const { getOrder } = await import('@yuha/db');
    await withTx(async (tx) => { await grantEntitlementForOrder((await getOrder(q.orderId, tx))!, tx); });
    expect(await query(`SELECT bgm_id FROM official_bgm_licenses WHERE order_id = ?`, [q.orderId])).toEqual([{ bgm_id: a.id }]);
    expect((await getBalance(staff.id)).available).toBe(0);
  }, 120_000);
});

/** A refund as Stripe sends it, through the same queue the worker drains. */
async function refund(orderId: string, amountRefunded: number, tag: string) {
  await recordWebhookEvent({
    provider: 'stripe', eventId: `evt_ch_${tag}`, eventType: 'charge.refunded', signatureVerified: true,
    payload: { id: `evt_ch_${tag}`, type: 'charge.refunded', created: Math.floor(Date.now() / 1000),
      data: { object: { id: `ch_${tag}`, object: 'charge', currency: 'jpy', amount: 980, amount_refunded: amountRefunded, metadata: { order_id: orderId } } } },
  });
  const events = await withTx(async (tx) => claimWebhookEvents(10, tx));
  for (const ev of events) await processWebhookEvent(h.ctx, ev);
}

describe('after the purchase', () => {
  it('a full refund closes the licence and its download, keeps the order, and lets the buyer buy again; a withdrawn track stays downloadable', async () => {
    const admin = await h.createUser({ role: 'admin' });
    const staff = await h.createUser({ role: 'support', credits: 0 });
    const a = await importOfficialBgm(h.ctx, { sourceKey: 'after-01', title: '海岸晨风', genre: 'japanese_healing', scenario: 'travel', mood: 'calm' }, tone(300));
    const base = '/v1/admin/marketplace/bgm';
    const { revision } = (await h.app.inject({ url: base, headers: admin.authHeader })).json().pendingPublication;
    await h.app.inject({ method: 'POST', url: `${base}/publish-all`, headers: admin.authHeader, payload: { reason: 'All checked by ear', revision } });
    await h.app.inject({ method: 'POST', url: `${base}/${a.id}/sale-rights`, headers: admin.authHeader,
      payload: { status: 'cleared', basis: 'Generated in-house on ACE-Step 1.5 (MIT)' } });
    let n = 0;
    const buy = async () => {
      const started = await h.app.inject({ method: 'POST', url: `/v1/marketplace/bgm/${a.id}/purchase`,
        headers: { ...staff.authHeader, 'idempotency-key': `idem_${Date.now()}_${n++}_after` } });
      expect(started.statusCode, started.body).toBe(202);
      await pay(started.json().checkoutUrl, staff.authHeader);
      return started.json().orderId as string;
    };
    const master = () => h.app.inject({ url: `/v1/marketplace/bgm/${a.id}/master`, headers: staff.authHeader });
    const mine = async () => (await h.app.inject({ url: '/v1/me/bgm-licences', headers: staff.authHeader })).json().items as Array<{ id: string; listed: boolean }>;

    const first = await buy();
    expect(await mine()).toMatchObject([{ id: a.id, listed: true }]);
    // A partial refund leaves the licence standing.
    await refund(first, 300, 'part');
    expect((await master()).statusCode).toBe(200);
    // A full refund closes it: no download, not in the account, the row kept as the record.
    await refund(first, 980, 'full');
    expect((await master()).statusCode).toBe(404);
    expect(await mine()).toEqual([]);
    const rows = await query<{ order_id: string; revoked_at: Date | null; revoke_reason: string | null }>(
      `SELECT order_id, revoked_at, revoke_reason FROM official_bgm_licenses WHERE buyer_id = ?`, [staff.id]);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.revoked_at).not.toBeNull();
    expect(rows[0]!.revoke_reason).toBe(`refund:${first}`);
    expect(await query(`SELECT id FROM orders WHERE id = ?`, [first])).toHaveLength(1);

    // Buying again after a refund works and is a new licence.
    const second = await buy();
    expect(second).not.toBe(first);
    expect((await master()).statusCode).toBe(200);

    // Taken out of the library: the licence and the download stand, and the account still lists it.
    const archived = await h.app.inject({ method: 'POST', url: `${base}/${a.id}/state`, headers: admin.authHeader,
      payload: { action: 'archive', reason: 'Withdrawn from the library' } });
    expect(archived.json().state).toBe('archived');
    expect((await h.app.inject({ url: '/v1/marketplace/bgm' })).json().items).toEqual([]);
    expect((await master()).statusCode).toBe(200);
    expect(await mine()).toMatchObject([{ id: a.id, listed: false }]);
  }, 120_000);
});
