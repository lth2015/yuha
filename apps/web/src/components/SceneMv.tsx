import { useEffect, useMemo, useRef, useState } from 'react';
import type { LyricTimings } from '@yuha/contracts';
import { ApiError, apiFetch } from '../lib/api';
import { useI18n } from '../lib/i18n';
import { ErrorNotice } from './common';
import { ExcerptPicker } from './ExcerptPicker';
import { recommendExcerpt, resizeExcerpt, savedExcerptStart, saveExcerptStart, type Excerpt } from '../lib/excerpt';
import { timedLinesFor } from '../lib/lyrics';
import './SceneMv.css';

interface SceneMvView {
  id: string;
  trackId: string;
  status: 'draft' | 'queued' | 'generating' | 'composing' | 'ready' | 'failed' | 'cancelled';
  style: string;
  clipStart: number;
  clipEnd: number;
  shots: { idx: number; status: string; prompt?: string; failure?: string }[];
  drawn: number;
  total: number;
  othersInProgress: number;
  /** 8 or 15 (docs/AI_VIDEO_LITE_PLAN.md). */
  seconds?: number;
  /** Song credits this costs when it is ready; 0 for a staff test. */
  priceUnits?: number;
  credit?: 'none' | 'held' | 'spent' | 'returned' | 'compensated';
  failure: string | null;
  expiresAt: string | null;
  createdAt: string;
}

const STYLES = ['neon_rain', 'seaside_sunset', 'soft_watercolor'] as const;
/** The two lengths the server sells: one eight-second shot, or two (docs/AI_VIDEO_LITE_PLAN.md). */
const LENGTHS = [15, 8] as const;
/**
 * The lengths a song of `duration` can have. A song of 8 to 15 seconds cannot
 * hold fifteen, but the server makes "15" two scenes over the whole of it
 * (services/scene-mv.ts, sceneMvSpan), so it is offered as the whole song.
 */
const lengthsFor = (duration: number) => LENGTHS.filter((n) => n <= duration + 0.5 || (n === 15 && duration >= 8));
/** Whether "15" means the whole song for this duration. */
const wholeSong = (n: number, duration: number) => n === 15 && duration + 0.5 < 15;
const ongoing = (mv: SceneMvView) => ['queued', 'generating', 'composing'].includes(mv.status);
const ended = (mv: SceneMvView) => ['ready', 'failed', 'cancelled'].includes(mv.status);
const clock = (seconds: number) => `${Math.floor(seconds / 60)}:${(seconds % 60).toFixed(1).padStart(4, '0').replace(/\.0$/, '')}`;

function isRefusal(error: unknown): boolean {
  return error instanceof ApiError && Math.floor(error.status / 100) === 4;
}

export function SceneMv({ trackId, title, duration, timings, visible = true, onListen, onVideoPlay, onCreditChange, excerpt, onExcerptChange }: {
  trackId: string; title: string; duration: number; timings: LyricTimings | null;
  visible?: boolean;
  onListen?: (start: number, end: number) => void;
  onVideoPlay?: () => void;
  onCreditChange?: () => void;
  excerpt?: Excerpt;
  onExcerptChange?: (excerpt: Excerpt) => void;
}) {
  const { t, lang } = useI18n();
  const [mv, setMv] = useState<SceneMvView | null>(null);
  useEffect(() => {
    if (mv?.credit && mv.credit !== 'none') onCreditChange?.();
  }, [mv?.id, mv?.credit, onCreditChange]);
  const [shots, setShots] = useState<string[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [reload, setReload] = useState(0);
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  const [checkingStart, setCheckingStart] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const lengths = lengthsFor(duration);
  const [length, setLength] = useState<number>(lengths[0] ?? 8);
  const lines = useMemo(() => timings ? timedLinesFor(timings, true) : [], [timings]);
  const [localExcerpt, setLocalExcerpt] = useState(() => recommendExcerpt(lines, duration, lengths[0] ?? 8, savedExcerptStart(trackId)));
  const selection = excerpt ?? localExcerpt;
  const start = selection.start;
  /** The seconds the video will cover: the whole song when "15" is more than it holds. */
  const span = wholeSong(length, duration) ? duration : length;
  const selectExcerpt = (next: Excerpt) => onExcerptChange ? onExcerptChange(next) : setLocalExcerpt(next);
  useEffect(() => {
    if (!excerpt) setLocalExcerpt(ex => resizeExcerpt(ex, ex.duration, duration, lines));
  }, [lines, duration]);
  useEffect(() => {
    if (excerpt && lengths.includes(excerpt.duration as 8 | 15)) setLength(excerpt.duration);
  }, [excerpt?.duration]);
  const [style, setStyle] = useState<(typeof STYLES)[number]>('neon_rain');
  const [description, setDescription] = useState('');
  /** The 1.5 s YUHA closing card (docs/VIDEO_BRAND_FRAME.md): on by default; the paid video lets its owner turn it off. */
  const [endCard, setEndCard] = useState(true);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [activeTrackId, setActiveTrackId] = useState<string | null>(null);
  const listing = useRef<AbortController | null>(null);
  const receive = (item: SceneMvView | null) => {
    setMv(item);
    setShots(item?.status === 'draft' ? item.shots.map((shot) => shot.prompt ?? '') : []);
  };
  useEffect(() => {
    const controller = new AbortController();
    listing.current = controller;
    setError(null);
    void apiFetch<{ items: SceneMvView[] }>(`/v1/tracks/${trackId}/scene-mvs`, { signal: controller.signal })
      .then(({ items }) => {
        if (controller.signal.aborted) return;
        receive(items.find(ongoing) ?? items[0] ?? null);
        setLoaded(true);
      })
      .catch((err: unknown) => { if (!controller.signal.aborted) setError(err); });
    return () => controller.abort();
  }, [trackId, reload]);

  useEffect(() => {
    if (!mv || (!ongoing(mv) && !checkingStart && !cancelling) || busy || !visible) return;
    const id = mv.id;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let reading = false;
    const poll = async () => {
      if (document.hidden || reading || controller.signal.aborted) return;
      reading = true;
      try {
        const fresh = await apiFetch<SceneMvView>(`/v1/scene-mvs/${id}`, { signal: controller.signal });
        if (!controller.signal.aborted) {
          if (fresh.status === 'draft') setMv(fresh); else receive(fresh);
          if (fresh.status !== 'draft') setCheckingStart(false);
          setError(null);
          if (ended(fresh)) setCancelling(false);
        }
      } catch (err) { if (!controller.signal.aborted) setError(err); }
      finally {
        reading = false;
        if (!controller.signal.aborted && !document.hidden) timer = setTimeout(() => void poll(), 12_000);
      }
    };
    const visibility = () => {
      clearTimeout(timer);
      if (!document.hidden) void poll();
    };
    timer = setTimeout(() => void poll(), 12_000);
    document.addEventListener('visibilitychange', visibility);
    return () => { controller.abort(); clearTimeout(timer); document.removeEventListener('visibilitychange', visibility); };
  }, [mv?.id, mv?.status, busy, visible, checkingStart, cancelling]);

  const refresh = async () => {
    if (!mv || busy) return;
    listing.current?.abort();
    setBusy(true);
    try {
      const fresh = await apiFetch<SceneMvView>(`/v1/scene-mvs/${mv.id}`);
      if (fresh.status === 'draft') setMv(fresh); else receive(fresh);
      if (fresh.status !== 'draft') setCheckingStart(false);
      setError(null);
      if (ended(fresh)) setCancelling(false);
    } catch (err) { setError(err); }
    finally { setBusy(false); }
  };

  const cancel = async () => {
    if (!mv || busy || cancelling) return;
    listing.current?.abort();
    const startWasUncertain = checkingStart;
    setBusy(true); setError(null); setCancelling(true); setCheckingStart(false);
    try {
      const fresh = await apiFetch<SceneMvView>(`/v1/scene-mvs/${mv.id}/cancel`, { method: 'POST' });
      receive(fresh); setCancelling(!ended(fresh));
    } catch (err) {
      setError(err);
      // A conflict can mean it finished before cancellation. Read the actual
      // task; a failed read must not unlock an older draft after a lost start.
      if (isRefusal(err)) {
        try {
          const fresh = await apiFetch<SceneMvView>(`/v1/scene-mvs/${mv.id}`);
          if (fresh.status === 'draft') setMv(fresh); else receive(fresh);
          setCancelling(false);
          setCheckingStart(startWasUncertain && fresh.status === 'draft');
          if (ended(fresh)) setError(null);
        } catch { /* retain the pending state until a read confirms the task */ }
      }
    }
    finally { setBusy(false); }
  };

  const confirm = async () => {
    if (!mv || busy || checkingStart || cancelling || (mv.priceUnits !== 0 && mv.priceUnits !== 1)) return;
    listing.current?.abort();
    setBusy(true); setError(null); setActiveId(null);
    try {
      await apiFetch(`/v1/scene-mvs/${mv.id}`, { method: 'PATCH', body: { shots } });
      setCheckingStart(true);
      receive(await apiFetch<SceneMvView>(`/v1/scene-mvs/${mv.id}/start`, { method: 'POST' }));
      setCheckingStart(false);
    } catch (err) {
      if (isRefusal(err)) setCheckingStart(false);
      const details = err instanceof ApiError ? err.details as { reason?: string; activeId?: string } | undefined : undefined;
      if (details?.reason === 'busy' && details.activeId) setActiveId(details.activeId);
      else {
        setError(err);
        // A lost write response does not prove it failed. Re-read the task,
        // retaining the edited text if it is still a draft.
        try {
          const fresh = await apiFetch<SceneMvView>(`/v1/scene-mvs/${mv.id}`);
          if (fresh.status !== 'draft') setCheckingStart(false);
          if (fresh.status !== 'draft') { receive(fresh); setError(null); }
        } catch { /* retain the last confirmed task and the visible error */ }
      }
    } finally { setBusy(false); }
  };
  const viewActive = async () => {
    if (!activeId || busy) return;
    setBusy(true); setError(null);
    try {
      const active = await apiFetch<SceneMvView>(`/v1/scene-mvs/${activeId}`);
      if (active.trackId === trackId) { receive(active); setActiveId(null); }
      else setActiveTrackId(active.trackId);
    } catch (err) { setError(err); }
    finally { setBusy(false); }
  };

  const plan = async () => {
    if (busy || !loaded || !(length > 0)) return;
    listing.current?.abort();
    setBusy(true); setError(null);
    try {
      saveExcerptStart(trackId, start);
      receive(await apiFetch<SceneMvView>(`/v1/tracks/${trackId}/scene-mvs`, {
        method: 'POST', body: { start, seconds: length, style, description, endCard },
      }));
    } catch (err) {
      setError(err);
      // Creating a draft may have succeeded before the connection dropped.
      try {
        const { items } = await apiFetch<{ items: SceneMvView[] }>(`/v1/tracks/${trackId}/scene-mvs`);
        if (items[0]) receive(items.find(ongoing) ?? items[0]);
      } catch { /* keep the entered description and visible error */ }
    }
    finally { setBusy(false); }
  };
  const remove = async () => {
    if (!mv || busy || !window.confirm(t('sceneMv.deleteConfirm'))) return;
    listing.current?.abort();
    setBusy(true); setError(null);
    try { await apiFetch(`/v1/scene-mvs/${mv.id}`, { method: 'DELETE' }); receive(null); }
    catch (err) { setError(err); }
    finally { setBusy(false); }
  };
  const expired = mv?.expiresAt ? Date.parse(mv.expiresAt) <= Date.now() : false;
  const quoted = mv?.priceUnits === 0 || mv?.priceUnits === 1;
  const refusal = error instanceof ApiError && error.code === 'RATE_LIMITED'
    ? (error.details as { reason?: string } | undefined)?.reason : undefined;
  const limited = refusal && ['budget', 'user_daily_limit', 'site_daily_limit'].includes(refusal) ? refusal : null;
  // A draft saved under an earlier plan is not started (nothing is held); it is planned again.
  const planChanged = error instanceof ApiError && error.code === 'CONFLICT'
    && (error.details as { reason?: string } | undefined)?.reason === 'plan_changed';
  return <section className="scene-mv" aria-labelledby="scene-mv-title">
    <div className="scene-mv__heading"><h3 id="scene-mv-title">{t('sceneMv.title')}</h3><span className="badge">{t('sceneMv.portrait')}</span></div>
    <p className="muted">{t('sceneMv.lead')}</p>
    {checkingStart || cancelling ? <div className="alert" role="status"><p>{t(cancelling ? 'sceneMv.cancelling' : 'sceneMv.checkingStart')}</p><p>{t(cancelling ? 'sceneMv.cancellingNext' : 'sceneMv.checkingNext')}</p>
      <button className="btn" type="button" disabled={busy} onClick={() => void refresh()}>{t('sceneMv.retryRead')}</button>
      {checkingStart && <button className="btn" type="button" disabled={busy} onClick={() => void cancel()}>{t('sceneMv.stopAttempt')}</button>}</div>
      : limited ? <div className="alert" role="alert"><p>{t(`sceneMv.limit.${limited}`)}</p><p>{t('sceneMv.limitNext')}</p></div>
      : planChanged ? <div className="alert" role="alert"><p>{t('sceneMv.planChanged')}</p>
        <button className="btn" type="button" disabled={busy} onClick={() => void remove()}>{t('sceneMv.planAgain')}</button></div>
      : <ErrorNotice error={error} onRetry={!loaded ? () => setReload((n) => n + 1) : undefined} />}
    {error instanceof ApiError && error.code === 'INSUFFICIENT_CREDITS' && <a className="btn" href={`/pricing?from=${encodeURIComponent(`/song/${encodeURIComponent(trackId)}?video=1`)}`}>{t('sceneMv.buyCredits')}</a>}
    {activeId && <div className="alert" role="status"><p>{t('sceneMv.busy')}</p>
      {activeTrackId ? <a className="btn" href={`/song/${encodeURIComponent(activeTrackId)}?video=1`}>{t('sceneMv.activeSong')}</a>
        : <button className="btn" disabled={busy} type="button" onClick={() => void viewActive()}>{t('sceneMv.viewActive')}</button>}
    </div>}
    {!loaded && !error && <p role="status">{t('common.loading')}</p>}
    {loaded && !mv && lengths.length === 0 && <p className="small muted">{t('sceneMv.tooShort')}</p>}
    {loaded && !mv && lengths.length > 0 && <form className="scene-mv__form" onSubmit={(e) => { e.preventDefault(); void plan(); }}>
      <fieldset disabled={busy}>
        <legend>{t('sceneMv.clip')}</legend>
        <p className="scene-mv__time"><strong>{clock(start)} — {clock(start + span)}</strong><span>{t('sceneMv.seconds', { n: Math.round(span) })}</span></p>
        <div className="chips" role="group" aria-label={t('sceneMv.length')}>
          {lengths.map((n) => <button key={n} type="button" className="chip chip--btn" aria-pressed={length === n}
            onClick={() => { setLength(n); selectExcerpt(resizeExcerpt(selection, n, duration, lines)); }}>
            {t(n === 8 ? 'sceneMv.length.8' : wholeSong(n, duration) ? 'sceneMv.length.whole' : 'sceneMv.length.15')}
          </button>)}
        </div>
        <ExcerptPicker excerpt={selection} songSeconds={duration} onChange={selectExcerpt} onListen={onListen} disabled={busy} />
        {timings?.source === 'estimated' && <p className="small muted">{t('sceneMv.estimated')}</p>}
      </fieldset>
      <fieldset className="scene-mv__styles" disabled={busy}><legend>{t('sceneMv.style')}</legend>
        {STYLES.map((value) => <label key={value} className={`scene-mv__style${style === value ? ' is-selected' : ''}`}>
          <i className={`scene-mv__swatch scene-mv__swatch--${value}`} aria-hidden="true" />
          <span><input type="radio" name="scene-mv-style" value={value} checked={style === value} onChange={() => setStyle(value)} />
            <span><strong>{t(`sceneMv.style.${value}`)}</strong><small className="muted">{t(`sceneMv.styleNote.${value}`)}</small></span></span>
        </label>)}
      </fieldset>
      <p className="small muted">{t('sceneMv.styleHow')}</p>
      <label>{t('sceneMv.description')}<textarea value={description} maxLength={300} rows={2} disabled={busy} onChange={(e) => setDescription(e.target.value)} /></label>
      <label className="checkbox-row scene-mv__end-card">
        <input type="checkbox" checked={endCard} disabled={busy} onChange={(e) => setEndCard(e.target.checked)} />
        <span>{t('sceneMv.endCard')}</span>
      </label>
      <p className="small muted">{t('sceneMv.privacy')}</p>
      <p className="small muted">{t('sceneMv.planNote')}</p>
      <button className="btn btn--primary" type="submit" disabled={busy}>{t(busy ? 'common.loading' : 'sceneMv.plan')}</button>
    </form>}
    {mv?.status === 'draft' && <div className="scene-mv__draft">
      <p>{t('sceneMv.review')}</p>
      <p className="small muted">{clock(mv.clipStart)} — {clock(mv.clipEnd)} · {t(`sceneMv.style.${mv.style}`)}</p>
      <ol className="scene-mv__shots">{shots.map((prompt, i) => <li key={i}><label>{t('sceneMv.shot', { n: i + 1 })}
        <textarea value={prompt} rows={3} maxLength={300} aria-invalid={prompt.length > 300 || !prompt.trim()} disabled={busy || checkingStart || cancelling} onChange={(e) => setShots((old) => old.map((s, j) => j === i ? e.target.value : s))} />
        <span className="small muted">{t('sceneMv.promptLimit', { n: prompt.length })}</span>
      </label></li>)}</ol>
      <p className="small muted">{t('sceneMv.wait')}</p>
      <p className="small muted">{t('sceneMv.privacy')}</p>
      <p className="scene-mv__price"><strong>{!quoted ? t('sceneMv.priceUnknown') : mv.priceUnits === 0 ? t('sceneMv.priceStaff') : t('sceneMv.price', { n: mv.priceUnits! })}</strong></p>
      {!quoted && <button className="btn" type="button" disabled={busy} onClick={() => void refresh()}>{t('sceneMv.retryRead')}</button>}
      <button type="button" className="btn btn--primary" onClick={() => void confirm()} disabled={busy || checkingStart || cancelling || !quoted || shots.some((s) => !s.trim() || s.length > 300)}>{t(busy ? 'common.loading' : 'sceneMv.confirm')}</button>
      <button className="text-action" type="button" disabled={busy || checkingStart || cancelling} onClick={() => void remove()}>{t('sceneMv.discard')}</button>
    </div>}
    {mv && ongoing(mv) && <div className="scene-mv__progress" role="status">
      <strong>{t(`sceneMv.${mv.status}`, { n: Math.min(mv.drawn + 1, mv.total), total: mv.total })}</strong>
      <p>{t('sceneMv.drawn', { n: mv.drawn, total: mv.total })}</p>
      <p className="small muted">{t('sceneMv.wait')}</p>
      <p>{t('sceneMv.return')}</p>
      {(mv.status === 'queued' || mv.status === 'generating') && <>
        <p className="small muted">{t('sceneMv.cancelNote')}</p>
        <button className="btn" type="button" disabled={busy || cancelling} onClick={() => void cancel()}>{t('sceneMv.cancel')}</button>
      </>}
      {!cancelling && <button className="text-action" type="button" disabled={busy} onClick={() => setReload((n) => n + 1)}>{t('sceneMv.retryRead')}</button>}
    </div>}
    {mv?.status === 'cancelled' && <p role="status">{t('sceneMv.cancelled')}</p>}
    {mv?.status === 'failed' && <div role="status"><p>{t('sceneMv.failed')}</p>
      {['shot_failed', 'compose_failed', 'song_gone', 'timeout'].includes(mv.failure ?? '') && <p>{t(`sceneMv.failure.${mv.failure}`)}</p>}
      {/* The shot's own code, for support and for us: what refused, never what was asked. */}
      {mv.shots.find((s) => s.failure)?.failure && <p className="small muted">{t('sceneMv.failureCode', { code: mv.shots.find((s) => s.failure)!.failure! })}</p>}
    </div>}
    {mv?.status === 'ready' && <div className="scene-mv__result">
      <strong>{t('sceneMv.ready')}</strong>
      <p>{expired ? t('sceneMv.expired') : mv.expiresAt && Number.isFinite(Date.parse(mv.expiresAt))
        ? t('sceneMv.expiry', { date: new Date(mv.expiresAt).toLocaleString(lang === 'zh' ? 'zh-CN' : lang) }) : t('sceneMv.expiryUnknown')}</p>
      {!expired && <SceneMvResult key={mv.id} id={mv.id} title={title} visible={visible} onPlay={onVideoPlay} />}
    </div>}
    {mv && ['ready', 'failed', 'cancelled'].includes(mv.status) && <div className="scene-mv__actions">
      <button className="btn" type="button" disabled={busy} onClick={() => { receive(null); setError(null); setActiveId(null); setActiveTrackId(null); }}>{t('sceneMv.again')}</button>
      <button className="text-action" type="button" disabled={busy} onClick={() => void remove()}>{t('sceneMv.delete')}</button>
    </div>}
  </section>;
}

/** Load the file before the Share gesture, so native sharing keeps user activation. */
function SceneMvResult({ id, title, visible, onPlay }: { id: string; title: string; visible: boolean; onPlay?: () => void }) {
  const { t } = useI18n();
  const [file, setFile] = useState<File | null>(null);
  const [url, setUrl] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(false);
  const reading = useRef<AbortController | null>(null);
  const videoRef = useRef<HTMLVideoElement>(null);
  useEffect(() => { if (!visible) videoRef.current?.pause(); }, [visible]);
  useEffect(() => () => reading.current?.abort(), []);
  useEffect(() => () => { if (url) URL.revokeObjectURL(url); }, [url]);
  const load = async () => {
    if (loading) return;
    reading.current?.abort();
    const controller = new AbortController(); reading.current = controller;
    const timer = setTimeout(() => controller.abort(), 60_000);
    setLoading(true); setError(false);
    try {
      const signed = await apiFetch<{ url: string; expiresAt: string }>(`/v1/scene-mvs/${id}/download`, { signal: controller.signal });
      // This signed storage URL must never receive the account's bearer token.
      const response = await fetch(signed.url, { credentials: 'omit', signal: controller.signal });
      if (!response.ok) throw new Error('video unavailable');
      const blob = await response.blob();
      // Local signed storage currently labels every non-WAV file audio/mpeg.
      // Check the MP4 container itself; an HTML error with HTTP 200 is not a video.
      if (await blob.slice(4, 8).text() !== 'ftyp') throw new Error('invalid video response');
      if (controller.signal.aborted) return;
      const name = `${title.replace(/[\\/:*?"<>|]+/g, ' ').trim() || 'yuha'}-scene-mv.mp4`;
      const video = new File([blob], name, { type: 'video/mp4' });
      setFile(video); setUrl(URL.createObjectURL(video));
    } catch { if (reading.current === controller) setError(true); }
    finally { clearTimeout(timer); if (reading.current === controller) setLoading(false); }
  };
  const canShare = file && typeof navigator.canShare === 'function' && navigator.canShare({ files: [file] });
  const share = async () => {
    if (!file || !canShare) return;
    try { await navigator.share({ files: [file] }); }
    catch (err) { if (!(err instanceof DOMException && err.name === 'AbortError')) setError(true); }
  };
  return <div className="scene-mv__result">
    {error && <p role="alert">{t('sceneMv.previewError')}</p>}
    {url && file && <>
      <video ref={videoRef} className="scene-mv__preview" src={url} controls playsInline preload="metadata" aria-label={t('sceneMv.previewLabel')} onPlay={onPlay} onError={() => setError(true)} />
      <div className="scene-mv__actions">
        {canShare && <button className="btn btn--primary" type="button" onClick={() => void share()}>{t('video.saveOrShare')}</button>}
        <a className="btn" href={url} download={file.name}>{t('video.downloadFile')}</a>
      </div>
      {canShare && <p className="small muted">{t('video.saveHint')}</p>}
    </>}
    {(!url || error) && <button className="btn" type="button" disabled={loading} onClick={() => void load()}>{t(loading ? 'sceneMv.preparing' : 'sceneMv.prepare')}</button>}
  </div>;
}
