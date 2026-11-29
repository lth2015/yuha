/**
 * How an AI scene MV's look is said to the video model (docs/AI_VIDEO_STORYBOARD.md).
 *
 * A shot's stored prompt is what happens in it — the owner reads and may
 * rewrite it, within 300 characters. The look and the constraints are added
 * here, when the shot is submitted, so they reach the model whatever the
 * owner wrote: the look first, because Veo follows what comes first (the
 * watercolour look drifted half photographic when it sat mid-sentence), and
 * the constraints last.
 */
export const SCENE_LOOKS = {
  // Neon is asked for as coloured light, never as signs: the first production
  // comparison (2026-11-29) drew a shop sign of made-up letters behind the cake.
  neon_rain: {
    lead: 'Cinematic live-action night footage in the rain, lit by soft blurred neon colour with no signs or lettering',
    finish: 'Anamorphic lens, shallow depth of field, out-of-focus neon bokeh and wet reflections, soft film grain',
    words: 'cinematic live-action night footage in the rain; neon only as blurred coloured light and reflections, never signs or lettering',
  },
  seaside_sunset: {
    lead: 'Cinematic live-action footage by the sea at golden hour',
    finish: 'Natural warm light, soft haze, gentle lens flare, 35mm film look',
    words: 'cinematic live-action footage by the sea at golden hour, natural warm light',
  },
  soft_watercolor: {
    lead: 'Hand-painted 2D watercolour animation, not photorealistic, visible paper texture and soft bleeding edges',
    finish: 'Pastel watercolour washes, storybook illustration, painted by hand',
    words: 'hand-painted 2D watercolour animation, storybook illustration, not photorealistic',
  },
} as const;
export type SceneLook = keyof typeof SCENE_LOOKS;

const CONSTRAINTS = 'Vertical 9:16 frame, one continuous shot. No text, letters, signs, subtitles, logos or watermarks; no recognisable faces.';

const trimEnd = (s: string) => s.trim().replace(/[.\s]+$/, '');

/** What the video model receives for one shot. An unknown look adds no look, only the constraints. */
export function scenePrompt(look: string, shot: string): string {
  const l = (SCENE_LOOKS as Record<string, { lead: string; finish: string } | undefined>)[look];
  return [l?.lead, shot, l?.finish, CONSTRAINTS].filter((x): x is string => Boolean(x && x.trim())).map(trimEnd).join('. ') + '.';
}
