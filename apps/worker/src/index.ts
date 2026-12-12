import { hostname } from 'node:os';
import { randomUUID } from 'node:crypto';
import { ConfigError, createContext, loadConfig, removeSceneMv, sceneMvBudget } from '@yuha/api';
import { closeDb, expiredSceneMvs } from '@yuha/db';
import { sceneMvLoop } from './scene-mv.js';
import { composeNextSceneMv } from './scene-mv-compose.js';
import { lyricSyncLoop } from './lyric-sync.js';
import { metricsLoop } from './metrics.js';
import {
  generationLoop,
  maintenanceLoop,
  makeLogger,
  outboxLoop,
  stablecoinScanLoop,
  pollingLoop,
  webhookLoop,
  type LoopDeps,
} from './loops.js';

async function main(): Promise<void> {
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
  const log = makeLogger('worker');

  // Identifies this process in job leases, so a crashed worker's jobs are
  // recognisably its own and are re-claimed once the lease expires.
  const owner = `${hostname()}:${process.pid}:${randomUUID().slice(0, 8)}`;

  if (!(await ctx.audio.available())) {
    log('error', 'ffmpeg is not available — audio checks and exports cannot run');
    process.exit(1);
  }

  let stopping = false;
  const deps: LoopDeps = { ctx, owner, log, stopped: () => stopping };

  log('info', 'worker starting', {
    owner,
    mode: config.mode,
    music: ctx.music.capabilities().providerId,
    queue: ctx.queue.kind,
    video: ctx.video?.kind ?? 'none',
  });

  const loops = [
    outboxLoop(deps),
    generationLoop(deps),
    pollingLoop(deps),
    webhookLoop(deps),
    maintenanceLoop(deps),
    stablecoinScanLoop(deps),
    // The alarm metrics (OPEN_ITEMS); returns at once while METRICS_PUBLISH is off.
    metricsLoop(deps),
    // Automatic lyric sync (docs/AUTOMATIC_LYRIC_SYNC_TICKETS.md L4a); idles while the queue is empty.
    lyricSyncLoop(deps),
    // The AI scene MV (docs/AI_SCENE_MV_SPEC.md); returns at once without a video service.
    sceneMvLoop({
      video: ctx.video,
      storage: ctx.storage,
      owner,
      log,
      // A retry reserves its own share against the same caps the start did.
      budget: sceneMvBudget(ctx),
      stopped: () => stopping,
      compose: () => composeNextSceneMv({ storage: ctx.storage, owner, log }),
      sweep: async () => {
        for (const id of await expiredSceneMvs()) await removeSceneMv(ctx.storage, id, undefined, ctx.video);
      },
    }),
  ];

  const shutdown = async (signal: string) => {
    if (stopping) return;
    stopping = true;
    log('info', 'shutting down', { signal });
    // Give in-flight steps a moment to finish; leases expire on their own if not.
    await Promise.race([Promise.allSettled(loops), new Promise((r) => setTimeout(r, 15_000))]);
    await closeDb();
    process.exit(0);
  };
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));

  await Promise.all(loops);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
