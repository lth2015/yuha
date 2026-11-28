import { useEffect, useRef, useState, type ReactNode } from 'react';
import type { CreditOutcome } from '@yuha/contracts';
import { ApiError, apiFetch } from '../lib/api';
import { clampToCodePoints, codePointLength } from '../lib/codepoints';
import { saveExcerptStart, type Excerpt, type SceneSeconds } from '../lib/excerpt';
import { useI18n } from '../lib/i18n';
import { ErrorNotice } from './common';
import './SceneMv.css';

/** The narrow presentation contract. Price fields are optional for older, already-rendered tasks. */
interface SceneMvView {
  id: string;
  trackId: string;
  status: 'draft' | 'queued' | 'generating' | 'composing' | 'reconciling' | 'cancelling' | 'ready' | 'failed' | 'cancelled';
  style: string;
  clipStart: number;
  clipEnd: number;
  shots: { idx: number; status: string; prompt?: string }[];
  drawn: number;
  total: number;
  priceUnits?: number;
  credit?: CreditOutcome;
  charged?: boolean;
  failure: string | null;
  expiresAt: string | null;
  createdAt: string;
}

const STYLES = ['neon_rain', 'seaside_sunset', 'soft_watercolor'] as const;
const ongoing = (mv: SceneMvView) => ['queued', 'generating', 'composing', 'reconciling', 'cancelling'].includes(mv.status);
const clock = (seconds: number) => {
  const tenths = Math.round(seconds * 10);
  return `${Math.floor(tenths / 600)}:${((tenths % 600) / 10).toFixed(1).padStart(4, '0').replace(/\.0$/, '')}`;
};
const PROMPT_MAX = 300;
type Action = 'plan' | 'start' | 'cancel' | 'read' | 'delete';
type Check = { action: 'start' | 'cancel'; id: string }
  | { action: 'plan'; before: string[]; style: string; start: number; end: number };
type Denial = 'credits' | 'budget' | 'daily';

function creditOutcome(mv: SceneMvView): CreditOutcome | undefined {
  // The initial handoff used a boolean. C1 returns the explicit ledger state.
  if (mv.credit !== undefined) return mv.credit;
  if (mv.charged === true) return 'spent';
  if (mv.charged === false) return mv.status === 'failed' || mv.status === 'cancelled' ? 'returned' : 'none';
  return undefined;
}

function quoteValid(mv: SceneMvView, duration: number): boolean {
  const seconds = mv.clipEnd - mv.clipStart;
  const validLength = mv.total === 1
    ? Math.abs(seconds - 8) < 0.001
    : mv.total === 2 && Math.abs(seconds - Math.min(15, duration)) < 0.011;
  return (mv.priceUnits === 0 || mv.priceUnits === 1) && creditOutcome(mv) === 'none'
    && Number.isFinite(mv.clipStart) && mv.clipStart >= 0 && duration + 0.011 >= mv.clipEnd
    && duration >= 8 && validLength && mv.shots.length === mv.total;
}

function denialFor(error: unknown): Denial | null {
  if (!(error instanceof ApiError)) return null;
  if (error.code === 'INSUFFICIENT_CREDITS') return 'credits';
  const reason = (error.details as { reason?: string } | null)?.reason;
  if (reason === 'budget') return 'budget';
  if (reason === 'user_daily_limit' || reason === 'site_daily_limit') return 'daily';
  return null;
}

// A lost HTTP response or gateway failure cannot prove that a write was rejected.
const unknownWrite = (error: unknown) => !(error instanceof ApiError) || error.status >= 500;

const checkKey = (trackId: string) => `yuha.scene-mv.check.${trackId}`;
function storedCheck(trackId: string): Check | null {
  try { return JSON.parse(sessionStorage.getItem(checkKey(trackId)) ?? 'null') as Check | null; }
  catch { return null; }
}

function readTask(value: unknown): SceneMvView {
  const item = value as SceneMvView | null;
  if (!item || typeof item.id !== 'string' || typeof item.trackId !== 'string' || typeof item.style !== 'string'
    || !['draft', 'queued', 'generating', 'composing', 'reconciling', 'cancelling', 'ready', 'failed', 'cancelled'].includes(item.status)
    || !Number.isFinite(item.clipStart) || !Number.isFinite(item.clipEnd) || !Number.isInteger(item.total)
    || !Array.isArray(item.shots) || item.shots.some((shot) => !shot || (shot.prompt !== undefined && typeof shot.prompt !== 'string'))) {
    throw new Error('Invalid scene video response');
  }
  return item;
}

export function SceneMv({ trackId, title, duration, clip, seconds, excerptControls, visible = true, onListen, onVideoPlay, onCreditsChange }: {
  trackId: string;
  title: string;
  duration: number;
  clip: Excerpt;
  seconds: SceneSeconds;
  excerptControls?: ReactNode;
  visible?: boolean;
  onListen?: (start: number, end: number) => void;
  onVideoPlay?: () => void;
  onCreditsChange?: () => Promise<void>;
}) {
  const { t, lang } = useI18n();
  const [mv, setMv] = useState<SceneMvView | null>(null);
  const [shots, setShots] = useState<string[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [reload, setReload] = useState(0);
  const [refreshTask, setRefreshTask] = useState(0);
  const [error, setError] = useState<unknown>(null);
  const [action, setAction] = useState<Action | null>(null);
  const actionLock = useRef(false);
  const [checking, setChecking] = useState<Check | null>(() => storedCheck(trackId));
  const [quoteChanged, setQuoteChanged] = useState(false);
  const busy = action !== null;
  const [style, setStyle] = useState<(typeof STYLES)[number]>('neon_rain');
  const [description, setDescription] = useState('');
  const [activeId, setActiveId] = useState<string | null>(null);
  const [activeTrackId, setActiveTrackId] = useState<string | null>(null);
  const listing = useRef<AbortController | null>(null);
  const reopen = useRef(false);
  const listedIds = useRef<string[]>([]);

  const remember = (next: Check | null) => {
    try {
      if (next) sessionStorage.setItem(checkKey(trackId), JSON.stringify(next));
      else sessionStorage.removeItem(checkKey(trackId));
    } catch { /* navigation recovery falls back to the server list */ }
    setChecking(next);
  };
  const read = async (path: string, init?: Parameters<typeof apiFetch>[1]) => readTask(await apiFetch(path, init));

  const receive = (item: SceneMvView | null) => {
    setMv(item);
    setShots(item?.status === 'draft' ? item.shots.map((shot) => shot.prompt ?? '') : []);
  };
  const begin = (next: Action) => {
    if (actionLock.current) return false;
    actionLock.current = true;
    listing.current?.abort();
    setAction(next);
    setError(null);
    return true;
  };
  const finish = () => {
    actionLock.current = false;
    setAction(null);
  };

  useEffect(() => {
    const controller = new AbortController();
    listing.current = controller;
    setError(null);
    void apiFetch<{ items: SceneMvView[] }>(`/v1/tracks/${trackId}/scene-mvs`, { signal: controller.signal })
      .then(({ items }) => {
        if (controller.signal.aborted) return;
        const tasks = items.map(readTask);
        listedIds.current = tasks.map((item) => item.id);
        const pending = storedCheck(trackId) ?? checking;
        if (pending?.action === 'plan') {
          const possible = tasks.filter((item) => !pending.before.includes(item.id) && item.style === pending.style
            && Math.abs(item.clipStart - pending.start) < 0.011 && Math.abs(item.clipEnd - pending.end) < 0.011);
          if (possible.length === 1) {
            receive(possible[0]!);
            remember(null);
          }
        } else {
          const previous = pending && tasks.find((item) => item.id === pending.id);
          receive(previous || tasks.find(ongoing) || tasks[0] || null);
        }
        setLoaded(true);
      })
      .catch((err: unknown) => { if (!controller.signal.aborted) setError(err); });
    return () => controller.abort();
  }, [trackId, reload]);

  useEffect(() => {
    if (!visible) {
      reopen.current = true;
      return;
    }
    if (checking?.action === 'plan' || busy || (!checking && (!mv || !ongoing(mv)))) return;
    const id = checking?.id ?? mv?.id;
    if (!id) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let reading = false;
    const poll = async () => {
      if (document.hidden || reading || controller.signal.aborted) return;
      reading = true;
      try {
        const fresh = await read(`/v1/scene-mvs/${id}`, { signal: controller.signal });
        if (controller.signal.aborted || actionLock.current) return;
        if (checking?.action === 'start' && fresh.status === 'draft') return;
        if (checking?.action === 'cancel' && ongoing(fresh)) {
          setMv(fresh);
          return;
        }
        receive(fresh);
        remember(null);
        setError(null);
      } catch (err) {
        if (!controller.signal.aborted) setError(err);
      } finally {
        reading = false;
        if (!controller.signal.aborted && !document.hidden) timer = setTimeout(() => void poll(), 12_000);
      }
    };
    const onVisibility = () => {
      clearTimeout(timer);
      if (!document.hidden) void poll();
    };
    if (checking || refreshTask > 0 || reopen.current) void poll();
    else timer = setTimeout(() => void poll(), 12_000);
    reopen.current = false;
    document.addEventListener('visibilitychange', onVisibility);
    return () => { controller.abort(); clearTimeout(timer); document.removeEventListener('visibilitychange', onVisibility); };
  }, [mv?.id, mv?.status, busy, visible, checking, refreshTask]);

  const cancel = async () => {
    if (!mv || checking || !begin('cancel')) return;
    remember({ action: 'cancel', id: mv.id });
    try {
      receive(await read(`/v1/scene-mvs/${mv.id}/cancel`, { method: 'POST' }));
      remember(null);
    } catch (err) {
      if (!unknownWrite(err)) {
        remember(null);
        setError(err);
        setRefreshTask((n) => n + 1);
      }
    } finally { finish(); }
  };

  const confirm = async () => {
    if (!mv || checking || !quoteValid(mv, duration) || !begin('start')) return;
    setActiveId(null);
    setActiveTrackId(null);
    setQuoteChanged(false);
    let started = false;
    try {
      const edited = await read(`/v1/scene-mvs/${mv.id}`, { method: 'PATCH', body: { shots } });
      if (!quoteValid(edited, duration) || edited.priceUnits !== mv.priceUnits || edited.clipStart !== mv.clipStart
        || edited.clipEnd !== mv.clipEnd || edited.total !== mv.total || edited.status !== 'draft') {
        receive(edited);
        setQuoteChanged(true);
        return;
      }
      started = true;
      remember({ action: 'start', id: mv.id });
      receive(await read(`/v1/scene-mvs/${mv.id}/start`, { method: 'POST' }));
      remember(null);
    } catch (err) {
      const details = err instanceof ApiError ? err.details as { reason?: string; activeId?: string } | undefined : undefined;
      if (!started || (!unknownWrite(err) && details?.reason !== 'not_draft')) {
        remember(null);
        if (details?.reason === 'busy' && details.activeId) setActiveId(details.activeId);
        else setError(err);
      }
    } finally { finish(); }
  };

  const viewActive = async () => {
    if (!activeId || !begin('read')) return;
    try {
      const active = await read(`/v1/scene-mvs/${activeId}`);
      if (active.trackId === trackId) { receive(active); setActiveId(null); }
      else setActiveTrackId(active.trackId);
    } catch (err) { setError(err); }
    finally { finish(); }
  };

  const plan = async () => {
    if (!loaded || checking || duration < 8 || !begin('plan')) return;
    remember({ action: 'plan', before: listedIds.current, style, start: clip.start, end: clip.start + clip.duration });
    try {
      const item = await read(`/v1/tracks/${trackId}/scene-mvs`, {
        method: 'POST', body: { start: clip.start, seconds, style, description },
      });
      listedIds.current = [item.id, ...listedIds.current];
      receive(item);
      remember(null);
      saveExcerptStart(trackId, item.clipStart);
    } catch (err) {
      if (unknownWrite(err)) setReload((n) => n + 1);
      else { remember(null); setError(err); }
    } finally { finish(); }
  };

  const remove = async () => {
    if (!mv || actionLock.current || !window.confirm(t(mv.status === 'draft' ? 'sceneMv.discardConfirm' : 'sceneMv.deleteConfirm')) || !begin('delete')) return;
    try { await apiFetch(`/v1/scene-mvs/${mv.id}`, { method: 'DELETE' }); receive(null); setQuoteChanged(false); }
    catch (err) { setError(err); }
    finally { finish(); }
  };

  const expired = mv?.expiresAt ? Date.parse(mv.expiresAt) <= Date.now() : false;
  const creditStage = mv?.priceUnits !== 1 || mv.status === 'draft' ? null
    : ongoing(mv) ? 'reserved' : 'settled';
  useEffect(() => {
    if (creditStage) void onCreditsChange?.();
  }, [mv?.id, creditStage, onCreditsChange]);
  const denial = denialFor(error);
  const validQuote = mv?.status === 'draft' && quoteValid(mv, duration);
  const credit = mv ? creditOutcome(mv) : undefined;
  const clipDuration = mv ? Math.round((mv.clipEnd - mv.clipStart) * 100) / 100 : 0;
  const progress = action === 'cancel' ? 'cancelling' : checking ? 'reconciling' : mv?.status;
  const knownFailure = ['shot_failed', 'compose_failed', 'song_gone', 'timeout', 'uncertain', 'budget'].find((reason) => reason === mv?.failure);

  return <section className="scene-mv" aria-labelledby="scene-mv-title">
    <div className="scene-mv__heading"><h3 id="scene-mv-title">{t('sceneMv.title')}</h3><span className="badge">{t('sceneMv.portrait')}</span></div>
    <p className="muted">{t('sceneMv.lead')}</p>
    {denial
      ? <p role="alert" className="alert">{t(`sceneMv.denial.${denial}`)}</p>
      : <ErrorNotice error={error} onRetry={!loaded ? () => setReload((n) => n + 1) : undefined} />}
    {activeId && <div className="alert" role="status"><p>{t('sceneMv.busy')}</p>
      {activeTrackId ? <a className="btn" href={`/song/${encodeURIComponent(activeTrackId)}?video=1&scene=1`}>{t('sceneMv.activeSong')}</a>
        : <button className="btn" disabled={busy} type="button" onClick={() => void viewActive()}>{t('sceneMv.viewActive')}</button>}
    </div>}
    {!loaded && !error && <p role="status">{t('common.loading')}</p>}
    {loaded && !mv && duration < 8 && <p role="status">{t('sceneMv.tooShort')}</p>}
    {loaded && !mv && !checking && duration >= 8 && <form className="scene-mv__form" onSubmit={(e) => { e.preventDefault(); void plan(); }}>
      <fieldset disabled={busy} className="scene-mv__excerpt">{excerptControls}</fieldset>
      <fieldset className="scene-mv__styles" disabled={busy}><legend>{t('sceneMv.style')}</legend>
        {STYLES.map((value) => <label key={value} className={`scene-mv__style${style === value ? ' is-selected' : ''}`}>
          <img src={`/scene-mv/${value}.svg`} alt="" width="240" height="160" loading="lazy" />
          <span><input type="radio" name="scene-mv-style" value={value} checked={style === value} onChange={() => setStyle(value)} />{t(`sceneMv.style.${value}`)}</span>
        </label>)}
      </fieldset>
      <p className="small muted">{t('sceneMv.sample')}</p>
      <label>{t('sceneMv.description')}<textarea value={description} rows={2} disabled={busy}
        onChange={(e) => setDescription(clampToCodePoints(e.target.value, PROMPT_MAX))} /></label>
      <p className="small muted">{t('sceneMv.privacy')}</p>
      <p className="small muted">{t('sceneMv.planNote')}</p>
      <button className="btn btn--primary" type="submit" disabled={busy}>{t(busy ? 'common.loading' : 'sceneMv.plan')}</button>
    </form>}
    {mv?.status === 'draft' && !checking && <div className="scene-mv__draft">
      <p>{t('sceneMv.review')}</p>
      <ol className="scene-mv__shots">{shots.map((prompt, i) => <li key={i}><label>{t('sceneMv.shot', { n: i + 1 })}
        <textarea value={prompt} rows={3} aria-invalid={!prompt.trim() || codePointLength(prompt) > PROMPT_MAX} disabled={busy}
          onChange={(e) => {
            const next = clampToCodePoints(e.target.value, PROMPT_MAX);
            setShots((old) => old.map((s, j) => j === i ? next : s));
          }} />
        <span className="small muted">{t('sceneMv.promptLimit', { n: codePointLength(prompt) })}</span>
      </label></li>)}</ol>
      <div className="scene-mv__confirmation">
        <strong>{t('sceneMv.confirmTitle')}</strong>
        <p>{clock(mv.clipStart)}–{clock(mv.clipEnd)} · {t('sceneMv.seconds', { n: clipDuration })} · {t('sceneMv.portrait')}</p>
        {validQuote && <p className="small muted">{t(mv.total === 1 ? 'sceneMv.oneShot' : 'sceneMv.twoShots')} · {t('sceneMv.subtitles')}</p>}
        {validQuote && mv.total === 2 && clipDuration < 15 && <p className="small muted">{t('sceneMv.shortPlan')}</p>}
        {validQuote && onListen && <button className="btn btn--sm" type="button" disabled={busy}
          onClick={() => onListen(mv.clipStart, mv.clipEnd)}>{t('video.excerpt.listen')}</button>}
        {validQuote
          ? <p className="scene-mv__price">{t(mv.priceUnits === 0 ? 'sceneMv.staffPrice' : 'sceneMv.creditPrice')}</p>
          : <p role="status">{t('sceneMv.quoteUnavailable')}</p>}
        {quoteChanged && <p role="status">{t('sceneMv.quoteChanged')}</p>}
        <p>{t('sceneMv.disclosure')}</p>
        <p className="small muted">{t('sceneMv.wait')}</p>
        <p className="small muted">{t('sceneMv.cancelNote')}</p>
      </div>
      <div className="scene-mv__actions">
        <button type="button" className="btn btn--primary" onClick={() => void confirm()}
          disabled={busy || !validQuote || shots.some((s) => !s.trim() || codePointLength(s) > PROMPT_MAX)}>
          {t(action === 'start' ? 'sceneMv.starting' : 'sceneMv.confirm')}
        </button>
        <button className="text-action" type="button" disabled={busy} onClick={() => void remove()}>{t('sceneMv.discard')}</button>
      </div>
    </div>}
    {(checking || (mv && ongoing(mv))) && <div className="scene-mv__progress" role="status">
      <strong>{t(`sceneMv.${progress}`)}</strong>
      {progress === 'generating' && mv && mv.total > 0 && Number.isFinite(mv.drawn) && (
        <p>{t('sceneMv.drawn', { n: Math.min(mv.drawn, mv.total), total: mv.total })}</p>
      )}
      <p className="small muted">{t('sceneMv.wait')}</p>
      <p>{t('sceneMv.return')}</p>
      {!checking && action !== 'cancel' && (mv?.status === 'queued' || mv?.status === 'generating') && <>
        <p className="small muted">{t('sceneMv.cancelNote')}</p>
        <button className="btn" type="button" disabled={busy} onClick={() => void cancel()}>{t('sceneMv.cancel')}</button>
      </>}
      <button className="text-action" type="button" disabled={busy}
        onClick={() => checking?.action === 'plan' ? setReload((n) => n + 1) : setRefreshTask((n) => n + 1)}>{t('sceneMv.retryRead')}</button>
    </div>}
    {mv?.status === 'cancelled' && <div role="status">
      <p>{t('sceneMv.cancelled')}</p>{(credit === 'returned' || (credit === 'none' && mv.priceUnits === 0)) && <p>{t('sceneMv.notCharged')}</p>}
    </div>}
    {mv?.status === 'failed' && <div role="status">
      <p>{t('sceneMv.failed')}</p>
      {knownFailure && <p>{t(`sceneMv.failure.${knownFailure}`)}</p>}
      {(credit === 'returned' || (credit === 'none' && mv.priceUnits === 0)) && <p>{t('sceneMv.notCharged')}</p>}
    </div>}
    {mv?.status === 'ready' && !checking && <div className="scene-mv__result">
      <strong>{t('sceneMv.ready')}</strong>
      <p>{t('sceneMv.seconds', { n: clipDuration })}{' · '}{t('sceneMv.portrait')}</p>
      {credit === 'spent' && <p>{t('sceneMv.charged')}</p>}
      {credit === 'none' && mv.priceUnits === 0 && <p>{t('sceneMv.notCharged')}</p>}
      <p>{expired ? t('sceneMv.expired') : mv.expiresAt && Number.isFinite(Date.parse(mv.expiresAt))
        ? t('sceneMv.expiry', { date: new Date(mv.expiresAt).toLocaleString(lang === 'zh' ? 'zh-CN' : lang) }) : t('sceneMv.expiryUnknown')}</p>
      {!expired && <SceneMvResult key={mv.id} id={mv.id} title={title} visible={visible} onPlay={onVideoPlay} />}
    </div>}
    {mv && !checking && ['ready', 'failed', 'cancelled'].includes(mv.status) && <div className="scene-mv__actions">
      {duration >= 8 && <button className="btn" type="button" disabled={busy}
        onClick={() => { receive(null); setError(null); setActiveId(null); setActiveTrackId(null); setQuoteChanged(false); }}>
        {t('sceneMv.again')}
      </button>}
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
  const [playable, setPlayable] = useState(false);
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
    setLoading(true); setError(false); setPlayable(false); setUrl(null);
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
      <video ref={videoRef} className="scene-mv__preview" src={url} controls playsInline preload="metadata" aria-label={t('sceneMv.previewLabel')} onPlay={onPlay} onLoadedMetadata={(event) => {
          const video = event.currentTarget;
          const valid = video.videoWidth > 0 && Number.isFinite(video.duration) && video.duration > 0;
          setPlayable(valid);
          setError(!valid);
        }} onError={() => { setPlayable(false); setError(true); }} />
      {!playable && !error && <p role="status">{t('sceneMv.preparing')}</p>}
      {playable && <div className="scene-mv__actions">
        {canShare && <button className="btn btn--primary" type="button" onClick={() => void share()}>{t('video.saveOrShare')}</button>}
        <a className="btn" href={url} download={file.name}>{t('video.downloadFile')}</a>
      </div>}
      {playable && canShare && <p className="small muted">{t('video.saveHint')}</p>}
    </>}
    {(!url || error) && <button className="btn" type="button" disabled={loading} onClick={() => void load()}>{t(loading ? 'sceneMv.preparing' : 'sceneMv.prepare')}</button>}
  </div>;
}
