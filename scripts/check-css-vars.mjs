#!/usr/bin/env node
/**
 * Every `var(--name)` the web app reads must be defined somewhere.
 *
 * A declaration whose `var()` names an undefined property and has no fallback
 * is invalid at computed-value time, and the browser drops it silently. The
 * home composer's waveform asked for `margin: var(--s5) …` — the scale has
 * --s4 and --s6, no --s5 — so its whole margin was ignored and it sat flush
 * against the card above (product owner, 2026-11-30). Nothing failed: the
 * page rendered, check:ui saw no overflow, and the eye saw "a bit tight".
 *
 * Defined means declared as `--name:` in any stylesheet, or set from script
 * (`style={{ '--name': … }}`, `setProperty('--name', …)`). A `var()` with a
 * fallback (`var(--x, 0)`) is allowed to be undefined: that is what the
 * fallback is for. Comments are stripped first, so prose that mentions a
 * property is not read as a use.
 *
 * A green run says every name read is defined somewhere. It does not say the
 * definition reaches the element (a property set on one subtree and read in
 * another is still undefined there), and it reads only apps/web/src —
 * stylesheets, and `var()` written in TSX/TS style strings.
 */
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = 'apps/web/src';

function walk(dir) {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? walk(path) : [path];
  });
}

const stripComments = (s) => s.replace(/\/\*[\s\S]*?\*\//g, (c) => c.replace(/[^\n]/g, ' ')).replace(/(^|[^:'"`])\/\/[^\n]*/g, (m, p) => p + ' '.repeat(m.length - p.length));

const files = walk(ROOT).filter((f) => /\.(css|tsx?)$/.test(f));
const defined = new Set();
const uses = [];
for (const file of files) {
  const raw = readFileSync(file, 'utf8');
  // Comments are stripped from CSS only: in TSX a `//` inside a URL string
  // would be mangled, and a style object is never inside a comment there.
  const text = file.endsWith('.css') ? stripComments(raw) : raw;
  for (const m of text.matchAll(/(--[\w-]+)\s*:/g)) defined.add(m[1]);
  for (const m of text.matchAll(/['"`](--[\w-]+)['"`]\s*[:\],]/g)) defined.add(m[1]);
  for (const m of text.matchAll(/setProperty\(\s*['"`](--[\w-]+)/g)) defined.add(m[1]);
  for (const m of text.matchAll(/var\(\s*(--[\w-]+)\s*(,)?/g)) {
    if (m[2]) continue;
    uses.push({ name: m[1], where: `${file}:${text.slice(0, m.index).split('\n').length}` });
  }
}

// A check that found nothing to check passes vacuously (CLAUDE.md, "A list of
// needles that can come back empty").
if (defined.size < 50 || uses.length < 200) {
  console.error(`✗ check:css-vars read ${defined.size} definitions and ${uses.length} uses — too few; the scan is not reading the stylesheets.`);
  process.exit(1);
}

const missing = uses.filter((u) => !defined.has(u.name));
if (missing.length) {
  console.error('✗ var() reads a custom property that nothing defines (the declaration is silently dropped):');
  for (const u of missing) console.error(`  ${u.name}  ${u.where}`);
  process.exit(1);
}
console.log(`✓ ${uses.length} var() reads across ${files.length} files, all ${new Set(uses.map((u) => u.name)).size} names defined`);
