import { AppError } from '@yuha/contracts';
import {
  attachCheckoutSession, findOrderByIdempotencyKey, getActiveProduct, getActiveSubscription, getOfficialBgm,
  getUser, hasOfficialBgmLicense, trackEvent, withTx,
} from '@yuha/db';
import type { AppContext } from '../context.js';
import { assertNotStablecoinClaimed } from './billing.js';
import { canBuyOfficialBgm } from './official-marketplace.js';
import { createPurchaseOrder } from './purchase-cap.js';

/**
 * What both payment channels check before an official BGM licence is sold:
 * the sales switch for this viewer, the track published with cleared sale
 * rights, and no licence already held. Card and stablecoin share it, so one
 * cannot sell what the other would refuse.
 */
export async function officialBgmForSale(ctx: AppContext, params: { userId: string; role?: string; bgmId: string }) {
  if (!canBuyOfficialBgm(ctx.config.OFFICIAL_BGM_MARKETPLACE_SALES, params.role)) {
    throw new AppError('NOT_FOUND', 'official BGM licences are not on sale');
  }
  const bgm = await withTx((tx) => getOfficialBgm(params.bgmId, tx, 'share'));
  if (!bgm || bgm.state !== 'published') throw new AppError('NOT_FOUND', 'BGM not found');
  if (bgm.sale_rights !== 'cleared') {
    throw new AppError('CONFLICT', 'this track is not on sale', { reason: 'not_on_sale' });
  }
  if (await hasOfficialBgmLicense(bgm.id, params.userId)) {
    throw new AppError('CONFLICT', 'you already hold a licence for this track', { reason: 'already_licensed' });
  }
  return bgm;
}

/**
 * Buying a licence for one official BGM track (docs/PAYMENTS_DESIGN.md §1;
 * product owner, 2026-11-30), by card. Stablecoin takes the same checks in
 * services/stablecoin.ts, with the track's id as `trackId`.
 */
export async function createOfficialBgmCheckout(
  ctx: AppContext,
  params: { userId: string; role?: string; bgmId: string; idempotencyKey: string },
): Promise<{ orderId: string; checkoutUrl: string; simulated: boolean }> {
  if (!(await ctx.features()).cardPaymentsEnabled) {
    throw new AppError('CARD_PAYMENTS_CLOSED', 'card payment is not open on this deployment');
  }
  const bgm = await officialBgmForSale(ctx, params);

  const product = await getActiveProduct('official_bgm_license');
  if (!product || !product.active) throw new AppError('NOT_FOUND', 'official BGM licences are not available');

  const user = await getUser(params.userId);
  if (!user) throw new AppError('UNAUTHENTICATED', 'user not found');
  if (!user.age_confirmed_at) throw new AppError('AGE_NOT_CONFIRMED', 'age confirmation is required before purchase');

  // An idempotency key resumes an order only for the same product and the same
  // track: the licence is granted from `orders.metadata.bgm_id` (services/market.ts says why).
  const existing = await findOrderByIdempotencyKey(params.userId, params.idempotencyKey);
  if (existing && (existing.price_key !== product.price_key || existing.price_version !== product.version
    || existing.metadata['bgm_id'] !== bgm.id)) {
    throw new AppError('IDEMPOTENCY_KEY_REUSED', 'this idempotency key already belongs to a different order',
      { existingPriceKey: existing.price_key, requestedPriceKey: product.price_key });
  }
  if (existing?.status === 'paid') throw new AppError('CONFLICT', 'this order has already been paid');
  if (existing) assertNotStablecoinClaimed(existing);

  const order = existing ?? (await createPurchaseOrder(ctx, {
    userId: params.userId,
    priceKey: product.price_key,
    priceVersion: product.version,
    kind: product.kind,
    amountMinor: product.amount_minor,
    currency: product.currency,
    idempotencyKey: params.idempotencyKey,
    metadata: { units: product.units, kind: 'official_bgm_license', bgm_id: bgm.id },
  }));

  // Back through the shared return page, which waits on the order and knows a
  // declined card from a slow webhook; it names the licence, not credits.
  const success = new URL('/checkout/complete', ctx.config.PUBLIC_WEB_URL);
  success.searchParams.set('order_id', order.id);
  const back = new URL('/marketplace', ctx.config.PUBLIC_WEB_URL);
  const activeSub = await getActiveSubscription(params.userId);
  const session = await ctx.payments.createCheckout({
    orderId: order.id,
    userId: params.userId,
    userEmail: user.email,
    priceKey: product.price_key,
    priceVersion: product.version,
    amountMinor: product.amount_minor,
    currency: product.currency,
    stripePriceId: product.stripe_price_id,
    kind: product.kind,
    successUrl: success.toString(),
    cancelUrl: back.toString(),
    idempotencyKey: `${params.userId}:${params.idempotencyKey}`,
    existingCustomerId: activeSub?.stripe_customer_id ?? null,
  });
  await attachCheckoutSession({ orderId: order.id, sessionId: session.sessionId, customerId: session.customerId });
  await trackEvent({
    name: 'official_bgm_checkout_started', userRef: params.userId, props: { bgm_id: bgm.id },
    runMode: ctx.config.mode, isInternal: ctx.config.isDemo,
  }).catch(() => undefined);
  return { orderId: order.id, checkoutUrl: session.url, simulated: session.simulated };
}

/**
 * The full master, for a buyer who holds a licence. Signed for ten minutes
 * and named after the track, so the download is not a hash.
 */
export async function officialBgmMasterDownload(ctx: AppContext, bgmId: string, userId: string) {
  const bgm = await withTx((tx) => getOfficialBgm(bgmId, tx, 'share'));
  if (!bgm || !(await hasOfficialBgmLicense(bgm.id, userId))) throw new AppError('NOT_FOUND', 'no licence for this BGM');
  const safe = bgm.title.replace(/[\\/:*?"<>|\u0000-\u001f]/g, '').trim().slice(0, 80) || 'yuha-bgm';
  const signed = await ctx.storage.signedUrl({
    zone: 'delivery', key: bgm.master_key, ttlSeconds: 600, filename: `${safe}.${bgm.master_format}`,
  });
  return { url: signed.url, expiresAt: signed.expiresAt.toISOString() };
}
