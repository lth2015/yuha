/**
 * What an AI scene MV's shots show (docs/AI_VIDEO_STORYBOARD.md).
 *
 * A text model plans one visual idea from the song — its title and the lines
 * sung in the chosen excerpt — and each shot is written from that plan: the
 * shared subject and setting, what moves, the camera, the light and the mood.
 * That text is what the owner reads and may rewrite (300 characters); the look
 * and the constraints are added round it when the shot is submitted
 * (`scenePrompt`, packages/providers/src/video/scene-look.ts).
 *
 * Without a text model, or when its answer is unusable or would not pass the
 * owner's own screen, a hand-written plan per look takes its place: still one
 * subject across both shots, still a camera move.
 */
import { trustedTimeline, type LyricTimings } from '@yuha/contracts';
import type { TrackRow } from '@yuha/db';
import { SCENE_LOOKS, checkPrompt, type StoryboardPlan, type TextProvider } from '@yuha/providers';

export const SCENE_MV_LOOKS = ['neon_rain', 'seaside_sunset', 'soft_watercolor'] as const;
export type SceneMvLook = (typeof SCENE_MV_LOOKS)[number];

/** What the page lets the owner write in one shot, and so what a drafted shot may be. */
const SHOT_MAX = 300;

/** The plans used without a text model: one subject per look, the second shot a different place, scale and light. */
const TEMPLATE: Record<SceneMvLook, StoryboardPlan> = {
  neon_rain: {
    subject: 'a lone figure under a clear umbrella, seen from behind',
    setting: 'a narrow rain-soaked street at night washed in blurred neon light',
    palette: 'magenta, cyan and deep blue glow',
    mood: 'lonely, tender',
    shots: [
      { scene: 'close on their feet and the umbrella edge in a narrow street', action: 'The figure walks slowly away through puddles, neon reflections rippling', camera: 'slow tracking shot behind at umbrella height' },
      { scene: 'a wide crossing under an elevated railway, later in the night', action: 'The figure stops at the crossing as a lit train glides past overhead', camera: 'slow crane up revealing the whole street' },
    ],
  },
  seaside_sunset: {
    subject: 'a person walking barefoot along the waterline, seen from behind, small in frame',
    setting: 'a wide quiet beach at golden hour',
    palette: 'amber, peach and soft gold light',
    mood: 'warm, nostalgic',
    shots: [
      { scene: 'close on footprints in wet sand in late afternoon', action: 'Thin waves slide over their footprints as they walk', camera: 'slow tracking shot alongside at a distance' },
      { scene: 'the whole wide shore at sunset, the person small against the sea', action: 'They stop and look out to sea as the sun touches the horizon', camera: 'slow dolly back to the whole shore' },
    ],
  },
  soft_watercolor: {
    subject: 'a small orange cat',
    setting: 'a sunny little town street in spring under cherry trees',
    palette: 'soft pink, cream and pale green, morning light',
    mood: 'gentle, quietly happy',
    shots: [
      { scene: 'a wide cobbled street under cherry trees in the morning', action: 'The cat trots along the cobbled street as petals drift down around it', camera: 'low tracking shot alongside the cat' },
      { scene: 'close on a sunny windowsill in the afternoon', action: 'The cat curls up on the windowsill as petals settle beside it', camera: 'slow push in toward the cat' },
    ],
  },
};

const sentence = (s: string) => s.trim().replace(/[.\s]+$/, '');
const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
/**
 * The model writes every field like a sentence ("A quiet room"); after the
 * subject's comma it reads "a quiet room". An all-caps word ("NYC") is left
 * alone. A setting that opens with a place name would be lowered too — rare,
 * since the planner writes settings as "a …", and harmless to the video model.
 */
const lowerLead = (s: string) => (/^[A-Z](?![A-Z])/.test(s) ? s.charAt(0).toLowerCase() + s.slice(1) : s);
const len = (s: string) => [...s].length;

/**
 * One shot as the owner will read it: the subject and setting (or, when the
 * owner described what to see, their words), what moves, the camera, light
 * and mood — within 300 characters. When it runs long, light and mood go
 * first, then words from the end of what moves; the camera is never cut,
 * because a camera move cut mid-phrase ("Slow push toward the table from.")
 * is worse than one without detail.
 */
export function shotText(plan: StoryboardPlan, idx: number, description: string | null = null): string {
  const shot = plan.shots[idx] ?? plan.shots[plan.shots.length - 1]!;
  // The shot's own scene where the plan gives one: two takes of one setting read as the
  // same picture twice (product owner, 2026-12-01, on the first watercolour MV).
  const scene = description ? sentence(description) : `${cap(sentence(plan.subject))}, ${lowerLead(sentence(shot.scene ?? plan.setting))}`;
  const camera = `Camera: ${sentence(shot.camera)}`;
  let action = cap(sentence(shot.action));
  const build = (tail: string[]) => [scene, action, camera, ...tail].filter(Boolean).join('. ') + '.';
  for (const tail of [[`${cap(sentence(plan.palette))}; ${sentence(plan.mood)}`], [cap(sentence(plan.palette))], []]) {
    if (len(build(tail)) <= SHOT_MAX) return build(tail);
  }
  // Still long: shorten what moves, a word at a time, down to nothing.
  while (action && len(build([])) > SHOT_MAX) action = action.replace(/[\s,;]*\S+$/, '');
  if (len(build([])) <= SHOT_MAX) return build([]);
  // Only the scene itself is too long (an owner's description at the limit): it gives way, never the camera.
  const room = SHOT_MAX - len(`. ${camera}.`);
  return `${[...scene].slice(0, room).join('').replace(/\s+\S*$/, '')}. ${camera}.`;
}

/** The lines sung inside the excerpt, when the timeline can be trusted; none otherwise. */
export function excerptLines(timings: LyricTimings | null | undefined, start: number, end: number): string[] {
  const lines = trustedTimeline(timings)?.lines ?? [];
  return lines.filter((l) => l.end > start && l.start < end).map((l) => l.text).slice(0, 12);
}

export interface Storyboard {
  shots: string[];
  /** Where the plan came from, for the log and the comparison (never shown). */
  source: 'model' | 'template';
  reason?: string;
}

/**
 * The shots of a new draft. The owner's description, already screened, leads
 * the planner; without a planner it stands in for the template's subject.
 */
export async function writeStoryboard(
  text: TextProvider | null | undefined,
  track: Pick<TrackRow, 'title' | 'styles' | 'lyrics' | 'lyric_timings' | 'vocal_mode' | 'mood' | 'scene'>,
  p: { look: SceneMvLook; description: string | null; start: number; seconds: number; shots: number; shotSeconds: number },
): Promise<Storyboard> {
  const template = (reason: string): Storyboard => ({
    shots: Array.from({ length: p.shots }, (_, i) => shotText(TEMPLATE[p.look], i, p.description)),
    source: 'template',
    reason,
  });
  if (!text?.writeStoryboard) return template('no_model');
  const sung = track.vocal_mode !== 'instrumental';
  let res;
  try {
    res = await text.writeStoryboard({
      title: track.title,
      theme: [track.scene, track.mood].filter(Boolean).join(', ') || null,
      styles: track.styles ?? [],
      excerpt: sung ? excerptLines(track.lyric_timings as LyricTimings | null, p.start, p.start + p.seconds) : [],
      lyrics: sung && track.lyrics ? [...track.lyrics].slice(0, 1200).join('') : null,
      look: SCENE_LOOKS[p.look].words,
      description: p.description,
      shots: p.shots,
      shotSeconds: p.shotSeconds,
    });
  } catch (err) {
    return template(`model_error:${(err as Error).message.slice(0, 60)}`);
  }
  if (res.status !== 'ok') return template(`model_${res.status}:${res.reason}`);
  const shots = Array.from({ length: p.shots }, (_, i) => shotText(res.plan, i));
  // The planner's words are what the owner will be asked to confirm: they pass the owner's screen.
  if (shots.some((s) => !checkPrompt(s).allowed)) return template('model_blocked');
  return { shots, source: 'model' };
}
