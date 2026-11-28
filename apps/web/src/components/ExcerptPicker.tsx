import { excerptLabel, nudgeExcerpt, NUDGE_SECONDS, type Excerpt } from '../lib/excerpt';
import { useI18n } from '../lib/i18n';

/** The same audition and nudge controls for every video made from a song. */
export function ExcerptPicker({ excerpt, songSeconds, onChange, onListen, disabled = false }: {
  excerpt: Excerpt;
  songSeconds: number;
  onChange: (excerpt: Excerpt) => void;
  onListen?: (start: number, end: number) => void;
  disabled?: boolean;
}) {
  const { t } = useI18n();
  const whole = excerpt.duration >= songSeconds;
  return <div className="photo-video__excerpt" role="group" aria-label={t('video.excerpt.label')}>
    <p className="small" aria-live="polite">
      {t('video.excerpt.range', { range: excerptLabel(excerpt) })}{' · '}
      <span className="muted">{t(`video.excerpt.why.${excerpt.why}`)}</span>
    </p>
    <div className="photo-video__excerpt-actions">
      {onListen && <button type="button" className="btn btn--sm" disabled={disabled}
        onClick={() => onListen(excerpt.start, excerpt.start + excerpt.duration)}>{t('video.excerpt.listen')}</button>}
      {!whole && <>
        <button type="button" className="btn btn--sm btn--ghost" disabled={disabled || excerpt.start <= 0}
          aria-label={t('video.excerpt.earlierAria', { n: NUDGE_SECONDS })}
          onClick={() => onChange(nudgeExcerpt(excerpt, -NUDGE_SECONDS, songSeconds))}>{t('video.excerpt.earlier', { n: NUDGE_SECONDS })}</button>
        <button type="button" className="btn btn--sm btn--ghost" disabled={disabled || excerpt.start + excerpt.duration >= songSeconds - 0.05}
          aria-label={t('video.excerpt.laterAria', { n: NUDGE_SECONDS })}
          onClick={() => onChange(nudgeExcerpt(excerpt, NUDGE_SECONDS, songSeconds))}>{t('video.excerpt.later', { n: NUDGE_SECONDS })}</button>
      </>}
    </div>
  </div>;
}
