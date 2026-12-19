/**
 * Library entry point.
 *
 * The worker runs the same domain services as the API — delivery, failure
 * handling, webhook processing — so both processes share one implementation of
 * the ledger and state-machine rules rather than two that can drift apart.
 * Importing this module starts no server.
 */
export { loadConfig, baseFeatures, ConfigError, type AppConfig, type FeatureFlags } from './config.js';
export { createContext, readerFor, type AppContext } from './context.js';
export { buildServer } from './server.js';
export { withInput } from './routes/input.js';
export { STRIPE_WEBHOOK_PATHS, STRIPE_WEBHOOK_PRIMARY_PATH, keepsRawBody } from './webhook-paths.js';
export { parseDevLoginAllowlist, devLoginAllowed, type DevLoginAllowlist } from './auth/allowlist.js';
export { createAuthAdapter, DevAuthAdapter, CognitoAuthAdapter, type AuthAdapter } from './auth/index.js';

export {
  createGeneration,
  cancelGeneration,
  getJobView,
  toJobView,
  estimateFor,
  hashRequest,
  currentBalance,
} from './services/generation.js';
export { estimateFromTimings, resetTimingCache, type Timing } from './services/estimate.js';

export {
  deliver,
  failJob,
  handleLateResult,
  masterKey,
  exportKey,
  quarantineKey,
  LICENSE_DISCLAIMER_JA,
} from './services/delivery.js';

export { createExport, issueDownloadUrl } from './services/exports.js';
export { alignerFor } from './services/aligner-choice.js';

export {
  createCheckout,
  getOrderView,
  getEntitlements,
  cancelSubscription,
  listProducts,
  grantTrialIfEligible,
  toJst,
} from './services/billing.js';

export {
  processWebhookEvent,
  recoverUngrantedOrders,
  reconcilePendingCheckouts,
  reconcileUngrantedSubscriptions,
} from './services/webhooks.js';

export {
  findCustomers,
  getCustomer,
  giftCredits,
  type OperatorUserView,
  type GiftResult,
} from './services/operator-grant.js';

export { sweepExpiredTrackAudio, type RetentionSweepResult } from './services/retention.js';
export { purgeExpiredGuestTrials } from './services/guest-trial.js';
export { removeSceneMv } from './services/scene-mv-cleanup.js';
export { probeStorage, WORKER_STORAGE_WRITES, type ProbeResult } from './services/storage-probe.js';
export { draftOfficialBgmCopy, officialBgmCopyMissing } from './services/official-marketplace.js';
export { sceneMvBudget, draftSceneMv, startSceneMv, viewSceneMv } from './services/scene-mv.js';
export { executeAccountDeletion, type DeletionOutcome } from './services/deletion.js';

export {
  assertConfiguredTokensVerified,
  expireStaleIntents,
  resetTokenGateForTests,
  runStablecoinScanPass,
  SCAN_STREAM,
  verifyConfiguredTokens,
} from './services/stablecoin-scan.js';
export { needsOperator, type SettleOutcome } from './services/stablecoin-settle.js';
export { enabledTokensOn } from './services/stablecoin-tokens.js';
