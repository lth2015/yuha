import type { JobView } from '@yuha/contracts';

/**
 * The writing the recording band draws while a song is being made.
 *
 * It was `job.prompt`, plus the composer's lyrics only while the composer
 * still held that same prompt. A lyrics-only song — or any song after a
 * reload, or one resumed from the open-generations list — therefore reached
 * the band as an empty string, and the band drew its resting state: still
 * ticks, nothing moving, on the screen meant to show a song being recorded.
 *
 * So the band reads what the job itself carries: the description, then the
 * lyrics being sung (the server's copy once the engine has them, the
 * composer's before), and only when neither exists, the title and styles.
 * Lyrics never on an instrumental — they are not in that recording.
 */
export function scoreTextForJob(
  job: Pick<JobView, 'prompt' | 'title' | 'styles' | 'instrumental'> & { lyrics?: string | null },
  composerLyrics = '',
): string {
  const lyrics = job.instrumental ? '' : (job.lyrics ?? '').trim() || composerLyrics.trim();
  const written = [job.prompt.trim(), lyrics].filter(Boolean);
  if (written.length) return written.join('\n');
  return [job.title?.trim() ?? '', ...job.styles].filter(Boolean).join('\n');
}
