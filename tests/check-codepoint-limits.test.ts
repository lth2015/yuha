/**
 * `pnpm check:limits` (scripts/check-codepoint-limits.mjs).
 *
 * It refuses `maxLength` where a code-point counter sits beside the field —
 * the counter says 120, emoji stop at 60. It used to refuse any literal that
 * merely equalled a code-point limit, so the admin reason fields (`.max(500)`
 * on the server, which counts UTF-16 exactly like maxLength) failed it for a
 * numeric coincidence. Nine such failures sat on master unseen because the
 * check was not in CI.
 */
import { describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

function run(files?: Record<string, string>): { status: number | null; out: string } {
  const env = { ...process.env };
  if (files) {
    const dir = mkdtempSync(join(tmpdir(), 'limits-'));
    for (const [name, src] of Object.entries(files)) {
      mkdirSync(join(dir, name, '..'), { recursive: true });
      writeFileSync(join(dir, name), src);
    }
    env['CHECK_LIMITS_WEB_DIR'] = dir;
  }
  const r = spawnSync(process.execPath, ['scripts/check-codepoint-limits.mjs'], { env, encoding: 'utf8' });
  return { status: r.status, out: r.stdout + r.stderr };
}

describe('check:limits', () => {
  it('passes on the repository as it is', () => {
    const r = run();
    expect(r.out).toContain('✓');
    expect(r.status).toBe(0);
  });

  it('refuses maxLength set from a code-point constant', () => {
    const r = run({ 'a.tsx': `<input maxLength={TITLE_MAX_CODEPOINTS} />` });
    expect(r.status).toBe(1);
    expect(r.out).toContain('a.tsx:1');
  });

  /*
   * The limits are found by how the contract counts, not by name: the gift
   * invitation's GIFT_MESSAGE_MAX is counted in code points through a helper,
   * and the form set maxLength from it — so an emoji-laden letter stopped
   * while its counter still showed characters left.
   */
  it('knows every limit a contract counts in code points, not only the *_MAX_CODEPOINTS ones', () => {
    for (const name of ['GIFT_MESSAGE_MAX', 'GIFT_NAME_MAX', 'DEDICATION_NOTE_MAX', 'ISSUE_NOTE_MAX']) {
      const r = run({ 'g.tsx': `<textarea maxLength={${name}} />` });
      expect(r.status, name).toBe(1);
    }
  });

  it('leaves a limit the contract counts in UTF-16 alone', () => {
    const r = run({ 'h.tsx': `<textarea maxLength={BGM_NOTE_MAX} />` });
    expect(r.status).toBe(0);
  });

  it('refuses a literal equal to a limit in a file that counts in code points', () => {
    const r = run({
      'pages/b.tsx': `const n = TITLE_MAX_CODEPOINTS;\n<input maxLength={120} />\n<span>{count}/{n}</span>`,
    });
    expect(r.status).toBe(1);
    expect(r.out).toContain('b.tsx:2');
  });

  it('leaves a literal alone where nothing counts in code points — the server’s .max() counts UTF-16 too', () => {
    const r = run({ 'admin/c.tsx': `<textarea maxLength={500} />` });
    expect(r.out).toContain('✓');
    expect(r.status).toBe(0);
  });

  it('fails when it finds no files to look at', () => {
    expect(run({}).status).toBe(1);
  });
});
