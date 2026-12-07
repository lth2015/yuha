import { useEffect, useMemo, useRef, useState } from 'react';
import { songWarmth, type Mood, type VocalMode } from '@yuha/contracts';
import { useI18n } from '../lib/i18n';
import { scoreFromSeed } from '../lib/score';
import { Score } from './Score';
import { sleeveColors, sleeveNoteCount } from '../lib/sleeve';

/**
 * The sleeve.
 *
 * Every song's artwork is its score — the same drawing the composer shows you
 * while you write, squared off and set in a tinted field. That continuity is
 * the point: the shape you watched appear as you described the song is the
 * shape that ends up on the card in your library. A song is not decorated with
 * a logo; it is shown as what it is.
 *
 * The colour used to come from the seed alone, with a note here saying a
 * sleeve should never imply genre, tier or quality. Two of those three still
 * hold and are the ones that matter: **nothing here may depend on what
 * someone paid**, so a sleeve never tells you a plan, a price or a verdict on
 * the music. Genre is different, and the shelf argued the other way — four
 * songs side by side in a library, all grey-brown for no reason anyone could
 * name, and the colour was simply noise. So now:
 *
 *   - the **style tags choose the colour family** — the same words the
 *     creator picked, so a lo-fi song is warm and a drum-and-bass one is cold,
 *     and the shelf can be read at a glance;
 *   - the **seed still chooses the variation** inside that family — where the
 *     light falls, and the index — so two lo-fi songs are relatives, not
 *     twins, and every sleeve is stable across refreshes.
 *
 * A song with no style tags keeps the old behaviour and takes its family from
 * the seed, which is the honest answer to "we were not told".
 */
export function CoverArt({
  seed,
  title,
  styles,
  mood,
  vocalMode,
  size,
  className,
  playing = false,
}: {
  seed: number;
  title: string;
  /** The song's style tags; they choose the colour family and the reading. */
  styles?: readonly string[];
  /** Both feed 温度; both are optional, and the reading is absent without them. */
  mood?: Mood | string | null;
  vocalMode?: VocalMode | null;
  /** Upper bound, not a fixed width: the sleeve always fills its container. */
  size?: number;
  className?: string;
  playing?: boolean;
}) {
  const { t } = useI18n();
  const warmth = useMemo(() => songWarmth({ mood, styles, vocalMode }), [mood, styles, vocalMode]);
  const key = (styles ?? []).join('\u0000');
  /*
   * Denser on a big sleeve, sparser on a small one — decided by the width the
   * sleeve is drawn at. It used to read the `size` prop, an upper bound almost
   * no caller passes, so a 150px phone sleeve drew the 320px sleeve's notes.
   * Only the count is state, so a resize that stays on one side of the
   * threshold re-renders nothing.
   */
  const ref = useRef<HTMLSpanElement>(null);
  const [notes, setNotes] = useState(() => sleeveNoteCount(size));
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const measure = () => setNotes(sleeveNoteCount(el.getBoundingClientRect().width));
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  const field = useMemo(() => {
    const { lit, body, edge, x, y } = sleeveColors(seed, styles);
    return `radial-gradient(120% 100% at ${x}% ${y}%, ${lit} 0%, ${body} 60%, ${edge} 100%)`;
    // `key` stands in for `styles`: the array identity changes on every render
    // of a parent that maps over a list, and the colours must not.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [seed, key]);
  const score = useMemo(() => scoreFromSeed(seed, notes), [seed, notes]);

  return (
    <span
      ref={ref}
      // How many notes the canvas below drew: a canvas cannot be counted from
      // outside, and the count is the thing this component decides.
      data-notes={notes}
      className={`cover-art${className ? ` ${className}` : ''}${playing ? ' is-playing' : ''}`}
      style={{ background: field, width: '100%', maxWidth: size, aspectRatio: '1 / 1' }}
      role="img"
      aria-label={t('cover.aria', { title })}
    >
      <Score
        score={score}
        compact
        height="52%"
        className="cover-art__score"
        label=""
      />
      {/*
        The reading used to be `N°{random}` — three digits from the cover
        seed, imitating a catalogue number. It was decoration that did not
        read as decoration: two songs could carry the same one, and the first
        thing anyone asked about it was what it meant. A label that invites
        that question has already failed.

        It is 温度 now: ours, nobody else's scale, but computed from the
        song's own mood and styles — the same styles printed on the card
        beside it, so the number can be checked against its inputs by eye. The
        degree sign is doing work: it says "a reading", which is the one thing
        `N°` said wrongly. Absent when the song has told us nothing to read.

        `YU` after the degree sign names the scale, the way `°C` does. A scale
        with no name is a number with no authority, and "32°" alone invites
        the guess that it is Celsius — which it is not, and which would make
        every song read as room temperature.

        The position is the whole argument. `YU 32°` was the first idea and is
        the wrong one: a letter group in front of digits is the shape of a
        catalogue number, which is exactly what `N°{random}` was and exactly
        why it was removed. Behind the degree sign it occupies a unit's slot
        instead, so it reads as whose scale rather than as which record.

        `V` for voice was the other candidate. It would be false on every
        instrumental: `songWarmth` reads mood and styles too, so a song with
        no vocals still has a temperature and would be labelled with a thing
        it does not have. `YU` is true of all of them.

        Hidden from assistive tech, which already hears "温度" from the label
        before the number; "32°YU" would be read out as letters.
      */}
      {warmth !== null && (
        <span className="cover-art__index">
          <span className="sr-only">{t('cover.warmth')} </span>
          {warmth}°<span className="cover-art__scale" aria-hidden="true">YU</span>
        </span>
      )}
    </span>
  );
}
