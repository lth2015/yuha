/**
 * Who reads the crash reports (OPEN_ITEMS).
 *
 * `POST /v1/client-errors` has written a `client_error` row for every crash the
 * error boundary caught since it was built, and nothing ever read one: no
 * alarm, no dashboard, no metric. A crash reporter nobody watches is the same
 * as no crash reporter. The operations board now groups the week's reports by
 * what broke and where, most frequent first, so a broken page is a line an
 * operator sees rather than a row nobody queries.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { execute } from '@yuha/db';
import { createHarness, resetData, teardown, type Harness } from './helpers/harness.js';

let h: Harness;

beforeAll(async () => {
  h = await createHarness({ ADMIN_MFA_REQUIRED: 'false' });
});
beforeEach(async () => {
  await resetData();
  await execute(`DELETE FROM analytics_events WHERE name = 'client_error'`, []);
});
afterAll(async () => {
  await h?.close();
  await teardown();
});

async function crash(message: string, route: string, component: string | null = null) {
  const res = await h.app.inject({
    method: 'POST',
    url: '/v1/client-errors',
    payload: { message, route, component, lang: 'ja' } as never,
  });
  expect(res.statusCode, res.body).toBe(202);
}

type Board = {
  total7d: number;
  groups: Array<{ message: string; route: string; component: string | null; count: number; lastAt: string }>;
};

async function board(): Promise<Board> {
  // The harness runs in demo mode, where every event is internal; the board
  // counts production's. Treat this test's as production's.
  await execute(`UPDATE analytics_events SET is_internal = 0`, []);
  const admin = await h.createUser({ role: 'admin' });
  const res = await h.app.inject({ method: 'GET', url: '/v1/admin/overview', headers: admin.authHeader });
  expect(res.statusCode, res.body).toBe(200);
  return res.json().operations.clientErrors as Board;
}

describe('crash reports on the operations board', () => {
  it('reads zero when nothing crashed', async () => {
    expect(await board()).toEqual({ total7d: 0, groups: [] });
  });

  it('groups the week’s reports by message and page, most frequent first', async () => {
    await crash('products.slice is not a function', '/pricing', 'Pricing');
    await crash('products.slice is not a function', '/pricing', 'Pricing');
    await crash('products.slice is not a function', '/pricing', 'Pricing');
    await crash('Cannot read properties of null', '/song/:id', 'SongPage');
    await crash('products.slice is not a function', '/create', null);

    const b = await board();
    expect(b.total7d).toBe(5);
    expect(b.groups.map((g) => [g.message, g.route, g.component, g.count])).toEqual([
      ['products.slice is not a function', '/pricing', 'Pricing', 3],
      // Ties keep the most recent first: it is the likelier to be still broken.
      ['products.slice is not a function', '/create', null, 1],
      ['Cannot read properties of null', '/song/:id', 'SongPage', 1],
    ]);
    expect(Number.isNaN(Date.parse(b.groups[0]!.lastAt))).toBe(false);
  });

  it('leaves out reports older than a week, and staff’s own', async () => {
    await crash('old', '/a');
    await crash('internal', '/b');
    await crash('current', '/c');
    await execute(`UPDATE analytics_events SET occurred_at = DATE_SUB(UTC_TIMESTAMP(3), INTERVAL 8 DAY) WHERE JSON_EXTRACT(props, '$.message') = 'old'`, []);
    const admin = await h.createUser({ role: 'admin' });
    await execute(`UPDATE analytics_events SET is_internal = 0`, []);
    await execute(`UPDATE analytics_events SET is_internal = 1 WHERE JSON_EXTRACT(props, '$.message') = 'internal'`, []);
    const res = await h.app.inject({ method: 'GET', url: '/v1/admin/overview', headers: admin.authHeader });
    const b = res.json().operations.clientErrors as Board;
    expect(b.total7d).toBe(1);
    expect(b.groups.map((g) => g.message)).toEqual(['current']);
  });

  it('shows at most ten kinds, while the total still counts every report', async () => {
    for (let i = 0; i < 12; i++) await crash(`error ${i}`, '/x');
    const b = await board();
    expect(b.total7d).toBe(12);
    expect(b.groups).toHaveLength(10);
  });
});
