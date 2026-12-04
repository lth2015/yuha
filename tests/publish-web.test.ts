/**
 * deploy/publish-web.sh, run against a stand-in `aws` that records its calls.
 *
 * The failure this guards: one `aws s3 sync --delete` removed the previous
 * build's /assets while the new ones uploaded, and index.html had no
 * Cache-Control, so a browser holding the previous index.html (or loading
 * mid-sync) asked for deleted scripts, got 403, and stayed on the
 * no-JavaScript block. What has to stay true is order and flags, so that is
 * what is checked.
 */
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const SCRIPT = resolve(__dirname, '../deploy/publish-web.sh');

function run(opts: { stale?: string[]; withAssets?: boolean } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'publish-web-'));
  const dist = join(dir, 'dist');
  mkdirSync(join(dist, 'zh'), { recursive: true });
  writeFileSync(join(dist, 'index.html'), '<html></html>');
  writeFileSync(join(dist, 'zh', 'index.html'), '<html></html>');
  if (opts.withAssets !== false) {
    mkdirSync(join(dist, 'assets'));
    writeFileSync(join(dist, 'assets', 'index-NEW.js'), '');
  }
  const bin = join(dir, 'bin');
  mkdirSync(bin);
  const log = join(dir, 'calls.log');
  const listing = (opts.stale ?? []).join('\t') || 'None';
  writeFileSync(
    join(bin, 'aws'),
    `#!/usr/bin/env bash\necho "$*" >> ${JSON.stringify(log)}\nif [ "$1" = s3api ]; then printf "%b\\n" ${JSON.stringify(listing)}; fi\n`,
  );
  chmodSync(join(bin, 'aws'), 0o755);
  let status = 0;
  let stderr = '';
  try {
    execFileSync('bash', [SCRIPT, dist, 'web-bucket'], { env: { ...process.env, PATH: `${bin}:${process.env.PATH}` }, stdio: 'pipe' });
  } catch (err) {
    status = (err as { status: number }).status;
    stderr = String((err as { stderr: Buffer }).stderr);
  }
  const calls = (() => { try { return readFileSync(log, 'utf8').trim().split('\n'); } catch { return []; } })();
  return { status, stderr, calls };
}

describe('publishing the web build', () => {
  it('uploads /assets before anything that points at them, and never deletes them on the way', () => {
    const { status, calls } = run();
    expect(status).toBe(0);
    const assets = calls.findIndex((c) => c.startsWith('s3 sync') && c.includes('/assets/ s3://web-bucket/assets/'));
    const rest = calls.findIndex((c) => c.startsWith('s3 sync') && c.includes('s3://web-bucket/ '));
    expect(assets).toBeGreaterThanOrEqual(0);
    expect(rest).toBeGreaterThan(assets);
    expect(calls[assets]).not.toContain('--delete');
    expect(calls[assets]).toContain('immutable');
    expect(calls[rest]).toContain('--delete');
    expect(calls[rest]).toContain("--exclude assets/*");
    expect(calls[rest]).toContain('--cache-control no-cache');
  });

  it('prunes only old assets that this build does not use', () => {
    const { status, calls } = run({ stale: ['assets/index-OLD.js', 'assets/index-NEW.js'] });
    expect(status).toBe(0);
    const removed = calls.filter((c) => c.startsWith('s3 rm'));
    expect(removed).toEqual(['s3 rm s3://web-bucket/assets/index-OLD.js']);
    // The prune comes last: nothing is removed before the new build is up.
    expect(calls.indexOf(removed[0]!)).toBe(calls.length - 1);
  });

  it('removes nothing when no asset is old enough', () => {
    const { status, calls } = run({ stale: [] });
    expect(status).toBe(0);
    expect(calls.some((c) => c.startsWith('s3 rm'))).toBe(false);
  });

  it('refuses a build without /assets rather than publishing a page with no scripts', () => {
    const { status, stderr, calls } = run({ withAssets: false });
    expect(status).not.toBe(0);
    expect(stderr).toContain('assets is missing');
    expect(calls).toEqual([]);
  });
});
