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
 * nothing typed it shows the placeholder's shape, quieter. Decorative: the
 * words themselves are in the textarea above it.
 */
export function PromptWave({ text, ghost }: { text: string; ghost: string }) {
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
  return (
    <div className={`prompt-wave${typed ? '' : ' is-ghost'}`} aria-hidden="true">
      {heights.map((h, i) => (
        <span key={i} className="prompt-wave__bar" style={{ height: `${h}%`, animationDelay: `${(i % 7) * 120}ms` }} />
      ))}
    </div>
  );
}
