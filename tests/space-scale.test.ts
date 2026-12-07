/**
 * A spacing the scale has a name for is written by its name.
 *
 * OPEN_ITEMS, "Type, spacing and radius have no scale": the eight `--s*` steps
 * existed, and 142 paddings, margins and gaps wrote their values out instead —
 * `padding: 8px 12px` beside `padding: var(--s2) var(--s3)` for the same
 * thing. A raw copy of a step is the gap that does not move when the scale
 * does. Off-scale values (6px, 10px, 14px …) are a design question and are
 * not judged here, and neither is arithmetic inside calc()/clamp()/min()/max(),
 * where a literal is an operand rather than a spacing. Only a bare literal
 * equal to a named step fails.
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const css = readFileSync(new URL('../apps/web/src/styles.css', import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');

const scale = new Map<string, string>();
for (const m of css.matchAll(/(--s\d+)\s*:\s*([^;]+);/g)) scale.set(m[2]!.trim(), m[1]!);

const SPACING = /(?:^|[;{\s])((?:padding|margin)(?:-[a-z-]+)?|gap|row-gap|column-gap)\s*:\s*([^;}]+)/g;

describe('spacing', () => {
  it('has the named scale it is judged against', () => {
    expect(scale.size).toBe(8);
  });

  it('never writes out a value the scale names', () => {
    const raw: string[] = [];
    let seen = 0;
    for (const m of css.matchAll(SPACING)) {
      seen += 1;
      if (/calc|clamp|min\(|max\(|env\(/.test(m[2]!)) continue;
      for (const part of m[2]!.trim().split(/\s+/)) {
        if (scale.has(part)) raw.push(`${m[1]}: ${m[2]!.trim()}  (use var(${scale.get(part)}))`);
      }
    }
    expect(seen).toBeGreaterThan(200); // the pattern found the file's spacing at all
    expect(raw).toEqual([]);
  });
});
