import cors from '@fastify/cors';
import rateLimit from '@fastify/rate-limit';
import Fastify, { type FastifyInstance } from 'fastify';
import { createAuthAdapter } from './auth/index.js';
import { guestSessionIssuer } from './auth/guest.js';
import type { AppContext } from './context.js';
import authPlugin from './plugins/auth.js';
import errorPlugin from './plugins/errors.js';
import adminRoutes from './routes/admin.js';
import authRoutes from './routes/auth.js';
import billingRoutes from './routes/billing.js';
import stablecoinRoutes from './routes/stablecoin.js';
import exploreRoutes from './routes/explore.js';
import marketRoutes from './routes/market.js';
import officialMarketplaceRoutes from './routes/official-marketplace.js';
import fileRoutes from './routes/files.js';
import generationRoutes from './routes/generations.js';
import lyricsRoutes from './routes/lyrics.js';
import projectRoutes from './routes/projects.js';
import publicRoutes from './routes/public.js';
import rightsRoutes from './routes/rights.js';
import issueRoutes from './routes/issues.js';
import shareRoutes from './routes/share.js';
import giftRoutes from './routes/gifts.js';
import lyricProposalRoutes from './routes/lyric-proposals.js';
import sceneMvRoutes from './routes/scene-mvs.js';
import telemetryRoutes from './routes/telemetry.js';
import trackRoutes from './routes/tracks.js';
import trialRoutes from './routes/trial.js';

import { redactUrlSecrets } from './log-redaction.js';
import { keepsRawBody } from './webhook-paths.js';
import { declaredInput, responseContract, type InputSpec } from './routes/input.js';

export interface RegisteredRoute {
  method: string;
  url: string;
  /** The zod schemas its handler parses with, when declared with `withInput`. */
  input?: InputSpec;
}

declare module 'fastify' {
  interface FastifyInstance {
    /** Every route registered on this server (see buildServer). */
    registeredRoutes: RegisteredRoute[];
  }
}

export async function buildServer(ctx: AppContext, opts: { checkResponses?: boolean } = {}): Promise<FastifyInstance> {
  const app = Fastify({
    logger: {
      level: ctx.config.LOG_LEVEL,
      // SEC-06: prompts, tokens, cookies and card-ish fields never reach the log.
      redact: {
        paths: [
          'req.headers.authorization',
          'req.headers.cookie',
          'req.headers["stripe-signature"]',
          'req.body.prompt',
          'body.prompt',
          '*.apiKey',
          '*.secret',
        ],
        censor: '[redacted]',
      },
      /*
       * `redact.paths` works on object paths, and the thing that leaked is
       * inside a string: the signed download url the local storage adapter
       * serves. Dropping `req.url` wholesale would redact a request log into
       * uselessness, so the query is cleaned and the route kept.
       */
      serializers: {
        req(request: { method: string; url: string; id?: unknown }) {
          return { method: request.method, url: redactUrlSecrets(request.url), id: request.id };
        },
      },
    },
    /*
     * One hop, not "trust anything that says so".
     *
     * `true` makes Fastify take the LEFTMOST X-Forwarded-For entry as
     * `req.ip`, and nginx uses `$proxy_add_x_forwarded_for`, which appends —
     * so a header the client invented survives in that position. Every per-IP
     * rate limit in this app keys on `req.ip`, including the one on
     * `POST /v1/rights-cases`, which is unauthenticated by design and whose own
     * comment calls rate limiting "the only gate". Filing a case suspends the
     * named track immediately (SEC-10), so a forged header turned 5 complaints
     * an hour into unlimited, and an unauthenticated caller could take down
     * every track whose id it knew (then, 12 at a time from a public list).
     *
     * The value below names which peers may be believed: loopback and the
     * private ranges, which is where the nginx in front of this app sits and
     * nowhere a request from the internet can originate. `req.ip` then becomes
     * the rightmost address that is NOT one of those — the one nginx itself
     * observed — and a client-invented entry further left is ignored.
     *
     * Never back to `true`. If a second proxy is ever put in front, it has to
     * be added here rather than trusted by assertion.
     */
    trustProxy: 'loopback, linklocal, uniquelocal',
    bodyLimit: 1_000_000,
  });

  /*
   * Every route this server answers, as registered: docs/API.md and the
   * generated docs/openapi.json are checked against it
   * (tests/api-doc.test.ts), so a route cannot be added, renamed or removed
   * without the documentation saying so. Recorded only; changes nothing.
   */
  const routes: RegisteredRoute[] = [];
  app.addHook('onRoute', (r) => {
    const input = declaredInput(r.handler);
    for (const method of [r.method].flat()) if (method !== 'HEAD') routes.push({ method, url: r.url, ...(input ? { input } : {}) });
  });
  app.decorate('registeredRoutes', routes);
  // Declared response schemas; checked against every reply only under the test harness.
  responseContract(app, { check: opts.checkResponses ?? false });

  await app.register(errorPlugin);
  await app.register(cors, {
    origin: [ctx.config.PUBLIC_WEB_URL],
    credentials: false,
    methods: ['GET', 'POST', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['content-type', 'authorization', 'idempotency-key'],
  });
  await app.register(rateLimit, {
    global: false,
    max: 300,
    timeWindow: '1 minute',
  });

  /*
   * Browser hardening on everything the API answers (security review
   * YSEC04). The API serves JSON, files, and one HTML page — the share
   * preview — none of which is meant to be framed or sniffed. The web app's
   * own HTML comes from S3/CloudFront, whose response headers are set there
   * (docs/OPERATIONS.md), not here.
   */
  app.addHook('onSend', async (_req, reply, payload) => {
    reply.header('x-content-type-options', 'nosniff');
    reply.header('x-frame-options', 'DENY');
    reply.header('referrer-policy', 'strict-origin-when-cross-origin');
    if (!reply.hasHeader('content-security-policy')) {
      reply.header('content-security-policy', "frame-ancestors 'none'");
    }
    return payload;
  });

  /**
   * Stripe signature verification needs the exact bytes that were sent, so the
   * webhook routes keep their raw body instead of being parsed to an object
   * (PAY-04). Every other JSON route uses the normal parser.
   *
   * Which paths those are is `webhook-paths.ts`'s to say, not this file's. The
   * predicate used to be an inline `/v1/webhooks/` prefix, which meant adding
   * the second path registered a route whose every delivery would be rejected
   * as unsigned — the body arrives parsed, the bytes are gone, and the symptom
   * is indistinguishable from a wrong secret.
   */
  app.addContentTypeParser(
    'application/json',
    { parseAs: 'buffer' },
    (req, body: Buffer, done) => {
      /*
       * `routeOptions.url` is the pattern Fastify matched, already decoded —
       * `/api/webhooks/stripe` for a request that arrived as
       * `/api/%77ebhooks/stripe`. `req.url` is the raw target, and testing
       * that let an encoded path reach the route with its body parsed away.
       * The fallback is for the 404 case, where no route matched and nothing
       * should be kept raw anyway.
       */
      if (keepsRawBody(req.routeOptions?.url ?? undefined)) {
        done(null, body);
        return;
      }
      if (body.length === 0) {
        done(null, undefined);
        return;
      }
      try {
        done(null, JSON.parse(body.toString('utf8')));
      } catch (err) {
        (err as { statusCode?: number }).statusCode = 400;
        done(err as Error, undefined);
      }
    },
  );

  const adapter = createAuthAdapter(ctx.config);
  await app.register(authPlugin, { adapter, adminMfaRequired: ctx.config.ADMIN_MFA_REQUIRED, guests: guestSessionIssuer(ctx.config) });

  await app.register(publicRoutes, { ctx });
  await app.register(authRoutes, { ctx, adapter });
  await app.register(projectRoutes);
  await app.register(generationRoutes, { ctx });
  await app.register(lyricsRoutes, { ctx });
  await app.register(exploreRoutes, { ctx });
  await app.register(marketRoutes, { ctx });
  await app.register(officialMarketplaceRoutes, { ctx });
  await app.register(trackRoutes, { ctx });
  await app.register(trialRoutes, { ctx });
  await app.register(shareRoutes, { ctx });
  await app.register(giftRoutes, { ctx });
  await app.register(lyricProposalRoutes, { ctx });
  await app.register(sceneMvRoutes, { ctx });
  await app.register(fileRoutes, { ctx });
  await app.register(billingRoutes, { ctx });
  await app.register(stablecoinRoutes, { ctx });
  await app.register(rightsRoutes, { ctx });
  await app.register(issueRoutes, { ctx });
  await app.register(telemetryRoutes, { ctx });
  await app.register(adminRoutes, { ctx });

  return app;
}
