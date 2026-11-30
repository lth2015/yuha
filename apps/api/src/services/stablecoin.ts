import { AppError } from '@yuha/contracts';
import {
  closeIntent,
  findLatestIntentForOrder,
  findOpenIntentForOrder,
  findOpenIntentForPayer,
  findOrderByIdempotencyKey,
  getActiveProduct,
  getOrderForUser,
  getQuote,
  getUser,
  getChainCursor,
  getVerifiedWallet,
  insertQuoteWithIntent,
  lockOrder,
  markIntentPrepared,
  withTxRetry,
  type OrderRow,
  type StablecoinIntentRow,
  type StablecoinQuoteRow,
} from '@yuha/db';
import {
  encodeTransferCalldata,
  quoteAmountAtomic,
  toDisplayAddress,
  type TokenSpec,
} from '@yuha/providers';
import { readerFor, type AppContext } from '../context.js';
import { assertConfiguredTokensVerified, SCAN_STREAM } from './stablecoin-scan.js';
import { createPurchaseOrder } from './purchase-cap.js';
import { acceptingStablecoinTokens, scanStartBlockFor, stablecoinTokenFor } from './stablecoin-tokens.js';
import { stablecoinAllowedFor } from './payment-methods.js';
import { usdcJpyRate } from './stablecoin-rate.js';
import { officialBgmForSale } from './official-bgm-sales.js';
import { getPublicTrack, hasLicense } from '@yuha/db';

/**
 * Quoting a stablecoin payment, and handing the wallet the exact transfer to
 * send.
 *
 * The URL shape here is /v1/payments/stablecoin/... rather than the
 * specification's /api/orders/:id/stablecoin-quote, for two reasons: this
 * server has only ever served /v1, and an order does not exist before the
 * quote — the card path creates the order and the Stripe session together, so
 * there was no order-without-a-session to quote against. The quote endpoint
 * therefore creates or reuses the order itself, under the same
 * (user, idempotency key) uniqueness the card path uses.
 */

function tokenFor(ctx: AppContext, key: string): TokenSpec {
  // One list of currencies for the whole deployment — see stablecoin-tokens.ts
  // for why this is not a local map any more.
  return stablecoinTokenFor(ctx.config, key);
}

function receiverFor(ctx: AppContext): string {
  const receiver = ctx.config.STABLECOIN_RECEIVER_ADDRESS;
  // Config validation refuses to start without it when the feature is on, so
  // this is the second line of the same defence rather than the first.
  if (!receiver) throw new AppError('SERVICE_DISABLED', 'no receiving wallet is configured');
  return receiver.toLowerCase();
}

export interface QuoteResult {
  orderId: string;
  quoteId: string;
  chainId: number;
  tokenKey: string;
  tokenAddress: string;
  /**
   * How many decimals that token has, so the interface can render the atomic
   * amount as a number a person can compare with their wallet balance. Sent
   * rather than assumed: the whole point of the on-chain check is that a
   * client must not carry its own copy of this.
   */
  tokenDecimals: number;
  /** Atomic units as a decimal string. Never a number: 18 decimals do not fit. */
  amountAtomic: string;
  priceJpy: number;
  /**
   * JPY per token the amount was computed from, exactly as the source gave it,
   * and the buffer applied on top. Both null for JPYC, which has no rate. Shown
   * to the buyer so a USDC amount is never a number without its derivation.
   */
  rateText: string | null;
  rateBufferBps: number | null;
  receiver: string;
  payer: string;
  expiresAt: string;
  roundedUp: boolean;
}

/** The thing a licence order is for: a user song (`track_id`) or an official BGM track (`bgm_id`). */
function licensedSubject(metadata: Record<string, unknown>): string | null {
  return ((metadata['track_id'] ?? metadata['bgm_id']) as string | undefined) ?? null;
}

function viewQuote(q: StablecoinQuoteRow): QuoteResult {
  return {
    orderId: q.order_id,
    quoteId: q.id,
    chainId: q.chain_id,
    tokenKey: q.token_key,
    tokenAddress: toDisplayAddress(q.token_address),
    tokenDecimals: q.token_decimals,
    amountAtomic: q.amount_atomic,
    priceJpy: Number(q.price_jpy),
    receiver: toDisplayAddress(q.receiver),
    payer: toDisplayAddress(q.payer),
    expiresAt: q.expires_at.toISOString(),
    roundedUp: q.rounded_up,
    rateText: q.rate_text,
    rateBufferBps: q.rate_buffer_bps === null ? null : Number(q.rate_buffer_bps),
  };
}

/**
 * The order this wallet is already waiting to pay, when asking again is a
 * return to it.
 *
 * The page keeps its idempotency key in memory, so a payer who leaves to buy
 * gas and comes back arrives with a new key — a new order — and "one open
 * payment per wallet" refused it while the abandoned quote held the slot:
 * twenty-five minutes at best, and indefinitely while the scanner was failing,
 * because the sweep that frees slots runs only after a successful pass. The
 * same person paying for the same thing from the same wallet is that order
 * coming back, and re-quoting the same order is already how a price is
 * refreshed. Anything else — another product, another song, another person —
 * still meets the refusal.
 */
async function waitingOrderToReturnTo(params: {
  userId: string;
  chainId: number;
  payer: string;
  priceKey: string;
  priceVersion: number;
  trackId: string | null;
}) {
  const intent = await findOpenIntentForPayer({ chainId: params.chainId, payer: params.payer });
  if (!intent) return undefined;
  const order = await getOrderForUser(intent.order_id, params.userId);
  if (!order) return undefined;
  if (order.price_key !== params.priceKey || order.price_version !== params.priceVersion) return undefined;
  if (licensedSubject(order.metadata) !== params.trackId) return undefined;
  return order;
}

export async function createStablecoinQuote(
  ctx: AppContext,
  params: {
    userId: string;
    priceKey: string;
    idempotencyKey: string;
    tokenKey: string;
    payer: string;
    trackId?: string;
    /** The buyer's role: the official BGM sales switch can admit staff only. */
    role?: string;
  },
): Promise<QuoteResult> {
  const token = tokenFor(ctx, params.tokenKey);
  // Enabled is not enough: an operator may have paused this currency (NETX,
  // whose price is fixed while its market moves). Only NEW quotes stop.
  if (!acceptingStablecoinTokens(ctx.config, await ctx.features()).some((t) => t.key === token.key)) {
    throw new AppError('SERVICE_DISABLED', 'payments in that currency are paused');
  }
  const receiver = receiverFor(ctx);
  // An official BGM licence names its track as `trackId`, and passes the card path's checks.
  let licensedBgm: { id: string } | undefined;
  if (params.priceKey === 'official_bgm_license') {
    if (!params.trackId) throw new AppError('VALIDATION_FAILED', 'an official BGM licence is bought from the BGM library, for one track');
    licensedBgm = await officialBgmForSale(ctx, { userId: params.userId, role: params.role, bgmId: params.trackId });
  }
  const payer = params.payer.toLowerCase();

  const user = await getUser(params.userId);
  if (!user) throw new AppError('UNAUTHENTICATED', 'user not found');
  if (!user.age_confirmed_at) throw new AppError('AGE_NOT_CONFIRMED', 'age confirmation is required before purchase');

  // The payer must have proved control of this wallet. Everything downstream
  // treats it as established, so this is where "the client said so" stops.
  const wallet = await getVerifiedWallet({ userId: params.userId, chainId: token.chainId, address: payer });
  if (!wallet) throw new AppError('VALIDATION_FAILED', 'prove control of that wallet first');

  /*
   * A licence sale needs the track AND its author on the order.
   *
   * This path wrote neither `creator_id` nor any of the checks the card path
   * makes, and `grantEntitlementForOrder` throws without both — so a licence
   * bought in JPYC took the money, confirmed the intent, marked the order
   * paid, and then threw on delivery. Nothing retried it: the recovery sweep
   * re-ran the same code and threw again.
   *
   * The checks are the card path's, for the same reasons: a track that does
   * not exist cannot be licensed, your own song is not a purchase, and a
   * second licence for a song you already hold would be money taken for a row
   * `track_licenses` refuses to write twice.
   */
  let licensedTrack: { id: string; ownerId: string } | undefined;
  if (params.priceKey === 'market_license') {
    if (!params.trackId) throw new AppError('VALIDATION_FAILED', 'a licence needs a song');
    const track = await getPublicTrack(params.trackId);
    if (!track) throw new AppError('NOT_FOUND', 'song not found on the market');
    if (track.owner_id === params.userId) {
      throw new AppError('CONFLICT', 'this is your own song — creators license their work to others');
    }
    if (await hasLicense(params.trackId, params.userId)) {
      throw new AppError('CONFLICT', 'you already hold a license for this song');
    }
    licensedTrack = { id: track.id, ownerId: track.owner_id };
  }
  const product = await getActiveProduct(params.priceKey);
  if (!product || !product.active) throw new AppError('NOT_FOUND', 'that product is not available');
  /*
   * The same rule the pricing page and the confirmation screen render from
   * (services/payment-methods.ts). It used to be a list of two price keys
   * here and a copy of that list in the browser, so a product added to one
   * was missing from the other.
   */
  if (!stablecoinAllowedFor(product.kind)) {
    throw new AppError(
      'VALIDATION_FAILED',
      'a subscription renews automatically and cannot be paid for in stablecoin — buy a top-up pack instead',
    );
  }
  if (product.currency !== 'jpy') {
    // Quoting is defined against a JPY list price; a catalogue in another
    // currency would need its own conversion policy, not a silent one.
    throw new AppError('SERVICE_DISABLED', 'stablecoin quoting is defined for JPY prices only');
  }

  const existing =
    (await findOrderByIdempotencyKey(params.userId, params.idempotencyKey)) ??
    (await waitingOrderToReturnTo({
      userId: params.userId,
      chainId: token.chainId,
      payer,
      priceKey: product.price_key,
      priceVersion: product.version,
      trackId: params.trackId ?? null,
    }));
  if (existing) {
    // Same guard the card path has, and for the same reason: `drop_5` and
    // `market_license` are both 980 JPY, so an amount check cannot catch a key
    // reused across the two.
    if (existing.price_key !== product.price_key || existing.price_version !== product.version) {
      throw new AppError('IDEMPOTENCY_KEY_REUSED', 'this idempotency key already belongs to a different order');
    }
    if (params.trackId && licensedSubject(existing.metadata) !== params.trackId) {
      throw new AppError('IDEMPOTENCY_KEY_REUSED', 'this idempotency key already belongs to a different song');
    }
    /*
     * Paid, refunded or partially refunded all mean "not payable again".
     *
     * Only `paid` was refused, so a refunded order could be re-quoted and
     * re-paid: `markOrderPaid` matches none of those states, so the second
     * payment was taken, delivered nothing, and answered `fulfilled`.
     */
    if (['paid', 'refunded', 'partially_refunded'].includes(existing.status)) {
      throw new AppError('CONFLICT', 'this order can no longer be paid', { reason: 'orderClosed', orderId: existing.id });
    }
    assertNotCardClaimed(existing);
  }

  /*
   * Before any number is computed from `token.decimals`, the chain is asked
   * whether that is really this contract's precision. Doing it here and not
   * only in the worker is the point: this function is where the amount a
   * customer is asked to pay comes from.
   */
  // The token's own chain: NETX is checked against BNB Smart Chain, not Polygon.
  const reader = readerFor(ctx, token.chainId);
  if (!reader) throw new AppError('SERVICE_DISABLED', 'stablecoin payments are not configured');
  await assertConfiguredTokensVerified(ctx, reader, token.chainId);

  /*
   * JPYC consults no rate at all — one token per yen is pricing policy. USDC
   * is priced as one US dollar: the JPY list price at USD/JPY, read live from
   * two independent sources that must agree, plus the configured buffer.
   * Read here, before the transaction, so no database lock is held across
   * two network calls.
   */
  // Only a market-priced token consults a rate. NETX's price is fixed (¥40)
  // and must not fail because a USD/JPY feed is down.
  const rate = token.pricing.kind === 'usd-market' ? await usdcJpyRate(ctx) : null;
  const bufferBps = rate ? ctx.config.STABLECOIN_USDC_BUFFER_BPS : null;
  const { amountAtomic, rounded } = quoteAmountAtomic({
    priceJpy: product.amount_minor,
    token,
    rate: rate?.chosen.rate ?? null,
    bufferBps: bufferBps ?? 0,
  });

  const expiresAt = new Date(Date.now() + ctx.config.STABLECOIN_QUOTE_TTL_SECONDS * 1000);
  /*
   * No cursor means the watcher has not started, and a quote cannot be made.
   *
   * `?? 0n` was here, and zero is not a conservative default: `before_start_block`
   * is the only bound on how OLD a satisfying transfer may be, so a start block
   * of zero lets any historical transfer from a verified wallet settle a
   * brand-new quote — once per (chain, tx, log), which is once per old payment
   * that wallet ever made to this address. Reachable from the API alone,
   * through the report endpoint, without the scanner running at all.
   *
   * Refusing is the honest answer: the feature is not ready to take money
   * until something is watching the chain for it.
   */
  const cursor = await getChainCursor({ chainId: token.chainId, stream: SCAN_STREAM });
  const configured = scanStartBlockFor(ctx.config, token.chainId);
  const scanFrom = cursor ?? (configured === undefined ? undefined : BigInt(configured));
  if (scanFrom === undefined) {
    throw new AppError('SERVICE_DISABLED', 'stablecoin payments are not being watched for yet — try again shortly');
  }

  return withTxRetry(async (tx) => {
    const order =
      existing ??
      (await createPurchaseOrder(
        ctx,
        {
          userId: params.userId,
          priceKey: product.price_key,
          priceVersion: product.version,
          kind: product.kind,
          amountMinor: product.amount_minor,
          currency: product.currency,
          idempotencyKey: params.idempotencyKey,
          metadata: {
            units: product.units,
            validity_days: product.validity_days,
            // Both, or neither: `grantEntitlementForOrder` refuses a licence
            // order carrying only one of them, and that refusal arrives after
            // the money has already been taken.
            ...(licensedTrack ? { track_id: licensedTrack.id, creator_id: licensedTrack.ownerId } : {}),
            ...(licensedBgm ? { bgm_id: licensedBgm.id } : {}),
          },
          paymentMethod: 'stablecoin',
        },
        tx,
      ));

    // Prepare and re-quote must observe each other's committed state. Without
    // the shared order lock, a quoted intent can become prepared after the
    // cross-chain guard reads it but before that guard cancels it.
    await lockOrder(order.id, tx);
    const current = await getOrderForUser(order.id, params.userId, tx);
    if (!current) throw new AppError('NOT_FOUND', 'order not found');
    if (['paid', 'refunded', 'partially_refunded'].includes(current.status)) {
      throw new AppError('CONFLICT', 'this order can no longer be paid', { reason: 'orderClosed', orderId: current.id });
    }
    assertNotCardClaimed(current);

    /*
     * A re-quote for the SAME order supersedes the old one: the previous
     * intent is closed so it stops holding the wallet's slot, and its quote
     * row stays, because a superseded price is part of the record of what the
     * customer was shown.
     *
     * An open intent for a DIFFERENT order is a conflict. One wallet, one
     * payment at a time — if two were open, a transfer arriving with the
     * matching amount would be ambiguous between them, and nothing else in
     * this design can disambiguate it.
     */
    const openForPayer = await findOpenIntentForPayer({ chainId: token.chainId, payer }, tx);
    if (openForPayer) {
      if (openForPayer.order_id !== order.id) {
        /*
         * `releasesAt` is when the expiry sweep frees the slot: the quote's
         * expiry plus the grace it waits for a late-scanned payment. A page
         * that only said "the state changed" left the payer nothing to do.
         */
        const held = await getQuote(openForPayer.quote_id, tx);
        throw new AppError(
          'CONFLICT',
          'this wallet already has a payment waiting — finish or cancel it before starting another',
          {
            reason: 'walletBusy',
            orderId: openForPayer.order_id,
            releasesAt: held
              ? new Date(held.expires_at.getTime() + ctx.config.STABLECOIN_INTENT_GRACE_SECONDS * 1000).toISOString()
              : null,
          },
        );
      }
      /*
       * A prepared intent means the wallet was handed the transfer, and the
       * money may already be on its way. Re-quoting cancelled it all the
       * same, so a payer whose page reloaded mid-payment was offered a new
       * price to pay again while the first transfer was in flight. While its
       * quote is live it is resumed as it was; after that, nothing new is
       * issued until the sweep could have seen the payment arrive.
       */
      if (openForPayer.state !== 'quoted') {
        const held = await getQuote(openForPayer.quote_id, tx);
        if (held && held.token_key === token.key && held.expires_at.getTime() > Date.now()) return viewQuote(held);
        throw paymentInFlight(ctx, order.id, held);
      }
      await closeIntent({ intentId: openForPayer.id, state: 'cancelled' }, tx);
    }

    /*
     * And the ORDER's own slot, which may be held from a different wallet.
     *
     * The rule "one payment at a time" was enforced per wallet only, so a
     * customer with two verified wallets could quote the same order twice and
     * hold two live slots. Paying both took both payments: the first settled,
     * and the second found an order it could not move — which, before the
     * settle path was fixed, reported success and appeared in no queue. The
     * unique index added in 0016 now makes two open intents for one order
     * impossible; this is what makes a legitimate re-quote from a second
     * wallet still work, by superseding the first.
     */
    const openForOrder = await findOpenIntentForOrder(order.id, tx);
    if (openForOrder && openForOrder.id !== openForPayer?.id) {
      /*
       * Except across chains once the wallet has the transfer. A `prepared`
       * intent means the calldata was handed to a wallet and the payment may
       * already be on its way; superseding it with a quote on the OTHER chain
       * closed the only intent that payment could attach to, and sent the
       * customer's report of it to a chain that has never seen it. They can
       * finish it, or let the quote expire and start again.
       */
      if (openForOrder.chain_id !== token.chainId && openForOrder.state !== 'quoted') {
        throw new AppError(
          'CONFLICT',
          'a payment for this order may already be on its way on another network — finish it, or wait for its quote to expire',
          { reason: 'otherChain', orderId: order.id },
        );
      }
      // The same, from another wallet on this chain: that payment may be in
      // flight too, and superseding its intent leaves it nothing to attach to.
      if (openForOrder.state !== 'quoted') {
        throw paymentInFlight(ctx, order.id, await getQuote(openForOrder.quote_id, tx));
      }
      await closeIntent({ intentId: openForOrder.id, state: 'cancelled' }, tx);
    }

    const { quote } = await insertQuoteWithIntent(
      {
        orderId: order.id,
        userId: params.userId,
        tokenKey: token.key,
        chainId: token.chainId,
        tokenAddress: token.address,
        tokenDecimals: token.decimals,
        receiver,
        payer,
        priceJpy: product.amount_minor,
        amountAtomic: amountAtomic.toString(),
        rateText: rate?.chosen.rate.text ?? null,
        rateProvider: rate?.chosen.provider ?? null,
        rateSourceAt:
          rate?.chosen.sourceTimestampMs !== undefined && rate ? new Date(rate.chosen.sourceTimestampMs) : null,
        rateObservedAt: rate ? new Date(rate.chosen.observedAtMs) : null,
        rateBufferBps: bufferBps,
        rateReferenceText: rate ? `${rate.reference.provider}=${rate.reference.rate.text}` : null,
        roundedUp: rounded,
        /*
         * Where the scanner has reached, so this quote cannot be settled by a
         * payment that was already on the chain when it was asked for.
         *
         * This was hardcoded to 0, which disabled `before_start_block`
         * entirely — the verifier bounds inclusion only from above, so an
         * arbitrarily old transfer could satisfy a brand-new quote. Combined
         * with a re-quote closing an intent without regard for a payment in
         * flight, two payments could buy one entitlement.
         *
         * The cursor rather than a fresh chain read: it is a database lookup
         * on the request path, it is what the scanner will actually search
         * from, and a quote whose start block sat ahead of the cursor would
         * describe a range nothing ever looks at.
         */
        startBlock: scanFrom,
        configVersion: ctx.config.STABLECOIN_CONFIG_VERSION,
        expiresAt,
      },
      tx,
    );
    return viewQuote(quote);
  });
}

function paymentInFlight(ctx: AppContext, orderId: string, held: StablecoinQuoteRow | undefined): AppError {
  return new AppError(
    'CONFLICT',
    'a payment for this order may already be on its way — finish it, or wait until it can no longer arrive',
    {
      reason: 'paymentInFlight',
      orderId,
      // When the sweep frees the slot: the quote's expiry plus the grace it
      // waits for a late-scanned payment.
      releasesAt: held
        ? new Date(held.expires_at.getTime() + ctx.config.STABLECOIN_INTENT_GRACE_SECONDS * 1000).toISOString()
        : null,
    },
  );
}

/**
 * An order already in the card channel must not also be quoted in stablecoin.
 *
 * §9: one active channel per order. A Stripe session id is the stronger
 * evidence — it means a checkout really was opened — and `payment_method`
 * covers the case where it was set without one.
 */
function assertNotCardClaimed(order: OrderRow): void {
  if (order.stripe_checkout_session_id || order.payment_method === 'card') {
    throw new AppError('CONFLICT', 'this order is already being paid by card');
  }
}

export interface PreparedTransfer {
  chainId: number;
  /** The token contract. The transfer goes to the receiver inside the calldata. */
  to: string;
  data: string;
  value: '0';
  amountAtomic: string;
  receiver: string;
  expiresAt: string;
  /**
   * What the account's transaction count was, when we can read it. Null until
   * the RPC client exists — and null is honest: this is evidence recorded
   * about a payment, never a reservation, because a nonce in someone else's
   * wallet cannot be reserved. See docs/STABLECOIN_V1_PLAN.md §1.
   */
  predictedNonce: number | null;
}

export async function prepareStablecoinPayment(
  ctx: AppContext,
  params: { userId: string; orderId: string },
): Promise<PreparedTransfer> {
  if (!ctx.config.STABLECOIN_ENABLED) {
    throw new AppError('SERVICE_DISABLED', 'stablecoin payments are not available');
  }
  return withTxRetry(async (tx) => {
    await lockOrder(params.orderId, tx);
    const order = await getOrderForUser(params.orderId, params.userId, tx);
    if (!order) throw new AppError('NOT_FOUND', 'order not found');
    // The same set the quote path refuses, and for the same reason: handing a
    // wallet live transfer calldata for a refunded order invites a payment that
    // `markOrderPaid` will not accept.
    if (['paid', 'refunded', 'partially_refunded'].includes(order.status)) {
      throw new AppError('CONFLICT', 'this order can no longer be paid', { reason: 'orderClosed', orderId: order.id });
    }

    const intent = await findOpenIntentForOrder(params.orderId, tx);
    if (!intent) throw new AppError('NOT_FOUND', 'no live quote for this order — ask for a new one');
    const quote = await getQuote(intent.quote_id, tx);
    if (!quote) throw new AppError('NOT_FOUND', 'quote not found');
    if (quote.expires_at.getTime() <= Date.now()) {
      throw new AppError('CONFLICT', 'that quote has expired — ask for a new one', { reason: 'quoteExpired' });
    }

    // Built from the stored quote, not from anything in the request: the amount,
    // the receiver and the token are the server's, and the wallet is handed
    // calldata it can check rather than fields it has to assemble.
    const data = encodeTransferCalldata(quote.receiver, BigInt(quote.amount_atomic));
    if (!(await markIntentPrepared({ intentId: intent.id, predictedNonce: null }, tx))) {
      throw new AppError('CONFLICT', 'that payment is no longer open — ask for a new quote', { reason: 'quoteExpired' });
    }

    return {
      chainId: quote.chain_id,
      to: toDisplayAddress(quote.token_address),
      data,
      value: '0',
      amountAtomic: quote.amount_atomic,
      receiver: toDisplayAddress(quote.receiver),
      expiresAt: quote.expires_at.toISOString(),
      predictedNonce: null,
    };
  });
}

export interface PaymentStatus {
  orderId: string;
  orderStatus: string;
  paymentMethod: string | null;
  /**
   * Whether what was bought has actually been handed over.
   *
   * Carried here so the payment page has ONE thing to poll and so that what it
   * calls success is delivery rather than "paid". The two are deliberately
   * separate transactions — a crash between them leaves a paid order waiting
   * for fulfilment — so a page that stopped at `paid` would announce a
   * completed purchase while the credits were not yet in the account.
   */
  entitlementGranted: boolean;
  intent: { state: string; expiresAt: string | null } | null;
  /**
   * The chain the order was quoted on, from its latest intent (open or not);
   * null before any quote. A reported transaction hash is looked up there —
   * a NETX payment is on BNB Smart Chain, not Polygon.
   */
  chainId: number | null;
}

export async function stablecoinPaymentStatus(
  params: { userId: string; orderId: string },
): Promise<PaymentStatus> {
  const order = await getOrderForUser(params.orderId, params.userId);
  if (!order) throw new AppError('NOT_FOUND', 'order not found');
  const intent: StablecoinIntentRow | undefined = await findOpenIntentForOrder(params.orderId);
  const quote = intent ? await getQuote(intent.quote_id) : undefined;
  const latest = intent ?? (await findLatestIntentForOrder(params.orderId));
  return {
    chainId: latest?.chain_id ?? null,
    orderId: order.id,
    orderStatus: order.status,
    paymentMethod: order.payment_method,
    entitlementGranted: !!order.entitlement_granted_at,
    intent: intent ? { state: intent.state, expiresAt: quote?.expires_at.toISOString() ?? null } : null,
  };
}
