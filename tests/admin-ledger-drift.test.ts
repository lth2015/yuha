import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { execute, queryOne } from '@yuha/db';
import { createHarness, resetData, teardown, type Harness } from './helpers/harness.js';

/*
 * The operations board said "Ledger discrepancies: 2" in red and stopped
 * there. The reconciliation knows which batches disagree, on which counter,
 * by how much, and whose they are — but the only page that could show it
 * rendered the count, and the console's way to a customer is a search by
 * email. So an operator holding a red number had to open a SQL client to
 * find out whom to compensate. The overview now carries the rows, with the
 * account's address, and only the counters that actually disagree.
 */
let h: Harness;
beforeAll(async () => { h = await createHarness({ ADMIN_MFA_REQUIRED: 'false' }); });
beforeEach(resetData);
afterAll(async () => { await h?.close(); await teardown(); });

type Drift = { userId: string; email: string | null; batchId: string; counter: string; recorded: number; ledger: number };

async function overview() {
  const admin = await h.createUser({ role: 'admin' });
  const res = await h.app.inject({ method: 'GET', url: '/v1/admin/overview', headers: admin.authHeader });
  expect(res.statusCode, res.body).toBe(200);
  const ops = res.json().operations as { ledgerDiscrepancies: number; ledgerDrift: Drift[] };
  return ops;
}

describe('ledger discrepancies on the operations board', () => {
  it('names nothing when the ledger agrees', async () => {
    await h.createUser({ credits: 5 });
    const ops = await overview();
    expect(ops.ledgerDiscrepancies).toBe(0);
    expect(ops.ledgerDrift).toEqual([]);
  });

  it('names the account, the batch and the counter that disagrees', async () => {
    const user = await h.createUser({ credits: 5 });
    const batch = await queryOne<{ id: string; granted_units: number }>(
      `SELECT id, granted_units FROM entitlement_batches WHERE user_id = ? LIMIT 1`,
      [user.id],
    );
    expect(batch).toBeTruthy();
    await execute(`UPDATE entitlement_batches SET granted_units = granted_units + 3 WHERE id = ?`, [batch!.id]);

    let ops: Awaited<ReturnType<typeof overview>>;
    try {
      ops = await overview();
    } finally {
      // The harness checks the logic rules after every test; put the counter back.
      await execute(`UPDATE entitlement_batches SET granted_units = granted_units - 3 WHERE id = ?`, [batch!.id]);
    }
    expect(ops.ledgerDiscrepancies).toBe(1);
    expect(ops.ledgerDrift).toEqual([
      {
        userId: user.id,
        email: user.email,
        batchId: batch!.id,
        counter: 'granted',
        recorded: batch!.granted_units + 3,
        ledger: batch!.granted_units,
      },
    ]);
  });
});
