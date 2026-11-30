import { AppError } from '@yuha/contracts';
import { getOrder, queryOne, recordPayment, setOrderStatus, withTx, writeAuditLog } from '@yuha/db';
import type { AppContext } from '../context.js';
import { noticeRefund } from './billing-notices.js';
import { reverseEntitlements } from './webhooks.js';

const LICENCES = new Set(['market_license', 'official_bgm_license']);

/**
 * A refund made outside Stripe, recorded by an admin (product owner,
 * 2026-11-30). Stablecoin refunds are sent by a person from the operator's
 * wallet; nothing on-chain tells the system they happened, so a licence paid
 * in JPYC/USDC/NETX stayed open after its money went back.
 *
 * This does what a card refund's webhook does, through the same code: records
 * the refund, takes back what the money bought (unused credits, or the licence
 * on a full refund; reverseEntitlements), moves the order to refunded or
 * partially refunded, and tells the buyer. The amount is the running total
 * refunded, as Stripe reports it, so recording the same refund twice adds
 * nothing. Card orders are refused: their refund belongs in Stripe, whose
 * webhook records it, and recording it here as well would count it twice.
 */
export async function recordManualRefund(
  ctx: AppContext,
  params: {
    orderId: string;
    totalRefundedMinor: number;
    /** The refund transfer's hash, or where the evidence is. Kept in the audit log and on the payment row. */
    evidence: string;
    reason: string;
    actorId: string;
    actorRole: string;
  },
): Promise<{ status: 'refunded' | 'partially_refunded'; refundedMinor: number }> {
  const order = await getOrder(params.orderId);
  if (!order) throw new AppError('NOT_FOUND', 'order not found');
  if (order.payment_method !== 'stablecoin') {
    throw new AppError('CONFLICT', 'a card refund is made in Stripe, which records it', { reason: 'refund_in_stripe' });
  }
  if (order.status !== 'paid' && order.status !== 'partially_refunded') {
    throw new AppError('CONFLICT', 'only a paid order can be refunded', { reason: 'not_refundable', status: order.status });
  }
  if (params.totalRefundedMinor > order.amount_minor) {
    throw new AppError('VALIDATION_FAILED', 'the total refunded cannot exceed what was paid');
  }

  const result = await withTx(async (tx) => {
    const row = await queryOne<{ refunded: number }>(
      `SELECT COALESCE(-SUM(amount_minor), 0) AS refunded FROM payments
        WHERE order_id = ? AND kind = 'refund' AND status = 'succeeded'`,
      [order.id], tx,
    );
    const before = Number(row?.refunded ?? 0);
    if (params.totalRefundedMinor <= before) {
      throw new AppError('CONFLICT', 'that much has already been recorded as refunded', { reason: 'already_recorded', refundedMinor: before });
    }
    await recordPayment({
      orderId: order.id, userId: order.user_id, kind: 'refund',
      stripeObjectId: `manual:${order.id}:${params.totalRefundedMinor}`,
      amountMinor: -(params.totalRefundedMinor - before), status: 'succeeded', occurredAt: new Date(),
      raw: { manual: true, evidence: params.evidence, actorId: params.actorId },
    }, tx);
    await reverseEntitlements(ctx, {
      subject: {
        userId: order.user_id, amountMinor: order.amount_minor, invoiceId: null,
        order: { id: order.id, user_id: order.user_id, amount_minor: order.amount_minor, price_key: order.price_key },
      },
      reversedMinor: params.totalRefundedMinor,
      reasonTag: 'refund',
    }, tx);
    const status = params.totalRefundedMinor >= order.amount_minor ? 'refunded' as const : 'partially_refunded' as const;
    await setOrderStatus({ orderId: order.id, status, refundedAmountMinor: params.totalRefundedMinor }, tx);
    await writeAuditLog({
      actorId: params.actorId, actorRole: params.actorRole, action: 'order.manual_refund',
      subjectType: 'order', subjectId: order.id, reason: params.reason,
      before: { status: order.status, refundedMinor: before },
      after: { status, refundedMinor: params.totalRefundedMinor, evidence: params.evidence },
    }, tx);
    return { status, before };
  });

  await noticeRefund(ctx, {
    userId: order.user_id,
    ref: `manual:${order.id}:${params.totalRefundedMinor}`,
    amountMinor: params.totalRefundedMinor - result.before,
    totalRefundedMinor: params.totalRefundedMinor,
    paidMinor: order.amount_minor,
    currency: order.currency,
    channel: 'stablecoin',
    bought: LICENCES.has(order.price_key) ? 'licence' : 'credits',
  });
  return { status: result.status, refundedMinor: params.totalRefundedMinor };
}
