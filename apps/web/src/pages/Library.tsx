import { useCallback, useEffect, useMemo, useState } from 'react';
import { OpenGenerations, UnfinishedGenerations } from '../components/GenerationQueue';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import type { TrackView } from '@yuha/contracts';
import { apiFetch } from '../lib/api';
import { useI18n } from '../lib/i18n';
import { ErrorNotice } from '../components/common';
import { formatJst } from '../lib/session';
import { SongCard } from '../components/SongCard';
import { LocalVideos } from '../components/LocalVideos';
import { BgmLicences } from '../components/BgmLicences';
import './Library.css';
import { PaperCassette } from '../components/PaperArt';

type Filter = 'all' | 'processing' | 'deliverable' | 'suspended';

/**
 * Your songs. Only the signed-in creator's work is ever listed here; the API
 * enforces that server-side (UI-08 heritage) — this page just renders it.
 */
export default function Library() {
  // From the home page's 「做 MV」 card: choosing a song opens it with the video ready.
  const [search] = useSearchParams();
  const pickingVideo = search.get('video') === '1';
  const { t } = useI18n();
  const navigate = useNavigate();
  const [songs, setSongs] = useState<TrackView[] | null>(null);
  const [cursor, setCursor] = useState<string | null>(null);
  const [filter, setFilter] = useState<Filter>('all');
  const [q, setQ] = useState('');
  const [error, setError] = useState<unknown>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  /*
   * Bumped to re-run the load effect. The banner used to have no `onRetry`,
   * so the only way out of a failed library was a browser reload.
   */
  const [attempt, setAttempt] = useState(0);

  const load = useCallback(async (params?: { cursor?: string }) => {
    const search = new URLSearchParams({ limit: '24' });
    if (filter !== 'all') search.set('state', filter);
    if (q.trim()) search.set('q', q.trim());
    if (params?.cursor) search.set('cursor', params.cursor);
    return apiFetch<{ items: TrackView[]; nextCursor: string | null }>(`/v1/tracks?${search.toString()}`);
  }, [filter, q]);

  /*
   * One request per settled query, and the banner clears when it works.
   *
   * Typing "night" used to fire five requests and blank the grid five times,
   * because `load` is keyed on `q` and the effect calls `setSongs(null)`
   * first. The 250ms wait is below the threshold where a list feels slow and
   * above a touch-typist's gaps. A filter chip is a decision, not a keystroke,
   * so it does not wait.
   *
   * `setError(null)` on success matters as much: one failed load pinned a red
   * "this page failed" banner above a grid that had since loaded fine, for the
   * rest of the session.
   */
  useEffect(() => {
    let cancelled = false;
    const delay = q.trim() ? 250 : 0;
    const timer = setTimeout(() => {
      setSongs(null);
      load()
        .then((r) => {
          if (cancelled) return;
          setError(null);
          setSongs(r.items);
          setCursor(r.nextCursor);
        })
        .catch((err) => !cancelled && setError(err));
    }, delay);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [load, q, attempt]);

  /*
   * A song that finishes while you are looking at the library.
   *
   * The wait page's own exit is "go to my work" — `wait.sub` says in three
   * languages that it is fine to leave the page and check later — and the
   * card that greeted you there said "generating", with a disabled play
   * button, for as long as you cared to watch. There was one load, keyed on
   * the query, and nothing else ever wrote `songs`: no poll, no refresh
   * control, no re-fetch on focus. The song was finished on the server and
   * the only way to find out was to reload by hand.
   *
   * Polling stops the moment nothing is processing, so a settled library
   * makes no requests. `setSongs` replaces the array, which does not remount
   * the cards — the keys are track ids — so nothing flickers and the entrance
   * animation does not re-run.
   */
  useEffect(() => {
    if (!songs?.some((s) => s.state === 'processing')) return;
    let cancelled = false;
    const timer = setInterval(() => {
      load()
        .then((r) => {
          if (cancelled) return;
          setError(null);
          setSongs(r.items);
          setCursor(r.nextCursor);
        })
        // A failed poll is not worth a banner over a list that is already on
        // screen; the next tick tries again.
        .catch(() => undefined);
    }, 5000);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [songs, load]);

  const loadMore = async () => {
    if (!cursor || loadingMore) return;
    setLoadingMore(true);
    setError(null);
    try {
      const r = await load({ cursor });
      setSongs((prev) => [...(prev ?? []), ...r.items]);
      setCursor(r.nextCursor);
    } catch (err) {
      // There was no catch here at all: the button flipped back from
      // "loading" to "load more", no rows appeared, and the rejection went
      // unhandled. The page said nothing about why the list had stopped.
      setError(err);
    } finally {
      setLoadingMore(false);
    }
  };

  const filters: Array<{ key: string; value: Filter }> = [
    { key: 'lib.all', value: 'all' },
    { key: 'lib.finished', value: 'deliverable' },
    { key: 'lib.generating', value: 'processing' },
    { key: 'lib.paused', value: 'suspended' },
  ];

  // Titles that appear more than once in what is on screen. Only those cards
  // get a spoken date, so a library of distinct titles reads exactly as before.
  const repeatedTitles = useMemo(() => {
    const seen = new Map<string, number>();
    for (const s of songs ?? []) seen.set(s.title, (seen.get(s.title) ?? 0) + 1);
    return new Set([...seen].filter(([, n]) => n > 1).map(([title]) => title));
  }, [songs]);

  return (
    <div className="stack">
      <OpenGenerations onResume={(job) => navigate(`/create?job=${encodeURIComponent(job.jobId)}`)} />
      <div className="section-head">
        <h1>{t('lib.title')}<PaperCassette className="title-art" /></h1>
        <Link to="/create" className="btn btn--primary btn--sm">
          <span className="icon icon--create" aria-hidden="true" />
          {t('lib.new')}
        </Link>
      </div>

      {/* Videos made on this device: the server keeps none (lib/local-videos.ts). */}
      <LocalVideos />
      <BgmLicences />

      <section className="library-songs" aria-labelledby="library-songs-title">
        <h2 id="library-songs-title">{t('lib.songs')}</h2>
        <div className="library-controls">
          <div className="chips" role="group" aria-label={t('lib.filter')}>
            {filters.map((f) => (
              <button
                key={f.value}
                type="button"
                className={`chip chip--btn${filter === f.value ? ' is-on' : ''}`}
                aria-pressed={filter === f.value}
                onClick={() => setFilter(f.value)}
              >
                {t(f.key)}
              </button>
            ))}
          </div>
          <div className="library-search">
            <input
              type="search"
              value={q}
              onChange={(e) => setQ(e.target.value)}
              placeholder={t('lib.search')}
              aria-label={t('lib.search')}
            />
          </div>
        </div>

        <ErrorNotice error={error} onRetry={() => setAttempt((n) => n + 1)} />

        {/*
          Skeletons mean "loading", so a failure must not keep showing them.
          `setSongs(null)` runs before every load, so a failed load left four
          shimmering placeholders under the red banner — forever, since the
          banner had no retry either.
        */}
        {songs === null && error ? null : songs === null ? (
          <div className="grid grid--songs" aria-hidden="true">
            {Array.from({ length: 4 }, (_, i) => (
              <div key={i} className="skeleton skeleton--card" />
            ))}
          </div>
        ) : songs.length === 0 && (q.trim() || filter !== 'all') ? (
          /* Nothing matched — not "you have no songs". The first-run state used
             to answer every empty search, telling someone with 25 songs to make
             their first. */
          <div className="empty">
            <h2>{t('lib.noMatch')}</h2>
            <button
              type="button"
              className="btn"
              onClick={() => {
                setQ('');
                setFilter('all');
              }}
            >
              {t('lib.showAll')}
            </button>
          </div>
        ) : songs.length === 0 ? (
          <div className="empty">
            <h2>{t('lib.empty')}</h2>
            <p>{t('lib.emptySub')}</p>
            <Link className="btn btn--primary" to="/create">
              {t('lib.create')}
            </Link>
          </div>
        ) : (
          <>
            {pickingVideo && <p className="panel lib__pick-note" role="status">{t('lib.pickVideo')}</p>}
            <div className="masonry">
              {songs.map((song, i) => (
                <SongCard
                  key={song.trackId}
                  openWith={pickingVideo ? '?video=1' : ''}
                  song={song}
                  queue={songs}
                  index={i}
                  disambiguator={
                    repeatedTitles.has(song.title)
                      ? t('card.madeOn', { date: formatJst(song.createdAt, true) })
                      : undefined
                  }
                  onRemove={(id) => setSongs((prev) => prev?.filter((s) => s.trackId !== id) ?? null)}
                  onVisibilityChange={(id, visibility) =>
                    setSongs(
                      (prev) => prev?.map((s) => (s.trackId === id ? { ...s, visibility } : s)) ?? null,
                    )
                  }
                />
              ))}
            </div>
            {cursor && (
              <div className="load-more">
                <button type="button" className="btn" onClick={loadMore} disabled={loadingMore}>
                  {loadingMore ? t('lib.loading') : t('lib.loadMore')}
                </button>
              </div>
            )}
          </>
        )}

      </section>

      {/* After the songs: a record to look things up in, not the first thing on the page. */}
      <UnfinishedGenerations />
    </div>
  );
}
