import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { isIP } from 'node:net';
import { z } from 'zod';
import { GOOGLE_CALLBACK_PATH, GOOGLE_WEB_RETURN_PATH } from './auth/google-paths.js';
import { RunMode } from '@yuha/contracts';
import { HttpVideoProvider, isPublicAddress } from '@yuha/providers';

/**
 * Configuration and mode validation (PROJECT_TASK.md §3).
 *
 * The central rule: a run mode is a single explicit value, and the adapter
 * selection must be *consistent* with it. Rather than a bag of booleans that
 * can contradict each other, `loadConfig` derives the adapters from the mode
 * and then refuses to start when a combination is illegal — for example a
 * development login, simulated payments or the demo audio adapter in
 * production (SEC-03), or a live Stripe key outside production.
 */

/**
 * An empty value in a .env file means "not set", the same way `bool` already
 * treats it.
 *
 * `z.coerce.number()` does not: Number('') is 0, so a variable left blank
 * became zero and then failed a `.positive()` check with a message about the
 * number being too small — for a line the author had deliberately left empty
 * to take the default. A blank line in a config file is the most ordinary
 * thing there is, and it should not be an error about arithmetic.
 */
/*
 * Trimmed, because `Number(' ')` is 0.
 *
 * A line left as `KEY= ` — a space after the equals, which editors and shell
 * heredocs produce without anybody meaning anything by it — is as empty as a
 * line with nothing after it, and reading it as zero is the same defect this
 * helper exists to fix, one character further on.
 */
const blank = (v: string | undefined) => v === undefined || v.trim() === '';

/**
 * The oldest Stripe API version this code is written for.
 *
 * Two separate reasons, both discovered the expensive way: an account with
 * Managed Payments refuses a Checkout Session on anything older, and the
 * webhook payload shape this version introduced is what
 * `services/webhooks.ts` reads — an Invoice's subscription under
 * `parent.subscription_details`, a Subscription's period on its items.
 */
export const STRIPE_API_VERSION_FLOOR = '2025-03-31.basil';

const num = (dflt: number) =>
  z
    .string()
    .optional()
    .transform((v) => (blank(v) ? dflt : Number(v!.trim())))
    .pipe(z.number().int());

const optionalNum = () =>
  z
    .string()
    .optional()
    .transform((v) => (blank(v) ? undefined : Number(v!.trim())))
    .pipe(z.number().int().min(0).optional());

const bool = (dflt: boolean) =>
  z
    .string()
    .optional()
    .transform((v) => (v === undefined || v === '' ? dflt : v === 'true' || v === '1'));

/**
 * An optional secret. A blank one is absent, not empty.
 *
 * `.env` carried `GOOGLE_SESSION_SECRET=` — the key written, the value not —
 * and the fallback meant to cover that is
 * `cfg.GOOGLE_SESSION_SECRET ?? cfg.DEV_AUTH_SECRET`. `??` does not catch the
 * empty string, so the effective session signing key was `''`: every
 * Google-issued session signed with an empty secret, forgeable by anyone who
 * knows the token format. The storage signer has the same shape, where an
 * empty key means a download URL for any object can be minted.
 *
 * `bool` and `int` above already treat `''` as unset; plain `z.string()
 * .optional()` did not, so the two kinds of setting disagreed about what a
 * blank line in a .env file means. Whitespace counts as blank too — a key
 * someone "filled in" with a space is the same mistake wearing a coat.
 *
 * Production was never exposed: those checks use `!`, which does catch `''`,
 * and refuse to start. Every other environment was.
 */
const secret = () =>
  z
    .string()
    .optional()
    .transform((v) => {
      const t = v?.trim();
      return t ? t : undefined;
    });

const int = (dflt: number) =>
  z
    .string()
    .optional()
    .transform((v) => (v === undefined || v === '' ? dflt : Number.parseInt(v, 10)))
    .pipe(z.number().int());

const envSchema = z.object({
  RUN_MODE: RunMode.default('demo'),
  NODE_ENV: z.string().default('development'),
  PORT: int(4000),
  HOST: z.string().default('0.0.0.0'),
  LOG_LEVEL: z.string().default('info'),
  PUBLIC_WEB_URL: z.string().url().default('http://localhost:5173'),
  PUBLIC_API_URL: z.string().url().default('http://localhost:4000'),

  DATABASE_URL: z.string().min(1),
  DATABASE_POOL_MAX: int(10),
  DATABASE_SSL: bool(false),

  // --- identity -----------------------------------------------------------
  AUTH_ADAPTER: z.enum(['dev', 'google', 'cognito']).optional(),
  /** Signing secret for the local dev session token. Never valid in production. */
  DEV_AUTH_SECRET: secret(),
  /** Restricts the dev sign-in; see auth/allowlist.ts. Empty = unrestricted. */
  DEV_LOGIN_ALLOWLIST: z.string().optional(),
  COGNITO_REGION: z.string().optional(),
  COGNITO_USER_POOL_ID: z.string().optional(),
  COGNITO_APP_CLIENT_ID: z.string().optional(),
  /** "Sign in with Google" (authorization code + PKCE; see auth/google.ts). */
  GOOGLE_CLIENT_ID: z.string().optional(),
  GOOGLE_CLIENT_SECRET: secret(),
  GOOGLE_REDIRECT_URI: z.string().optional(),
  /** Signing secret for Google-issued sessions; falls back to DEV_AUTH_SECRET outside production. */
  GOOGLE_SESSION_SECRET: secret(),
  /** Key material for encrypting TOTP secrets at rest. Falls back outside production. */
  MFA_ENCRYPTION_SECRET: secret(),
  /** Issuer shown in Google Authenticator. */
  MFA_ISSUER: z.string().default('YUHA'),
  /*
   * Staff accounts must carry a second factor.
   *
   * An operations console can compensate accounts, resolve rights cases and
   * read other people's orders, so a stolen staff password is a different
   * class of incident from a stolen customer password. Default on, and
   * production refuses to start with it off — the switch exists so a local
   * demo and the existing test suite can run without enrolling an
   * authenticator, not so it can be turned off where it matters.
   */
  ADMIN_MFA_REQUIRED: bool(true),

  /*
   * Stablecoin payments. Three switches, all off, and they stay off until the
   * business conclusions in docs/STABLECOIN_V1_PLAN.md are in hand — turning
   * one on is a decision about licensing, tax and terms, not a deployment
   * detail. Each currency has its own switch because JPYC and USDC differ in
   * what still has to be confirmed about them.
   *
   * Turning a switch OFF must not stop the scanner, pending fulfilment or
   * refunds; it closes the door to NEW payments only.
   */
  STABLECOIN_ENABLED: bool(false),
  STABLECOIN_JPYC_ENABLED: bool(false),
  STABLECOIN_USDC_ENABLED: bool(false),
  /**
   * NETX on BNB Smart Chain (docs/NETX_PAYMENT.md). Needs its own pair of BSC
   * nodes below. The operator can pause it at runtime without a deploy
   * (`netxPaymentsEnabled` in feature_overrides); this switch is what allows
   * it at all.
   */
  STABLECOIN_NETX_ENABLED: bool(false),
  // Emergency opt-in: trust the secondary provider alone for every chain read.
  // The default still requires two independent providers to agree.
  STABLECOIN_RPC_MODE: z.enum(['dual', 'single_secondary']).default('dual'),
  STABLECOIN_CHAIN_ID: num(137).pipe(z.number().int().positive()),
  STABLECOIN_RECEIVER_ADDRESS: z.string().optional(),
  /*
   * Two nodes, from two different companies.
   *
   * Two endpoints from one provider usually share a cluster and a view of the
   * chain, so "the nodes disagree" could never be true and the check that
   * rests on it would be a formality. Config cannot tell whose endpoint a URL
   * is, so this is enforced by the person setting it and written down in
   * docs/STABLECOIN_V1_PLAN.md — but identical URLs it CAN catch, and does.
   *
   * Secrets: they carry an API key. They belong in the deployment's secret
   * store and in a local .env, never in git.
   */
  POLYGON_RPC_PRIMARY_URL: z.string().optional(),
  POLYGON_RPC_SECONDARY_URL: z.string().optional(),
  /**
   * The BNB Smart Chain pair, for NETX. Two providers cross-checked exactly as
   * on Polygon; the mode is its own, so a Polygon emergency does not downgrade
   * BSC verification with it.
   */
  BSC_RPC_PRIMARY_URL: z.string().optional(),
  BSC_RPC_SECONDARY_URL: z.string().optional(),
  BSC_RPC_MODE: z.enum(['dual', 'single_secondary']).default('dual'),
  /** Where BSC scanning starts when there is no cursor yet; a Polygon block number means nothing there. */
  BSC_SCAN_START_BLOCK: optionalNum(),
  /*
   * How far below the finalized head one eth_getLogs call may reach, and how
   * many blocks each pass re-reads.
   *
   * The span default is 450 rather than a round 500 because providers cap
   * eth_getLogs ranges and the caps differ by plan — one entry plan publishes
   * 500 — so the default has to sit below the lower of the two in use. Set it
   * from the actual caps once both providers are known.
   */
  STABLECOIN_SCAN_MAX_SPAN: num(450).pipe(z.number().int().min(1).max(10_000)),
  STABLECOIN_SCAN_OVERLAP: num(32).pipe(z.number().int().min(0).max(1_000)),
  STABLECOIN_SCAN_START_BLOCK: optionalNum(),
  STABLECOIN_QUOTE_TTL_SECONDS: num(600).pipe(z.number().int().min(60).max(3600)),
  /*
   * USDC pricing. One USDC is priced as one US dollar (product decision,
   * 2026-10-20) and converted from the JPY list price at USD/JPY, read from
   * two independent sources — see packages/providers/src/fx/usd-jpy.ts.
   *
   *   BUFFER_BPS             added on top for the rate moving while a quote is
   *                          open. 100 = 1%, the agreed default. Stored on
   *                          every quote, so changing it never re-prices one.
   *   MAX_DIVERGENCE_BPS     how far the intraday primary may sit from the daily
   *                          reference before quoting stops. The reference is a
   *                          day old by design, so this is a broken-feed guard,
   *                          not a precision claim.
   *   REFERENCE_MAX_AGE_HOURS how old the reference's own publication date may
   *                          be. 96 covers a weekend plus a holiday.
   */
  STABLECOIN_USDC_BUFFER_BPS: num(100).pipe(z.number().int().min(0).max(1000)),
  STABLECOIN_RATE_MAX_DIVERGENCE_BPS: num(300).pipe(z.number().int().min(1).max(2000)),
  STABLECOIN_RATE_REFERENCE_MAX_AGE_HOURS: num(96).pipe(z.number().int().min(1).max(336)),
  /*
   * How long after a quote expires its payment slot is still held.
   *
   * Not a courtesy. A payment is only SEEN once its block is finalized and the
   * next scan pass reads it, so a payment made inside the quote window is
   * routinely first observed a minute or two after the window closed. Closing
   * the intent on the deadline turned those on-time payments into money from a
   * wallet with nothing open — paid in time, nothing delivered, no automatic
   * repair. The floor is finality plus one scan interval; the default is fifteen
   * minutes, because the cost of waiting is a held wallet slot and the cost of
   * not waiting is somebody's money.
   */
  STABLECOIN_INTENT_GRACE_SECONDS: num(900).pipe(z.number().int().min(60).max(86_400)),
  /*
   * The whitelist/receiver/rule version stamped onto every quote. Bump it when
   * any of those change, so an existing order keeps being verified against the
   * rules it was quoted under.
   */
  STABLECOIN_CONFIG_VERSION: num(1).pipe(z.number().int().positive()),

  // --- text model (TokenStars) -------------------------------------------
  TEXT_ADAPTER: z.enum(['local', 'tokenstars', 'anthropic']).optional(),
  // --- text model (Claude; docs/LYRICS_MODEL.md) ----------------------------
  ANTHROPIC_API_KEY: secret(),
  ANTHROPIC_TEXT_MODEL: z.string().optional(),
  ANTHROPIC_EFFORT: z.enum(['low', 'medium', 'high']).optional(),
  ANTHROPIC_TIMEOUT_MS: int(90_000),
  /** Yen per US dollar for the recorded cost estimate of each Claude call. */
  ANTHROPIC_JPY_PER_USD: int(155),
  TOKENSTARS_BASE_URL: z.string().optional(),
  /**
   * Where Veo is asked (docs/VEO_VIA_TOKENSTARS.md: https://www.tokenstars.ai).
   * Its own setting so switching the video service on never touches the base
   * URL the lyric writer already uses; unset, it falls back to that one.
   */
  TOKENSTARS_VIDEO_BASE_URL: z.string().optional(),
  TOKENSTARS_API_KEY: secret(),
  TOKENSTARS_MODEL_ID: z.string().optional(),
  TOKENSTARS_CHAT_PATH: z.string().optional(),
  TOKENSTARS_REQUEST_ID_HEADER: z.string().optional(),
  TOKENSTARS_STRUCTURED_OUTPUTS: bool(false),
  // gpt-6-luna takes 8-15s for a two-minute lyric (docs/LYRICS_MODEL.md); 20s left too little room.
  TOKENSTARS_TIMEOUT_MS: int(60_000),
  TOKENSTARS_COST_MINOR_PER_REQUEST: int(1),
  /** Written lyrics: about one short line per this many seconds (2-10, default 4.5). */
  LYRIC_SECONDS_PER_LINE: z
    .string()
    .optional()
    .transform((v) => (v === undefined || v === '' ? 4.5 : Number(v)))
    .pipe(z.number().min(2).max(10)),

  // --- music provider -----------------------------------------------------
  /** 'glm' = the GLM preset over the generic HTTP adapter (music/glm.ts). */
  MUSIC_ADAPTER: z.enum(['demo', 'glm', 'http']).optional(),
  MUSIC_PROVIDER_ID: z.string().optional(),
  MUSIC_BASE_URL: z.string().optional(),
  MUSIC_API_KEY: secret(),
  MUSIC_MODEL: z.string().optional(),
  MUSIC_CONTRACT_VERSION: z.string().optional(),
  MUSIC_LICENSE_VERSION: z.string().optional(),
  MUSIC_SUBMIT_PATH: z.string().optional(),
  MUSIC_POLL_PATH: z.string().optional(),
  MUSIC_CANCEL_PATH: z.string().optional(),
  MUSIC_REQUEST_ID_FIELD: z.string().optional(),
  MUSIC_STATUS_FIELD: z.string().optional(),
  MUSIC_AUDIO_URL_FIELD: z.string().optional(),
  /**
   * `from-origin=>to-origin` for an audio link whose host only resolves on the
   * provider's own network. Optional, and inert unless the advertised origin
   * matches the left-hand side exactly.
   */
  MUSIC_AUDIO_URL_REWRITE: z.string().optional(),
  MUSIC_STATUS_MAP: z.string().optional(),
  MUSIC_IDEMPOTENCY_HEADER: z.string().optional(),
  MUSIC_ALLOWED_AUDIO_HOSTS: z.string().optional(),
  MUSIC_SUPPORTS_INSTRUMENTAL: bool(false),
  MUSIC_SUPPORTS_CANCEL: bool(false),
  MUSIC_SUPPORTS_WEBHOOK: bool(false),
  MUSIC_SUPPORTS_STATUS_QUERY: bool(true),
  MUSIC_COMMERCIAL_DELIVERY: bool(false),
  MUSIC_MAX_CONCURRENCY: int(4),
  MUSIC_DATA_REGION: z.string().default('unconfirmed'),
  MUSIC_COST_MINOR_PER_REQUEST: int(45),
  MUSIC_BILL_FAILED_REQUESTS: bool(true),
  MUSIC_COST_IS_ESTIMATE: bool(true),
  MUSIC_TIMEOUT_MS: int(60_000),
  MUSIC_MAX_AUDIO_BYTES: int(25 * 1024 * 1024),
  /**
   * Fetch audio from a model server we run ourselves on the local network.
   *
   * Such a server is reachable only as `http://192.168.x.x:8000`, which the
   * SSRF guard refuses twice over — not https, and a private address. This
   * lifts exactly those two checks for hosts already on
   * `MUSIC_ALLOWED_AUDIO_HOSTS`; see the note in providers/net/fetch-audio.ts
   * for what that gives up. Production only permits the single configured
   * Spark IP and retains the private-address check.
   */
  MUSIC_ALLOW_INSECURE_SELF_HOSTED: bool(false),
  DEMO_FIXTURES_DIR: z.string().optional(),
  DEMO_LATENCY_MS: int(1500),

  // --- storage ------------------------------------------------------------
  STORAGE_ADAPTER: z.enum(['local', 's3']).optional(),
  STORAGE_LOCAL_ROOT: z.string().default('./var/storage'),
  STORAGE_SIGNING_SECRET: secret(),
  S3_REGION: z.string().optional(),
  S3_QUARANTINE_BUCKET: z.string().optional(),
  S3_DELIVERY_BUCKET: z.string().optional(),
  S3_KMS_KEY_ID: secret(),
  DOWNLOAD_URL_TTL_SECONDS: int(300),

  // --- queue --------------------------------------------------------------
  QUEUE_ADAPTER: z.enum(['local', 'sqs']).optional(),
  QUEUE_NAME: z.string().default('loopscene-generation'),
  SQS_QUEUE_URL: z.string().optional(),
  SQS_REGION: z.string().optional(),

  // --- payments -----------------------------------------------------------
  PAYMENTS_ADAPTER: z.enum(['simulated', 'stripe']).optional(),

  // ---- outbound email. SES, SendGrid and Resend all speak SMTP, so the
  // choice between them is an account decision and not one this code makes.
  EMAIL_ADAPTER: z.enum(['log', 'smtp', 'ses']).optional(),
  /** The From: header, e.g. `YUHA <no-reply@yuha.studio>`. */
  EMAIL_FROM: z.string().optional(),
  SMTP_HOST: z.string().optional(),
  SMTP_PORT: int(587),
  /** Implicit TLS (465). Leave false for STARTTLS on 587; never send plaintext. */
  SMTP_SECURE: bool(false),
  SMTP_USER: z.string().optional(),
  SMTP_PASS: z.string().optional(),
  /**
   * SES through its own API. No key or secret here on purpose: the cluster has
   * IRSA, so the pod's role is the credential and there is nothing to store.
   */
  SES_REGION: z.string().optional(),
  /** Optional SES configuration set, for bounce and complaint events. */
  SES_CONFIGURATION_SET: z.string().optional(),
  STRIPE_SECRET_KEY: secret(),
  STRIPE_WEBHOOK_SECRET: secret(),
  STRIPE_PUBLISHABLE_KEY: secret(),
  /**
   * The Stripe API version every request and every webhook payload is pinned
   * to. Checked for shape and floor against `STRIPE_API_VERSION_FLOOR`. Required in production — see the check in `validate`. Unset falls back
   * to whatever the installed SDK pins, which is a dependency bump away from
   * changing the shape of live events.
   */
  STRIPE_API_VERSION: z.string().optional(),
  STRIPE_PRICE_ID_DROP_5: z.string().optional(),
  /**
   * QR wallets (Alipay, WeChat Pay) on one-time checkouts.
   *
   * Off unless asked for: both must be enabled on the Stripe account first,
   * and listing a method the account cannot take fails at the checkout page
   * rather than at boot. They are single-use methods, so they are never
   * offered for subscriptions — Stripe rejects the session outright.
   */
  STRIPE_WALLETS_ENABLED: bool(false),
  STRIPE_PRICE_ID_PRO_MONTHLY: z.string().optional(),
  STRIPE_PRICE_ID_PREMIER_MONTHLY: z.string().optional(),

  // --- lyric alignment ------------------------------------------------------
  /** estimated = deterministic line timings (labelled as such); http = real model. */
  ALIGNMENT_ADAPTER: z.enum(['estimated', 'http']).optional(),
  ALIGNMENT_PROVIDER_ID: z.string().optional(),
  ALIGNMENT_BASE_URL: z.string().optional(),
  ALIGNMENT_API_KEY: secret(),
  ALIGNMENT_SUBMIT_PATH: z.string().optional(),
  ALIGNMENT_LINES_FIELD: z.string().optional(),
  ALIGNMENT_LINE_TEXT_FIELD: z.string().optional(),
  ALIGNMENT_LINE_START_FIELD: z.string().optional(),
  ALIGNMENT_LINE_END_FIELD: z.string().optional(),
  /**
   * Where each line's confidence sits in the aligner's answer. Defaults to
   * the DGX aligner's own field (forced.py); a response without it is read
   * exactly as before, so this needs no new secret and no SRE step.
   */
  ALIGNMENT_LINE_CONFIDENCE_FIELD: z.string().default('confidence'),
  ALIGNMENT_WORDS_FIELD: z.string().optional(),
  ALIGNMENT_WORD_TEXT_FIELD: z.string().optional(),
  ALIGNMENT_WORD_START_FIELD: z.string().optional(),
  ALIGNMENT_WORD_END_FIELD: z.string().optional(),
  ALIGNMENT_SECTION_FIELD: z.string().optional(),
  ALIGNMENT_TIMEOUT_MS: int(60_000),

  // --- video clips for the AI scene MV (packages/providers/src/video/) -------
  /**
   * none = no scene MV anywhere; demo = ffmpeg test pattern; http = the
   * self-hosted LTX service on dgxv; tokenstars = Google Veo 3.1 through
   * TokenStars (docs/VEO_VIA_TOKENSTARS.md), with the TOKENSTARS_* key.
   */
  VIDEO_ADAPTER: z.enum(['none', 'demo', 'http', 'tokenstars']).optional(),
  /** Which Veo model (product owner, 2026-11-26: Lite first, Fast to compare). Only these two are enabled on the key. */
  VEO_MODEL: z.enum(['veo-3.1-lite-generate-001', 'veo-3.1-fast-generate-001']).default('veo-3.1-lite-generate-001'),
  /**
   * The money a paid video service may spend, in US dollars, all time and per
   * Japan day (docs/AI_SCENE_MV_VEO_SPEC.md §3). Unset, a paid service starts
   * nothing: it fails closed. The product owner's first cap: $10 in total.
   */
  SCENE_MV_BUDGET_USD_TOTAL: z.coerce.number().positive().optional(),
  SCENE_MV_BUDGET_USD_DAILY: z.coerce.number().positive().optional(),
  /** Scene MVs one person, and the whole site, may start per Japan day. */
  SCENE_MV_PER_USER_DAILY: int(2),
  SCENE_MV_SITE_DAILY: int(10),
  LTX_API_BASE_URL: z.string().optional(),
  LTX_API_KEY: secret(),
  /**
   * Plain http to the video box's public IP (product owner, 2026-11-26, for
   * the proof of concept). An IP literal only; see video/http.ts for what it
   * gives up.
   */
  VIDEO_ALLOW_INSECURE_SELF_HOSTED: bool(false),
  /**
   * Where the aligner can find a song's audio, with `{id}` standing for the
   * music provider's request id — e.g. http://10.5.0.7:8583/v1/audio/{id}.mp3
   * for a self-hosted model that keeps its renders. Unset, the http aligner
   * has no audio to work from and every song keeps the estimated timeline.
   */
  ALIGNMENT_AUDIO_URL_TEMPLATE: z.string().optional(),

  // --- Market monetization -------------------------------------------------
  STRIPE_PRICE_ID_MARKET_LICENSE: z.string().optional(),
  /** The official BGM library's per-track licence (docs/PAYMENTS_DESIGN.md §1); needed once its sales are on. */
  STRIPE_PRICE_ID_OFFICIAL_BGM_LICENSE: z.string().optional(),

  // --- operational switches (§3.2 "运营") ---------------------------------
  FEATURE_SUBSCRIPTIONS_ENABLED: bool(true),
  FEATURE_FREE_TRIAL_ENABLED: bool(true),
  FEATURE_WAV_EXPORT_ENABLED: bool(false),
  // The photo MV (docs/PHOTO_MV_SPEC.md). Off until the privacy text that
  // describes it is reviewed (docs/legal/PRIVACY_CHANGES_2026-11.md).
  FEATURE_PHOTO_VIDEO_ENABLED: bool(false),
  /**
   * "Align it again" in the timing workspace (services/lyric-proposal.ts).
   * Off until the DGX's /v1/align takes sent audio (deploy/dgx/update.sh):
   * before that, every request would fail.
   */
  FEATURE_LYRIC_AUTO_ALIGN_ENABLED: bool(false),
  /** AI BGM (docs/BGM_STUDIO_PLAN.md): who can make background music. Staff first. */
  BGM_STUDIO: z.enum(['off', 'staff', 'all']).default('off'),
  OFFICIAL_BGM_MARKETPLACE: z.enum(['off', 'staff', 'all']).default('off'),
  /**
   * Who may BUY a licence for an official BGM (docs/PAYMENTS_DESIGN.md §1).
   * Separate from who may listen: the library opened to everyone for previews
   * on 2026-11-27, while sales wait for the terms and checkout copy to be
   * reviewed. A track is on sale only when it is also published and its own
   * sale rights were reviewed and cleared.
   */
  OFFICIAL_BGM_MARKETPLACE_SALES: z.enum(['off', 'staff', 'all']).default('off'),
  /**
   * Automatic lyric sync for new sung songs (docs/AUTOMATIC_LYRIC_SYNC_TICKETS.md L4a).
   * off: aligned during delivery, as before. staff: only staff members' songs
   * go through the durable sync queue. all: every new sung song does.
   */
  LYRIC_AUTO_SYNC: z.enum(['off', 'staff', 'all']).default('off'),
  /**
   * Whose songs the DGX aligns with Qwen3-ForcedAligner fused with Whisper
   * (`method: qwen` per request; deploy/dgx/music README). off: the DGX's own
   * default (Whisper on the vocal stem). staff | all. Pair `all` with
   * LYRIC_STRICT_TIMELINE=all, so an unsure line is lit for nobody.
   */
  LYRIC_ALIGNER: z.enum(['off', 'staff', 'all']).default('off'),
  /**
   * Backfill of older songs with no heard timeline, when their owner opens
   * them (L4b). Sends YUHA's master, so the aligner must take sent audio
   * (deploy/dgx/update.sh). off | staff | all; at most LYRIC_BACKFILL_DAILY a JST day.
   */
  LYRIC_BACKFILL: z.enum(['off', 'staff', 'all']).default('off'),
  LYRIC_BACKFILL_DAILY: int(30),
  /**
   * The shared rule for lyric timing (docs/agents/LYRIC_AUTO_SYNC_UX_HANDOFF.md):
   * only trusted lines are lit, burned into videos or written to an .lrc, and
   * an estimate is for reading. off keeps estimates lit as before; staff tries
   * it on staff accounts first; all is everyone.
   */
  LYRIC_STRICT_TIMELINE: z.enum(['off', 'staff', 'all']).default('off'),
  /**
   * The AI scene MV (docs/AI_SCENE_MV_SPEC.md). Off: staff only, for the
   * internal test. It also needs a video service (VIDEO_ADAPTER), without
   * which it is off for everyone.
   */
  FEATURE_SCENE_MV_ENABLED: bool(false),
  // Trying YUHA without an account (docs/GROWTH_SPEC.md, part three). Off
  // until the privacy text that describes it is reviewed.
  FEATURE_GUEST_TRIAL_ENABLED: bool(false),
  /** Trials opened per day (Japan time), across the whole site: the cost ceiling. */
  GUEST_TRIAL_DAILY_LIMIT: int(50),
  /** Trials opened per day from one network (a keyed hash of the address). */
  GUEST_TRIAL_PER_NETWORK: int(3),
  /** Trial songs waiting for or on the engine at once. */
  GUEST_TRIAL_QUEUE_LIMIT: int(3),
  FREE_TRIAL_UNITS: int(2),
  MAX_CONCURRENT_JOBS_PER_USER: int(2),
  DAILY_BUDGET_MINOR: int(50_000),
  /*
   * The six custom metrics infra/terraform/monitoring.tf alarms on, published
   * by the worker every five minutes (apps/worker/src/metrics.ts). Off until
   * the account production runs in grants cloudwatch:PutMetricData to the
   * worker and has the alarms: OPEN_ITEMS, "CloudWatch metric publication".
   */
  METRICS_PUBLISH: z.enum(['off', 'cloudwatch']).default('off'),
  METRICS_NAMESPACE: z.string().min(1).default('YUHA/production'),
  /** Region for PutMetricData; falls back to the SDK's own (AWS_REGION). */
  METRICS_REGION: z.string().optional(),
  GENERATION_RATE_LIMIT_PER_HOUR: int(30),
  /** Lyrics written ahead of generation (Air → /create): no credit pays, so a cap per account per 24h. */
  LYRIC_DRAFTS_PER_DAY: int(10),
  EXPORT_RATE_LIMIT_PER_HOUR: int(60),
  /*
   * How much one account may buy in a rolling day, and how many orders it may
   * start.
   *
   * docs/FRAUD_PREVENTION.md ticked "velocity / amount limits per account" on
   * the strength of the two limits above, and said so plainly in its own
   * "what is still not true" section: those cap generation and export, which
   * protect CAPACITY. A stolen card buying forty DROP packs in an hour met no
   * limit at all, on the channel that carries every payment today.
   *
   * Two numbers because the two abuses look different. A stolen card that
   * works is VALUE — few orders, each one real money. Card testing is COUNT —
   * many attempts, most of them declined, which a value cap never sees
   * because nothing is ever paid.
   *
   * The value default is deliberately generous: ¥50,000 a day is fifty DROP
   * packs, which no real customer reaches and a card thief does. A cap that
   * stops a genuine purchase is its own kind of failure, so the number is set
   * where the damage is bounded rather than where abuse begins. Zero switches
   * either cap off, which is what a deployment with no card channel wants.
   *
   * A rolling window, not a calendar day: a cap that resets at midnight is a
   * cap with a known gap in it.
   */
  PURCHASE_CAP_JPY_PER_DAY: int(50_000),
  PURCHASE_CAP_ORDERS_PER_DAY: int(20),
  /*
   * Holding a paid card order until a person has looked at it.
   *
   * ⑥ in docs/FRAUD_PREVENTION.md was real for the stablecoin channel and
   * absent for the card one. What is held is DELIVERY, never the payment:
   * Stripe has taken it already, and the thing that cannot be undone is the
   * song someone downloaded, not the charge.
   *
   * The thresholds are set so that almost nothing is held, because a hold on a
   * legitimate purchase is a customer who paid and got nothing — at this scale
   * the worse of the two failures. A brand-new account spending ¥5,000 in its
   * first hour is roughly five DROP packs before anything has been listened
   * to; ten orders started in a day is where a person would have begun to
   * wonder, while the purchase cap stops the twentieth.
   *
   * Zero switches a signal off individually; CARD_REVIEW_ENABLED=false stops
   * all of it, which is what a deployment with no card channel wants.
   */
  CARD_REVIEW_ENABLED: bool(true),
  CARD_REVIEW_NEW_ACCOUNT_MINUTES: int(60),
  CARD_REVIEW_NEW_ACCOUNT_VALUE_MINOR: int(5_000),
  CARD_REVIEW_VELOCITY_ORDERS: int(10),

  // --- generation tuning --------------------------------------------------
  JOB_LEASE_SECONDS: int(90),
  JOB_QUEUE_DEADLINE_SECONDS: int(3600),
  // No longer read: "taking longer" is now 1.5× a song's own measured upper
  // bound (docs/GENERATION_QUEUE_SPEC.md), because one fixed 180 s called
  // every four-minute song late. Kept so a deployment that sets it still parses.
  JOB_DELAY_WARNING_SECONDS: int(180),
  JOB_VERIFY_DEADLINE_SECONDS: int(900),
  /*
   * How long a job may sit in a state where the provider has accepted it —
   * SUBMITTED or PROCESSING — before it is failed and the credit released.
   *
   * There was no such deadline. The only sweeper covers UNKNOWN, `pollJob`
   * returns on `pending` without touching the row, and SUBMITTED has no
   * transition to CANCELLED, so a provider that accepted a job and then lost
   * it left the reservation held and the job non-terminal for good. With
   * MAX_CONCURRENT_JOBS_PER_USER at 2, two of those end the account's ability
   * to generate anything, ever, with no path back for the user or an
   * operator — and `expireBatches` skips a batch with `reserved_units > 0`,
   * so the rest of the pack never expires either.
   *
   * An hour is well past any real generation (minutes, for up to four minutes
   * of audio) so a slow-but-working job is never raced, and it bounds the
   * lockout at an hour instead of forever.
   */
  JOB_UPSTREAM_DEADLINE_SECONDS: int(3600),
  AUDIO_DURATION_TOLERANCE_MS: int(750),
  /**
   * How long a song the owner deleted stays recoverable before its audio is
   * really removed.
   *
   * A soft delete has always kept the file — that is what makes deleting the
   * wrong song survivable — and nothing ever came back for it, so every song
   * anyone ever deleted is still stored. 90 days is the product's answer to
   * "how long is a mistake fixable", decided rather than inherited; 0 disables
   * the sweep for an operator who wants to keep everything.
   */
  TRACK_RETENTION_DAYS: int(90),
  AUDIO_MIN_MEAN_VOLUME_DB: z
    .string()
    .optional()
    .transform((v) => (v === undefined || v === '' ? -45 : Number.parseFloat(v))),
  AUDIO_MIN_BYTES: int(8_000),
  EXPIRED_BATCH_COMPENSATION_DAYS: int(30),

  // --- credits an operator gives away -----------------------------------
  /*
   * A credit is a generation, and a generation is provider cost. So an
   * operator who can gift without limit can spend real money without limit,
   * and the three numbers below are what bounds that rather than trust.
   *
   * The per-gift cap is the typing-mistake guard: 500 instead of 50 is one
   * keystroke. The daily cap is the account-compromise guard, and it is the
   * one that matters — a per-gift cap alone bounds nothing, because fifty
   * gifts of fifty is still two and a half thousand. The validity is so a
   * giveaway clears off the books instead of sitting there as a liability
   * nobody remembers agreeing to.
   */
  /** Most units one gift may carry. **0 switches gifting off entirely.** */
  ADMIN_GRANT_MAX_UNITS: int(100),
  /**
   * Most units one operator may give away in a rolling day.
   *
   * **0 means NO DAILY LIMIT**, not "no gifting" — the opposite of the zero
   * above it, which is why this says so twice. The two were documented with
   * the same four words ("0 disables"), and `docs/OPERATIONS.md` calls this
   * the limit that matters if an operator account is compromised: the one
   * setting somebody would reach for to tighten it instead removed it.
   * Negative values are refused in `validate` rather than quietly meaning the
   * same thing.
   */
  ADMIN_GRANT_MAX_UNITS_PER_DAY: int(500),
  /**
   * How long gifted credits last, in days, and the ceiling an operator may
   * narrow to. Must be at least 1: zero made every gift fail with "validity
   * must be between 1 and 0 days".
   */
  ADMIN_GRANT_VALIDITY_DAYS: int(90),
  /** Credit reset (docs/CREDIT_RESET.md): every active account is topped up to this, counting all it holds. */
  CREDIT_RESET_FLOOR: int(5),
  /** Credit reset: given on top to accounts that paid since the previous reset. */
  CREDIT_RESET_PAID_BONUS: int(5),
  /**
   * Most units one operator may compensate in a rolling day. 0 means no daily
   * limit, as above.
   *
   * Compensation is capped at 20 per call and was capped at nothing per day,
   * while the gift path's daily cap was described as the protection against a
   * compromised operator account. Bounded per call is not bounded: twenty at a
   * time, repeated, is unbounded, and compensation is open to `support` where
   * gifting is not. Set higher than the gift allowance because a real outage
   * means compensating many people at once.
   */
  ADMIN_COMPENSATION_MAX_UNITS_PER_DAY: int(2000),

  // --- legal disclosure (SEC-13) -----------------------------------------
  LEGAL_ENTITY_NAME: z.string().optional(),
  LEGAL_ENTITY_REPRESENTATIVE: z.string().optional(),
  // No variable for the operator's address: the operator is an individual, and
  // the address is withheld from every page and provided on request (counsel,
  // 2026-10-19).
  // Not read at all, so a value left in a secret cannot be published by a
  // later change: there is no config field for it to come out of.
  LEGAL_ENTITY_CONTACT: z.string().optional(),
  LEGAL_ENTITY_PHONE: z.string().optional(),
});

export type RawEnv = z.infer<typeof envSchema>;

export interface AppConfig extends RawEnv {
  mode: RunMode;
  isDemo: boolean;
  adapters: {
    auth: 'dev' | 'google' | 'cognito';
    text: 'local' | 'tokenstars' | 'anthropic';
    music: 'demo' | 'glm' | 'http';
    storage: 'local' | 's3';
    queue: 'local' | 'sqs';
    payments: 'simulated' | 'stripe';
    /**
     * `log` writes the notice and delivers nothing. It is the default
     * everywhere but production, so eight colleagues testing the office build
     * cannot be emailed by accident and a deploy needs no mail account.
     */
    email: 'log' | 'smtp' | 'ses';
  };
  alignment: 'estimated' | 'http';
  /** The scene MV's video service; `none` means the feature is off for everyone. */
  video: 'none' | 'demo' | 'http' | 'tokenstars';
  legalEntityConfigured: boolean;
}

/** Defaults per mode. An explicit env var may narrow these, never widen them. */
const MODE_DEFAULT_ADAPTERS: Record<RunMode, AppConfig['adapters']> = {
  demo: { auth: 'dev', text: 'local', music: 'demo', storage: 'local', queue: 'local', payments: 'simulated', email: 'log' },
  integration: {
    auth: 'dev',
    text: 'local',
    music: 'demo',
    storage: 'local',
    queue: 'local',
    payments: 'simulated',
    email: 'log',
  },
  production: {
    auth: 'cognito',
    text: 'tokenstars',
    music: 'glm',
    storage: 's3',
    queue: 'sqs',
    payments: 'stripe',
    email: 'ses',
  },
};

export class ConfigError extends Error {
  readonly problems: string[];
  constructor(problems: string[]) {
    super(`invalid configuration:\n  - ${problems.join('\n  - ')}`);
    this.name = 'ConfigError';
    this.problems = problems;
  }
}

type MysqlCredentials = {
  host?: string;
  port?: number | string;
  username?: string;
  password?: string;
  dbname?: string;
  database?: string;
};

function databaseUrlFromCredentials(raw: string, env: NodeJS.ProcessEnv): string | undefined {
  try {
    const value = JSON.parse(raw) as MysqlCredentials;
    const host = value.host ?? env.DATABASE_HOST;
    const port = value.port ?? env.DATABASE_PORT ?? 3306;
    const database = value.dbname ?? value.database ?? env.DATABASE_NAME;
    if (!host || !value.username || value.password === undefined || !database) return undefined;
    return `mysql://${encodeURIComponent(value.username)}:${encodeURIComponent(value.password)}@${host}:${port}/${encodeURIComponent(database)}`;
  } catch {
    return undefined;
  }
}

function databaseUrlFromFile(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const file = env.DATABASE_SECRET_FILE ?? join(process.cwd(), 'secrets', 'mysql-credentials.json');
  if (!existsSync(file)) return undefined;
  try {
    return databaseUrlFromCredentials(readFileSync(file, 'utf8'), env);
  } catch {
    return undefined;
  }
}

/** Reads a Secrets Manager secret's string. Injected in tests. */
export type SecretReader = (secretId: string) => Promise<string | undefined>;

const readSecretsManager: SecretReader = async (secretId) => {
  const { SecretsManagerClient, GetSecretValueCommand } = await import('@aws-sdk/client-secrets-manager');
  const client = new SecretsManagerClient({});
  try {
    const out = await client.send(new GetSecretValueCommand({ SecretId: secretId }));
    return out.SecretString;
  } finally {
    client.destroy();
  }
};

/**
 * The database URL as it is NOW, for a pool whose password was refused
 * (packages/db/src/pool.ts, `currentConnectionString`).
 *
 * Production's credentials are an RDS-managed secret, which RDS rotates on
 * its own schedule; the file mounted from it is a copy taken when the pod
 * started. So the secret itself is read when `DATABASE_SECRET_ID` names it
 * (the pod's role reads it already, to mount it), and the file is read again
 * otherwise or when that fails — in case the secrets driver re-synced it. An
 * explicit `DATABASE_URL` is the operator's and is left alone: undefined.
 */
export async function currentDatabaseUrl(
  env: NodeJS.ProcessEnv = process.env,
  readSecret: SecretReader = readSecretsManager,
): Promise<string | undefined> {
  if (env.DATABASE_URL) return undefined;
  const secretId = env.DATABASE_SECRET_ID?.trim();
  if (secretId) {
    try {
      const raw = await readSecret(secretId);
      const url = raw ? databaseUrlFromCredentials(raw, env) : undefined;
      if (url) return url;
    } catch (err) {
      console.log(JSON.stringify({ level: 'error', component: 'db', ts: new Date().toISOString(), msg: 'db_secret_read_failed', secretId, error: (err as Error).message }));
    }
  }
  return databaseUrlFromFile(env);
}

/**
 * The source the pool asks after a refused password, when the URL in use came
 * from the credentials file — the only case in which there is anything newer
 * to find. A URL set by the operator (environment, ConfigMap or a secret
 * named DATABASE_URL) has no source: a refusal stays the error it is.
 */
export function databaseUrlSource(inUse: string): (() => Promise<string | undefined>) | undefined {
  if (process.env.DATABASE_URL || databaseUrlFromFile() !== inUse) return undefined;
  return () => currentDatabaseUrl();
}

/**
 * The environment `loadConfig` actually reads: the process environment, then
 * each mounted secret file for a variable the environment does not already
 * set, then the database URL from its credentials file. Exported so a check
 * can look at the same merged values the application will — an explicit
 * `env:` or ConfigMap value wins over the secret, which is exactly the thing
 * that is easy to forget when a value "is in the secret".
 */
export function resolveEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const configEnv = { ...env };
  if (configEnv.APP_SECRET_DIR) {
    if (!existsSync(configEnv.APP_SECRET_DIR)) {
      throw new ConfigError([`APP_SECRET_DIR is not mounted: ${configEnv.APP_SECRET_DIR}`]);
    }
    for (const name of readdirSync(configEnv.APP_SECRET_DIR)) {
      if (/^[A-Z][A-Z0-9_]*$/.test(name) && !configEnv[name]) {
        configEnv[name] = readFileSync(join(configEnv.APP_SECRET_DIR, name), 'utf8');
      }
    }
  }
  if (!configEnv.DATABASE_URL) {
    const databaseUrl = databaseUrlFromFile();
    if (databaseUrl) configEnv.DATABASE_URL = databaseUrl;
  }
  return configEnv;
}

/**
 * The 特商法 fields the API must have in production, beyond the two
 * `loadConfig` requires: 運営統括責任者 and a telephone number. Blank counts as
 * missing.
 *
 * The API's rule, not `loadConfig`'s. The worker runs the same `loadConfig`
 * from a different secret object (qa-music-worker-secrets-kv) and never
 * renders the disclosure; refusing to start it for these would stop song
 * generation over a field it does not use. The API serves the page and takes
 * the payments, so it refuses (apps/api/src/index.ts), and the production
 * preflight reports the same (services/production-readiness.ts).
 * tests/tokusho-required.test.ts.
 */
export function apiDisclosureProblems(config: {
  mode: string;
  LEGAL_ENTITY_REPRESENTATIVE?: string | undefined;
  LEGAL_ENTITY_PHONE?: string | undefined;
}): string[] {
  if (config.mode !== 'production') return [];
  const problems: string[] = [];
  for (const key of ['LEGAL_ENTITY_REPRESENTATIVE', 'LEGAL_ENTITY_PHONE'] as const) {
    if (!config[key]?.trim()) {
      problems.push(`production mode requires ${key} for the API (特定商取引法: 運営統括責任者 and 電話番号 are statutory)`);
    }
  }
  return problems;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const configEnv = resolveEnv(env);
  const parsed = envSchema.safeParse(configEnv);
  if (!parsed.success) {
    throw new ConfigError(
      parsed.error.issues.map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`),
    );
  }
  const e = parsed.data;
  const mode = e.RUN_MODE;
  const defaults = MODE_DEFAULT_ADAPTERS[mode];
  const adapters: AppConfig['adapters'] = {
    auth: e.AUTH_ADAPTER ?? defaults.auth,
    text: e.TEXT_ADAPTER ?? defaults.text,
    music: e.MUSIC_ADAPTER ?? defaults.music,
    storage: e.STORAGE_ADAPTER ?? defaults.storage,
    queue: e.QUEUE_ADAPTER ?? defaults.queue,
    payments: e.PAYMENTS_ADAPTER ?? defaults.payments,
    email: e.EMAIL_ADAPTER ?? defaults.email,
  };

  const problems: string[] = [];

  // ---- production must not contain any development affordance (SEC-03) ----
  if (mode === 'production') {
    if (adapters.auth === 'dev') problems.push('production mode cannot use the dev auth adapter');
    if (adapters.music === 'demo') problems.push('production mode cannot use the demo (fake) music adapter');
    if (adapters.payments !== 'stripe') problems.push('production mode cannot use simulated payments');
    if (!e.ADMIN_MFA_REQUIRED) problems.push('production mode cannot disable the staff second factor');
    if (adapters.email === 'log') {
      problems.push(
        'production mode cannot use the log email adapter: it delivers nothing, and the sign-in ' +
          'and account-change notices are a fraud measure this business has declared',
      );
    }
    if (adapters.storage !== 's3') problems.push('production mode requires S3 storage');
    // AI-01: a real language model, never the local keyword mapper.
    if (adapters.text === 'local') {
      problems.push('production mode requires a real text model: TEXT_ADAPTER=tokenstars or anthropic (AI-01)');
    }
    if (e.DEV_AUTH_SECRET) problems.push('DEV_AUTH_SECRET must not be set in production');
    if (e.MUSIC_ALLOW_INSECURE_SELF_HOSTED) {
      let sparkHost: string | undefined;
      try {
        const base = new URL(e.MUSIC_BASE_URL ?? '');
        if (base.protocol === 'http:' && isIP(base.hostname) && isPublicAddress(base.hostname)) {
          sparkHost = base.hostname;
        }
      } catch { /* The regular HTTP adapter validation reports a missing URL. */ }
      if (adapters.music !== 'http' || e.MUSIC_PROVIDER_ID !== 'ace-step-spark' ||
          !sparkHost || e.MUSIC_ALLOWED_AUDIO_HOSTS?.trim() !== sparkHost) {
        problems.push(
          'MUSIC_ALLOW_INSECURE_SELF_HOSTED in production requires the HTTP ace-step-spark provider ' +
            'and exactly one audio host matching the public MUSIC_BASE_URL IP',
        );
      }
    }
    if (!e.LEGAL_ENTITY_NAME || !e.LEGAL_ENTITY_CONTACT) {
      // SEC-13: placeholder disclosure is fine for a demo, never for real selling.
      problems.push(
        'production mode requires LEGAL_ENTITY_NAME and LEGAL_ENTITY_CONTACT ' +
          '(特定商取引法 disclosure must not be a placeholder)',
      );
    }
    if (!e.DATABASE_SSL) problems.push('production mode requires DATABASE_SSL=true');
  }

  // ---- per-adapter requirements -----------------------------------------
  if (adapters.auth === 'cognito') {
    if (!e.COGNITO_REGION) problems.push('COGNITO_REGION is required for the cognito auth adapter');
    if (!e.COGNITO_USER_POOL_ID) problems.push('COGNITO_USER_POOL_ID is required for the cognito auth adapter');
    if (!e.COGNITO_APP_CLIENT_ID) problems.push('COGNITO_APP_CLIENT_ID is required for the cognito auth adapter');
  } else if (adapters.auth === 'google') {
    if (!e.GOOGLE_CLIENT_ID) problems.push('GOOGLE_CLIENT_ID is required for the google auth adapter');
    if (!e.GOOGLE_CLIENT_SECRET) problems.push('GOOGLE_CLIENT_SECRET is required for the google auth adapter');
    if (!e.GOOGLE_REDIRECT_URI) {
      problems.push('GOOGLE_REDIRECT_URI is required for the google auth adapter');
    }
  } else if (!e.DEV_AUTH_SECRET) {
    problems.push('DEV_AUTH_SECRET is required for the dev auth adapter');
  }

  /*
   * The Google flow is gated on CREDENTIALS, not on the adapter — so its
   * checks have to be too.
   *
   * `routes/auth.ts` registers `/v1/auth/google/*` whenever the three
   * variables are present, deliberately, "so Sign in with Google can coexist
   * with the dev login in integration mode". Every check below used to live
   * inside `adapters.auth === 'google'`, which means the configuration
   * `.env.example` itself ships — `AUTH_ADAPTER=dev` with the three Google
   * values filled — had a live OAuth endpoint and no validation of any of it.
   * The redirect-URI check was written to make a wrong value impossible to
   * deploy and was absent in the most common way to run the flow.
   *
   * Worse for the session secret: `stateSecret()` is
   * `GOOGLE_SESSION_SECRET ?? DEV_AUTH_SECRET ?? ''`, and production forbids
   * `DEV_AUTH_SECRET`. With a non-google adapter in production the secret
   * check did not run, so the OAuth `state` would have been signed with the
   * empty string — forgeable — which is the exact defect
   * `tests/blank-secrets.test.ts` exists for, one layer along.
   */
  const googleRedirect = e.GOOGLE_REDIRECT_URI;
  const googleFlowLive = !!(e.GOOGLE_CLIENT_ID && e.GOOGLE_CLIENT_SECRET && googleRedirect);
  if (googleFlowLive && googleRedirect) {
    {
      /*
       * Checked for shape, not just presence — because the failure mode has
       * no logs.
       *
       * Google compares `redirect_uri` against its registered list byte for
       * byte and answers `redirect_uri_mismatch` on its own page, before the
       * request reaches us. Nothing is written anywhere on our side; the only
       * evidence is the address bar. So the two plausible mistakes are worth
       * refusing at start-up, where the message can name them:
       *
       *   - the SPA's path (`/auth/google/callback`) instead of the API's.
       *     That route exists and is part of the flow — it is where we send
       *     the browser afterwards with a one-time code — so it reads like
       *     the callback;
       *   - a host carried over from the previous deployment. The variable is
       *     an absolute URL because Google needs the origin, so moving
       *     environments means every copy of it is stale.
       */
      let parsed: URL | null = null;
      try {
        parsed = new URL(googleRedirect);
      } catch {
        problems.push(`GOOGLE_REDIRECT_URI must be an absolute URL (got "${googleRedirect}")`);
      }
      if (parsed) {
        /*
         * A query string or a fragment is a different URI to Google, which
         * compares the whole thing byte for byte — so
         * `…/callback?env=prod` passes every other check here and then fails
         * at Google with the logless mismatch this block exists to prevent.
         */
        if (parsed.search || parsed.hash) {
          problems.push(
            'GOOGLE_REDIRECT_URI must carry no query string and no fragment — Google compares the whole URI byte for byte',
          );
        }
        if (parsed.pathname !== GOOGLE_CALLBACK_PATH) {
          problems.push(
            `GOOGLE_REDIRECT_URI must end in ${GOOGLE_CALLBACK_PATH} (got "${parsed.pathname}")` +
              (parsed.pathname === GOOGLE_WEB_RETURN_PATH
                ? ' — that is the web app\'s own return path, which Google must never be given'
                : ''),
          );
        }
        if (mode === 'production' && parsed.protocol !== 'https:') {
          problems.push('GOOGLE_REDIRECT_URI must be https in production');
        }
        /*
         * And it must be OUR api's origin. `PUBLIC_API_URL` is what the
         * deployment says the API is reachable at, so a redirect URI pointing
         * somewhere else is either a stale host or the web origin — and the
         * second one is the mistake above wearing a different hat, since the
         * SPA and the API can share a hostname.
         */
        const apiOrigin = new URL(e.PUBLIC_API_URL).origin;
        if (parsed.origin !== apiOrigin) {
          problems.push(
            `GOOGLE_REDIRECT_URI points at ${parsed.origin} but PUBLIC_API_URL says the API is at ${apiOrigin} — it must be ${apiOrigin}${GOOGLE_CALLBACK_PATH}`,
          );
        }
      }
    }
    if (mode === 'production' && !e.GOOGLE_SESSION_SECRET) {
      problems.push('GOOGLE_SESSION_SECRET is required whenever the Google sign-in is configured in production');
    }
  }

  /*
   * The email adapter's requirements were nested INSIDE the tokenstars block.
   *
   * A brace in the wrong place, so with any non-TokenStars text adapter none
   * of `SES_REGION`, `EMAIL_FROM`, `SMTP_HOST`, `SMTP_USER` or `SMTP_PASS` was
   * checked at all — a deployment with `EMAIL_ADAPTER=ses` and no region
   * started happily and silently could not send the sign-in and
   * account-change notices this same file calls "a fraud measure this
   * business has declared". Two adapter checks that could not fail, which is
   * the shape CLAUDE.md records as this repository's recurring defect.
   */
  if (adapters.email === 'ses') {
    if (!e.SES_REGION) problems.push('SES_REGION is required for the ses email adapter');
    if (!e.EMAIL_FROM) problems.push('EMAIL_FROM is required for the ses email adapter');
  }

  if (adapters.email === 'smtp') {
    if (!e.SMTP_HOST) problems.push('SMTP_HOST is required for the smtp email adapter');
    if (!e.SMTP_USER) problems.push('SMTP_USER is required for the smtp email adapter');
    if (!e.SMTP_PASS) problems.push('SMTP_PASS is required for the smtp email adapter');
    if (!e.EMAIL_FROM) problems.push('EMAIL_FROM is required for the smtp email adapter');
  }

  if (adapters.text === 'anthropic' && !e.ANTHROPIC_API_KEY) {
    problems.push('ANTHROPIC_API_KEY is required for the anthropic text adapter');
  }

  if (adapters.text === 'tokenstars') {
    if (!e.TOKENSTARS_BASE_URL) problems.push('TOKENSTARS_BASE_URL is required for the tokenstars adapter');
    if (!e.TOKENSTARS_API_KEY) problems.push('TOKENSTARS_API_KEY is required for the tokenstars adapter');
    if (!e.TOKENSTARS_MODEL_ID) {
      problems.push('TOKENSTARS_MODEL_ID is required — the model id must come from TokenStars, not a guess');
    }
    if (!e.TOKENSTARS_CHAT_PATH) {
      problems.push('TOKENSTARS_CHAT_PATH is required — endpoint paths are never assumed');
    }
  }

  if (adapters.music === 'glm') {
    // The GLM preset (providers/music/glm.ts) carries defaults for everything
    // except the credential; the endpoint mapping remains overridable.
    if (!e.MUSIC_API_KEY) problems.push('MUSIC_API_KEY is required for the glm music adapter (GLM API key)');
  }

  if (adapters.music === 'http') {
    const required: Array<[string, string | undefined]> = [
      ['MUSIC_PROVIDER_ID', e.MUSIC_PROVIDER_ID],
      ['MUSIC_BASE_URL', e.MUSIC_BASE_URL],
      ['MUSIC_API_KEY', e.MUSIC_API_KEY],
      ['MUSIC_MODEL', e.MUSIC_MODEL],
      ['MUSIC_CONTRACT_VERSION', e.MUSIC_CONTRACT_VERSION],
      ['MUSIC_LICENSE_VERSION', e.MUSIC_LICENSE_VERSION],
      ['MUSIC_SUBMIT_PATH', e.MUSIC_SUBMIT_PATH],
      ['MUSIC_POLL_PATH', e.MUSIC_POLL_PATH],
      ['MUSIC_REQUEST_ID_FIELD', e.MUSIC_REQUEST_ID_FIELD],
      ['MUSIC_STATUS_FIELD', e.MUSIC_STATUS_FIELD],
      ['MUSIC_AUDIO_URL_FIELD', e.MUSIC_AUDIO_URL_FIELD],
      ['MUSIC_STATUS_MAP', e.MUSIC_STATUS_MAP],
      ['MUSIC_ALLOWED_AUDIO_HOSTS', e.MUSIC_ALLOWED_AUDIO_HOSTS],
    ];
    for (const [name, value] of required) {
      if (!value) {
        problems.push(`${name} is required for the http music adapter (fill in from the signed API docs)`);
      }
    }
    if (e.MUSIC_STATUS_MAP) {
      try {
        const map = JSON.parse(e.MUSIC_STATUS_MAP) as Record<string, unknown>;
        for (const k of ['pending', 'completed', 'failed', 'rejected']) {
          if (!Array.isArray(map[k])) problems.push(`MUSIC_STATUS_MAP.${k} must be an array of provider status strings`);
        }
      } catch {
        problems.push('MUSIC_STATUS_MAP must be valid JSON');
      }
    }
  }

  if (adapters.storage === 's3') {
    if (!e.S3_REGION) problems.push('S3_REGION is required for the s3 storage adapter');
    if (!e.S3_QUARANTINE_BUCKET) problems.push('S3_QUARANTINE_BUCKET is required for the s3 storage adapter');
    if (!e.S3_DELIVERY_BUCKET) problems.push('S3_DELIVERY_BUCKET is required for the s3 storage adapter');
    if (e.S3_QUARANTINE_BUCKET && e.S3_QUARANTINE_BUCKET === e.S3_DELIVERY_BUCKET) {
      problems.push('the quarantine and delivery buckets must be different access boundaries');
    }
  } else if (!e.STORAGE_SIGNING_SECRET) {
    problems.push('STORAGE_SIGNING_SECRET is required for the local storage adapter');
  }

  if (adapters.queue === 'sqs') {
    if (!e.SQS_QUEUE_URL) problems.push('SQS_QUEUE_URL is required for the sqs queue adapter');
    if (!e.SQS_REGION) problems.push('SQS_REGION is required for the sqs queue adapter');
  }

  if (adapters.payments === 'stripe') {
    if (!e.STRIPE_SECRET_KEY) problems.push('STRIPE_SECRET_KEY is required for the stripe payments adapter');
    if (!e.STRIPE_WEBHOOK_SECRET) problems.push('STRIPE_WEBHOOK_SECRET is required for webhook verification');
    /*
     * Every product in the catalogue, not the two somebody remembered.
     *
     * `createCheckout` throws "product X has no Stripe price id configured" at
     * the moment a customer clicks buy — so a missing id was not a boot
     * failure but a 500 on the one page that takes money, found by whoever
     * tried to buy a licence first. All four products are live in the Stripe
     * dashboard (DROP, Licence, CREATOR, STUDIO); the list below is the same
     * four, and `tests/stripe-webhook-path.test.ts` holds a scripted
     * invariant that `catalogue.ts` and this list name the same set, because
     * the next product added is the next one to be missing here.
     *
     * Note what is NOT required unconditionally: the two subscription ids are
     * needed only when `FEATURE_SUBSCRIPTIONS_ENABLED`, because a deployment
     * with subscriptions closed cannot sell them. Anything that checks these
     * ids has to know that — the Stripe price check in `seed.ts` treated a
     * missing id as fatal and so refused to seed the documented
     * stripe-with-subscriptions-off configuration.
     */
    if (!e.STRIPE_PRICE_ID_DROP_5) problems.push('STRIPE_PRICE_ID_DROP_5 is required for the stripe payments adapter');
    if (e.OFFICIAL_BGM_MARKETPLACE_SALES !== 'off' && !e.STRIPE_PRICE_ID_OFFICIAL_BGM_LICENSE) {
      problems.push('STRIPE_PRICE_ID_OFFICIAL_BGM_LICENSE is required for the stripe payments adapter once OFFICIAL_BGM_MARKETPLACE_SALES is on');
    }
    if (!e.STRIPE_PRICE_ID_MARKET_LICENSE) {
      problems.push('STRIPE_PRICE_ID_MARKET_LICENSE is required for the stripe payments adapter (the market licence is on sale and has no feature switch)');
    }
    if (e.FEATURE_SUBSCRIPTIONS_ENABLED && !e.STRIPE_PRICE_ID_PRO_MONTHLY) {
      problems.push('STRIPE_PRICE_ID_PRO_MONTHLY is required when subscriptions are enabled');
    }
    if (e.FEATURE_SUBSCRIPTIONS_ENABLED && !e.STRIPE_PRICE_ID_PREMIER_MONTHLY) {
      problems.push('STRIPE_PRICE_ID_PREMIER_MONTHLY is required when subscriptions are enabled');
    }
    /*
     * The webhook secret is a shape we can check without knowing the value.
     *
     * Endpoint secrets are `whsec_...`. The two things most easily pasted into
     * this variable instead are the restricted API key (`rk_...`) and the
     * secret key (`sk_...`), and both produce a signature that never verifies
     * — which surfaces as every event rejected with 400 and looks, from the
     * Stripe dashboard, exactly like our server being broken. Checking the
     * prefix costs nothing and never reveals the secret: no value is pushed
     * into the problem text here or anywhere else.
     */
    if (e.STRIPE_WEBHOOK_SECRET && !e.STRIPE_WEBHOOK_SECRET.startsWith('whsec_')) {
      problems.push('STRIPE_WEBHOOK_SECRET does not look like a Stripe endpoint signing secret (expected a whsec_ prefix)');
    }
    /*
     * The API version is a deployment decision in production, not a default.
     *
     * The event payloads this code reads depend on it: an Invoice's
     * subscription moved under `parent.subscription_details` and a
     * Subscription's period moved onto its items, both handled in
     * services/webhooks.ts, both version-dependent. Left unset, the version is
     * whatever this SDK happens to pin — 2025-02-24.acacia today — so a
     * routine `stripe` bump would silently change the shape of every live
     * event. It also has to be 2025-03-31.basil or greater for an account with
     * Managed Payments, which is only discovered by a failing live checkout.
     */
    if (mode === 'production' && !e.STRIPE_API_VERSION) {
      problems.push('STRIPE_API_VERSION must be set explicitly in production (the webhook payload shape depends on it; 2025-03-31.basil is the version this code is written against)');
    }
    /*
     * And it has to be a version, not a string.
     *
     * Requiring only that the variable is non-empty would accept `basil`, or
     * `2024-06-20` — a version older than the Checkout minimum, which fails at
     * the first live purchase and nowhere earlier. Stripe's versions are
     * date-ordered with a codename suffix, so the date compares
     * lexicographically and `STRIPE_API_VERSION_FLOOR` is the one this code is
     * written against. Newer is allowed and unverified: the SDK's types are
     * generated against its own version, so a newer account version is a
     * deliberate choice somebody makes, not an accident this check should
     * block.
     */
    if (e.STRIPE_API_VERSION) {
      const shape = /^(\d{4}-\d{2}-\d{2})(\.[a-z]+)?$/.exec(e.STRIPE_API_VERSION.trim());
      if (!shape) {
        problems.push(
          `STRIPE_API_VERSION is not a Stripe API version (expected YYYY-MM-DD or YYYY-MM-DD.codename, e.g. ${STRIPE_API_VERSION_FLOOR})`,
        );
      } else if (shape[1]! < STRIPE_API_VERSION_FLOOR.slice(0, 10)) {
        problems.push(
          `STRIPE_API_VERSION ${e.STRIPE_API_VERSION} is older than ${STRIPE_API_VERSION_FLOOR}, which Checkout requires on an account with Managed Payments and which this code's webhook handling is written against`,
        );
      }
    }
    if (/^(sk|rk)_live_/.test(e.STRIPE_SECRET_KEY ?? '') && mode !== 'production') {
      problems.push(`a live Stripe key cannot be used in ${mode} mode`);
    }
    if (/^(sk|rk)_test_/.test(e.STRIPE_SECRET_KEY ?? '') && mode === 'production') {
      problems.push('production mode requires a live Stripe key, not a test key');
    }
  } else if (mode !== 'production' && /^(sk|rk)_live_/.test(e.STRIPE_SECRET_KEY ?? '')) {
    problems.push('a live Stripe key is present outside production mode — remove it');
  }

  // ---- cross-cutting sanity ---------------------------------------------
  if (adapters.music === 'demo' && e.MUSIC_COMMERCIAL_DELIVERY) {
    // The demo provider has no agreement behind it; it can never license output.
    problems.push('MUSIC_COMMERCIAL_DELIVERY cannot be true while the demo music adapter is in use (SEC-09)');
  }
  if (e.FEATURE_WAV_EXPORT_ENABLED && adapters.music === 'demo') {
    problems.push(
      'FEATURE_WAV_EXPORT_ENABLED requires a provider that delivers native lossless audio (UI-07) — ' +
        'the demo adapter produces MP3 only',
    );
  }
  /*
   * A negative limit is not a smaller limit.
   *
   * `int()` accepts any integer, and every one of these is compared with
   * `> 0` to decide whether it applies — so `-1` reads as "no limit", which
   * is the opposite of what anybody typing a minus sign intends. Refused by
   * name rather than clamped, because clamping would hide the typo.
   */
  /*
   * The message has to say what 0 means for THAT key, because it means
   * opposite things: 0 on the per-gift cap switches gifting off, 0 on either
   * daily total removes the limit. A single message saying "0 is the
   * documented way to switch it off" sent anybody who hit it on the daily cap
   * towards removing the cap — which `docs/OPERATIONS.md` calls the limit that
   * matters if an operator account is compromised.
   */
  for (const [key, zeroMeans] of [
    ['ADMIN_GRANT_MAX_UNITS', 'switches gifting off entirely'],
    ['ADMIN_GRANT_MAX_UNITS_PER_DAY', 'removes the daily limit'],
    ['ADMIN_COMPENSATION_MAX_UNITS_PER_DAY', 'removes the daily limit'],
  ] as const) {
    if (e[key] < 0) problems.push(`${key} cannot be negative (0 ${zeroMeans})`);
  }
  if (e.ADMIN_GRANT_VALIDITY_DAYS < 1) {
    problems.push('ADMIN_GRANT_VALIDITY_DAYS must be at least 1 — zero makes every gift impossible rather than permanent');
  }

  if (e.STABLECOIN_ENABLED) {
    if (!e.STABLECOIN_RECEIVER_ADDRESS) {
      problems.push('STABLECOIN_RECEIVER_ADDRESS is required when stablecoin payments are enabled');
    } else if (!/^0x[0-9a-fA-F]{40}$/.test(e.STABLECOIN_RECEIVER_ADDRESS)) {
      problems.push('STABLECOIN_RECEIVER_ADDRESS is not an Ethereum address');
    }
    if (!e.STABLECOIN_JPYC_ENABLED && !e.STABLECOIN_USDC_ENABLED && !e.STABLECOIN_NETX_ENABLED) {
      problems.push('stablecoin payments are enabled but no currency is');
    }
    if (e.STABLECOIN_CHAIN_ID === 56) {
      // Polygon's chain id with BSC's number would make every Polygon token
      // "on" a chain its contracts do not exist on, and both scanners share it.
      problems.push('STABLECOIN_CHAIN_ID is the Polygon chain; BNB Smart Chain (56) is set up with the BSC_* settings');
    }
    if (e.STABLECOIN_NETX_ENABLED) {
      // The same two-node rule as Polygon, for the same reason, on its own pair.
      if (!e.BSC_RPC_PRIMARY_URL || !e.BSC_RPC_SECONDARY_URL) {
        problems.push('NETX needs BSC_RPC_PRIMARY_URL and BSC_RPC_SECONDARY_URL (two BNB Smart Chain nodes)');
      } else if (e.BSC_RPC_PRIMARY_URL === e.BSC_RPC_SECONDARY_URL) {
        problems.push('the two BNB Smart Chain RPC URLs are identical; a node cannot disagree with itself');
      }
    }
    /*
     * Both nodes are required, and they must not be the same URL.
     *
     * One node cannot disagree with itself, so a single endpoint used twice
     * turns "hold when the nodes disagree" into a line that always passes —
     * the exact shape of check this project keeps finding in its own work.
     * Whether two different URLs are really two different companies is not
     * something config can see; that one is on the person setting it.
     */
    const polygonTokens = e.STABLECOIN_JPYC_ENABLED || e.STABLECOIN_USDC_ENABLED;
    if (polygonTokens && (!e.POLYGON_RPC_PRIMARY_URL || !e.POLYGON_RPC_SECONDARY_URL)) {
      problems.push('stablecoin payments need POLYGON_RPC_PRIMARY_URL and POLYGON_RPC_SECONDARY_URL');
    } else if (polygonTokens && e.POLYGON_RPC_PRIMARY_URL === e.POLYGON_RPC_SECONDARY_URL) {
      problems.push('the two Polygon RPC URLs are identical; a node cannot disagree with itself');
    }
    /*
     * USDC used to be refused here outright: there was no rate source, and
     * quoting from a hardcoded number would charge the wrong amount for a
     * product priced in yen. It now quotes from two live USD/JPY sources and
     * refuses a QUOTE (not the deployment) whenever they are missing, stale or
     * disagree — `services/stablecoin-rate.ts`. There is still no fallback.
     */
  }

  if (e.FEATURE_FREE_TRIAL_ENABLED && e.FREE_TRIAL_UNITS > 2) {
    problems.push('FREE_TRIAL_UNITS must not exceed 2 (§7)');
  }

  // Development and the demo draw test-pattern clips; production needs the real service or nothing.
  const video = e.VIDEO_ADAPTER ?? (mode === 'production' ? 'none' : 'demo');
  if (mode === 'production' && video === 'demo') problems.push('production mode cannot use the demo video adapter');
  if (video === 'tokenstars') {
    const base = e.TOKENSTARS_VIDEO_BASE_URL ?? e.TOKENSTARS_BASE_URL;
    if (!base || !e.TOKENSTARS_API_KEY) problems.push('TOKENSTARS_VIDEO_BASE_URL (or TOKENSTARS_BASE_URL) and TOKENSTARS_API_KEY are required for the tokenstars video adapter');
    else if (!base.startsWith('https://') && mode === 'production') problems.push('TOKENSTARS_VIDEO_BASE_URL must use https for the tokenstars video adapter');
  }
  if (video === 'http') {
    if (!e.LTX_API_BASE_URL || !e.LTX_API_KEY) problems.push('LTX_API_BASE_URL and LTX_API_KEY are required for the http video adapter');
    else {
      try {
        new HttpVideoProvider({
          baseUrl: e.LTX_API_BASE_URL,
          apiKey: e.LTX_API_KEY,
          allowInsecureSelfHosted: e.VIDEO_ALLOW_INSECURE_SELF_HOSTED,
          allowInsecureLocal: mode !== 'production',
        });
      } catch (err) {
        problems.push((err as Error).message);
      }
    }
  }

  const alignment = e.ALIGNMENT_ADAPTER ?? 'estimated';
  if (alignment === 'http') {
    const required = {
      ALIGNMENT_PROVIDER_ID: e.ALIGNMENT_PROVIDER_ID,
      ALIGNMENT_BASE_URL: e.ALIGNMENT_BASE_URL,
      ALIGNMENT_API_KEY: e.ALIGNMENT_API_KEY,
      ALIGNMENT_SUBMIT_PATH: e.ALIGNMENT_SUBMIT_PATH,
      ALIGNMENT_LINES_FIELD: e.ALIGNMENT_LINES_FIELD,
      ALIGNMENT_LINE_TEXT_FIELD: e.ALIGNMENT_LINE_TEXT_FIELD,
      ALIGNMENT_LINE_START_FIELD: e.ALIGNMENT_LINE_START_FIELD,
      ALIGNMENT_LINE_END_FIELD: e.ALIGNMENT_LINE_END_FIELD,
    };
    const missing = Object.entries(required).filter(([, v]) => !v).map(([k]) => k);
    if (missing.length) {
      problems.push(`${missing.join(', ')} required for the http alignment adapter (fill in from the model documentation)`);
    }
  }

  if (problems.length) throw new ConfigError(problems);

  return {
    ...e,
    mode,
    isDemo: mode === 'demo',
    adapters,
    alignment,
    video,
    // All four 特商法 rows, so the draft banner shows while any is missing
    // (production's API refuses to start without them: apiDisclosureProblems).
    legalEntityConfigured: [e.LEGAL_ENTITY_NAME, e.LEGAL_ENTITY_REPRESENTATIVE, e.LEGAL_ENTITY_CONTACT, e.LEGAL_ENTITY_PHONE].every(
      (v) => !!v?.trim(),
    ),
  };
}

/**
 * Feature switches, combining static configuration with the operator-editable
 * runtime settings table. Nothing here can turn ON something the mode forbids —
 * a switch can only narrow what configuration already permits.
 */
export interface FeatureFlags {
  subscriptionsEnabled: boolean;
  freeTrialEnabled: boolean;
  wavExportEnabled: boolean;
  /** The photo MV (docs/PHOTO_MV_SPEC.md). */
  photoVideoEnabled: boolean;
  lyricAutoAlignEnabled: boolean;
  /** The AI scene MV (docs/AI_SCENE_MV_SPEC.md); staff see it regardless, while a video service is configured. */
  sceneMvEnabled: boolean;
  /** A song without an account (docs/GROWTH_SPEC.md, part three). */
  guestTrialEnabled: boolean;
  commercialDeliveryEnabled: boolean;
  realPaymentsEnabled: boolean;
  /**
   * Whether a card purchase started here can actually finish. Stripe, or the
   * demo — where the simulated round trip is the point. Simulated payments
   * anywhere else cannot complete: the settle page refuses outside demo, and
   * the sessions live in one process while a deployment runs several. That
   * is how yuha.studio sent every buyer to "this page is for demo mode only".
   */
  cardPaymentsEnabled: boolean;
  generationEnabled: boolean;
  /**
   * Whether NETX is accepted for NEW quotes. Configuration allows it; an
   * operator can pause it (and resume) at runtime. Pausing never stops the
   * scanner watching for NETX already on its way.
   */
  netxPaymentsEnabled: boolean;
}

export function baseFeatures(cfg: AppConfig): FeatureFlags {
  return {
    // Subscriptions are built and tested but default OFF until repeat purchase
    // is demonstrated (§7).
    subscriptionsEnabled: cfg.FEATURE_SUBSCRIPTIONS_ENABLED,
    freeTrialEnabled: cfg.FEATURE_FREE_TRIAL_ENABLED,
    wavExportEnabled: cfg.FEATURE_WAV_EXPORT_ENABLED,
    photoVideoEnabled: cfg.FEATURE_PHOTO_VIDEO_ENABLED,
    lyricAutoAlignEnabled: cfg.FEATURE_LYRIC_AUTO_ALIGN_ENABLED,
    sceneMvEnabled: cfg.FEATURE_SCENE_MV_ENABLED,
    guestTrialEnabled: cfg.FEATURE_GUEST_TRIAL_ENABLED,
    // SEC-09: no signed agreement means no commercial delivery, regardless of
    // what anyone sets in the environment.
    commercialDeliveryEnabled: cfg.MUSIC_COMMERCIAL_DELIVERY && cfg.adapters.music !== 'demo',
    realPaymentsEnabled: cfg.adapters.payments === 'stripe',
    cardPaymentsEnabled: cfg.adapters.payments === 'stripe' || cfg.mode === 'demo',
    generationEnabled: true,
    netxPaymentsEnabled: cfg.STABLECOIN_ENABLED && cfg.STABLECOIN_NETX_ENABLED,
  };
}
