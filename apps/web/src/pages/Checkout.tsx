import { useEffect, useState } from 'react';
import { CHECKOUT_RETURN_KEY } from '../lib/checkout-return';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import type { OfficialBgmShopItem, OrderView, ProductView } from '@yuha/contracts';
import { ApiError, apiFetch, newIdempotencyKey } from '../lib/api';
import { useI18n } from '../lib/i18n';
import { formatMoney, formatJst, useSession } from '../lib/session';
import { LOCALES } from '../lib/money';
import { safeInternalPath } from '../lib/paths';
import { firstAvailableMethod, paymentMethodsOf, unavailableReason } from '../lib/purchase';
import type { PaymentMethodKey } from '@yuha/contracts';
import { Badge, ErrorNotice, Loading } from '../components/common';
import { catalogTitle } from '../lib/official-bgm-copy';

interface Disclosure {
  configured: boolean;
  isPlaceholder: boolean;
  entityName: string;
  representative: string;
  contact: string;
  notice: string | null;
}

/**
 * UI-10: the final confirmation screen.
 *
 * 消費者庁's guidance on 最終確認画面 requires the price, quantity, timing,
 * renewal and cancellation terms to all be visible at the moment the payment
 * obligation is created — so they are on this page, not behind a link.
 */
/** Literal keys, so `check:i18n` sees each one in use. */
const METHOD_COPY: Record<PaymentMethodKey, { name: string; note: string }> = {
  card: { name: 'checkout.method.card', note: 'checkout.method.cardNote' },
  jpyc: { name: 'checkout.method.jpyc', note: 'checkout.method.jpycNote' },
  usdc: { name: 'checkout.method.usdc', note: 'checkout.method.usdcNote' },
  netx: { name: 'checkout.method.netx', note: 'checkout.method.netxNote' },
};

/** What a licence purchase says it is, in place of the credit-pack rows. Literal keys, as above. */
const LICENCE_COPY = {
  bgm: { name: 'checkout.bgm.name', contents: 'checkout.bgm.contents', delivery: 'checkout.bgm.delivery', validity: 'checkout.bgm.validity',
    terms: 'checkout.bgm.terms', refund: 'checkout.licence.refund' },
  song: { name: 'checkout.song.name', contents: 'checkout.song.contents', delivery: 'checkout.song.delivery', validity: 'checkout.song.validity',
    terms: 'checkout.song.terms', refund: 'checkout.licence.refund' },
} as const;

export function CheckoutConfirm() {
  const [params] = useSearchParams();
  const navigate = useNavigate();
  const priceKey = params.get('price') ?? 'drop_5';
  const { runtime, refreshRuntime } = useSession();
  const { t, lang } = useI18n();

  const [product, setProduct] = useState<ProductView | null>(null);
  const [disclosure, setDisclosure] = useState<Disclosure | null>(null);
  const [agreed, setAgreed] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [loading, setLoading] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [idempotencyKey] = useState(() => newIdempotencyKey('checkout'));
  /*
   * The buyer's choice among the methods the server listed for this product.
   * Null until they pick; the effective choice falls back to the first
   * available one, so a product with a single way to pay needs no click.
   */
  const [picked, setPicked] = useState<PaymentMethodKey | null>(null);
  /*
   * An official BGM licence is for one named track, and this screen is where
   * the buyer sees what they are paying for: the track's title, and a licence
   * rather than "song generations", which is what the shared rows say.
   */
  const bgmLicence = priceKey === 'official_bgm_license';
  const [bgm, setBgm] = useState<OfficialBgmShopItem | null>(null);
  // The same for a licence on another creator's song: it was described as "song generations" too.
  const songLicence = priceKey === 'market_license';
  const [songTitle, setSongTitle] = useState<string | null>(null);
  const licence = bgmLicence ? 'bgm' : songLicence ? 'song' : null;
  const licensedTitle = bgm ? catalogTitle(bgm, lang) : songTitle;

  useEffect(() => {
    void (async () => {
      try {
        const [products, d] = await Promise.all([
          apiFetch<{ items: ProductView[] }>('/v1/products'),
          apiFetch<Disclosure>('/v1/legal/business-disclosure'),
          refreshRuntime(),
        ]);
        /*
         * A price key that is not in the catalogue used to set `product` to
         * null and leave `error` null — and `ErrorNotice` renders nothing
         * when its error is falsy. So `if (!product) return <ErrorNotice />`
         * rendered a completely empty page, at the moment of payment, for a
         * stale tab or a renamed product. This file's own comment records
         * eight days lost to exactly that failure on /pricing.
         */
        const found = products.items.find((p) => p.priceKey === priceKey);
        if (!found) throw new ApiError('NOT_FOUND', t('pay.unknownProduct'), 404);
        if (bgmLicence) {
          const id = params.get('track');
          if (!id) throw new ApiError('NOT_FOUND', t('pay.unknownProduct'), 404);
          setBgm(await apiFetch<OfficialBgmShopItem>(`/v1/marketplace/bgm/${encodeURIComponent(id)}`));
        }
        if (songLicence) {
          const id = params.get('track');
          if (!id) throw new ApiError('NOT_FOUND', t('pay.unknownProduct'), 404);
          setSongTitle((await apiFetch<{ title: string }>(`/v1/tracks/${encodeURIComponent(id)}`)).title);
        }
        setProduct(found);
        setDisclosure(d);
      } catch (err) {
        setError(err);
      } finally {
        setLoading(false);
      }
    })();
  }, [priceKey, refreshRuntime]);

  /*
   * What can pay for this, exactly as the server decided it
   * (services/payment-methods.ts, docs/PAYMENTS_DESIGN.md). The chooser and
   * the action below read the same value, so this page cannot offer a method
   * it would not use or use one it did not offer.
   */
  const methods = product ? paymentMethodsOf(product) : [];
  const fallback = product ? firstAvailableMethod(product) : null;
  const payWith: PaymentMethodKey | null =
    picked && methods.some((m) => m.method === picked && m.available) ? picked : fallback;
  const closedReason = product ? unavailableReason(product) : null;
  const isStablecoin = payWith !== null && payWith !== 'card';

  const proceed = async () => {
    if (!payWith) return;
    const track = params.get('track');
    if (isStablecoin) {
      /*
       * The obligation is created on the next page, by asking for a quote —
       * which is why the amount, the contents, the delivery timing and the
       * cancellation terms above are shown BEFORE that step and repeated
       * there. 消費者庁's 最終確認画面 guidance is about the moment the
       * obligation arises, and for this channel that moment is the quote.
       */
      navigate(
        `/checkout/stablecoin?price=${encodeURIComponent(priceKey)}&token=${payWith}${track ? `&track=${encodeURIComponent(track)}` : ''}`,
      );
      return;
    }
    setSubmitting(true);
    setError(null);
    try {
      /*
       * A licence is checked out against its song, through its own endpoint;
       * everything else through /v1/checkout. Both are the card channel and
       * both answer with the provider's hosted page.
       */
      const res =
        priceKey === 'market_license' && track
          ? await apiFetch<{ orderId: string; checkoutUrl: string; simulated: boolean }>(
              `/v1/market/tracks/${encodeURIComponent(track)}/license`,
              { method: 'POST', idempotencyKey },
            )
          : bgmLicence && track
          ? await apiFetch<{ orderId: string; checkoutUrl: string; simulated: boolean }>(
              `/v1/marketplace/bgm/${encodeURIComponent(track)}/purchase`,
              { method: 'POST', idempotencyKey },
            )
          : await apiFetch<{ orderId: string; checkoutUrl: string; simulated: boolean }>('/v1/checkout', {
              method: 'POST',
              body: { priceKey, idempotencyKey },
            });
      // Card entry always happens on the payment provider's hosted page.
      window.location.href = res.checkoutUrl;
    } catch (err) {
      setError(err);
      setSubmitting(false);
    }
  };

  if (loading) return <Loading />;
  if (!product) {
    return (
      <div className="stack">
        <ErrorNotice error={error} />
        <Link className="btn" to="/pricing">
          {t('pay.backToPricing')}
        </Link>
      </div>
    );
  }

  const nextChargeDate = new Date(Date.now() + 30 * 86400_000).toISOString();

  return (
    <div style={{ maxWidth: 620, margin: '0 auto' }} className="stack stack--loose">
      <h1 style={{ fontSize: 26 }}>{t('checkout.title')}</h1>

      <ErrorNotice error={error} />

      <section className="panel stack">
        <div className="row row--between">
          <h2 style={{ fontSize: 'var(--t-title)', margin: 0 }}>{licence ? t(LICENCE_COPY[licence].name) : product.displayName}</h2>
          {product.autoRenew ? (
            <Badge tone="badge--warn">{t('checkout.badge.autoRenew')}</Badge>
          ) : (
            <Badge>{t('checkout.badge.oneTime')}</Badge>
          )}
        </div>

        <div className="table-wrap">
          <table className="terms-table" style={{ minWidth: 0 }}>
            <tbody>
              <tr>
                <th>{t('checkout.label.amount')}</th>
                <td className="num">
                  {/*
                    The amount is interpolated into the sentence rather than
                    wrapped in markup with "（税込）" tacked on after it: the
                    tax note goes before the figure in some languages and after
                    it in others, and splitting around a tag forces every
                    language into Japanese word order.
                  */}
                  <strong>
                    {t('checkout.amountWithTax', {
                      amount: formatMoney(product.amountMinor, product.currency, LOCALES[lang]),
                    })}
                  </strong>
                </td>
              </tr>
              <tr>
                <th>{t('checkout.label.contents')}</th>
                <td>{licence && licensedTitle
                  ? t(LICENCE_COPY[licence].contents, { title: licensedTitle })
                  : t('checkout.contents', { units: String(product.units) })}</td>
              </tr>
              <tr>
                <th>{t('checkout.label.delivery')}</th>
                <td>{t(licence ? LICENCE_COPY[licence].delivery : 'checkout.delivery')}</td>
              </tr>
              <tr>
                <th>{t('checkout.label.validity')}</th>
                <td>
                  {licence
                    ? t(LICENCE_COPY[licence].validity)
                    : product.validityDays
                    ? t('checkout.validity.days', { days: String(product.validityDays) })
                    : t('checkout.validity.period')}
                </td>
              </tr>
              <tr>
                <th>{t('checkout.label.renewal')}</th>
                <td>
                  {product.autoRenew
                    ? t('checkout.renewal.auto', {
                        date: formatJst(nextChargeDate, false),
                        amount: formatMoney(product.amountMinor, product.currency, LOCALES[lang]),
                      })
                    : t('checkout.renewal.none')}
                </td>
              </tr>
              <tr>
                <th>{t('checkout.label.cancel')}</th>
                <td>
                  {product.autoRenew
                    ? t('checkout.cancel.sub')
                    : t('checkout.cancel.oneTime')}
                </td>
              </tr>
              {/* A licence says which conditions of use it carries: they differ by kind. */}
              {licence && (
                <tr>
                  <th>{t('checkout.label.terms')}</th>
                  <td className="small">{t(LICENCE_COPY[licence].terms)}</td>
                </tr>
              )}
              <tr>
                <th>{t('checkout.label.refund')}</th>
                <td className="small">{t(licence ? LICENCE_COPY[licence].refund : 'checkout.refund')}</td>
              </tr>
            </tbody>
          </table>
        </div>
      </section>

      {/* SEC-13: the operating entity is disclosed on the payment screen itself. */}
      {disclosure && (
        <section className="panel panel--tight stack stack--tight">
          <h2 style={{ fontSize: 'var(--t-lead)', margin: 0 }}>{t('checkout.seller')}</h2>
          <div className="small muted">
            <div>{disclosure.entityName}</div>
            <div>{disclosure.contact}</div>
          </div>
          {disclosure.isPlaceholder && (
            <div className="alert alert--warn small">{disclosure.notice}</div>
          )}
          {/*
            The notice itself stays Japanese wherever it is read — it is the
            filed statutory document, and Tokushoho.tsx is exempt from the
            dictionary for that reason. This is the link to it, which is
            ordinary navigation and reads in the reader's language.
          */}
          <Link className="small standalone-link" to="/legal/tokushoho">
            {t('checkout.tokushohoLink')}
          </Link>
        </section>
      )}

      <section className="panel stack" aria-labelledby="pay-method-title">
        <h2 id="pay-method-title" style={{ fontSize: 'var(--t-title)', margin: 0 }}>
          {t('checkout.method.title')}
        </h2>
        <div className="pay-methods" role="radiogroup" aria-labelledby="pay-method-title">
          {methods.map((m) => (
            <button
              key={m.method}
              type="button"
              role="radio"
              aria-checked={payWith === m.method}
              className={`pay-method${payWith === m.method ? ' is-selected' : ''}`}
              disabled={!m.available}
              onClick={() => setPicked(m.method)}
            >
              <span className="pay-method__name">{t(METHOD_COPY[m.method].name)}</span>
              <span className="pay-method__note small">
                {m.available
                  ? t(METHOD_COPY[m.method].note, {
                      // The fixed rate, from the server: the number a buyer is
                      // charged at is never a literal in a translation.
                      yen: String(runtime?.stablecoin.tokens.find((x) => x.key === m.method)?.yenPerToken ?? ''),
                    })
                  : m.reason === 'no_auto_renewal'
                    ? t('checkout.method.noAutoRenewal')
                    : t('checkout.method.cardClosed')}
              </span>
            </button>
          ))}
        </div>
        {closedReason && (
          <div className="alert alert--info" role="status">
            {closedReason === 'no_auto_renewal' ? t('checkout.closed.noAutoRenewal') : t('checkout.closed.cardClosed')}
          </div>
        )}
      </section>

      <div className="checkbox-row">
        <input
          id="agree"
          type="checkbox"
          checked={agreed}
          onChange={(e) => setAgreed(e.target.checked)}
        />
        {/*
          Split on the placeholder rather than around the tag, so the link can
          sit wherever the sentence puts it: Chinese ends with it, Japanese has
          it in the middle, English ends with it too.
        */}
        <label htmlFor="agree">
          {(() => {
            const [before, after] = t('checkout.agree').split('{terms}');
            return (
              <>
                {before}
                <Link to="/legal/terms">{t('checkout.agree.terms')}</Link>
                {after}
              </>
            );
          })()}
        </label>
      </div>

      <button
        type="button"
        className="btn btn--primary btn--block"
        disabled={!agreed || submitting || !product.available || !payWith}
        onClick={() => void proceed()}
      >
        {submitting
          ? t('checkout.submitting')
          : isStablecoin
            ? t('checkout.payStablecoin', { token: (payWith ?? '').toUpperCase() })
            : t('checkout.pay', { amount: formatMoney(product.amountMinor, product.currency, LOCALES[lang]) })}
      </button>
      {!agreed && product.available && payWith && (
        <p className="small muted" style={{ margin: 0, textAlign: 'center' }}>
          {t('checkout.agreeFirst')}
        </p>
      )}

      {/* About the method that will be used; nothing to say when none can be. */}
      {payWith && (
        <p className="small muted" style={{ margin: 0, textAlign: 'center' }}>
          {isStablecoin ? t('checkout.stablecoinFooter') : t('checkout.cardNote')}
          {runtime?.demo && payWith === 'card' && t('checkout.demoNote')}
        </p>
      )}
    </div>
  );
}

/**
 * PAY-02: the post-payment landing page.
 *
 * It draws nothing from the URL except an order id. Whether entitlements were
 * granted is read from the server, so a hand-crafted "?success=true" cannot
 * make the interface claim a payment happened.
 */
// Where a buyer is sent back to after paying (lib/checkout-return.ts).

function readReturnPath(): string | null {
  try {
    // Only ever an in-app path, never an absolute URL from somewhere else.
    return safeInternalPath(localStorage.getItem(CHECKOUT_RETURN_KEY));
  } catch {
    return null;
  }
}

/*
 * Waiting budget for the return from the payment page.
 *
 * Stripe usually delivers within seconds and the worker drains its queue on a
 * one-second tick, so the first minute is checked briskly; after that the
 * backoff stretches rather than hammering an endpoint that is clearly waiting
 * on something slow. 24 attempts spans about 85 seconds, and "check again"
 * re-arms the whole loop, so the page can always recover on its own.
 */
const MAX_POLLS = 24;

function pollDelay(attempt: number): number {
  if (attempt < 8) return 1500;
  if (attempt < 16) return 3000;
  return 6000;
}

export function CheckoutComplete() {
  const [params] = useSearchParams();
  const orderId = params.get('order_id');
  const { refreshEntitlements } = useSession();
  const { t, lang } = useI18n();
  const [returnTo] = useState(readReturnPath);

  const [order, setOrder] = useState<OrderView | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [waiting, setWaiting] = useState(true);
  // Bumped by "check again" to re-arm the loop below after it has given up.
  const [round, setRound] = useState(0);

  useEffect(() => {
    if (!orderId) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    // Effect-local, so StrictMode's second mount counts from zero in its own
    // closure instead of sharing a counter with the run it just tore down.
    let attempt = 0;

    const poll = async () => {
      if (cancelled) return;
      try {
        const res = await apiFetch<OrderView>(`/v1/orders/${orderId}`);
        if (cancelled) return;
        setOrder(res);
        setError(null);
        if (res.entitlementGranted) {
          await refreshEntitlements();
          if (!cancelled) setWaiting(false);
          return;
        }
        /*
         * A hold is a decision, not a delay: nothing will arrive until a
         * person acts, so the clock stops rather than counting down to "this
         * is taking a while".
         */
        if (res.heldForReview) {
          setWaiting(false);
          return;
        }
        // A payment that did not go through is an answer too: stop asking.
        if (res.status === 'failed' || res.status === 'canceled') {
          setWaiting(false);
          return;
        }
      } catch (err) {
        if (cancelled) return;
        setError(err);
      }
      attempt += 1;
      if (attempt >= MAX_POLLS) {
        setWaiting(false);
        return;
      }
      /*
       * Scheduling lives here, not inside a `setState` updater.
       *
       * It used to be `setAttempts((a) => { ...; timer = setTimeout(...) })`.
       * React may call an updater more than once — StrictMode does so on every
       * render to surface exactly this kind of impurity — and each extra call
       * armed another timer while `timer` kept only the last one, so the rest
       * were never cleared. The loop doubled: measured on a real sandbox
       * payment it fired 25 requests in 8.1s and then stopped dead, because
       * the counter had also been incremented twice per round. The comment
       * above it said "bounded polling"; it was neither bounded the way it
       * claimed nor still running when the webhook landed 57s later.
       */
      timer = setTimeout(() => void poll(), pollDelay(attempt));
    };

    setWaiting(true);
    timer = setTimeout(() => void poll(), 500);
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [orderId, refreshEntitlements, round]);

  /*
   * No order id — say so.
   *
   * This used to `return <ErrorNotice error={error} />` with `error` still
   * null, and ErrorNotice renders nothing when there is no error: the page
   * came back completely blank. That is the failure that left /pricing white
   * for eight days, here on the return from payment, which is the worst
   * moment a product can show someone an empty screen. Reached by a redirect
   * that drops the parameter, a bookmark, or a reload of a stale tab.
   */
  if (!orderId) {
    return (
      <div className="stack stack--loose checkout-return">
        <h1>{t('pay.noOrder.title')}</h1>
        <ErrorNotice error={error} />
        <section className="panel stack">
          <p style={{ margin: 0 }}>{t('pay.noOrder.body')}</p>
          <div className="row" style={{ flexWrap: 'wrap' }}>
            <Link className="btn btn--primary" to="/settings/billing">
              {t('pay.noOrder.billing')}
            </Link>
            <Link className="btn" to={returnTo ?? '/create'}>
              {returnTo ? t('pay.backToWork') : t('pay.goCreate')}
            </Link>
          </div>
        </section>
      </div>
    );
  }

  const granted = order?.entitlementGranted === true;
  // A licence for an official BGM track: what arrived is a licence and a download, not credits.
  const bgmLicence = order?.priceKey === 'official_bgm_license';
  /*
   * A payment that went through and is being looked at by a person.
   *
   * Without this the page polls for a grant that is not coming, gives up, and
   * says "this is taking a while" — true, and useless to somebody whose money
   * has been taken. The hold is a deliberate decision on our side, so the
   * honest thing is to name it and stop the clock.
   */
  const held = order?.heldForReview === true && !granted;
  /*
   * Failed or abandoned at the payment page. This page used to have no such
   * state: it polled, gave up, and said 「正在确认支付」 to someone whose card
   * had been declined — for ever, since the order would never be granted.
   */
  const unpaid = !granted && !held && (order?.status === 'failed' || order?.status === 'canceled');
  const stillWaiting = !granted && !held && !unpaid && waiting;

  return (
    <div className="stack stack--loose checkout-return">
      <h1>{granted ? t('pay.doneTitle') : held ? t('pay.heldTitle') : unpaid ? t('pay.failedTitle') : t('pay.waitTitle')}</h1>

      <ErrorNotice error={error} />

      <section className="panel stack">
        {granted ? (
          <>
            <Badge tone="badge--ok">{t(bgmLicence ? 'pay.bgmGranted' : 'pay.granted')}</Badge>
            <p style={{ margin: 0 }}>
              {order && (
                <>
                  {t('pay.paid', { amount: formatMoney(order.amountMinor, order.currency, LOCALES[lang]) })}
                  <br />
                </>
              )}
              {t(bgmLicence ? 'pay.bgmLicensed' : 'pay.credited')}
            </p>
            {/* Back to the surface they were writing on, where their draft is
                still waiting — not to a generic studio that reads a different
                draft key and looks empty. */}
            {bgmLicence ? (
              <Link className="btn btn--primary" to="/marketplace">{t('pay.backToBgm')}</Link>
            ) : (
              <Link className="btn btn--primary" to={returnTo ?? '/create'}>
                {returnTo ? t('pay.backToWork') : t('pay.goCreate')}
              </Link>
            )}
          </>
        ) : unpaid ? (
          <>
            <Badge tone="badge--warn">{t('pay.failedBadge')}</Badge>
            <p style={{ margin: 0 }}>{t('pay.failedBody')}</p>
            <div className="row" style={{ flexWrap: 'wrap' }}>
              <Link className="btn btn--primary" to="/pricing">
                {t('pay.tryAgain')}
              </Link>
              <Link className="btn btn--secondary" to={returnTo ?? '/create'}>
                {returnTo ? t('pay.backToWork') : t('pay.goCreate')}
              </Link>
            </div>
          </>
        ) : held ? (
          <>
            <Badge tone="badge--warn">{t('pay.held')}</Badge>
            <p style={{ margin: 0 }}>
              {order && (
                <>
                  {t('pay.paid', { amount: formatMoney(order.amountMinor, order.currency, LOCALES[lang]) })}
                  <br />
                </>
              )}
              {t('pay.heldBody')}
            </p>
            <p className="small muted" style={{ margin: 0 }}>
              {t('pay.heldNext')}
            </p>
            <div className="row" style={{ flexWrap: 'wrap' }}>
              <Link className="btn btn--secondary" to="/settings/billing">
                {t('pay.seeBilling')}
              </Link>
            </div>
          </>
        ) : (
          <>
            <Badge tone="badge--warn">{t('pay.checking')}</Badge>
            <p style={{ margin: 0 }}>
              {t('pay.waiting')} {stillWaiting ? t('pay.autoRefresh') : t('pay.slow')}
            </p>
            <p className="small muted" style={{ margin: 0 }}>
              {t('pay.safeToLeave')}
            </p>
            <div className="row" style={{ flexWrap: 'wrap' }}>
              {/* Any fixed budget can be outlived by a delayed delivery. Without
                  this the page promised "it will show up as soon as it lands"
                  and then stopped looking, so a grant that arrived a minute
                  later was never shown on the screen that promised it. */}
              {!stillWaiting && (
                <button type="button" className="btn btn--primary" onClick={() => setRound((r) => r + 1)}>
                  {t('pay.checkAgain')}
                </button>
              )}
              <Link className="btn btn--secondary" to="/settings/billing">
                {t('pay.seeBilling')}
              </Link>
            </div>
          </>
        )}
      </section>
    </div>
  );
}

/**
 * Demo-only simulated checkout.
 *
 * Stands in for the payment provider's hosted page so the whole order →
 * webhook → entitlement path can be walked without a real card. It exists only
 * in demo mode and says so unmistakably.
 */
export function CheckoutSimulate() {
  const [params] = useSearchParams();
  const navigate = useNavigate();
  const { runtime } = useSession();
  const { t, lang } = useI18n();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);

  const sessionId = params.get('session_id');
  const orderId = params.get('order_id');
  const amount = Number(params.get('amount') ?? '0');
  // Carried through the simulated checkout URL; the screen used to have no
  // currency at all and formatted yen as dollars.
  const currency = params.get('currency') ?? 'jpy';

  const settle = async (outcome: 'paid' | 'failed') => {
    if (!sessionId) return;
    setBusy(true);
    setError(null);
    try {
      await apiFetch('/v1/dev/simulate-payment', {
        method: 'POST',
        body: { sessionId, outcome },
      });
      navigate(`/checkout/complete?order_id=${orderId}`);
    } catch (err) {
      setError(err);
      setBusy(false);
    }
  };

  if (!runtime?.demo) {
    return (
      <div className="alert alert--error">
        {t('checkout.sim.onlyDemo')}
      </div>
    );
  }

  return (
    <div style={{ maxWidth: 480, margin: '0 auto' }} className="stack stack--loose">
      <div className="alert alert--warn">
        <div className="alert__title">{t('checkout.sim.title')}</div>
        <div className="small">{t('checkout.sim.body')}</div>
      </div>

      <ErrorNotice error={error} />

      <section className="panel stack">
        <div className="row row--between">
          <span className="muted">{t('checkout.sim.amount')}</span>
          <strong className="num">{formatMoney(amount, currency, LOCALES[lang])}</strong>
        </div>
        <hr className="divider" />
        <button
          type="button"
          className="btn btn--primary btn--block"
          disabled={busy}
          onClick={() => void settle('paid')}
        >
          {t('checkout.sim.succeed')}
        </button>
        <button
          type="button"
          className="btn btn--secondary btn--block"
          disabled={busy}
          onClick={() => void settle('failed')}
        >
          {t('checkout.sim.fail')}
        </button>
        <Link className="btn btn--ghost btn--block" to="/pricing">
          {t('checkout.sim.back')}
        </Link>
      </section>
    </div>
  );
}
