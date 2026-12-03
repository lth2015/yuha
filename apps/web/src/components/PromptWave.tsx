import { useMemo } from 'react';
import { scoreFromText } from '../lib/score';

const BARS = 40;

/**
 * The home composer's echo: what is typed, drawn as a row of soft bars that
 * breathe — the same hand as the AI BGM viewfinder's waveform (PaperArt,
 * BgmScene), so the two pages read as one studio. It replaced a full-width
 * canvas staff between two hairlines that the product owner (2026-11-30)
 * found faint and too tall.
 *
 * The heights come from the writing (lib/score), so typing reshapes it; with
 * nothing typed it shows the placeholder's shape, quieter. Decorative on the
 * composer: the words themselves are in the textarea above it.
 *
 * The wait screen uses the same row (product owner, 2026-12-03: the canvas
 * staff there read as "no melody" — make it the home page's bars). There it
 * takes `progress`, the job's real phase as a fraction: bars past it are
 * dimmed, the way the staff ghosted unrecorded notes. Never a timer.
 */
export function PromptWave({
  text,
  ghost = '',
  progress,
  still = false,
  label,
  className,
}: {
  text: string;
  ghost?: string;
  /** 0..1 from the job's phase; bars past it are not yet recorded. */
  progress?: number;
  /** Stops the breathing — a failed recording is not still being made. */
  still?: boolean;
  /** Given, the row is an image with this description; otherwise decorative. */
  label?: string;
  className?: string;
}) {
  const typed = text.trim().length > 0;
  const heights = useMemo(() => {
    const notes = scoreFromText(typed ? text : ghost, BARS).notes;
    return Array.from({ length: BARS }, (_, i) => {
      const note = notes[Math.floor((i / BARS) * notes.length)];
      // A rest is a short bar, not a gap: the row should stay a row.
      const level = !note || note.rest ? 0.15 : 0.2 + note.pitch * 0.8;
      return Math.round(level * 100);
    });
  }, [typed, text, ghost]);
  const classes = ['prompt-wave', typed ? '' : 'is-ghost', still ? 'is-still' : '', className ?? '']
    .filter(Boolean)
    .join(' ');
  return (
    <div className={classes} {...(label ? { role: 'img', 'aria-label': label } : { 'aria-hidden': true })}>
      {heights.map((h, i) => (
        <span
          key={i}
          className={`prompt-wave__bar${progress !== undefined && i / BARS >= progress ? ' is-pending' : ''}`}
          style={{ height: `${h}%`, animationDelay: `${(i % 7) * 120}ms` }}
        />
      ))}
    </div>
  );
}
