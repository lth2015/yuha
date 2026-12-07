/**
 * A class the stylesheet styles is one some code can put on the page.
 *
 * Rules for things nothing renders are not harmless: they are read as
 * evidence. The ranked song list from the removed public feed (`.chart__row`,
 * `.chart__rank--1`…) and the market page head sat in styles.css for months
 * after their markup was gone, under a heading that still said "explore", and
 * the OPEN_ITEMS row about them could only say they "look like" something.
 * One rule in that block, `.chart__title`, was live — the admin bar chart
 * shares the name — which is exactly why such a block cannot be deleted by
 * eye.
 *
 * A class counts as referenced when its name appears anywhere in the web
 * source or index.html, or when it is a `--modifier` whose `base--` prefix
 * does (modifiers are often built from a value), or when it starts with a
 * prefix the source builds from a template (`is-${state}` makes `is-past`).
 * That over-counts on purpose:
 * a false "referenced" keeps a dead rule, a false "unreferenced" would demand
 * deleting a live one.
 *
 * KNOWN lists what is unreferenced today and is a question rather than a
 * deletion (`.art-panel` — OPEN_ITEMS — and a handful of small leftovers).
 * The test fails on a new unreferenced class, and on a KNOWN entry that is
 * no longer unreferenced, so the list only ever shrinks honestly.
 */
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const WEB = new URL('../apps/web/', import.meta.url).pathname;

const KNOWN: string[] = [
  // OPEN_ITEMS: ".art-panel is styled and never rendered" — a question for its author.
  'art-panel__index', 'art-panel__petal', 'art-panel__caption', 'art-panel__line',
  // Small leftovers, each a rule or two; not yet looked at one by one.
  'linklike', 'section-head__more', 'field-count', 'seg--wide', 'state-note', 'chips__divider',
  'song-spread__actions-end', 'song-page__hero', 'song-page__art', 'market-hero__note',
];

function source(): string {
  const out: string[] = [readFileSync(join(WEB, 'index.html'), 'utf8')];
  const walk = (d: string) => {
    for (const n of readdirSync(d)) {
      const p = join(d, n);
      if (statSync(p).isDirectory()) walk(p);
      else if (/\.(tsx?|html)$/.test(n)) out.push(readFileSync(p, 'utf8'));
    }
  };
  walk(join(WEB, 'src'));
  return out.join('\n');
}

function styledClasses(): Set<string> {
  const css = readFileSync(join(WEB, 'src/styles.css'), 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    // Declaration bodies hold no selectors (and do hold `.5s`, `url(x.svg)`).
    .replace(/\{[^{}]*\}/g, '{}');
  return new Set([...css.matchAll(/\.([a-zA-Z_][\w-]*)/g)].map((m) => m[1]!));
}

describe('styles.css classes', () => {
  const src = source();
  const classes = styledClasses();
  const built = [...new Set([...src.matchAll(/([a-zA-Z_][\w-]*-)\$\{/g)].map((m) => m[1]!))];
  const referenced = (c: string) => {
    if (src.includes(c)) return true;
    if (built.some((p) => c.startsWith(p))) return true;
    const i = c.lastIndexOf('--');
    return i > 0 && src.includes(c.slice(0, i + 2));
  };
  const unreferenced = [...classes].filter((c) => !referenced(c));

  it('found the stylesheet and the source at all', () => {
    expect(classes.size).toBeGreaterThan(400);
    expect(src.length).toBeGreaterThan(100_000);
  });

  it('styles nothing new that no code renders', () => {
    expect(unreferenced.filter((c) => !KNOWN.includes(c)).sort()).toEqual([]);
  });

  it('keeps its list of known leftovers true', () => {
    expect(KNOWN.filter((c) => !unreferenced.includes(c)).sort()).toEqual([]);
  });
});
