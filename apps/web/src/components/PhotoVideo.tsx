import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { apiFetch, apiPostForBlob } from '../lib/api';
import {
  NUDGE_SECONDS, SHARE_SECONDS, excerptLabel, nudgeExcerpt, recommendExcerpt, resizeExcerpt, saveExcerptStart, savedExcerptStart, type Excerpt,
} from '../lib/excerpt';
import { useI18n } from '../lib/i18n';
import { useSession } from '../lib/session';
import { resolveLyricTimings, timedLinesFor } from '../lib/lyrics';
import { drawPhotoFrame, frameJpeg, loadPhoto, planPhotoClip, type ShareLabels, type ShareSong } from '../lib/share-art';
import { ErrorNotice } from './common';
import { posterOf, saveLocalVideo, setLocalPoster, type SaveOutcome } from '../lib/local-videos';
import './PhotoVideo.css';

/**
 * The song as a video, in one place (product decision 2026-11-25: the share
 * menu's video and the photo MV were two features doing one job).
 *
 * Two ways to make it. First the photo MV (docs/PHOTO_MV_SPEC.md): the owner
 * picks 3–10 photos and gets this song over them as a portrait MP4. Then,
 * folded beneath it, straight from the cover (the share video,
 * docs/GIFT_AND_SHARE_SPEC.md). Same length choice, same result: preview,
 * share, save. Both take lyric timing from the song.
 *
 * The photos stay in this tab. They are decoded here, turned upright, scaled
 * down and drawn into whole frames; only the frames go to the server, which
 * puts them on the song's audio and keeps nothing. The page says so where the
 * photos are chosen, because it is the question anyone choosing a photo of
 * their child will have.
 */
const MIN_PHOTOS = 3;
const MAX_PHOTOS = 10;

interface Picked {
  key: string;
  canvas: HTMLCanvasElement;
  thumb: string;
}

/**
 * `timings` is what the video was made with (as JSON: a refetched song is a new
 * object with the same timing), so a later sync can say this file is out of date.
 */
type Result = { state: 'idle' | 'making' } | { state: 'ready'; file: File; url: string; timings: string; kind: 'photo' | 'cover' };

export function PhotoVideo({
  song,
  labels,
  lyrics,
  lyricTimings,
  makeCoverVideo,
  photosEnabled,
  startOpen = false,
  sceneMv,
  onListen,
}: {
  song: ShareSong & { trackId: string; title: string; durationSeconds: number };
  labels: ShareLabels;
  lyrics: string | null;
  lyricTimings: Parameters<typeof resolveLyricTimings>[2];
  /** The cover-and-lyrics video (POST /v1/tracks/:id/share-video), of exactly this excerpt. */
  makeCoverVideo: (excerpt: Excerpt) => Promise<File>;
  /** Play the song from `start` and stop at `end`: the excerpt, heard before it is made. */
  onListen?: (start: number, end: number) => void;
  /** The photo path, behind its own switch (or the staff preview). */
  photosEnabled: boolean;
  /** Arrived from a "make a video" link (`?video=1`): open, and in view. */
  startOpen?: boolean;
  /** The separately gated, asynchronous scene MV; photo processing is unchanged. */
  sceneMv?: (visible: boolean) => ReactNode;
}) {
  const { t } = useI18n();
  const { runtime, me } = useSession();
  const preview = runtime?.features.photoVideoPreview === true;
  const [open, setOpen] = useState(startOpen);
  // The AI scene MV, where it is offered, leads and is open: no photo needed (product owner, 2026-11-29).
  const [sceneOpen, setSceneOpen] = useState(() => !!sceneMv);
  const [sceneVisited, setSceneVisited] = useState(() => !!sceneMv);
  const [localOpen, setLocalOpen] = useState(!sceneMv);
  // The runtime can arrive after the first render: open it then, unless the person already chose.
  const sceneTouched = useRef(false);
  const offered = !!sceneMv;
  useEffect(() => {
    if (offered && !sceneTouched.current) { setSceneOpen(true); setSceneVisited(true); }
  }, [offered]);
  const sectionRef = useRef<HTMLElement>(null);
  const previewRef = useRef<HTMLVideoElement>(null);
  useEffect(() => { if (!open || !localOpen) previewRef.current?.pause(); }, [open, localOpen]);
  useEffect(() => {
    if (startOpen) sectionRef.current?.scrollIntoView({ block: 'start', behavior: 'smooth' });
  }, [startOpen]);
  const [photos, setPhotos] = useState<Picked[]>([]);
  const [skipped, setSkipped] = useState(0);
  const [result, setResult] = useState<Result>({ state: 'idle' });
  /*
   * How long (the product owner: thirty seconds was short). A minute by
   * default; the whole song when it is wanted. Both ways use it.
   */
  const [length, setLength] = useState<number>(Math.min(60, Math.floor(song.durationSeconds)));
  const lengths = [SHARE_SECONDS, 60].filter((n) => n < song.durationSeconds - 1);
  const strict = Boolean(runtime?.features?.lyricStrictTimeline);
  // Only trusted lines are drawn under the shared rule (isTrustedLine); an
  // estimate makes a video without words, and is no chorus to aim an excerpt at.
  const lines = useMemo(
    () => (lyrics ? timedLinesFor(resolveLyricTimings(lyrics, song.durationSeconds, lyricTimings), strict) : []),
    [lyrics, song.durationSeconds, lyricTimings, strict],
  );
  /*
   * The excerpt (video plan 2026-11-28): one choice, auditioned here and used
   * as is by the photo MV and the cover video, so the MP4 carries the seconds
   * that were heard. A start the person confirmed on this device comes back.
   */
  const [excerpt, setExcerpt] = useState<Excerpt>(() =>
    recommendExcerpt(lines, song.durationSeconds, Math.min(60, Math.floor(song.durationSeconds)), savedExcerptStart(song.trackId)));
  // The trusted timeline can arrive after the panel opened (auto sync, a fetch):
  // an excerpt chosen for the person is chosen again from it; a moved one stays.
  useEffect(() => {
    setExcerpt((ex) => (ex.why === 'chorus' || ex.why === 'middle' ? recommendExcerpt(lines, song.durationSeconds, ex.duration) : ex));
  }, [lines, song.durationSeconds]);
  // A finished video is of the excerpt it was made from: once the excerpt
  // moves (a new length, a re-pick from a late timeline), it is not offered.
  useEffect(() => {
    setResult((r) => (r.state === 'ready' ? { state: 'idle' } : r));
  }, [excerpt.start, excerpt.duration]);
  const chooseLength = (n: number) => {
    setLength(n);
    setExcerpt((ex) => resizeExcerpt(ex, n, song.durationSeconds, lines));
  };
  const whole = excerpt.duration >= Math.floor(song.durationSeconds);
  /** Told only that a file left (download / share sheet), never what was in it. */
  const took = (kind: 'photo' | 'cover', how: 'download' | 'share_opened' | 'shared') =>
    void apiFetch(`/v1/tracks/${song.trackId}/video-taken`, { method: 'POST', body: { kind, how } }).catch(() => undefined);
  const estimated = Boolean(lyrics) && resolveLyricTimings(lyrics ?? '', song.durationSeconds, lyricTimings).source === 'estimated';
  const [error, setError] = useState<unknown>(null);
  const [coverOpen, setCoverOpen] = useState(false);
  // Counsel (docs/legal/COUNSEL_RESPONSE_2026-11.md, 2): the right to use the
  // photos and the images of the people in them, confirmed before any is chosen.
  const [rights, setRights] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const resultRef = useRef<HTMLDivElement>(null);

  // The finished video, with Download and Share, brought into view when it arrives.
  useEffect(() => {
    if (result.state === 'ready' && open && localOpen) resultRef.current?.scrollIntoView({ block: 'center', behavior: 'smooth' });
  }, [result.state, open, localOpen]);

  // A finished video's object URL is released when it is replaced or the panel goes.
  useEffect(() => () => {
    if (result.state === 'ready') URL.revokeObjectURL(result.url);
  }, [result]);

  const add = async (files: FileList | null) => {
    if (!files) return;
    setResult({ state: 'idle' });
    let unread = 0;
    const next: Picked[] = [];
    for (const file of Array.from(files).slice(0, MAX_PHOTOS - photos.length)) {
      const canvas = await loadPhoto(file);
      if (!canvas) {
        unread += 1;
        continue;
      }
      next.push({ key: `${file.name}-${file.lastModified}-${Math.random()}`, canvas, thumb: canvas.toDataURL('image/jpeg', 0.6) });
    }
    setSkipped(unread);
    setPhotos((p) => [...p, ...next].slice(0, MAX_PHOTOS));
    if (input.current) input.current.value = '';
  };

  /*
   * Every finished video is kept on this device (lib/local-videos.ts), so it
   * is in "My songs" later; the server keeps none. Said under the result,
   * including when the browser would not keep it.
   */
  const [kept, setKept] = useState<SaveOutcome | 'saving' | null>(null);
  /** The latest video's save; an earlier, slower one must not write its outcome under it. */
  const keeping = useRef(0);
  const keep = async (file: File, kind: 'photo' | 'cover', seconds: number) => {
    const mine = ++keeping.current;
    // Signed out mid-encode: there is no account to file it under, and nothing to say about the browser.
    if (!me?.userId) return setKept(null);
    setKept('saving');
    const id = crypto.randomUUID();
    // The video first: drawing its picture can take seconds on a phone, and
    // someone who leaves in that time must not lose the video for want of it.
    const outcome = await saveLocalVideo({
      id,
      ownerId: me.userId,
      trackId: song.trackId,
      title: song.title,
      kind,
      seconds: Math.round(seconds),
      createdAt: Date.now(),
      bytes: file.size,
      poster: null,
      blob: file,
    });
    if (mine === keeping.current) setKept(outcome);
    if (outcome === 'saved') {
      const poster = await posterOf(file).catch(() => null);
      if (poster) await setLocalPoster(id, poster);
    }
  };

  const make = async () => {
    if (photos.length < MIN_PHOTOS || !rights) return;
    setError(null);
    setKept(null);
    setResult({ state: 'making' });
    try {
      saveExcerptStart(song.trackId, excerpt.start);
      const plan = planPhotoClip(lines, song.durationSeconds, photos.length, excerpt.duration, excerpt);
      const frames = [];
      for (const f of plan.frames) {
        const canvas = await drawPhotoFrame(song, labels, photos[f.photo]!.canvas, f.line);
        // Smaller frames for a long video, so the upload stays a phone's size.
        frames.push({ at: f.at, jpeg: await frameJpeg(canvas, plan.frames.length > 60 ? 0.7 : 0.8) });
      }
      // The end card over the last photo; the server appends its 1.5 s (docs/VIDEO_BRAND_FRAME.md §4).
      const last = photos[plan.frames.at(-1)!.photo]!.canvas;
      const ending = await frameJpeg(await drawPhotoFrame(song, labels, last, null, true), 0.8);
      const blob = await apiPostForBlob(`/v1/tracks/${song.trackId}/photo-video`, {
        start: plan.start,
        duration: plan.duration,
        frames,
        ending,
        rightsConfirmed: true,
      });
      const name = `${song.title.replace(/[\\/:*?"<>|]+/g, ' ').trim() || 'yuha'}.mp4`;
      const file = new File([blob], name, { type: 'video/mp4' });
      setResult({ state: 'ready', file, url: URL.createObjectURL(file), timings: JSON.stringify(lyricTimings ?? null), kind: 'photo' });
      void keep(file, 'photo', plan.duration + 1.5); // the excerpt and the end card
    } catch (err) {
      setError(err);
      setResult({ state: 'idle' });
    }
  };

  const makeFromCover = async () => {
    setError(null);
    setKept(null);
    setResult({ state: 'making' });
    try {
      saveExcerptStart(song.trackId, excerpt.start);
      const file = await makeCoverVideo(excerpt);
      setResult({ state: 'ready', file, url: URL.createObjectURL(file), timings: JSON.stringify(lyricTimings ?? null), kind: 'cover' });
      void keep(file, 'cover', excerpt.duration + 1.5); // the excerpt and the end card
    } catch (err) {
      setError(err);
      setResult({ state: 'idle' });
    }
  };

  const share = async (file: File, kind: 'photo' | 'cover') => {
    if (typeof navigator.canShare === 'function' && navigator.canShare({ files: [file] })) {
      took(kind, 'share_opened');
      try {
        await navigator.share({ files: [file] });
        took(kind, 'shared');
      } catch {
        /* closed the sheet; the video is still here */
      }
    }
  };
  const canShareFiles =
    result.state === 'ready' && typeof navigator.canShare === 'function' && navigator.canShare({ files: [result.file] });

  const closed = (
      <section className="photo-video photo-video--closed" aria-labelledby="photo-video-closed-title">
        <h2 id="photo-video-closed-title">{t('video.title')}</h2>
        <p className="photo-video__lead">{t(sceneMv ? (photosEnabled ? 'video.choose.leadPhotos' : 'video.choose.lead') : (photosEnabled ? 'video.lead' : 'video.leadCover'))}</p>
        <button type="button" className="btn btn--primary btn--sm photo-video__open" onClick={() => setOpen(true)}>
          {t('video.open')}
        </button>
      </section>
  );

  return (
    <>
    {!open && closed}
    {/* Keep in-tab storyboard edits on either fold; display:none also keeps
        closed details descendants out of layout and accessibility geometry. */}
    <div hidden={!open}>
    <section className="photo-video" aria-labelledby="photo-video-title" ref={sectionRef}>
      <div className="photo-video__head">
        <h2 id="photo-video-title">{t('video.title')}</h2>
        <button type="button" className="text-action" onClick={() => setOpen(false)}>
          {t('photo.close')}
        </button>
      </div>

      {sceneMv && <details className="scene-mv-entry" open={sceneOpen} onToggle={(e) => { const now = e.currentTarget.open; if (now !== sceneOpen) sceneTouched.current = true; setSceneOpen(now); if (now) setSceneVisited(true); }}>
        <summary><strong>{t('sceneMv.title')}</strong><span className="small muted">{t('sceneMv.entry.lead')}</span></summary>
        <div hidden={!sceneOpen}>{sceneVisited && sceneMv(open && sceneOpen)}</div>
      </details>}

      <details className="photo-video__local" open={localOpen} onToggle={(e) => setLocalOpen(e.currentTarget.open)}>
        <summary><strong>{t(photosEnabled ? 'video.local.title' : 'video.cover.title')}</strong><span className="small muted">{t(photosEnabled ? 'video.local.lead' : 'video.cover.lead')}</span></summary>
        <div className="photo-video__local-body" hidden={!localOpen}>
      <div className="photo-video__length" role="group" aria-label={t('video.length')}>
        <span className="small muted">{t('video.length')}</span>
        {lengths.map((n) => (
          <button key={n} type="button" className="chip chip--btn" aria-pressed={length === n} onClick={() => chooseLength(n)}>
            {t(n === SHARE_SECONDS ? 'video.secondsShare' : 'video.seconds', { n })}
          </button>
        ))}
        <button
          type="button"
          className="chip chip--btn"
          aria-pressed={length >= Math.floor(song.durationSeconds)}
          onClick={() => chooseLength(Math.floor(song.durationSeconds))}
        >
          {t('video.whole', { time: `${Math.floor(song.durationSeconds / 60)}:${String(Math.floor(song.durationSeconds % 60)).padStart(2, '0')}` })}
        </button>
      </div>
      <div className="photo-video__excerpt" role="group" aria-label={t('video.excerpt.label')}>
        <p className="small" aria-live="polite">
          {t('video.excerpt.range', { range: excerptLabel(excerpt) })}
          {' · '}
          <span className="muted">{t(`video.excerpt.why.${excerpt.why}`)}</span>
        </p>
        <div className="photo-video__excerpt-actions">
          {onListen && (
            <button type="button" className="btn btn--sm" onClick={() => onListen(excerpt.start, excerpt.start + excerpt.duration)}>
              {t('video.excerpt.listen')}
            </button>
          )}
          {!whole && (
            <>
              <button type="button" className="btn btn--sm btn--ghost" disabled={excerpt.start <= 0}
                aria-label={t('video.excerpt.earlierAria', { n: NUDGE_SECONDS })}
                onClick={() => { setResult({ state: 'idle' }); setExcerpt((ex) => nudgeExcerpt(ex, -NUDGE_SECONDS, song.durationSeconds)); }}>
                {t('video.excerpt.earlier', { n: NUDGE_SECONDS })}
              </button>
              <button type="button" className="btn btn--sm btn--ghost" disabled={excerpt.start + excerpt.duration >= song.durationSeconds - 0.05}
                aria-label={t('video.excerpt.laterAria', { n: NUDGE_SECONDS })}
                onClick={() => { setResult({ state: 'idle' }); setExcerpt((ex) => nudgeExcerpt(ex, NUDGE_SECONDS, song.durationSeconds)); }}>
                {t('video.excerpt.later', { n: NUDGE_SECONDS })}
              </button>
            </>
          )}
        </div>
      </div>
      {estimated && (
        <p className="photo-video__notice" role="note">
          {t(strict ? 'video.lyricsUnavailable' : 'video.estimated')}
        </p>
      )}

      {photosEnabled && (
      <div className="photo-video__way">
      <h3>{t('photo.title')}</h3>
      {preview && <p className="photo-video__preview-note">{t('photo.staffPreview')}</p>}
      <p className="photo-video__lead">{t('photo.lead')}</p>
      <p className="photo-video__notice">{t('photo.notice')}</p>
      <div className="checkbox-row photo-video__rights">
        <input id="photo-rights" type="checkbox" checked={rights} onChange={(e) => setRights(e.target.checked)} />
        <label htmlFor="photo-rights">{t('photo.rights')}</label>
      </div>

      {photos.length > 0 && (
        <ol className="photo-video__grid">
          {photos.map((p, i) => (
            <li key={p.key}>
              <img src={p.thumb} alt="" width={96} height={96} />
              <button
                type="button"
                className="photo-video__remove"
                aria-label={t('photo.remove', { n: i + 1 })}
                onClick={() => {
                  setResult({ state: 'idle' });
                  setPhotos((all) => all.filter((x) => x.key !== p.key));
                }}
              >
                ×
              </button>
            </li>
          ))}
        </ol>
      )}
      <p className="photo-video__count" aria-live="polite">
        {t('photo.count', { n: photos.length })}
        {skipped > 0 && ` · ${t('photo.unreadable', { n: skipped })}`}
      </p>

      <div className="photo-video__actions">
        {photos.length < MAX_PHOTOS && (
          <label className={`btn${rights ? '' : ' is-disabled'}`} aria-disabled={!rights}>
            {t('photo.pick')}
            <input
              ref={input}
              type="file"
              accept="image/*"
              multiple
              disabled={!rights}
              className="visually-hidden"
              onChange={(e) => void add(e.target.files)}
            />
          </label>
        )}
        <button
          type="button"
          className="btn btn--primary"
          disabled={photos.length < MIN_PHOTOS || !rights || result.state === 'making'}
          aria-busy={result.state === 'making'}
          onClick={() => void make()}
        >
          {result.state === 'making' ? t('photo.making') : t('photo.make')}
        </button>
      </div>

      {!rights && <p className="small muted">{t('photo.rightsFirst')}</p>}
      </div>
      )}

      {/*
        The photo MV is the way in (product owner, 2026-11-25); the cover video
        is the fallback for someone with no photos to hand, folded beneath it.
        While photos are off it is the only way, and shown as one.
      */}
      {photosEnabled ? (
        <details className="photo-video__alt" onToggle={(e) => setCoverOpen(e.currentTarget.open)}>
          <summary>{t('video.cover.alt')}</summary>
          {/* Only while unfolded: a closed <details> keeps its contents' boxes for layout. */}
          {coverOpen && (
            <>
              <p className="photo-video__lead">{t('video.cover.lead')}</p>
              <div className="photo-video__actions">
                <button
                  type="button"
                  className="btn"
                  disabled={result.state === 'making'}
                  aria-busy={result.state === 'making'}
                  onClick={() => void makeFromCover()}
                >
                  {t('video.cover.make')}
                </button>
              </div>
            </>
          )}
        </details>
      ) : (
        <div className="photo-video__way">
          <h3>{t('video.cover.title')}</h3>
          <p className="photo-video__lead">{t('video.cover.lead')}</p>
          <div className="photo-video__actions">
          <button
            type="button"
            className="btn"
            disabled={result.state === 'making'}
            aria-busy={result.state === 'making'}
            onClick={() => void makeFromCover()}
          >
            {t('video.cover.make')}
          </button>
          </div>
        </div>
      )}
      {result.state === 'making' && <p className="small muted" aria-live="polite">{t('photo.making')}</p>}
      <ErrorNotice error={error} />

      {result.state === 'ready' && (
        <div className="photo-video__result" ref={resultRef}>
          <video ref={previewRef} src={result.url} controls playsInline className="photo-video__preview" />
          <div className="photo-video__actions">
            {/* A web page cannot write to the phone's photo library: a download
                lands in Files (iOS) or Downloads. The share sheet can — its
                「存储视频」 is how a video reaches Photos — so where files can be
                shared, that is the first button, and it says how. */}
            {canShareFiles && (
              <button type="button" className="btn btn--primary" onClick={() => void share(result.file, result.kind)}>
                {t('video.saveOrShare')}
              </button>
            )}
            <a className={`btn${canShareFiles ? '' : ' btn--primary'}`} href={result.url} download={result.file.name}
              onClick={() => took(result.kind, 'download')}>
              {t(canShareFiles ? 'video.downloadFile' : 'photo.download')}
            </a>
          </div>
          {canShareFiles && <p className="small muted">{t('video.saveHint')}</p>}
          {result.timings !== JSON.stringify(lyricTimings ?? null) && (
            <p className="photo-video__notice" role="note">
              {t('video.stale')}
            </p>
          )}
          {kept && (
            <p className="small muted" aria-live="polite">
              {t(
                kept === 'saved'
                  ? 'video.kept.saved'
                  : kept === 'full'
                    ? 'video.kept.full'
                    : kept === 'unavailable'
                      ? 'video.kept.unavailable'
                      : 'video.kept.saving',
              )}
            </p>
          )}
        </div>
      )}
        </div>
      </details>
    </section>
    </div>
    </>
  );
}
