/**
 * Can this deployment's worker reach the video service with the model it is
 * configured for? Run inside a worker pod after the rollout (Deploy QA):
 *
 *   kubectl exec deployment/yuha-worker -- node worker/dist/check-video.js
 *
 * Asks TokenStars for its model list with the pod's own key, which costs
 * nothing and generates nothing, and fails if the configured Veo model is
 * not on it (docs/AI_VIDEO_LITE_PLAN.md §3: a key without Veo answers 403 on
 * the first paid request, which would otherwise be a customer's). With no paid
 * video service configured it says so and passes.
 */
import { ConfigError, createContext, loadConfig } from '@yuha/api';
import { closeDb } from '@yuha/db';
import { TokenStarsVeoProvider } from '@yuha/providers';

let config;
try {
  config = loadConfig();
} catch (err) {
  if (err instanceof ConfigError) {
    console.error(err.message);
    process.exit(1);
  }
  throw err;
}
const ctx = createContext(config);
const video = ctx.video;
let code = 0;
if (!(video instanceof TokenStarsVeoProvider)) {
  console.log(`video: ${video?.kind ?? 'none'} (no paid video service to check)`);
} else {
  const access = await video.modelAccess();
  const total = config.SCENE_MV_BUDGET_USD_TOTAL;
  const daily = config.SCENE_MV_BUDGET_USD_DAILY ?? total;
  const budget = `budget $${total ?? 'unset'} total, $${daily ?? 'unset'} a day`;
  if (access === 'listed') {
    console.log(`✓ ${video.model} is available to this key (${budget}, $${video.pricePerSecondUsd}/s)`);
  } else {
    console.error(`✗ ${video.model}: ${access}; the AI scene MV cannot start a shot with this key`);
    code = 1;
  }
}
await closeDb().catch(() => undefined);
process.exit(code);
