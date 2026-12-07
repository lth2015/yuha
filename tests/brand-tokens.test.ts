/**
 * The published brand tokens say what the site actually draws with.
 *
 * `apps/web/public/brand/yuha-tokens.css` is served at /brand/ for anyone
 * building around the product — share cards, partners, a designer's file —
 * and docs/design/BLUE_HOUR.md names it as one of the things a brand change
 * has to update. Nothing loads it, so nothing noticed when it drifted: it
 * still listed the motion durations of an earlier build (100/160/240/480ms
 * against 120/200/320/560ms in use), an opaque `line` where the site had moved
 * every edge to an alpha, and a different raised shadow. A file whose only
 * job is to be copied was the one place the wrong values could be copied from.
 *
 * Each published token is mapped to the `:root` property it mirrors in
 * styles.css, and the values must agree once `var()` references are resolved
 * and spelling (case, quotes, spaces, leading zeros) is set aside. A token
 * added to the brand file without a counterpart fails, rather than passing
 * because nobody wrote it down here.
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const read = (p: string) => readFileSync(new URL(p, import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
const brand = read('../apps/web/public/brand/yuha-tokens.css');
const styles = read('../apps/web/src/styles.css');

/** Published name (after `--yuha-`) → the styles.css property it mirrors. */
const MIRRORS: Record<string, string> = {
  bg: 'bg',
  sky: 'sky',
  twilight: 'twilight',
  surface: 'surface-solid',
  'surface-soft': 'surface-soft',
  ink: 'ink',
  muted: 'muted',
  line: 'line',
  'control-line': 'control-line',
  petal: 'petal',
  'petal-soft': 'petal-soft',
  link: 'link',
  focus: 'focus',
  success: 'ok',
  warning: 'warning',
  danger: 'danger',
  font: 'font',
  'space-1': 's1',
  'space-2': 's2',
  'space-3': 's3',
  'space-4': 's4',
  'space-6': 's6',
  'space-8': 's8',
  'space-12': 's12',
  'space-16': 's16',
  'radius-control': 'r-control',
  'radius-card': 'r-card',
  'radius-sheet': 'r-sheet',
  'shadow-raised': 'shadow-raised',
  'duration-press': 't-press',
  'duration-ui': 't-ui',
  'duration-panel': 't-panel',
  'duration-enter': 't-enter',
  'ease-out': 'ease-out',
  'ease-ui': 'ease-ui',
};

function declarations(block: string, prefix = ''): Map<string, string> {
  const out = new Map<string, string>();
  for (const m of block.matchAll(new RegExp(`--${prefix}([a-zA-Z0-9-]+)\\s*:\\s*([^;]+);`, 'g'))) {
    if (!out.has(m[1]!)) out.set(m[1]!, m[2]!.trim());
  }
  return out;
}

// The first `:root` block: the one every page gets. Later ones (the Chinese
// page's own font) are overrides, not the brand.
const rootStart = styles.indexOf(':root {');
const rootBlock = styles.slice(rootStart, styles.indexOf('\n}', rootStart));
const site = declarations(rootBlock);
const published = declarations(brand, 'yuha-');

function resolve(value: string, depth = 0): string {
  if (depth > 5) return value;
  return value.replace(/var\(--([a-zA-Z0-9-]+)\)/g, (whole, name: string) => {
    const v = site.get(name);
    return v === undefined ? whole : resolve(v, depth + 1);
  });
}

const spelling = (v: string) =>
  v.toLowerCase().replace(/'/g, '"').replace(/\s+/g, '').replace(/(^|[^\d.])0\./g, '$1.');

describe('the published brand tokens', () => {
  it('found what it compares', () => {
    expect(site.size).toBeGreaterThan(40);
    expect(published.size).toBeGreaterThan(20);
  });

  it('maps every published token to a property of the site', () => {
    const unmapped = [...published.keys()].filter((k) => !(k in MIRRORS));
    const missing = Object.entries(MIRRORS).filter(([, s]) => !site.has(s)).map(([k, s]) => `${k} -> --${s}`);
    expect(unmapped).toEqual([]);
    expect(missing).toEqual([]);
  });

  it('agrees with the value the site draws with', () => {
    const differ = [...published]
      .filter(([k]) => k in MIRRORS)
      .filter(([k, v]) => spelling(resolve(v)) !== spelling(resolve(site.get(MIRRORS[k]!)!)))
      .map(([k, v]) => `--yuha-${k}: ${v}  (site --${MIRRORS[k]}: ${resolve(site.get(MIRRORS[k]!)!)})`);
    expect(differ).toEqual([]);
  });
});
