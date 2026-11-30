import { JobOutcome, OpenGenerations, QueueStatus, UnfinishedGenerations, WaitLyrics, etaText } from '../components/GenerationQueue';
import { useEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { PROMPT_MAX_CODEPOINTS, type JobView, type Season, type TrackView } from '@yuha/contracts';
import { clampToCodePoints, codePointLength } from '../lib/codepoints';
import { rememberHomeComposerDraft } from '../lib/home-composer-handoff';
import { ApiError, apiFetch, newIdempotencyKey } from '../lib/api';
import { messageFor } from '../lib/messages';
import { useI18n } from '../lib/i18n';
import { useSession } from '../lib/session';
import { guestSongId, rememberGuestSong, startGuestTrial } from '../lib/guest';
import { TrialAsk } from '../components/TrialAsk';
import { SongCard } from '../components/SongCard';
import { Score } from '../components/Score';
import { PromptWave } from '../components/PromptWave';
import { NewYearCountdown } from '../components/HolidayMoments';
import { styleLabel } from '../lib/style-label';
import { JOB_PHASES, fractionOfPhase, phaseKey } from '../lib/phases';
import { PaperHeadphones } from '../components/PaperArt';

const DRAFT_KEY = 'yuha.home-draft';
/** The one choice the home composer makes, kept with the words (Codex audit UX-04). */
const MODE_KEY = 'yuha.home-instrumental';
const MOOD_KEY = 'yuha.home-mood';

const MOOD_KEYS = ['city', 'sunset', 'rain', 'night'] as const;
/**
 * What a mood chip sets on the song: real style tags from the studio's own
 * list (lib/style-label.ts), not the chip's label. The label used to be sent
 * as the style, so a song came back tagged 「房间里的雨」 (UX audit #11), and
 * nothing said a chip had changed the song at all.
 */
const MOOD_STYLES: Record<(typeof MOOD_KEYS)[number], string[]> = {
  city: ['pop', 'lofi'],
  sunset: ['acoustic', 'pop'],
  rain: ['ambient', 'lofi'],
  night: ['lofi', 'ambient'],
};

/** The simple path commits to one shape: a full song, two minutes, private.
    Everything else lives in the studio at /create. */
const SIMPLE_DURATION_SECONDS = 120;

/**
 * YUHA home — the create screen itself: the slogan, a one-line explainer and
 * a composer with mood starters. It makes exactly one decision available
 * beyond the description — vocals or instrumental — because that is the only
 * choice that changes what the listener gets. Length, style tags, lyrics and
 * visibility live in the studio at /create.
 *
 * Visitors can write first and sign in at submit; the draft survives the
 * round trip.
 */
/**
 * The card's background: distant hills under a warm sun, the air page's own
 * landscape reduced to its two essentials and fading in from the left, so
 * the card reads as one piece of paper with the scene breathing through it
 * rather than a picture placed on it. Drawn at a fixed aspect and cropped
 * from the bottom right, never stretched.
 */
function AirVignette() {
  return (
    <svg className="air-entry__scene" viewBox="0 0 400 200" preserveAspectRatio="xMaxYMax slice" aria-hidden="true" focusable="false">
      <defs>
        {/* The sun's warmth washes the whole sky, not just its disc. */}
        <radialGradient id="air-warmth" cx="300" cy="132" r="230" gradientUnits="userSpaceOnUse">
          <stop offset="0" stopColor="#e39a99" stopOpacity="0.2" />
          <stop offset="0.35" stopColor="#efc0b8" stopOpacity="0.1" />
          <stop offset="1" stopColor="#f6f5f0" stopOpacity="0" />
        </radialGradient>
        <radialGradient id="air-sun" cx="300" cy="132" r="15" gradientUnits="userSpaceOnUse">
          <stop offset="0" stopColor="#ffdcca" />
          <stop offset="0.8" stopColor="#ffc9b0" />
          <stop offset="1" stopColor="#ffc9b0" stopOpacity="0" />
        </radialGradient>
        <linearGradient id="air-mist" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor="#fdfbf8" stopOpacity="0" />
          <stop offset="0.7" stopColor="#fdfbf8" stopOpacity="0.85" />
          <stop offset="1" stopColor="#fdfbf8" stopOpacity="1" />
        </linearGradient>
      </defs>
      <rect width="400" height="200" fill="url(#air-warmth)" />
      <circle cx="300" cy="132" r="15" fill="url(#air-sun)" />
      {/* Three ranges, farthest palest, the nearest settling into mist. */}
      {/* Warm ink, not grey: the hills take a little of the sun's colour. */}
      <path d="M0 150 C50 134 92 138 140 144 S220 124 280 136 S360 148 400 138 V200 H0Z" fill="#8c8478" opacity="0.1" />
      <path d="M0 164 C60 152 110 158 170 160 S270 146 330 156 S380 164 400 158 V200 H0Z" fill="#7f7a70" opacity="0.11" />
      <path d="M0 178 C70 172 140 177 210 175 S320 168 400 174 V200 H0Z" fill="#76726a" opacity="0.1" />
      <rect y="150" width="400" height="50" fill="url(#air-mist)" />
      <path d="M246 124 q3 -2 5 0 q2 -2 5 0 M258 119 q2 -1.5 4 0 q1.5 -1.5 4 0" fill="none" stroke="#61665d" strokeOpacity="0.32" strokeWidth="0.7" strokeLinecap="round" />
    </svg>
  );
}

/** The iOS shell has no /air page (it ships apps/web only). */
const IOS_BUILD = import.meta.env['VITE_APP_PLATFORM'] === 'ios';

export default function Home() {
  const { t } = useI18n();
  const { me, entitlements, refreshEntitlements, refreshMe, runtime } = useSession();
  const season = runtime?.season ?? null;
  const navigate = useNavigate();
  /**
   * Hydrated lazily rather than in an effect.
   *
   * The previous shape — load in one effect, save in another keyed on
   * `prompt` — destroyed the draft it was meant to keep: on mount the save
   * effect runs in the same commit as the load, still holding the initial
   * empty string, and writes it over the stored draft. StrictMode's double
   * mount then made the loss deterministic, and any remount (navigating back
   * to the home screen) reproduced it in production too. Reading the stored
   * value as the initial state removes the race and the empty-textarea flash
   * with it.
   */
  const [prompt, setPrompt] = useState(() => {
    try {
      return localStorage.getItem(DRAFT_KEY) ?? '';
    } catch {
      return '';
    }
  });
  const [activeMood, setActiveMood] = useState<(typeof MOOD_KEYS)[number] | null>(() => {
    try {
      const saved = localStorage.getItem(MOOD_KEY);
      return MOOD_KEYS.find((mood) => mood === saved) ?? null;
    } catch {
      return null;
    }
  });
  const [instrumental, setInstrumental] = useState(() => {
    try {
      return localStorage.getItem(MODE_KEY) === '1';
    } catch {
      return false;
    }
  });
  const [feedbackKey, setFeedbackKey] = useState<{ key: string; params?: Record<string, string | number> } | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [job, setJob] = useState<JobView | null>(null);
  const idemKey = useRef(newIdempotencyKey());
  /** The self-rescheduling poll timer, so the effect cleanup can actually stop it. */
  const pollTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  /**
   * The backoff, in a ref because it has to outlive the effect.
   *
   * It was a local. Every tick calls `setJob`, `job` is in this effect's
   * dependencies, so the effect tore down and re-ran on each poll and the
   * local went back to 2000 — the `* 1.6` line ran, scheduled a longer timer,
   * and cleanup immediately cleared it. Measured before fixing: 14 polls in a
   * 26-second window, every gap exactly 2.0s, against a comment that said
   * "with backoff". A working one makes about 6 in the same window.
   */
  const pollDelay = useRef(2000);
  /** Which job the backoff belongs to; a new one starts at the floor again. */
  const polledJobId = useRef<string | null>(null);
  const promptRef = useRef<HTMLTextAreaElement | null>(null);

  const credits = entitlements?.availableUnits ?? me?.creditsAvailable ?? 0;

  useEffect(() => {
    try {
      localStorage.setItem(DRAFT_KEY, prompt);
    } catch {
      /* private browsing */
    }
  }, [prompt]);
  useEffect(() => {
    try {
      localStorage.setItem(MODE_KEY, instrumental ? '1' : '0');
      if (activeMood) localStorage.setItem(MOOD_KEY, activeMood);
      else localStorage.removeItem(MOOD_KEY);
    } catch {
      /* private browsing */
    }
  }, [instrumental, activeMood]);

  const written = prompt.trim().length > 0;
  const styles = activeMood ? MOOD_STYLES[activeMood] : [];
  const homeDraft = written || instrumental || styles.length ? { prompt, instrumental, styles } : null;
  /** Signed in, has written something, and has nothing left to spend. */
  const outOfCredits = !!me && credits < 1;
  const canSubmit = written && !submitting && !outOfCredits;

  /*
   * A mood chip does two things, and it used to do only one of them.
   *
   * Keeping the user's own words when they click a mood is right and was
   * deliberate — `composer.moodKept` says so. But the handler returned before
   * `setActiveMood`, so the mood itself was dropped: the chip never lit up
   * (`.chip--mood[aria-pressed='true']` is the only pressed style), and
   * `submit` reads `activeMood` for `styles`, so the style was never sent.
   * Somebody who wrote their own description and then chose 夜 got no style
   * at all, with a 12px grey line as the only acknowledgement.
   *
   * Clicking the active chip again clears it, because there was no way to
   * unset a mood once chosen. And typing no longer clears it: a mood is an
   * explicit choice, and losing it to one keystroke was its own surprise.
   *
   * The old guard was written `![MOOD_KEYS].some(() => MOOD_KEYS.some(...))`.
   * The outer array has one element and the callback ignores its arguments,
   * so it ran the inner test exactly once — it worked, by accident, and said
   * nothing about what it meant.
   */
  const pickMood = (mood: (typeof MOOD_KEYS)[number]) => {
    if (mood === activeMood) {
      setActiveMood(null);
      setFeedbackKey(null);
      return;
    }
    const ownWords = prompt.trim().length > 0 && !MOOD_KEYS.some((k) => t(`mood.${k}.text`) === prompt);
    setActiveMood(mood);
    // Say what the chip did to the song, not only to the text box.
    const styles = MOOD_STYLES[mood].map((x) => styleLabel(x, t)).join(t('common.listSep'));
    if (ownWords) {
      setFeedbackKey({ key: 'composer.moodKept', params: { mood: t(`mood.${mood}`), styles } });
      return;
    }
    setPrompt(t(`mood.${mood}.text`));
    setFeedbackKey({ key: 'composer.moodSeeded', params: { styles } });
  };

  /*
   * Signed out, with trials open (docs/GROWTH_SPEC.md, part three): the two
   * affirmations an account gives, then a trial session, then the song — on
   * one press of the button below them. Otherwise, as before, sign in first.
   */
  const [askTrial, setAskTrial] = useState(false);
  const trialOpen = !me && runtime?.features.guestTrialEnabled === true;
  const isGuest = me?.role === 'guest';

  /*
   * A guest who left while the song was being made comes back here with no
   * library to look in. Its one job is picked up again (the wait page goes
   * on), and a song already made is offered at the top.
   */
  const [trialSong, setTrialSong] = useState<string | null>(null);

  /*
   * The person's own latest songs, so the way back to one — to send it, make
   * a video of it, listen again — is on the page they land on, not behind
   * 「我的作品」. Their own, private ones: this is not a feed (CLAUDE.md).
   * A failure is swallowed, like the studio's strip: context, not the task.
   */
  const [recent, setRecent] = useState<TrackView[] | null>(null);
  useEffect(() => {
    if (!me || me.role === 'guest') return;
    let gone = false;
    apiFetch<{ items: TrackView[] }>('/v1/tracks?limit=4')
      .then((r) => {
        if (!gone) setRecent(r.items);
      })
      .catch(() => undefined);
    return () => {
      gone = true;
    };
  }, [me?.userId, me?.role]);
  useEffect(() => {
    if (!isGuest || job) return;
    setTrialSong(guestSongId());
    let gone = false;
    void apiFetch<{ items: JobView[] }>('/v1/jobs')
      .then((res) => {
        if (gone) return;
        const open = res.items.find((j) => !['done', 'failed'].includes(j.phase));
        if (open) {
          setJob(open);
          return;
        }
        // Finished while they were elsewhere: this browser never saw it end,
        // so nothing remembered it. The server knows (GET /v1/trial/song).
        if (guestSongId()) return;
        return apiFetch<{ trackId: string | null }>('/v1/trial/song').then((song) => {
          if (gone || !song.trackId) return;
          rememberGuestSong(song.trackId);
          setTrialSong(song.trackId);
        });
      })
      .catch(() => undefined);
    return () => {
      gone = true;
    };
    // Once per arrival as a guest; a job started here sets `job` itself.
  }, [isGuest]);

  const startTrial = async () => {
    setSubmitting(true);
    setError(null);
    try {
      await startGuestTrial();
      await refreshMe();
      setAskTrial(false);
      await generate();
    } catch (err) {
      setError(t(messageFor(err).titleKey));
      setSubmitting(false);
    }
  };

  const submit = async () => {
    if (!canSubmit) return;
    if (!me) {
      if (trialOpen) {
        setAskTrial(true);
        return;
      }
      navigate(`/auth?next=${encodeURIComponent('/')}`);
      return;
    }
    await generate();
  };

  const generate = async () => {
    setSubmitting(true);
    setError(null);
    try {
      const res = await apiFetch<JobView & { deduplicated: boolean }>('/v1/generations', {
        method: 'POST',
        idempotencyKey: idemKey.current,
        body: {
          mode: 'simple',
          prompt: prompt.trim(),
          styles,
          instrumental,
          energy: 0.5,
          durationSeconds: SIMPLE_DURATION_SECONDS,
          visibility: 'private',
        },
      });
      setJob(res);
      // A guest has no entitlements to read; its one credit is on /v1/me.
      void (isGuest || !me ? refreshMe() : refreshEntitlements());
    } catch (err) {
      /*
       * The server's own English, printed to a Japanese or Chinese visitor.
       *
       * `err.message` here is the API's developer-facing text — "network
       * unreachable", "this idempotency key was already used for a different
       * request". Every other surface routes failures through `messageFor`,
       * which picks a translated line by error code. The landing page is the
       * first thing a new user touches, and it was the one place that did not.
       */
      const msg = messageFor(err);
      setError(t(msg.titleKey));
      /*
       * And rotate the key on a reuse conflict. The key is minted once per
       * mount, so without this a single 409 wedged this composer for good: the
       * body had changed, the server kept refusing the stale key, and no
       * amount of editing or re-pressing could ever produce a song again until
       * the page was reloaded. `Create` has always rotated here.
       */
      if (err instanceof ApiError && err.code === 'IDEMPOTENCY_KEY_REUSED') {
        idemKey.current = newIdempotencyKey();
      }
    } finally {
      setSubmitting(false);
    }
  };

  /**
   * Back to the composer after a failed take.
   *
   * The prompt is deliberately kept: the failure was not the writer's doing,
   * and the error copy for these codes says the credit was not spent and to
   * try again — which needs somewhere to try again from. A fresh idempotency
   * key is minted so the retry is a new request rather than a replay that
   * would be deduplicated onto the job that just failed.
   */
  const startAnother = () => {
    setJob(null);
    setError(null);
    idemKey.current = newIdempotencyKey();
  };

  /*
   * The wait view replaces the form in place, and the form is long: submitting
   * from its bottom left the page scrolled to where the button had been, so a
   * phone showed the empty end of the score and the step list, with the
   * title, the estimate and the queue card above the fold. A new job starts at
   * the top.
   */
  const shownJobId = job?.jobId ?? null;
  useEffect(() => {
    if (shownJobId) window.scrollTo({ top: 0 });
  }, [shownJobId]);

  // Poll the job to terminal state, then hand over to the song page.
  useEffect(() => {
    if (!job || ['done', 'failed'].includes(job.phase)) {
      if (job?.phase === 'done' && job.trackId) {
        // A guest has no library: this is how it finds its song again.
        if (me?.role === 'guest') rememberGuestSong(job.trackId);
        // The words became a song; coming back to an old description read as
        // if it had not been made. A failure keeps them, to try again.
        // Written to storage here as well as to state: the page goes to the
        // song on the next line and unmounts before the effect that saves
        // `prompt` would run, so state alone left the old words stored.
        setPrompt('');
        try {
          localStorage.setItem(DRAFT_KEY, '');
        } catch {
          /* private browsing */
        }
        navigate(`/song/${job.trackId}`, { replace: true });
      } else if (job?.phase === 'failed') {
        // A failed generation is refunded server-side. Without this the
        // composer still shows the pre-failure balance, and a user who was
        // down to their last credit is told to buy the one just returned.
        // A guest's balance is on /v1/me.
        void (me?.role === 'guest' ? refreshMe() : refreshEntitlements());
      }
      return;
    }

    let cancelled = false;
    if (polledJobId.current !== job.jobId) {
      polledJobId.current = job.jobId;
      pollDelay.current = 2000;
    }
    const tick = async () => {
      if (cancelled) return;
      try {
        const next = await apiFetch<JobView>(`/v1/jobs/${job.jobId}`);
        if (cancelled) return;
        setJob(next);
      } catch {
        /* transient poll failure */
      }
      if (cancelled) return;
      if (pollDelay.current < 10000) pollDelay.current = Math.min(pollDelay.current * 1.6, 10000);
      // Held in a ref, not a local: the previous shape lost this handle, so
      // cleanup could only ever clear the *first* timer. Every `setJob` then
      // re-ran the effect and started another chain beside the one still
      // running, and a surviving chain could revive a job the user had
      // already dismissed.
      pollTimer.current = setTimeout(tick, pollDelay.current);
    };
    pollTimer.current = setTimeout(tick, pollDelay.current);
    return () => {
      cancelled = true;
      if (pollTimer.current) clearTimeout(pollTimer.current);
    };
  }, [job, navigate, refreshEntitlements, refreshMe, me?.role]);


  // ---- generation state (real stages only, no fake progress) ----
  if (job) {
    const failed = job.phase === 'failed';
    const stepIdx = JOB_PHASES.indexOf(job.phase as (typeof JOB_PHASES)[number]);
    return (
      <div className="wait-page" aria-live="polite">
        <p className="eyebrow">{failed ? t('wait.failedEyebrow') : t('wait.eyebrow')}</p>
        <h1 className="wait-page__title">{failed ? t('wait.failedTitle') : t(phaseKey(job.phase))}</h1>
        <p className="muted wait-page__sub">{failed ? t(`job.failure.${job.failure ?? 'technical'}`) : etaText(job, t, { guest: isGuest })}</p>
        {!failed && job.phase !== 'queued' && <p className="small muted">{t('create.job.noCancel')}</p>}
        {failed && <JobOutcome job={job} />}

        {/* Their own description, being written to tape. The written region is
            the job's real phase — nothing here moves on a timer. */}
        <Score
          text={job.prompt}
          progress={failed ? undefined : fractionOfPhase(job.phase)}
          className="wait-page__score"
          height={200}
          label={t('wait.scoreAria')}
        />

        <QueueStatus job={job} onUpdate={setJob} onCancelled={startAnother} />

        <ol className="wait-page__rail">
          {JOB_PHASES.map((phase, i) => (
            <li
              key={phase}
              className={i < stepIdx ? 'is-done' : i === stepIdx ? 'is-current' : 'is-future'}
              aria-current={i === stepIdx ? 'step' : undefined}
            >
              <span className="status-dot" aria-hidden="true" />
              {t(`create.phase.${phase}`)}
            </li>
          ))}
        </ol>

        {!failed && <WaitLyrics job={job} />}

        <div className="wait-page__actions">
          {failed && (
            <button type="button" className="btn btn--primary" onClick={startAnother}>
              {t('wait.tryAgain')}
            </button>
          )}
          {!isGuest && (
            <Link to="/library" className="btn">
              {t('wait.goLibrary')}
            </Link>
          )}
        </div>
      </div>
    );
  }

  return (
    <div className="stack">
      {me && <OpenGenerations onResume={setJob} />}
      {me && <UnfinishedGenerations withinHours={24} />}
      <NewYearCountdown />
      {!IOS_BUILD && season && <GiftEntry season={season} />}
      <section className="hero">
        <PaperHeadphones className="hero__art" />
        <div className="hero__copy">
          <h1 className="hero__title">
            {t('hero.slogan1')}
            <br />
            {t('hero.slogan2')}
          </h1>
          <p className="hero__intro">{t('hero.intro')}</p>

          {isGuest && trialSong && (
            <div className="trial-song panel">
              <span>{t('trial.song.ready')}</span>
              <Link to={`/song/${trialSong}`} className="btn btn--primary btn--sm">
                {t('trial.song.open')}
              </Link>
            </div>
          )}

          <div className="composer panel">
            <label htmlFor="home-prompt">{t('composer.label')}</label>
            <textarea
              id="home-prompt"
              ref={promptRef}
              value={prompt}
              // The studio's limit, counted the same way (UX audit #32: 400 here, 500 there).
              onChange={(e) => setPrompt(clampToCodePoints(e.target.value, PROMPT_MAX_CODEPOINTS))}
              placeholder={t('composer.placeholder')}
              aria-describedby="home-prompt-format home-prompt-count"
            />
            <div className="composer__meta">
              <span id="home-prompt-format">
                {/* A trial song is a minute long (docs/GROWTH_SPEC.md): say so, not 2:00. */}
                {t(trialOpen || isGuest ? 'composer.formatTrial' : 'composer.format', {
                  mode: instrumental ? t('composer.instrumental') : t('composer.vocals'),
                })}
              </span>
              <span className="composer__meta-end">
                <span id="home-prompt-count" className="num">
                  {codePointLength(prompt)} / {PROMPT_MAX_CODEPOINTS}
                </span>
                {written && (
                  <button
                    type="button"
                    className="composer__clear"
                    onClick={() => {
                      setPrompt('');
                      promptRef.current?.focus();
                    }}
                  >
                    {t('create.clear')}
                  </button>
                )}
              </span>
            </div>

            <div className="chips" role="group" aria-label={t('composer.feedback')}>
              {MOOD_KEYS.map((mood) => (
                <button
                  key={mood}
                  type="button"
                  className="chip chip--mood"
                  aria-pressed={activeMood === mood}
                  onClick={() => pickMood(mood)}
                >
                  {t(`mood.${mood}`)}
                </button>
              ))}
            </div>

            <div className="composer__vocal">
              <div className="seg" role="group" aria-label={t('composer.vocalMode')}>
                <button
                  type="button"
                  className={`seg__btn${!instrumental ? ' is-active' : ''}`}
                  aria-pressed={!instrumental}
                  onClick={() => setInstrumental(false)}
                >
                  {t('composer.vocals')}
                </button>
                <button
                  type="button"
                  className={`seg__btn${instrumental ? ' is-active' : ''}`}
                  aria-pressed={instrumental}
                  onClick={() => setInstrumental(true)}
                >
                  {t('composer.instrumental')}
                </button>
              </div>
              {/* Going on in the fuller editor: what is written here goes with it. */}
              <Link
                to={homeDraft ? '/create?from=home' : '/create'}
                state={homeDraft ? { fromHome: homeDraft } : undefined}
                onClick={() => { if (homeDraft) rememberHomeComposerDraft(homeDraft); }}
                className="composer__advanced"
              >
                {t('composer.advanced')}
              </Link>
            </div>

            <div className="composer__row">
              <span className="composer__cost">
                {outOfCredits ? (
                  t(isGuest ? 'trial.used' : 'composer.outOfCredits')
                ) : isGuest || trialOpen ? (
                  t('trial.hint')
                ) : me ? (
                  <>{t('composer.cost')} · {t('composer.credits', { n: credits })}</>
                ) : (
                  t('composer.signInNote')
                )}
              </span>
              {outOfCredits && isGuest ? (
                // A trial's one song is made; the next is an account's.
                <Link to="/auth?next=%2F" className="btn btn--primary">
                  {t('trial.next')}
                </Link>
              ) : outOfCredits ? (
                // The draft is already in localStorage, so it survives the
                // trip to checkout and back; say so, or nobody risks leaving.
                <Link to="/pricing?from=/" className="btn btn--primary">
                  {t('composer.getCredits')}
                  <span aria-hidden="true">↗</span>
                </Link>
              ) : (
                <button type="button" className="btn btn--primary" onClick={submit} disabled={!canSubmit}>
                  {t(submitting ? 'composer.submitting' : trialOpen || isGuest
                    ? 'composer.trySong' : me ? 'composer.submit' : 'composer.signInToCreate')}
                  <span aria-hidden="true">↗</span>
                </button>
              )}
            </div>
            {askTrial && !me && <TrialAsk busy={submitting} onStart={() => void startTrial()} onCancel={() => setAskTrial(false)} />}
            <p className="composer__feedback" aria-live="polite">
              {error ??
                (outOfCredits
                  ? t(isGuest ? 'trial.draftKept' : 'composer.draftKept')
                  : feedbackKey
                  ? t(feedbackKey.key, feedbackKey.params)
                  : instrumental
                    ? t('composer.instrumentalHint')
                    : t('composer.vocalsHint'))}
            </p>
          </div>

          {/* The score echoes what is typed above it. It used to sit between the
              headline and the composer, and at 180px it was what pushed the
              composer below the fold (and under the player bar) on a laptop. */}
          <PromptWave text={prompt} ghost={t('composer.placeholder')} />
        </div>

      </section>

      {/*
        A song for somebody (docs/GIFT_AND_SHARE_SPEC.md). It lived only behind
        a switch at the top of /create, which nobody on the home page ever
        sees. /create is behind sign-in, and the guard carries ?gift=1 through
        it. Not in the iOS build, which cannot generate. In a holiday season
        it moves above the hero instead (docs/HOLIDAY_SPEC.md).
      */}
      {recent && recent.length > 0 && (
        <section className="studio__recent home__recent" aria-labelledby="home-recent-heading">
          <div className="studio__recent-head">
            <h2 id="home-recent-heading">{t('create.recent.title')}</h2>
            <Link to="/library" className="studio__recent-all">
              {t('create.recent.all')}
            </Link>
          </div>
          <div className="studio__recent-row">
            {recent.map((song, i) => (
              <SongCard key={song.trackId} song={song} queue={recent} index={i} onRemove={(id) => setRecent((r) => r?.filter((x) => x.trackId !== id) ?? null)} />
            ))}
          </div>
        </section>
      )}

      {!IOS_BUILD && (
        <MvEntry
          latest={recent?.[0]?.trackId ?? null}
          trialOpen={trialOpen}
          photosEnabled={runtime?.features.photoVideoEnabled === true || runtime?.features.photoVideoPreview === true}
          onCompose={() => promptRef.current?.focus()}
        />
      )}

      {!IOS_BUILD && !season && <GiftEntry season={null} />}

      {/* Air composition: a static page beside this app (apps/air), so a plain
          link, not a router one. Not in the iOS build, which does not carry it. */}
      {!IOS_BUILD && (
        <section className="air-entry" aria-labelledby="air-entry-heading">
          <div className="air-entry__text">
            <span className="air-entry__kicker">{t('home.air.kicker')}</span>
            <h2 id="air-entry-heading">{t('home.air.title')}</h2>
            <p>{t('home.air.body')}</p>
            <a className="btn btn--primary air-entry__go" href="/air/index.html">
              {t('home.air.cta')}
            </a>
          </div>
          <AirVignette />
        </section>
      )}

    </div>
  );
}

/**
 * "Write one for somebody", or in a holiday season the season's own version
 * of it: its words, its occasion carried into /create, and the tag dressed
 * as a present or a New Year card (docs/HOLIDAY_SPEC.md).
 */
function GiftEntry({ season }: { season: Season | null }) {
  const { t } = useI18n();
  const occasion = season === 'xmas' ? 'christmas' : season === 'newyear' ? 'new_year' : null;
  // Literal keys, so check:i18n sees each one in use.
  const copy =
    season === 'xmas'
      ? { kicker: 'holiday.xmas.kicker', title: 'holiday.xmas.title', body: 'holiday.xmas.body', line: 'gift.line.christmas', cta: 'holiday.cta' }
      : season === 'newyear'
        ? { kicker: 'holiday.newyear.kicker', title: 'holiday.newyear.title', body: 'holiday.newyear.body', line: 'gift.line.new_year', cta: 'holiday.cta' }
        : { kicker: 'home.gift.kicker', title: 'home.gift.title', body: 'home.gift.body', line: 'gift.line.birthday', cta: 'home.gift.cta' };
  return (
    <section className={`gift-entry${season ? ` gift-entry--${season}` : ''}`} aria-labelledby="gift-entry-heading">
      <div className="gift-entry__text">
        <span className="gift-entry__kicker">{t(copy.kicker)}</span>
        <h2 id="gift-entry-heading">{t(copy.title)}</h2>
        <p>{t(copy.body)}</p>
        <Link className="btn btn--primary" to={occasion ? `/create?gift=1&occasion=${occasion}` : '/create?gift=1'}>
          {t(copy.cta)}
        </Link>
      </div>
      {season ? (
        /*
         * In season: Codex's illustration (a present, a nengajo) beside a plate
         * the page draws, which grows with the words. A fixed plate inside the
         * picture held 96 px, and 「あけましておめでとう」 needs 246.
         */
        <div className="gift-entry__tag gift-entry__tag--art" aria-hidden="true">
          <img className="gift-entry__art" src={`/holiday/tag-${season}-art.svg`} width={110} height={120} alt="" />
          <div className="gift-entry__plate">
            <span>{t('home.gift.tagTo')}</span>
            <strong>{t(copy.line)}</strong>
          </div>
        </div>
      ) : (
        <div className="gift-entry__tag" aria-hidden="true">
          <span>{t('home.gift.tagTo')}</span>
          <strong>{t(copy.line)}</strong>
        </div>
      )}
    </section>
  );
}

/**
 * The song as a video, from the home page (the product owner could not find
 * it: it lived on each song's page). With a song to hand, one tap opens the
 * latest with the video ready, or the library to pick another; without one,
 * it says the song comes first and goes back to the composer.
 */
function MvEntry({ latest, trialOpen, photosEnabled, onCompose }: {
  latest: string | null;
  trialOpen: boolean;
  photosEnabled: boolean;
  onCompose: () => void;
}) {
  const { t } = useI18n();
  return (
    <section className="gift-entry mv-entry" aria-labelledby="mv-entry-heading">
      <div className="gift-entry__text">
        <h2 id="mv-entry-heading">{t('home.mv.title')}</h2>
        <p>{t(photosEnabled ? 'home.mv.body' : 'home.mv.coverOnly')}</p>
        <div className="mv-entry__actions">
          {latest ? (
            <>
              <Link className="btn btn--primary" to={`/song/${latest}?video=1`}>
                {t('home.mv.latest')}
              </Link>
              <Link className="btn" to="/library?video=1">
                {t('home.mv.pick')}
              </Link>
            </>
          ) : (
            <button
              type="button"
              className="btn btn--primary"
              onClick={() => {
                window.scrollTo({ top: 0, behavior: 'smooth' });
                onCompose();
              }}
            >
              {t(trialOpen ? 'home.mv.firstTrial' : 'home.mv.first')}
            </button>
          )}
        </div>
      </div>
      <div className="mv-entry__phone" aria-hidden="true">
        <span className="mv-entry__line">{t('home.mv.sampleLine')}</span>
        <span className="mv-entry__play">▶</span>
      </div>
    </section>
  );
}
