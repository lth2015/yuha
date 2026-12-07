/**
 * A job id on the quality card opens the account it belongs to.
 *
 * The quality card lists the last jobs that missed each figure by id, and its
 * own comment says they are there "to open in the customer view" — but the
 * customer console finds an account by email only, and nothing turned a job
 * id into one. So every listed miss was a dead end. `GET
 * /v1/admin/jobs/:id/owner` answers whose job it is; the console opens it.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { execute } from '@yuha/db';
import { createHarness, resetData, teardown, type Harness } from './helpers/harness.js';

let h: Harness;
beforeAll(async () => { h = await createHarness({ ADMIN_MFA_REQUIRED: 'false' }); });
beforeEach(resetData);
afterAll(async () => { await h?.close(); await teardown(); });

async function jobFor(userId: string): Promise<string> {
  const projectId = randomUUID();
  await execute(`INSERT INTO projects (id, owner_id, title, scene) VALUES (?, ?, 'p', 'daily_log')`, [projectId, userId]);
  const id = randomUUID();
  await execute(
    `INSERT INTO generation_jobs (id, user_id, project_id, idempotency_key, request_hash, state, input, provider_request_key, created_at, updated_at)
     VALUES (?, ?, ?, ?, REPEAT('0', 64), 'QUEUED', '{}', ?, UTC_TIMESTAMP(3), UTC_TIMESTAMP(3))`,
    [id, userId, projectId, `k-${id}`, `r-${id}`],
  );
  return id;
}

describe('the owner of a job', () => {
  it('is answered for staff', async () => {
    const customer = await h.createUser();
    const job = await jobFor(customer.id);
    const support = await h.createUser({ role: 'support' });
    const res = await h.app.inject({ method: 'GET', url: `/v1/admin/jobs/${job}/owner`, headers: support.authHeader });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toEqual({ userId: customer.id });
  });

  it('is 404 for a job that does not exist, and refused to a customer', async () => {
    const admin = await h.createUser({ role: 'admin' });
    const missing = await h.app.inject({ method: 'GET', url: `/v1/admin/jobs/${randomUUID()}/owner`, headers: admin.authHeader });
    expect(missing.statusCode).toBe(404);
    const customer = await h.createUser();
    const job = await jobFor(customer.id);
    const refused = await h.app.inject({ method: 'GET', url: `/v1/admin/jobs/${job}/owner`, headers: customer.authHeader });
    expect(refused.statusCode).toBe(403);
  });
});
