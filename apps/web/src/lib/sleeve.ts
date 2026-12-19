/**
 * A song's sleeve colours, shared by the sleeve on the page (CoverArt) and the
 * pictures drawn for sharing (lib/share-art.ts), so a shared card is the same
 * song you see in your library.
 */
function seedOf(seed: number): () => number {
  let a = (seed || 7) >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Sleeves: a lit corner, a body in the family colour, and a deep edge.
 *
 * Softened for 蓝调时刻 (2026-11-30; the product owner: the pink, violet and
 * orange "a little lighter"): each body a step lighter and less saturated, the
 * orange a calm clay. The deep edge stays deep, so the white score marks drawn
 * on top still have ground to hold. `dusk` is the sky itself, for the site's
 * own card.
 */
const FAMILIES = {
  ember: ['#FFC6A8', '#E08A6E', '#7A3524'],
  violet: ['#D9CFFF', '#8E82DA', '#2F2A6B'],
  teal: ['#BDEAE2', '#55A79D', '#14484A'],
  magenta: ['#FFC9E2', '#CF6F9E', '#5A1F42'],
  crimson: ['#FFBCBC', '#C9636F', '#561A25'],
  indigo: ['#C4D3FF', '#6683D2', '#1C2D63'],
  dusk: ['#DCE3F2', '#8E9FD0', '#3A4570'],
} as const;

type Family = keyof typeof FAMILIES;
// `dusk` is chosen only by name: in this list it would move every song whose colour is picked by hash.
const FAMILY_NAMES = (Object.keys(FAMILIES) as Family[]).filter((f) => f !== 'dusk');

/**
 * Style tag to colour family.
 *
 * The twelve tags the composer offers are all here, and so are the words the
 * seeded showcase uses, because those songs are the first thing a visitor
 * sees. The mapping is warmth, not genre theory: what a listener would expect
 * the colour of that word to be.
 */
const STYLE_FAMILY: Record<string, Family> = {
  lofi: 'ember',
  acoustic: 'ember',
  jazz: 'ember',
  warm: 'ember',
  vlog: 'ember',
  synthwave: 'violet',
  cinematic: 'violet',
  dreamy: 'violet',
  epic: 'violet',
  night: 'violet',
  ambient: 'teal',
  house: 'teal',
  chill: 'teal',
  calm: 'teal',
  trap: 'magenta',
  hyperpop: 'magenta',
  pop: 'magenta',
  fashion: 'magenta',
  confident: 'magenta',
  rock: 'crimson',
  tense: 'crimson',
  battle: 'crimson',
  dnb: 'indigo',
  arcade: 'indigo',
  playful: 'indigo',
  // Not a composer tag: the site's own card (scripts/make-og-card.mjs).
  dusk: 'dusk',
};

/** FNV-1a, so an unmapped tag still lands on one family and stays there. */
function hashTag(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i += 1) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

function familyFor(styles: readonly string[] | undefined, rand: () => number): Family {
  for (const tag of styles ?? []) {
    const hit = STYLE_FAMILY[tag.trim().toLowerCase()];
    if (hit) return hit;
  }
  /*
   * A tag we have never seen — the API allows any string, and the text model
   * invents them — is hashed rather than dropped. Dropping it would make a
   * song with a style look identical to a song with none, which is exactly the
   * information the colour is supposed to carry.
   */
  const first = styles?.[0]?.trim().toLowerCase();
  if (first) return FAMILY_NAMES[hashTag(first) % FAMILY_NAMES.length]!;
  return FAMILY_NAMES[Math.floor(rand() * FAMILY_NAMES.length)]!;
}

function hexToHsl(hex: string): [number, number, number] {
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255) as [number, number, number];
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const l = (max + min) / 2;
  const d = max - min;
  if (d === 0) return [0, 0, l];
  const s = d / (1 - Math.abs(2 * l - 1));
  const h = max === r ? ((g - b) / d) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
  return [(h * 60 + 360) % 360, s, l];
}

function hslToHex(h: number, s: number, l: number): string {
  const c = (1 - Math.abs(2 * l - 1)) * s;
  const x = c * (1 - Math.abs(((h / 60) % 2) - 1));
  const m = l - c / 2;
  const [r, g, b] =
    h < 60 ? [c, x, 0] : h < 120 ? [x, c, 0] : h < 180 ? [0, c, x] : h < 240 ? [0, x, c] : h < 300 ? [x, 0, c] : [c, 0, x];
  const hex = (v: number) => Math.round(Math.min(1, Math.max(0, v + m)) * 255).toString(16).padStart(2, '0').toUpperCase();
  return `#${hex(r)}${hex(g)}${hex(b)}`;
}

/** Relative luminance (WCAG), which — unlike HSL lightness — moves when the hue turns. */
function luminance(hex: string): number {
  const [r, g, b] = [1, 3, 5].map((i) => {
    const c = parseInt(hex.slice(i, i + 2), 16) / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  }) as [number, number, number];
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/** Signed distance from `from` to `to` on the hue circle, in (-180, 180]. */
const towards = (from: number, to: number) => ((to - from + 540) % 360) - 180;

/*
 * How far each family's hue may move, each way. Up to 15°, and never past
 * halfway to the nearest family on that side less a 4° margin: three pairs sit
 * only ~22° apart (crimson and ember, magenta and crimson, indigo and violet),
 * and the colour is how a shelf is read, so a lo-fi sleeve must never drift
 * into rock's red. Read off the palette rather than written down, so a colour
 * change cannot leave a stale limit behind.
 */
const HUE_RANGE = Object.fromEntries(
  FAMILY_NAMES.map((name) => {
    const h = hexToHsl(FAMILIES[name][1])[0];
    let down = 15;
    let up = 15;
    for (const other of FAMILY_NAMES) {
      if (other === name) continue;
      const gap = towards(h, hexToHsl(FAMILIES[other][1])[0]);
      if (gap > 0) up = Math.min(up, gap / 2 - 4);
      else down = Math.min(down, -gap / 2 - 4);
    }
    return [name, [-down, up]];
  }),
) as Record<Family, [number, number]>;

/**
 * The seed's variation inside a family: a hue turn within `HUE_RANGE`, and the
 * lit corner and body a little lighter or darker (±4%). The deep edge turns
 * with the hue and is then darkened until it is no brighter than the family's
 * own: a turn towards yellow brightens at the same HSL lightness (ember's edge
 * reached L* 36 from a designed 31), and the edge is the ground the white
 * score marks stand on. `dusk`, the site's own card, does not vary.
 *
 * A separate stream from the one that places the light, so adding this moved
 * no sleeve's light: songs changed colour on 2026-12-20, not composition.
 */
function vary(family: Family, colours: readonly [string, string, string], seed: number): [string, string, string] {
  if (family === 'dusk') return [...colours];
  const rand = seedOf((seed ^ 0x5bd1e995) >>> 0);
  const [lo, hi] = HUE_RANGE[family];
  const turn = lo + rand() * (hi - lo);
  const shade = (rand() * 2 - 1) * 0.04;
  return colours.map((hex, i) => {
    const [h, s, l] = hexToHsl(hex);
    const hue = (h + turn + 360) % 360;
    if (i < 2) return hslToHex(hue, s, Math.min(0.95, Math.max(0.05, l + shade)));
    let edge = l;
    let out = hslToHex(hue, s, edge);
    while (luminance(out) > luminance(hex) && edge > 0.02) {
      edge -= 0.005;
      out = hslToHex(hue, s, edge);
    }
    return out;
  }) as [string, string, string];
}

/** The sleeve's three colours and where its light falls (percent of width/height). */
export function sleeveColors(seed: number, styles?: readonly string[]) {
  const rand = seedOf(seed);
  const family = familyFor(styles, rand);
  const [lit, body, edge] = vary(family, FAMILIES[family], seed);
  // Where the light falls is the seed's job too, so two songs of the same
  // style are relatives rather than twins.
  const x = 14 + Math.floor(rand() * 72);
  const y = 8 + Math.floor(rand() * 84);
  return { lit, body, edge, x, y };
}

/**
 * How many notes a sleeve draws at the width it is actually rendered: dense on
 * a big sleeve, sparse on a small one, so the marks keep the same weight at
 * every size the grid uses. Unmeasured (0 or undefined) reads as big, which is
 * what every sleeve drew before the width was measured.
 *
 * The sparse score is the dense one's first 34 notes spread over the same
 * width (`scoreFromSeed`), so a song keeps its opening shape at either size.
 */
export function sleeveNoteCount(renderedWidth: number | undefined): number {
  if (!renderedWidth) return 52;
  return renderedWidth >= 220 ? 52 : 34;
}
