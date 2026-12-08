/**
 * The operations board says which features are on, and why one is off.
 *
 * Features are switched off at runtime by PUT /v1/admin/settings (the
 * generation runbook in docs/OPERATIONS.md §8 does it with curl), and nothing
 * in the console showed the result. Generation paused for an outage and never
 * resumed looked, from the console, exactly like a quiet day. The overview now
 * lists every switch with its effective state and, when it is off, whether
 * configuration keeps it off or an operator turned it off — with their reason
 * and when.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createHarness, resetData, teardown, type Harness, type TestUser } from './helpers/harness.js';

let h: Harness;
let admin: TestUser;
beforeAll(async () => { h = await createHarness({ ADMIN_MFA_REQUIRED: 'false' }); });
beforeEach(async () => {
  await resetData();
  admin = await h.createUser({ role: 'admin' });
});
afterAll(async () => { await h?.close(); await teardown(); });

type Switch = { name: string; on: boolean; cause: 'config' | 'runtime' | 'both' | null; reason: string | null; changedAt: string | null };

async function switches(): Promise<Switch[]> {
  const res = await h.app.inject({ method: 'GET', url: '/v1/admin/overview', headers: admin.authHeader });
  expect(res.statusCode, res.body).toBe(200);
  return res.json().operations.switches as Switch[];
}

describe('runtime switches on the operations board', () => {
  it('lists every feature with its effective state', async () => {
    const list = await switches();
    const effective = await h.ctx.features();
    expect(list.map((s) => s.name).sort()).toEqual(Object.keys(effective).sort());
    for (const s of list) expect(s.on).toBe(effective[s.name as keyof typeof effective]);
    const generation = list.find((s) => s.name === 'generationEnabled')!;
    expect(generation).toEqual({ name: 'generationEnabled', on: true, cause: null, reason: null, changedAt: null });
  });

  it('says when an operator turned one off, with their reason', async () => {
    const put = await h.app.inject({
      method: 'PUT',
      url: '/v1/admin/settings/feature_overrides',
      headers: admin.authHeader,
      payload: { value: { generationEnabled: false }, reason: 'provider outage, ref INC-1' } as never,
    });
    expect(put.statusCode, put.body).toBe(200);
    const generation = (await switches()).find((s) => s.name === 'generationEnabled')!;
    expect(generation).toMatchObject({ on: false, cause: 'runtime', reason: 'provider outage, ref INC-1' });
    expect(generation.changedAt).toBeTruthy();
  });

  it('says both when configuration keeps one off and an operator also turned it off', async () => {
    // Restoring the override alone would not turn such a feature on, so the
    // card must not present it as an operator's switch to undo.
    const overridable = ['subscriptionsEnabled', 'freeTrialEnabled', 'wavExportEnabled', 'photoVideoEnabled',
      'lyricAutoAlignEnabled', 'sceneMvEnabled', 'guestTrialEnabled', 'commercialDeliveryEnabled'];
    const target = (await switches()).find((s) => s.cause === 'config' && overridable.includes(s.name));
    expect(target, 'the harness keeps at least one overridable feature off by configuration').toBeTruthy();
    const put = await h.app.inject({
      method: 'PUT',
      url: '/v1/admin/settings/feature_overrides',
      headers: admin.authHeader,
      payload: { value: { [target!.name]: false }, reason: 'belt and braces' } as never,
    });
    expect(put.statusCode, put.body).toBe(200);
    const after = (await switches()).find((s) => s.name === target!.name)!;
    expect(after).toMatchObject({ on: false, cause: 'both', reason: 'belt and braces' });
  });

  it('says configuration, not an operator, when the run mode keeps one off', async () => {
    const off = (await switches()).filter((s) => !s.on && s.name !== 'generationEnabled');
    // The test harness runs with some features off by configuration; each says so.
    for (const s of off) expect(s).toMatchObject({ cause: 'config', reason: null });
  });
});
