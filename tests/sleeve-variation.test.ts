/**
 * Two songs of one style are relatives, not twins.
 *
 * The style tags choose a sleeve's colour family and the seed chose only where
 * the light falls, so six lo-fi songs were six near-identical orange squares
 * (OPEN_ITEMS §7, "Cover art varies between styles and barely within one").
 * The seed now also moves the family's hue and lightness — within limits that
 * keep every family on its own side of its neighbours, because the colour is
 * how a shelf is read at a glance, and an orange lo-fi sleeve that drifts into
 * the rock family's red would say something false.
 */
import { describe, expect, it } from 'vitest';
import { sleeveColors } from '../apps/web/src/lib/sleeve';

const rgb = (hex: string) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255) as [number, number, number];
function hue(hex: string): number {
  const [r, g, b] = rgb(hex);
  const max = Math.max(r, g, b), min = Math.min(r, g, b), d = max - min;
  if (d === 0) return 0;
  const h = max === r ? ((g - b) / d) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
  return (h * 60 + 360) % 360;
}
function lab(hex: string): [number, number, number] {
  const lin = rgb(hex).map((c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
  const [r, g, b] = lin as [number, number, number];
  const f = (t: number) => (t > 216 / 24389 ? Math.cbrt(t) : (841 / 108) * t + 4 / 29);
  const x = f((0.4124 * r + 0.3576 * g + 0.1805 * b) / 0.95047);
  const y = f(0.2126 * r + 0.7152 * g + 0.0722 * b);
  const z = f((0.0193 * r + 0.1192 * g + 0.9505 * b) / 1.08883);
  return [116 * y - 16, 500 * (x - y), 200 * (y - z)];
}
const deltaE = (a: string, b: string) => Math.hypot(...lab(a).map((v, i) => v - lab(b)[i]!));
/** Signed distance from `from` to `to` on the hue circle, in (-180, 180]. */
const towards = (from: number, to: number) => ((to - from + 540) % 360) - 180;

const SEEDS = Array.from({ length: 200 }, (_, i) => 1000 + i * 7919);
const BASE: Record<string, { tag: string; body: string }> = {
  ember: { tag: 'lofi', body: '#E08A6E' },
  crimson: { tag: 'rock', body: '#C9636F' },
  magenta: { tag: 'pop', body: '#CF6F9E' },
  indigo: { tag: 'dnb', body: '#6683D2' },
  violet: { tag: 'synthwave', body: '#8E82DA' },
  teal: { tag: 'ambient', body: '#55A79D' },
};

describe('sleeve colour within a style', () => {
  it('is stable for a song', () => {
    expect(sleeveColors(4242, ['lofi'])).toEqual(sleeveColors(4242, ['lofi']));
  });

  it('tells six lo-fi songs apart', () => {
    const bodies = SEEDS.slice(0, 6).map((s) => sleeveColors(s, ['lofi']).body);
    expect(new Set(bodies).size).toBe(6);
    const pairs: number[] = [];
    for (let i = 0; i < bodies.length; i += 1) for (let j = i + 1; j < bodies.length; j += 1) pairs.push(deltaE(bodies[i]!, bodies[j]!));
    pairs.sort((a, b) => a - b);
    expect(pairs[Math.floor(pairs.length / 2)]).toBeGreaterThanOrEqual(5);
  });

  it('never carries a family across the midpoint to a neighbour', () => {
    const fams = Object.entries(BASE).map(([name, f]) => ({ name, ...f, h: hue(f.body) }));
    for (const f of fams) {
      for (const seed of SEEDS) {
        const h = hue(sleeveColors(seed, [f.tag]).body);
        for (const n of fams) {
          if (n === f) continue;
          const gap = towards(f.h, n.h);
          const moved = towards(f.h, h);
          // Moving towards a neighbour, stay short of halfway to it.
          if (Math.sign(moved) === Math.sign(gap)) expect(Math.abs(moved), `${f.name} seed ${seed} towards ${n.name}`).toBeLessThan(Math.abs(gap) / 2);
        }
      }
    }
  });

  it('keeps where the light falls, and the site card’s own colours', () => {
    expect(sleeveColors(4242, ['lofi'])).toMatchObject({ x: 53, y: 31 });
    expect(sleeveColors(99, ['dusk'])).toMatchObject({ lit: '#DCE3F2', body: '#8E9FD0', edge: '#3A4570' });
  });

  /*
   * A turn towards yellow brightens at the same HSL lightness: ember's edge
   * reached L* 36 from its designed 31. The edge is the ground the white marks
   * stand on, so no variant may be lighter than its family's own edge.
   */
  it('keeps the deep edge as deep as its family’s, so the white marks have ground', () => {
    const EDGE: Record<string, string> = { ember: '#7A3524', crimson: '#561A25', magenta: '#5A1F42', indigo: '#1C2D63', violet: '#2F2A6B', teal: '#14484A' };
    for (const [name, f] of Object.entries(BASE)) {
      const limit = lab(EDGE[name]!)[0] + 1;
      for (const seed of SEEDS) expect(lab(sleeveColors(seed, [f.tag]).edge)[0], `${name} seed ${seed}`).toBeLessThanOrEqual(limit);
    }
  });
});
