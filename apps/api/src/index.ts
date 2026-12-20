import { closeDb, migrate } from '@yuha/db';
import { ConfigError, apiDisclosureProblems, loadConfig } from './config.js';
import { createContext } from './context.js';
import { buildServer } from './server.js';

async function main(): Promise<void> {
  let config;
  try {
    config = loadConfig();
    // The API alone also needs every 特商法 row (the worker does not render it).
    const disclosure = apiDisclosureProblems(config);
    if (disclosure.length) throw new ConfigError(disclosure);
  } catch (err) {
    if (err instanceof ConfigError) {
      // §3.1: an invalid mode/adapter combination fails at start-up rather than
      // producing a half-real service.
      console.error(err.message);
      process.exit(1);
    }
    throw err;
  }

  const ctx = createContext(config);

  if (config.mode !== 'production') {
    // Production migrations run as a separate, reviewable step (see
    // infra/helm — a pre-upgrade job), not implicitly on pod start.
    const res = await migrate();
    if (res.applied.length) console.log(`applied migrations: ${res.applied.join(', ')}`);
  }

  const app = await buildServer(ctx);

  const shutdown = async (signal: string) => {
    app.log.info({ signal }, 'shutting down');
    try {
      await app.close();
      await closeDb();
    } finally {
      process.exit(0);
    }
  };
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));

  await app.listen({ port: config.PORT, host: config.HOST });

  app.log.info(
    {
      component: 'api',
      mode: config.mode,
      music: ctx.music.capabilities().providerId,
      queue: ctx.queue.kind,
    },
    'api started',
  );
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
