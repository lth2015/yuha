/**
 * A database password that changes under a running process.
 *
 * Production reads its MySQL credentials from an RDS-managed secret, and RDS
 * rotates that secret on its own schedule. The pool was built once, at start,
 * from the password of the day: connections already open kept working, every
 * NEW connection was refused with ER_ACCESS_DENIED_ERROR, and the site failed
 * at random — first visibly as an admin who could not finish two-step sign-in
 * (2026-12-11, req-kz2: the code was right, then reading the balance needed a
 * fresh connection). Daily deploys had hidden it by restarting the pods.
 *
 * What is pinned: a refused connection asks for the current credentials once,
 * moves the pool onto them and runs the statement again (it never reached the
 * server, so running it again cannot run it twice); concurrent refusals ask
 * once; a source with nothing new leaves the original error standing.
 */
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { closeDb, execute, initDb, query, withTx } from '@yuha/db';
import { TEST_DATABASE_URL } from './helpers/harness.js';

const stale = (() => {
  const u = new URL(TEST_DATABASE_URL);
  u.password = 'rotated-away';
  return u.toString();
})();

afterEach(async () => {
  await closeDb();
});
afterAll(async () => {
  await closeDb();
});

describe('a rotated database password', () => {
  it('without a source, a refused connection is the error it always was', async () => {
    initDb({ connectionString: stale });
    await expect(query('SELECT 1 AS one')).rejects.toMatchObject({ code: 'ER_ACCESS_DENIED_ERROR' });
  });

  it('asks for the current credentials and runs the query on them', async () => {
    let asked = 0;
    initDb({
      connectionString: stale,
      currentConnectionString: async () => {
        asked++;
        return TEST_DATABASE_URL;
      },
    });
    const rows = await query<{ one: number }>('SELECT 1 AS one');
    expect(rows[0]!.one).toBe(1);
    expect(asked).toBe(1);
    // And stays on them: the next query needs no second renewal.
    await query('SELECT 1');
    expect(asked).toBe(1);
  });

  it('renews once for many refusals at the same moment', async () => {
    let asked = 0;
    initDb({
      connectionString: stale,
      currentConnectionString: async () => {
        asked++;
        await new Promise((r) => setTimeout(r, 50));
        return TEST_DATABASE_URL;
      },
    });
    const all = await Promise.all(Array.from({ length: 8 }, () => query<{ one: number }>('SELECT 1 AS one')));
    expect(all.every((r) => r[0]!.one === 1)).toBe(true);
    expect(asked).toBe(1);
  });

  it('covers writes and transactions too', async () => {
    initDb({ connectionString: stale, currentConnectionString: async () => TEST_DATABASE_URL });
    const res = await execute('DO 1');
    expect(res).toBeDefined();
    await closeDb();
    initDb({ connectionString: stale, currentConnectionString: async () => TEST_DATABASE_URL });
    const out = await withTx(async (tx) => {
      const [rows] = await tx.query('SELECT 2 AS two');
      return (rows as Array<{ two: number }>)[0]!.two;
    });
    expect(out).toBe(2);
  });

  it('keeps the original error when the source has nothing new', async () => {
    let asked = 0;
    initDb({
      connectionString: stale,
      currentConnectionString: async () => {
        asked++;
        return stale;
      },
    });
    await expect(query('SELECT 1')).rejects.toMatchObject({ code: 'ER_ACCESS_DENIED_ERROR' });
    // And does not ask again on every query while nothing has changed.
    await expect(query('SELECT 1')).rejects.toMatchObject({ code: 'ER_ACCESS_DENIED_ERROR' });
    expect(asked).toBe(1);
  });

  it('keeps the original error when the source itself fails', async () => {
    initDb({
      connectionString: stale,
      currentConnectionString: async () => {
        throw new Error('AccessDeniedException');
      },
    });
    await expect(query('SELECT 1')).rejects.toMatchObject({ code: 'ER_ACCESS_DENIED_ERROR' });
  });
});
