/**
 * Declared responses are checked against what the route sends.
 *
 * A route may declare its response with `withInput({ response })`, and
 * docs/openapi.json documents it. Nine of the response schemas in
 * @yuha/contracts were declared and never compared with anything, so a
 * document generated from them would have published whatever they had
 * drifted into. Under the test harness every 2xx JSON reply of a route that
 * declares one is parsed against it, and a mismatch is a 500 naming the
 * route and the field — so the whole suite checks the documentation.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { buildServer, withInput } from '@yuha/api';
import { createHarness, teardown, type Harness } from './helpers/harness.js';

let h: Harness;
beforeAll(async () => { h = await createHarness(); });
afterAll(async () => { await h?.close(); await teardown(); });

async function serverWith(send: unknown, check: boolean) {
  const app = await buildServer(h.ctx, { checkResponses: check });
  app.get('/v1/__probe', withInput({ response: z.object({ id: z.string(), n: z.number() }) }, async () => send));
  await app.ready();
  return app;
}

describe('declared responses', () => {
  it('pass when the reply matches', async () => {
    const app = await serverWith({ id: 'a', n: 1, extra: true }, true);
    expect((await app.inject({ method: 'GET', url: '/v1/__probe' })).statusCode).toBe(200);
    await app.close();
  });

  it('fail loudly under the harness when the reply has drifted from the schema', async () => {
    const app = await serverWith({ id: 'a', n: 'one' }, true);
    const res = await app.inject({ method: 'GET', url: '/v1/__probe' });
    expect(res.statusCode).toBe(500);
    expect(res.body).toContain('/v1/__probe');
    expect(res.body).toContain('n');
    await app.close();
  });

  it('are not checked outside the harness', async () => {
    const app = await serverWith({ id: 'a', n: 'one' }, false);
    expect((await app.inject({ method: 'GET', url: '/v1/__probe' })).statusCode).toBe(200);
    await app.close();
  });

  /*
   * Measured once over the whole suite (2026-12-19): every declared route was
   * checked at least twice except GET /v1/projects, which nothing called with
   * a project in it — a declaration no reply is ever compared with proves
   * nothing. This is that call.
   */
  it('checks the project list against projectView', async () => {
    const u = await h.createUser();
    const made = await h.app.inject({ method: 'POST', url: '/v1/projects', headers: u.authHeader, payload: { title: 'Lakeside', scene: 'night_walk' } });
    expect(made.statusCode).toBe(201);
    const res = await h.app.inject({ method: 'GET', url: '/v1/projects', headers: u.authHeader });
    expect(res.statusCode).toBe(200);
    expect(res.json().items).toHaveLength(1);
  });

  it('the harness checks them', () => {
    expect(h.app.checksResponses).toBe(true);
  });
});
