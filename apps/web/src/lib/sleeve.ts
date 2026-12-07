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

/** The sleeve's three colours and where its light falls (percent of width/height). */
export function sleeveColors(seed: number, styles?: readonly string[]) {
  const rand = seedOf(seed);
  const [lit, body, edge] = FAMILIES[familyFor(styles, rand)];
  // Where the light falls is the seed's job, so two songs of the same style
  // are relatives rather than twins.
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
