import { useEffect, useState } from 'react';
import type { LyricMeter as Meter } from '@yuha/contracts';
import { apiFetch } from '../lib/api';
import { useI18n } from '../lib/i18n';

/**
 * Under a creator's own lyrics: what a line has room for, and the lines that
 * may not fit (product owner, 2026-12-09: shown by default, quietly; never
 * blocking, never changing a word). Measured by POST /v1/lyrics/measure in
 * what is sung — Chinese characters, Japanese morae, English syllables.
 *
 * Not a number beside every line: the box wraps on a phone, and a column of
 * counts would sit beside the wrong rows. The summary says what a line can
 * hold; only the lines worth a second look are named, by their number.
 *
 * Asked after a pause in typing, never on every key. A request that fails, or
 * a visitor with no session, shows nothing: a hint that cannot be had is not
 * an error to show.
 */
export function LyricMeter({ lyrics, id }: { lyrics: string; id?: string }) {
  const { t } = useI18n();
  const [meter, setMeter] = useState<Meter | null>(null);

  useEffect(() => {
    if (!lyrics.trim()) {
      setMeter(null);
      return;
    }
    let live = true;
    const timer = setTimeout(() => {
      apiFetch<Meter>('/v1/lyrics/measure', { method: 'POST', body: { lyrics } })
        .then((m) => live && setMeter(m))
        .catch(() => live && setMeter(null));
    }, 600);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [lyrics]);

  if (!meter || meter.lines.length === 0) return null;
  const unit = t(`lyricMeter.unit.${meter.unit}`);
  const flagged = meter.lines.filter((l) => l.count !== null && (l.long || l.uneven));
  return (
    <div className="lyric-meter small" id={id}>
      <p className="lyric-meter__room muted">
        {t('lyricMeter.room', { n: meter.perLineMax, unit })}
        {flagged.length === 0 && ` · ${t('lyricMeter.allFit')}`}
      </p>
      {flagged.length > 0 && (
        <ul className="lyric-meter__lines">
          {flagged.slice(0, 6).map((l) => (
            <li key={l.line}>
              {t(l.long ? 'lyricMeter.long' : 'lyricMeter.uneven', { line: l.line + 1, n: l.count!, unit })}
            </li>
          ))}
          {flagged.length > 6 && <li className="muted">{t('lyricMeter.more', { n: flagged.length - 6 })}</li>}
        </ul>
      )}
    </div>
  );
}
