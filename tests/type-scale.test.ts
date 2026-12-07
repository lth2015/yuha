/**
 * An inline font size the type scale has a name for is written by its name.
 *
 * OPEN_ITEMS, "Type, spacing and radius have no scale": the stylesheet's font
 * sizes all read `--t-*`, but components set 28 sizes inline as bare numbers —
 * `fontSize: 24` on every admin figure, `fontSize: 20` on the checkout and
 * stablecoin headings — each equal to a step and none moving with it. Only a
 * number equal to a step fails; off-scale inline sizes (18, 26, 15 …) are the
 * design call the row describes.
 */
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const ROOT = new URL('../apps/web/src/', import.meta.url).pathname;
const css = readFileSync(join(ROOT, 'styles.css'), 'utf8');

const steps = new Map<number, string>();
for (const m of css.matchAll(/(--t-(?:caption|body|lead|title|heading))\s*:\s*(\d+)px\s*;/g)) steps.set(Number(m[2]), m[1]!);

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    return statSync(p).isDirectory() ? files(p) : /\.tsx$/.test(n) ? [p] : [];
  });
}

describe('inline font sizes', () => {
  it('has the type scale it is judged against', () => {
    expect([...steps.keys()].sort((a, b) => a - b)).toEqual([12, 14, 16, 20, 24]);
  });

  it('never writes out a size the scale names', () => {
    const raw: string[] = [];
    for (const f of files(ROOT)) {
      readFileSync(f, 'utf8').split('\n').forEach((line, i) => {
        for (const m of line.matchAll(/fontSize:\s*(\d+)\b/g)) {
          const step = steps.get(Number(m[1]));
          if (step) raw.push(`${f.slice(ROOT.length)}:${i + 1} fontSize: ${m[1]} (use 'var(${step})')`);
        }
      });
    }
    expect(raw).toEqual([]);
  });
});
