/**
 * A radius the scale has a name for is written by its name.
 *
 * OPEN_ITEMS, "Type, spacing and radius have no scale": `14px` was written raw
 * while `--r-control` *is* 14px, and the pill radius (999px) was written out
 * two dozen times with no name at all. A raw copy of a token is the value that
 * does not move when the token does — the scale changes and one control keeps
 * the old corner. Odd radii that are not on the scale (12px, 16px, …) are a
 * design question and are not judged here; only a literal that equals a named
 * step fails.
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const css = readFileSync(new URL('../apps/web/src/styles.css', import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');

const scale = new Map<string, string>();
for (const m of css.matchAll(/(--r-[a-z-]+)\s*:\s*([^;]+);/g)) scale.set(m[2]!.trim(), m[1]!);

describe('border radii', () => {
  it('has a named scale, pill included', () => {
    expect([...scale.values()].sort()).toEqual(['--r-card', '--r-control', '--r-pill', '--r-sheet']);
  });

  it('never writes out a value the scale names', () => {
    const raw: string[] = [];
    for (const m of css.matchAll(/(border(?:-[a-z-]+)?-radius)\s*:\s*([^;]+);/g)) {
      for (const part of m[2]!.split(/[\s/]+/)) {
        if (scale.has(part)) raw.push(`${m[1]}: ${m[2]!.trim()}  (use var(${scale.get(part)}))`);
      }
    }
    expect(raw).toEqual([]);
  });
});
