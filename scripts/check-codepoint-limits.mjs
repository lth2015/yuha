/**
 * `maxLength` counts UTF-16 code units. Everything else here counts code points.
 *
 * The contract measures in code points (`[...v].length`), the counters beside
 * the fields print code points, and the safety screen refuses on code points.
 * `maxLength` does not: it is a DOM attribute defined over UTF-16 code units,
 * so one astral character — any emoji — spends two of its budget and one of
 * everyone else's.
 *
 * The title field had `maxLength={TITLE_MAX_CODEPOINTS}`, so a title of emoji
 * stopped accepting input at 60 while the counter beside it read "60 / 120"
 * and the server would have taken all 120. The reader is stopped half-way by
 * a number that promised twice as much. The composer's title input had the
 * same shape with the limit hard-coded, which would also have drifted silently
 * the day the constant changed.
 *
 * A field does not need `maxLength` to be safe: the counter shows the limit,
 * the submit button is disabled past it, and the server refuses it with a
 * message naming the field. Those three agree with each other in code points.
 *
 * This refuses `maxLength` set from any limit a contract counts in code
 * points (found below by how it counts, not by its name), or from a literal
 * equal to one of their values **in a file that uses one of those limits** — that is, where a code-point counter or limit is in play.
 *
 * It used to refuse the literal anywhere, and so failed nine admin fields
 * (reasons, evidence, a search box) whose limits are zod `.max(500)` /
 * `.max(120)` on the server: those count UTF-16 code units exactly as
 * maxLength does, so there maxLength is the one thing that agrees with the
 * server, and dropping it would let an admin type text the server refuses.
 * They matched only because 500 and 120 are also the prompt and title
 * limits. The check was not in CI, so the failures sat unseen; it is now.
 */
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

const CONTRACTS = new URL('../packages/contracts/src/', import.meta.url).pathname;
const WEB = process.env.CHECK_LIMITS_WEB_DIR
  ? join(process.env.CHECK_LIMITS_WEB_DIR, '/')
  : new URL('../apps/web/src/', import.meta.url).pathname;

/*
 * Which limits count code points is read off how each contract counts, not
 * off a naming convention: GIFT_MESSAGE_MAX is measured with `[...s].length`
 * through a helper, and a check that knew only *_MAX_CODEPOINTS let the gift
 * form set maxLength from it. A limit counts code points when the contract
 * compares `[...x].length` with it, directly or through a helper
 * `(max) => ... [...x].length <= max` that is called with it.
 */
const limits = new Map();
for (const file of readdirSync(CONTRACTS).filter((f) => f.endsWith('.ts'))) {
  const src = readFileSync(join(CONTRACTS, file), 'utf8');
  const values = new Map([...src.matchAll(/export const (\w+) = (\d+);/g)].map((m) => [m[1], Number(m[2])]));
  const counted = new Set([...values.keys()].filter((k) => k.endsWith('_MAX_CODEPOINTS')));
  for (const m of src.matchAll(/\[\.\.\.\w+\]\.length\s*<=\s*(\w+)/g)) counted.add(m[1]);
  for (const h of src.matchAll(/const (\w+) = \((\w+)[^)]*\)\s*=>[\s\S]{0,400}?\[\.\.\.\w+\]\.length\s*<=\s*(\w+)/g)) {
    if (h[2] !== h[3]) continue;
    for (const c of src.matchAll(new RegExp(`\\b${h[1]}\\((\\w+)\\)`, 'g'))) counted.add(c[1]);
  }
  for (const k of counted) if (values.has(k)) limits.set(k, values.get(k));
}
// A derived list that comes back short passes vacuously (CLAUDE.md), so name
// the ones that must be found.
for (const must of ['TITLE_MAX_CODEPOINTS', 'PROMPT_MAX_CODEPOINTS', 'GIFT_MESSAGE_MAX', 'GIFT_NAME_MAX', 'DEDICATION_NOTE_MAX']) {
  if (!limits.has(must)) {
    console.log(`✗ ${must} was not recognised as a code-point limit; this gate has lost its subject`);
    process.exit(1);
  }
}
const byValue = new Map([...limits].map(([k, v]) => [v, k]));

const files = [];
(function walk(dir) {
  for (const e of readdirSync(dir)) {
    const p = join(dir, e);
    if (statSync(p).isDirectory()) walk(p);
    else if (p.endsWith('.tsx') || p.endsWith('.ts')) files.push(p);
  }
})(WEB);
if (!files.length) {
  console.log(`✗ no .ts/.tsx files under ${WEB}; this gate has lost its subject`);
  process.exit(1);
}

const failures = [];
for (const file of files) {
  const src = readFileSync(file, 'utf8');
  const lines = src.split('\n');
  const countsCodePoints = [...limits.keys()].some((k) => src.includes(k));
  lines.forEach((line, i) => {
    const m = /maxLength=\{([^}]+)\}/.exec(line);
    if (!m) return;
    const expr = m[1].trim();
    const named = [...limits.keys()].find((k) => expr.includes(k));
    const asLiteral = countsCodePoints && /^\d+$/.test(expr) ? byValue.get(Number(expr)) : undefined;
    const culprit = named ?? asLiteral;
    if (!culprit) return;
    failures.push(
      `${file.replace(WEB, 'apps/web/src/')}:${i + 1} sets maxLength from ${
        named ? `\`${named}\`` : `\`${expr}\`, the value of \`${asLiteral}\``
      }. maxLength counts UTF-16 code units and ${culprit} counts code points, so a ` +
        `field of emoji stops at half the number the counter shows. Drop maxLength and ` +
        `cap the value with clampToCodePoints (apps/web/src/lib/codepoints.ts), so the ` +
        `field, the counter and the server agree in code points.`,
    );
  });
}

if (failures.length) {
  console.log(`\n${failures.length} failure(s):\n`);
  for (const f of failures) console.log(`  ${f}\n`);
  process.exit(1);
}
console.log(`✓ no maxLength is set from a code-point limit (${files.length} files, ${limits.size} limits)`);
