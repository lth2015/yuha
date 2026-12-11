/**
 * Where a running process finds the database password after RDS rotated it.
 *
 * The pool asks this when the server refuses a connection
 * (tests/db-credential-rotation.test.ts). The credentials file is what the pod
 * mounted at start, and it changes only if the cluster's secrets driver
 * re-syncs it, so the secret itself is asked when its id is configured. An
 * explicit DATABASE_URL is the operator's choice and is never second-guessed.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { currentDatabaseUrl, databaseUrlSource } from '../apps/api/src/config.js';

const dir = mkdtempSync(join(tmpdir(), 'db-cred-'));
const file = join(dir, 'mysql-credentials.json');
const write = (v: object) => writeFileSync(file, JSON.stringify(v));

const baseEnv = (extra: Record<string, string> = {}): NodeJS.ProcessEnv => ({
  DATABASE_SECRET_FILE: file,
  DATABASE_HOST: 'example.test',
  DATABASE_NAME: 'music',
  ...extra,
});

afterEach(() => write({}));

describe('the current database URL', () => {
  it('reads the mounted file again, so a re-synced file is picked up', async () => {
    write({ username: 'music_app', password: 'first' });
    expect(await currentDatabaseUrl(baseEnv())).toBe('mysql://music_app:first@example.test:3306/music');
    write({ username: 'music_app', password: 'second' });
    expect(await currentDatabaseUrl(baseEnv())).toBe('mysql://music_app:second@example.test:3306/music');
  });

  it('asks the secret itself when its id is configured, keeping host and database', async () => {
    write({ username: 'music_app', password: 'stale' });
    const asked: string[] = [];
    const url = await currentDatabaseUrl(baseEnv({ DATABASE_SECRET_ID: 'rds!db-example' }), async (id) => {
      asked.push(id);
      return JSON.stringify({ username: 'music_app', password: 'fresh/+=' });
    });
    expect(asked).toEqual(['rds!db-example']);
    expect(url).toBe('mysql://music_app:fresh%2F%2B%3D@example.test:3306/music');
  });

  it('falls back to the file when the secret cannot be read', async () => {
    write({ username: 'music_app', password: 'from-file' });
    const url = await currentDatabaseUrl(baseEnv({ DATABASE_SECRET_ID: 'rds!db-example' }), async () => {
      throw new Error('AccessDeniedException');
    });
    expect(url).toBe('mysql://music_app:from-file@example.test:3306/music');
  });

  it('never replaces a DATABASE_URL the operator set explicitly', async () => {
    write({ username: 'music_app', password: 'from-file' });
    const url = await currentDatabaseUrl(baseEnv({ DATABASE_URL: 'mysql://a:b@h/d', DATABASE_SECRET_ID: 'x' }), async () =>
      JSON.stringify({ username: 'u', password: 'p' }),
    );
    expect(url).toBeUndefined();
  });

  it('is wired only when the URL in use came from the credentials file', () => {
    write({ username: 'music_app', password: 'p' });
    const saved = { ...process.env };
    try {
      Object.assign(process.env, baseEnv());
      delete process.env.DATABASE_URL;
      expect(databaseUrlSource('mysql://music_app:p@example.test:3306/music')).toBeTypeOf('function');
      expect(databaseUrlSource('mysql://someone:else@elsewhere/db')).toBeUndefined();
      process.env.DATABASE_URL = 'mysql://music_app:p@example.test:3306/music';
      expect(databaseUrlSource('mysql://music_app:p@example.test:3306/music')).toBeUndefined();
    } finally {
      for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
      Object.assign(process.env, saved);
    }
  });
});
