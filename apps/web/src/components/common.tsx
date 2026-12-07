import type { ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { useI18n } from '../lib/i18n';
import { messageFor, nextLineKey, type UserMessage } from '../lib/messages';
import { ApiError } from '../lib/api';
import { formatTime, usePlayer } from '../lib/player';

/**
 * Error display. Every failure shows a cause AND a next step (UI-12).
 *
 * One next step, not two. This used to render the generic next step and then
 * the server's hint beneath it, so a description over the length limit was told
 * first to rewrite itself in terms of mood and tempo — advice for a different
 * refusal, placed where it is read first. The hint is the reason; it replaces
 * the generic line rather than following it. See `nextLineKey`.
 */
export function ErrorNotice({ error, onRetry }: { error: unknown; onRetry?: () => void }) {
  const { t } = useI18n();
  if (!error) return null;
  const msg: UserMessage = messageFor(error);
  const hintKey =
    error instanceof ApiError
      ? (error.details as { hintKey?: string } | undefined)?.hintKey
      : undefined;
  const mfaMissing = error instanceof ApiError && error.code === 'MFA_REQUIRED';
  const appealable =
    error instanceof ApiError
      ? (error.details as { appealable?: boolean } | undefined)?.appealable
      : false;

  return (
    <div className={`alert alert--${msg.tone}`} role="alert" aria-live="assertive">
      <div className="alert__title">{t(msg.titleKey)}</div>
      <div>{t(nextLineKey(msg.nextKey, hintKey))}</div>
      {/*
        A failure the person cannot fix is one they report, and "it did not
        work" cannot be found in a log. The server's request id can.
      */}
      {error instanceof ApiError && error.requestId && (error.status >= 500 || error.code === 'INTERNAL_ERROR') && (
        <div className="alert__next small">
          {t('common.requestId')} <code style={{ userSelect: 'all' }}>{error.requestId}</code>
        </div>
      )}
      {appealable && (
        <div className="alert__next small">
          {t('common.rightsNotice')}
          <Link to="/help/rights">{t('common.rightsReport')}</Link>
          {t('common.rightsNotice2')}
        </div>
      )}
      {(mfaMissing || onRetry) && (
        <div className="row" style={{ marginTop: 'var(--s2)', gap: 'var(--s2)', flexWrap: 'wrap' }}>
          {/* "Try again" cannot fix a missing second factor; the way out is
              enrolment, so the notice links straight to it. */}
          {mfaMissing && (
            <Link to="/settings/account" className="btn btn--primary">
              {t('err.MFA_REQUIRED.action')}
            </Link>
          )}
          {onRetry && (
            <button type="button" className="btn btn--secondary" onClick={onRetry}>
              {t('common.retry')}
            </button>
          )}
        </div>
      )}
    </div>
  );
}

export function Badge({ children, tone = '' }: { children: ReactNode; tone?: string }) {
  return <span className={`badge ${tone}`}>{children}</span>;
}

export function Panel({
  title,
  children,
  action,
}: {
  title?: string;
  children: ReactNode;
  action?: ReactNode;
}) {
  return (
    <section className="panel">
      {(title || action) && (
        <div className="row row--between" style={{ marginBottom: 'var(--s2)' }}>
          {title && <h2 style={{ margin: 0, fontSize: 'var(--t-title)' }}>{title}</h2>}
          {action}
        </div>
      )}
      {children}
    </section>
  );
}

export function EmptyState({
  title,
  description,
  action,
}: {
  title: string;
  description: string;
  action?: ReactNode;
}) {
  return (
    <div className="empty">
      <h3>{title}</h3>
      <p>{description}</p>
      {action}
    </div>
  );
}

export function Loading({ label }: { label?: string }) {
  const { t } = useI18n();
  return (
    <div className="stack" aria-busy="true" aria-live="polite">
      <span className="visually-hidden">{label ?? t('common.loading')}</span>
      <div className="skeleton" />
      <div className="skeleton" style={{ width: '70%' }} />
    </div>
  );
}

/**
 * Audio player control.
 *
 * Shares one audio element via the player context, so pressing play here stops
 * whatever was playing elsewhere (UI-01/UI-05). The scrubber is a native range
 * input, which gives keyboard seeking for free (UI-14).
 */
export function AudioPlayer({
  id,
  url,
  label,
  compact = false,
}: {
  id: string;
  url: string | null;
  label: string;
  compact?: boolean;
}) {
  const { t } = useI18n();
  const player = usePlayer();
  const isActive = player.activeId === id;
  const isPlaying = isActive && player.status === 'playing';
  const isLoading = isActive && player.status === 'loading';
  const failed = isActive && player.status === 'error';

  if (!url) {
    return (
      <div className="player">
        <span className="muted small">{t('player.noAudio')}</span>
      </div>
    );
  }

  const duration = isActive && player.duration ? player.duration : 30;
  const current = isActive ? player.currentTime : 0;

  const startOrToggle = () => {
    if (isActive) player.toggle();
    else
      player.play({
        trackId: id,
        title: label,
        artistName: null,
        coverSeed: 0,
        styles: [],
        // No mood and no styles: the sleeve shows no 温度 here, which is
        // right — this is a preview clip, not a song anybody wrote.
        mood: null,
        durationSeconds: duration,
        vocalMode: 'instrumental',
        previewUrl: url,
      });
  };

  return (
    <div className="player row" style={{ alignItems: 'center' }}>
      <button
        type="button"
        className={`btn-icon${isPlaying ? '' : ' btn-icon--main'}`}
        onClick={startOrToggle}
        aria-label={isPlaying ? `Pause ${label}` : `Play ${label}`}
      >
        <span className={isLoading ? 'spinner' : isPlaying ? 'icon icon--pause' : 'icon icon--play'} aria-hidden="true" />
      </button>

      {!compact && (
        <>
          <input
            type="range"
            className="player__scrub"
            min={0}
            max={Math.max(duration, 1)}
            step={0.1}
            value={current}
            onChange={(e) => {
              if (!isActive) startOrToggle();
              player.seek(Number(e.target.value));
            }}
            aria-label={`Play position of ${label}`}
            aria-valuetext={`${formatTime(current)} / ${formatTime(duration)}`}
          />
          <span className="player__time" aria-hidden="true">
            {formatTime(current)} / {formatTime(duration)}
          </span>
        </>
      )}

      {failed && (
        <span className="small" style={{ color: 'var(--danger)' }} role="alert">
          Playback failed — please try again in a moment.
        </span>
      )}
    </div>
  );
}

/**
 * A lyric draft refused for the day's draft limit, said as that (Codex audit
 * UX-05). The generic RATE_LIMITED text blamed concurrent generations and
 * invited a retry in a moment, which fails again until the window moves.
 */
export function LyricDraftError({ error }: { error: unknown }) {
  const { t } = useI18n();
  const limit =
    error instanceof ApiError && error.code === 'RATE_LIMITED'
      ? (error.details as { limit?: unknown } | undefined)?.limit
      : undefined;
  if (typeof limit !== 'number') return <ErrorNotice error={error} />;
  return (
    <div className="alert alert--warn" role="alert">
      <div className="alert__title">{t('cowrite.limitTitle')}</div>
      <div>{t('cowrite.limitNext', { n: limit })}</div>
    </div>
  );
}
