import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { execute } from '@yuha/db';
import { createHarness, resetData, teardown, type Harness } from './helpers/harness.js';

/*
 * The "dead-lettered" figure on the operations board counts
 * `local_queue_messages.dead_lettered`, which only the local queue writes.
 * Production runs SQS, whose dead letters live in the queue's own redrive
 * target, so the count there was 0 by construction — during a backlog, the one
 * number an operator would look at. It must say "not counted here" instead.
 */
let h: Harness;
beforeAll(async () => { h = await createHarness({ ADMIN_MFA_REQUIRED: 'false' }); });
beforeEach(resetData);
afterAll(async () => { await h?.close(); await teardown(); });

async function deadLettered() {
  const admin = await h.createUser({ role: 'admin' });
  const res = await h.app.inject({ method: 'GET', url: '/v1/admin/overview', headers: admin.authHeader });
  expect(res.statusCode, res.body).toBe(200);
  return res.json().operations.deadLetteredMessages as number | null;
}

describe('the dead-lettered figure', () => {
  it('counts the local queue it can see', async () => {
    await execute(
      `INSERT INTO local_queue_messages (id, queue_name, body, dead_lettered, visible_at)
       VALUES ('dlq-1', 'generation', '{}', 1, UTC_TIMESTAMP(3))`,
      [],
    );
    expect(await deadLettered()).toBe(1);
  });

  it('is not a number when the queue is SQS, because nothing here can count it', async () => {
    const was = h.ctx.config.adapters.queue;
    h.ctx.config.adapters.queue = 'sqs';
    try {
      expect(await deadLettered()).toBeNull();
    } finally {
      h.ctx.config.adapters.queue = was;
    }
  });
});
