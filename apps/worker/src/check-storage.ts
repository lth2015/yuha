/**
 * Can this deployment's worker write where the worker writes? Run inside a
 * worker pod, so it acts under that pod's own AWS role (Deploy QA does this
 * after the rollout, beside the API's own check):
 *
 *   kubectl exec deployment/yuha-worker -- node worker/dist/check-storage.js <tag>
 *
 * Same probe as apps/api/src/check-storage.ts, over WORKER_STORAGE_WRITES.
 */
import { ConfigError, createContext, loadConfig, probeStorage, WORKER_STORAGE_WRITES } from '@yuha/api';
import { closeDb } from '@yuha/db';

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
const tag = (process.argv[2] ?? String(Date.now())).replace(/[^A-Za-z0-9-]/g, '');
const results = await probeStorage(ctx.storage, tag || 'manual', WORKER_STORAGE_WRITES);
console.log(`storage: ${ctx.storage.kind}, delivery zone, worker pod identity`);
for (const r of results) {
  if (r.ok) console.log(`✓ ${r.prefix}  (${r.feature}): write, read, delete`);
  else console.error(`✗ ${r.prefix}  (${r.feature}): ${r.step} refused — ${r.error}${r.step === 'delete' ? `\n  left behind: ${r.key}` : ''}`);
}
await closeDb().catch(() => undefined);
const failed = results.filter((r) => !r.ok);
if (failed.length) {
  console.error(`\n${failed.length} of ${results.length} storage prefixes are not usable by the worker; the features named above will fail in production.`);
  process.exit(1);
}
process.exit(0);
