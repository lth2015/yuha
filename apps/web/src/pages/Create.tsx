import { clearHomeComposerDraft, readHomeComposerDraft, type HomeComposerDraft } from '../lib/home-composer-handoff';
import { JobOutcome, OpenGenerations, QueueStatus, UnfinishedGenerations, WaitLyrics, etaText } from '../components/GenerationQueue';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import {
  DEDICATION_NOTE_MAX,
  DEDICATION_TO_MAX,
  ENERGY_LEVELS,
  LYRICS_MAX_CODEPOINTS,
  OCCASIONS,
  type Occasion,
  MAX_STYLE_TAGS,
  PROMPT_MAX_CODEPOINTS,
  SONG_DURATIONS,
  TITLE_MAX_CODEPOINTS,
  STYLE_TAG_MAX_LENGTH,
  type GenerationDraft,
  type JobView,
  type TrackView,
  type VoiceChoice,
} from '@yuha/contracts';
import { ApiError, apiFetch, newIdempotencyKey } from '../lib/api';
import type { LyricDraftResponse } from '@yuha/contracts';
import { clampToCodePoints, codePointLength } from '../lib/codepoints';
import { FIELDS_IN_MORE_PANEL, focusFieldFor } from '../lib/messages';
import { useI18n } from '../lib/i18n';
import { LineRewrite } from '../components/LineRewrite';
import { LyricMeter } from '../components/LyricMeter';
import { LyricVersions } from '../components/LyricVersions';
import { startersFor } from '../lib/scenes';
import { applyCreateLink } from '../lib/create-link';
import { STYLE_PRESETS, styleLabel } from '../lib/style-label';
import { airPrefillPlan, withDraftedLyrics } from '../lib/air-prefill';
import { JOB_PHASES as PHASE_STEPS, fractionOfPhase } from '../lib/phases';
import { forgetGiftOrigin, giftEvent, giftOrigin } from '../lib/gift';
import { Score } from '../components/Score';
import { PromptWave } from '../components/PromptWave';
import { scoreTextForJob } from '../lib/score-text';
import { useSession } from '../lib/session';
import { ErrorNotice, Loading } from '../components/common';
import { SongCard } from '../components/SongCard';
import { PaperNotebook } from '../components/PaperArt';

/**
 * A failed submission, shown where the creator is looking.
 *
 * `ErrorNotice` used to sit at the top of this page, above the score and the
 * whole composer. On a filled-in form the submit button is a screenful or more
 * below that, so a rejected generation looked exactly like a dead button:
 * nothing moved anywhere near the pointer. That is not hypothetical — an
 * expired session answered 401, the notice rendered off-screen, and the
 * report that came back was "点击生成没有响应".
 *
 * `role="alert"` on the notice was already announcing this to screen readers.
 * This is the sighted half of the same job: put it beside the button, and
 * bring it into view for the case where the form is long enough that even
 * "beside the button" is below the fold.
 */
function SubmitError({ error }: { error: unknown }) {
  const box = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!error) return;
    const still = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    box.current?.scrollIntoView({ behavior: still ? 'auto' : 'smooth', block: 'center' });
  }, [error]);

  if (!error) return null;
  return (
    <div ref={box} className="studio__submit-error">
      <ErrorNotice error={error} />
    </div>
  );
}

const DRAFT_KEY = 'sonare.draft';

interface Draft {
  title: string;
  prompt: string;
  /**
   * Who writes the words.
   *
   * Lyrics used to live inside "more settings", collapsed, next to visibility
   * and energy — sorted by how advanced the control is rather than by what the
   * writer came to do. It is the one input the product has real control over,
   * and the capability was invisible unless you opened a drawer. This makes the
   * choice itself visible; the box only appears once it has been made.
   */
  lyricsBy: 'ai' | 'me';
  lyrics: string;
  styles: string[];
  voice: VoiceChoice;
  instrumental: boolean;
  energy: number;
  durationSeconds: 30 | 60 | 120 | 180 | 240 | 'auto';
  visibility: 'private' | 'public';
  /** A song for somebody (docs/GIFT_AND_SHARE_SPEC.md): who, why, and a line for them. */
  gift: boolean;
  giftTo: string;
  /**
   * No default: a preselected 「生日」 labelled an anniversary song
   * 「お誕生日おめでとう」 on its page and on its X card, because nobody
   * changes a choice that already looks made.
   */
  giftOccasion: Occasion | null;
  giftNote: string;
}

/** What "clear" empties: what was written, not how this person likes to make songs. */
const CLEARED_CONTENT: Pick<Draft, 'title' | 'prompt' | 'lyrics' | 'gift' | 'giftTo' | 'giftOccasion' | 'giftNote' | 'lyricsBy'> = {
  title: '',
  prompt: '',
  lyrics: '',
  lyricsBy: 'ai',
  gift: false,
  giftTo: '',
  giftOccasion: null,
  giftNote: '',
};

const DEFAULT_DRAFT: Draft = {
  title: '',
  prompt: '',
  lyricsBy: 'ai',
  lyrics: '',
  styles: [],
  voice: 'auto',
  instrumental: false,
  energy: 0.5,
  durationSeconds: 120,
  visibility: 'private',
  gift: false,
  giftTo: '',
  giftOccasion: null,
  giftNote: '',
};

/**
 * Section markers offered as one-tap inserts.
 *
 * The label is the creator's own language and the marker is written in it —
 * a Chinese creator gets `[副歌]`, which is what they then see on the song
 * page. The music model is given the English tag instead; `withCanonicalSections`
 * does that translation at the wire, so the two needs never have to agree.
 */
const SECTION_PRESETS = ['intro', 'verse', 'chorus', 'bridge', 'rap', 'interlude'] as const;


/**
 * Four ways in, for the creator who opened this page with nothing in mind.
 *
 * The scenes are the four the intent schema actually knows
 * (`night_walk | daily_log | outfit | gaming`), not four invented for the UI:
 * a preset that describes something the model has no category for would be a
 * promise the pipeline cannot keep.
 *
 * Each one fills the description, the styles, the length and the vocal mode
 * together, because those are the four decisions that stop someone who has
 * never made a song before — and a half-filled form is not an on-ramp.
 */
const PRESETS: Array<{
  nameKey: string;
  promptKey: string;
  styles: string[];
  durationSeconds: Draft['durationSeconds'];
  instrumental: boolean;
}> = [
  // The keys are spelled out rather than built from a short id on purpose:
  // `scripts/check-i18n.mjs` proves every key a file uses is defined in all
  // three dictionaries, and it can only do that for keys it can see.
  {
    nameKey: 'create.presets.nightWalk.name',
    promptKey: 'create.presets.nightWalk.prompt',
    styles: ['lofi', 'ambient'],
    durationSeconds: 120,
    instrumental: true,
  },
  {
    nameKey: 'create.presets.commute.name',
    promptKey: 'create.presets.commute.prompt',
    styles: ['acoustic', 'pop'],
    durationSeconds: 60,
    instrumental: false,
  },
  {
    nameKey: 'create.presets.outfit.name',
    promptKey: 'create.presets.outfit.prompt',
    styles: ['trap', 'hyperpop'],
    durationSeconds: 30,
    instrumental: false,
  },
  {
    nameKey: 'create.presets.gaming.name',
    promptKey: 'create.presets.gaming.prompt',
    styles: ['synthwave', 'dnb'],
    durationSeconds: 120,
    instrumental: true,
  },
];

const VOICES: VoiceChoice[] = ['auto', 'female', 'male', 'duet', 'choir'];

const DURATIONS: Array<{ value: Draft['durationSeconds']; label: string }> = [
  { value: 'auto', label: '' },
  { value: 30, label: '0:30' },
  { value: 60, label: '1:00' },
  { value: 120, label: '2:00' },
  { value: 180, label: '3:00' },
  { value: 240, label: '4:00' },
];

/** Older drafts inferred the lyric-writing choice from whether the field held words. */
function normaliseDraft(saved: Partial<Draft>): Draft {
  const draft = { ...DEFAULT_DRAFT, ...saved };
  if (draft.lyrics.trim() && !saved.lyricsBy) draft.lyricsBy = 'me';
  if (!draft.gift) draft.giftOccasion = null;
  return draft;
}

function readStudioDraft(): { draft: Draft; previous: Draft | null } {
  try {
    const raw = localStorage.getItem(DRAFT_KEY);
    if (raw) {
      const { previousStudioDraft, ...draft } = JSON.parse(raw) as Partial<Draft> & {
        previousStudioDraft?: Draft;
      };
      return { draft: normaliseDraft(draft), previous: previousStudioDraft ? normaliseDraft(previousStudioDraft) : null };
    }
  } catch {
    // An unreadable draft falls back to the blank studio.
  }
  return { draft: DEFAULT_DRAFT, previous: null };
}

function readStoredDraft(): Draft {
  return readStudioDraft().draft;
}

/**
 * How many of the folded-away settings the creator has actually moved. Shown
 * on the closed disclosure, because progressive disclosure must hide controls
 * without hiding *state*: a folded panel holding a non-default setting that
 * the page gives no sign of is a worse failure than the long form it replaced.
 */
/**
 * A finished job's settings as a draft, for 「再试一次」 (docs/TASK_RECOVERY_SPEC.md).
 * The stored duration is the length the song was fitted to, so a song asked
 * for as `auto` comes back as the length it was given.
 */
function draftFromJob(d: GenerationDraft): Draft {
  const duration = SONG_DURATIONS.find((n) => n === d.durationSeconds) ?? DEFAULT_DRAFT.durationSeconds;
  return {
    ...DEFAULT_DRAFT,
    title: d.title ?? '',
    prompt: d.prompt,
    lyricsBy: d.mode === 'custom' && d.lyrics ? 'me' : 'ai',
    lyrics: d.lyrics ?? '',
    styles: d.styles,
    voice: d.voice,
    instrumental: d.instrumental,
    energy: d.energy,
    durationSeconds: duration,
    visibility: d.visibility,
    gift: Boolean(d.dedication),
    giftTo: d.dedication?.to ?? '',
    giftOccasion: d.dedication?.occasion ?? null,
    giftNote: d.dedication?.note ?? '',
  };
}

/** Whether a draft holds anything somebody wrote, so replacing it would lose work. */
function hasWriting(d: Draft): boolean {
  return [d.title, d.prompt, d.lyrics, d.giftTo, d.giftNote].some((v) => v.trim() !== '');
}

function advancedTouched(d: Draft): number {
  let n = 0;
  if (d.title.trim()) n += 1;
  // Lyrics are not in this panel any more; counting them here would put a
  // badge on a drawer that no longer holds what the badge is about.
  if (d.energy !== DEFAULT_DRAFT.energy) n += 1;
  if (d.visibility !== DEFAULT_DRAFT.visibility) n += 1;
  return n;
}

/**
 * The Create studio.
 *
 * One column, and the score above it: the same band the home composer and the
 * waiting screen draw, reading the description as music while it is written.
 * The page it replaces was a two-column form with a sticky summary that
 * restated the controls sitting a few centimetres to its left.
 *
 * Description, style, length and vocals stand alone; title, your own lyrics,
 * energy and visibility fold away. `mode` is no longer a tab the creator has
 * to understand — the server reads it for exactly one thing, whether to pass
 * lyrics through, so it is derived from whether there are lyrics to pass.
 *
 * One credit = one song, shown before submission; the idempotency key is
 * minted when the form is first filled and reused for every retry of that
 * submission, so a double click cannot double charge.
 */
export default function Create() {
  const navigate = useNavigate();
  const { t, lang } = useI18n();
  const [params, setParams] = useSearchParams();
  const editTrackId = params.get('edit');
  const resumeJobId = params.get('job');
  /** 「再试一次」: a finished job whose settings fill the form (docs/TASK_RECOVERY_SPEC.md). */
  const retryJobId = params.get('retry');
  const { me, entitlements, refreshEntitlements, runtime } = useSession();
  /**
   * A sketch from Air composition (`?air=`, lib/air-prefill.ts), decided once
   * at mount, before the draft, so the draft's own lazy initializer can take
   * it: no effect races the save below. `edit` and `job` win over it.
   */
  const [air] = useState(() => (editTrackId || resumeJobId || retryJobId ? ({ kind: 'none' } as const) : airPrefillPlan(params.get('air'), readStoredDraft(), t)));
  const [airNotice, setAirNotice] = useState(() => (air.kind === 'fill' ? 'filled' : air.kind === 'none' ? null : air.kind));
  /** The draft the sketch replaced, held so the banner can give it back. Read before the save below overwrites it. */
  const [setAside, setSetAside] = useState<Draft | null>(() => (air.kind === 'fill' && air.setAside ? readStoredDraft() : null));
  /** Set once a job's settings have filled the form; the banner says so and offers the draft they replaced. */
  const [retried, setRetried] = useState(false);
  /**
   * A sung sketch asks for its lyrics to be written now (POST /v1/lyrics/draft),
   * so they are in the box to read and edit before anything is generated. When
   * that cannot happen (the day's drafts are used, or the model fails), the
   * lyrics are still written from the description at generation, as before.
   */
  const [airLyrics, setAirLyrics] = useState<'writing' | 'done' | 'limit' | 'failed' | null>(() =>
    air.kind === 'fill' && !air.fields.instrumental ? 'writing' : null,
  );
  /**
   * Hydrated lazily — see the note on the home composer. Loading in one effect
   * while saving in another keyed on the value means the save runs on mount
   * holding DEFAULT_DRAFT and writes it over the stored draft. Here it was
   * worse than losing the draft: the overwrite is valid JSON, so the next
   * mount restores it and the creator's work silently becomes the defaults.
   */
  const location = useLocation();
  const [mounted] = useState(() => {
    const stored = readStudioDraft();
    const start = editTrackId ? DEFAULT_DRAFT : air.kind === 'fill' ? { ...DEFAULT_DRAFT, ...air.fields } : stored.draft;
    const fromHome = params.get('from') === 'home';
    const state = location.state as { fromHome?: HomeComposerDraft } | null;
    const homeDraft = fromHome && !editTrackId && air.kind !== 'fill'
      ? state?.fromHome ?? readHomeComposerDraft()
      : null;
    if (!homeDraft || (start.prompt === homeDraft.prompt && start.instrumental === homeDraft.instrumental
      && JSON.stringify(start.styles) === JSON.stringify(homeDraft.styles))) {
      return { start, replaced: stored.previous, fromHome };
    }

    return {
      start: { ...DEFAULT_DRAFT, ...homeDraft },
      replaced: JSON.stringify(start) === JSON.stringify(DEFAULT_DRAFT) ? stored.previous : start,
      fromHome,
    };
  });
  const [replacedDraft, setReplacedDraft] = useState<Draft | null>(mounted.replaced);
  const consumeHomeDraft = useRef(mounted.fromHome);
  const [draft, setDraft] = useState<Draft>(() => {
    const start = mounted.start;
    // `?gift=1` is where "write one for somebody too" on a received song leads;
    // the holiday banner adds `&occasion=christmas` (docs/HOLIDAY_SPEC.md).
    // `?gift=1&occasion=` and `?starter=` (lib/create-link.ts).
    return editTrackId ? start : applyCreateLink(start, params, t);
  });
  /**
   * In season, a gift with no occasion yet starts on the season's own
   * (docs/HOLIDAY_SPEC.md). Chosen when the season is known, not as a fixed
   * default: a fixed 「生日」 once sent an anniversary song out with a
   * birthday greeting on it.
   */
  const season = runtime?.season ?? null;
  useEffect(() => {
    if (!season || !draft.gift || draft.giftOccasion || editTrackId) return;
    setDraft((d) => ({ ...d, giftOccasion: season === 'xmas' ? 'christmas' : 'new_year' }));
  }, [season, draft.gift, draft.giftOccasion, editTrackId]);
  const starterKeys = startersFor(draft.gift ? draft.giftOccasion : null);
  const writesOwnLyrics = draft.lyricsBy === 'me' && !draft.instrumental;
  const [more, setMore] = useState(() => advancedTouched(mounted.start) > 0);
  const [job, setJob] = useState<JobView | null>(null);
  const [result, setResult] = useState<TrackView | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [submitting, setSubmitting] = useState(false);
  const [editSource, setEditSource] = useState<(TrackView & { lyrics: string | null }) | null>(null);
  /**
   * The creator's last few songs, under the composer.
   *
   * `null` means "not answered yet" and an empty array means "answered, and
   * there are none" — the strip renders in neither case, so a first-time
   * creator never sees an empty shelf and a returning one never sees it flash
   * in. The library's own empty state is the place that speaks for zero songs.
   */
  const [recent, setRecent] = useState<TrackView[] | null>(null);
  const [instructions, setInstructions] = useState('');
  /**
   * The song's lyrics in the re-create editor (/create?edit=): shown, editable,
   * with the studio's lyric tools. They used to be invisible here — the only
   * way to change a word was to describe the change and let the model guess.
   */
  const [editLyrics, setEditLyrics] = useState('');
  const editLyricsRef = useRef<HTMLTextAreaElement>(null);
  const [editCaretLine, setEditCaretLine] = useState<number | null>(null);
  const [styleInput, setStyleInput] = useState('');
  const lyricsRef = useRef<HTMLTextAreaElement>(null);
  /** The job this draft was sent as, so finishing it clears the draft and nothing else does. */
  const submittedFromDraft = useRef<string | null>(null);
  /** What "clear" took away, for one undo. */
  const [cleared, setCleared] = useState<Partial<Draft> | null>(null);
  const clearContent = () => {
    setCleared({
      title: draft.title, prompt: draft.prompt, lyrics: draft.lyrics, lyricsBy: draft.lyricsBy,
      gift: draft.gift, giftTo: draft.giftTo, giftOccasion: draft.giftOccasion, giftNote: draft.giftNote,
    });
    setDraft((d) => ({ ...d, ...CLEARED_CONTENT }));
  };
  // The line the cursor is on in the lyrics box, for "other ways to say it" (docs/LYRIC_LINE_SPEC.md).
  const [caretLine, setCaretLine] = useState<number | null>(null);
  const noteCaret = (el: HTMLTextAreaElement) => setCaretLine(el.value.slice(0, el.selectionStart).split('\n').length - 1);
  const idemKey = useRef<string>(newIdempotencyKey());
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
  const credits = entitlements?.availableUnits ?? me?.creditsAvailable ?? 0;

  useEffect(() => {
    if (!editTrackId) return;
    // Editing loads the source song so the studio can name it and state what
    // the rewrite will keep. Nothing is submitted until the creator writes
    // instructions and confirms the credit.
    apiFetch<TrackView & { lyrics: string | null }>(`/v1/tracks/${editTrackId}`)
      .then((src) => {
        setEditSource(src);
        setEditLyrics(src.lyrics ?? '');
      })
      .catch((err) => setError(err));
  }, [editTrackId]);

  /**
   * Ending a rewrite session, however it ends.
   *
   * `/create?edit=X` → `/create` is the same route, so React Router does not
   * remount and the lazy initializer does not re-run: the component keeps the
   * DEFAULT_DRAFT it chose because an edit id was present at mount. A ref used
   * to guard the save effect instead, and it outlived the edit id — so leaving
   * the rewrite surface by any route other than its own button left the
   * composer showing an empty form while the real draft sat in storage, and
   * every keystroke after that was silently dropped. Reproduced before fixing:
   * type on /create after an edit session and nothing is written.
   */
  useEffect(() => {
    if (editTrackId || !editSource) return;
    setEditSource(null);
    setInstructions('');
    setDraft(readStoredDraft());
  }, [editTrackId, editSource]);

  useEffect(() => {
    // Guarded on `editSource` rather than a ref: it is state, so it clears in
    // the same commit that restores the draft, and no render can slip through
    // holding the rewrite session's empty draft with the guard already down.
    if (editTrackId || editSource) return;
    try {
      const stored = replacedDraft ? { ...draft, previousStudioDraft: replacedDraft } : draft;
      localStorage.setItem(DRAFT_KEY, JSON.stringify(stored));
    } catch {
      // Keep the handoff available on reload when the studio draft could not be saved.
      return;
    }
    if (consumeHomeDraft.current) {
      consumeHomeDraft.current = false;
      clearHomeComposerDraft();
      const next = new URLSearchParams(location.search);
      next.delete('from');
      navigate({ pathname: location.pathname, search: next.toString() }, { replace: true, state: null });
    }
  }, [draft, replacedDraft, editTrackId, editSource, location.pathname, location.search, navigate]);

  const patch = useCallback((p: Partial<Draft>) => setDraft((d) => ({ ...d, ...p })), []);

  // Once per arrival: a ref, because development mode runs effects twice.
  const lyricsAsked = useRef(false);
  /** Set when the creator restores the draft the sketch replaced: lyrics arriving after that are not theirs. */
  const lyricsDropped = useRef(false);
  useEffect(() => {
    if (air.kind !== 'fill' || air.fields.instrumental || lyricsAsked.current) return;
    lyricsAsked.current = true;
    apiFetch<LyricDraftResponse>('/v1/lyrics/draft', {
      method: 'POST',
      body: {
        prompt: air.fields.prompt,
        styles: draft.styles,
        durationSeconds: draft.durationSeconds,
      },
    })
      .then((res) => {
        if (lyricsDropped.current) return;
        setDraft((d) => withDraftedLyrics(d, res.lyrics));
        setAirLyrics('done');
      })
      .catch((err) => setAirLyrics(err instanceof ApiError && err.code === 'RATE_LIMITED' ? 'limit' : 'failed'));
    // Mount only: `air` and the draft's first values are what this arrival asked for.
  }, []);

  // The sketch is in the draft (or declined) now: drop it from the address, so a
  // reload cannot fill the form over the creator's edits.
  useEffect(() => {
    if (!params.has('air')) return;
    setParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        next.delete('air');
        return next;
      },
      { replace: true },
    );
  }, [params, setParams]);

  /*
   * Anything still generating is in this list too: `/v1/tracks` orders by
   * creation and does not filter by state, so a take that is still running
   * appears at the front and `SongCard` renders its own progress. That is the
   * point — the page should show that something of yours is happening, not
   * just an empty form.
   *
   * A failure here is swallowed on purpose. This strip is context, not the
   * task; an error banner about it would sit next to a working composer and
   * claim the page is broken.
   */
  useEffect(() => {
    if (editTrackId || !me) return;
    let cancelled = false;
    apiFetch<{ items: TrackView[] }>('/v1/tracks?limit=4')
      .then((r) => {
        if (!cancelled) setRecent(r.items);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [editTrackId, me]);

  useEffect(() => {
    if (!resumeJobId || editTrackId || !me) return;
    let gone = false;
    apiFetch<JobView>(`/v1/jobs/${encodeURIComponent(resumeJobId)}`)
      .then((next) => { if (!gone) setJob(next); })
      .catch((err) => { if (!gone) setError(err); });
    return () => { gone = true; };
  }, [resumeJobId, editTrackId, me]);

  /*
   * 「再试一次」. The settings fill the form and nothing is submitted: the
   * creator reads them, may change them (a refused song usually needs other
   * words), and presses generate with the credit shown. A fresh idempotency
   * key, so the same settings make a new job instead of finding the failed
   * one. A draft with writing in it is set aside, not lost.
   */
  const draftNow = useRef(draft);
  draftNow.current = draft;
  useEffect(() => {
    if (!retryJobId || editTrackId || !me) return;
    let gone = false;
    apiFetch<GenerationDraft>(`/v1/jobs/${encodeURIComponent(retryJobId)}/draft`)
      .then((d) => {
        if (gone) return;
        const next = draftFromJob(d);
        const current = draftNow.current;
        setSetAside(hasWriting(current) && JSON.stringify(current) !== JSON.stringify(next) ? current : null);
        setDraft(next);
        setRetried(true);
        if (advancedTouched(next) > 0) setMore(true);
        setJob(null);
        setResult(null);
        setError(null);
        idemKey.current = newIdempotencyKey();
        setParams(
          (prev) => {
            const rest = new URLSearchParams(prev);
            rest.delete('retry');
            return rest;
          },
          { replace: true },
        );
      })
      .catch((err) => {
        if (!gone) setError(err);
      });
    return () => {
      gone = true;
    };
  }, [retryJobId, editTrackId, me, setParams]);

  /*
   * The wait view replaces the form in place, and the form is long: submitting
   * from its bottom left the page scrolled to where the button had been, so a
   * phone showed the empty end of the score and the step list, with the
   * title, the estimate and the queue card above the fold. A new job starts at
   * the top.
   */
  /*
   * Arrived from a music gift invitation's "I want to send a song too"
   * (docs/GIFT_INVITATION_PLAN.md): counted once on arrival, and once more if
   * a song comes of it — the question the invitation exists to answer.
   */
  useEffect(() => {
    const origin = giftOrigin();
    if (origin) giftEvent(origin, 'create_entered');
  }, []);
  const deliveredJob = job?.phase === 'done' ? job.jobId : null;
  useEffect(() => {
    const origin = giftOrigin();
    if (!deliveredJob || !origin) return;
    giftEvent(origin, 'song_completed');
    forgetGiftOrigin();
  }, [deliveredJob]);

  const shownJobId = job?.jobId ?? null;
  useEffect(() => {
    if (shownJobId) window.scrollTo({ top: 0 });
  }, [shownJobId]);

  // ---- job polling with backoff (no request is held open waiting for audio)
  useEffect(() => {
    if (!job || ['done', 'failed'].includes(job.phase)) {
      if (job?.phase === 'done' && job.trackId) {
        apiFetch<TrackView>(`/v1/tracks/${job.trackId}`)
          .then(setResult)
          .catch(() => undefined);
        // The words went into a song: the next one starts from a clean page.
        // Only a job sent from this draft — one resumed from elsewhere is not
        // what is in the boxes. Settings (length, styles, voice, visibility)
        // stay; they are how this person makes songs.
        if (submittedFromDraft.current === job.jobId) {
          submittedFromDraft.current = null;
          setDraft((d) => ({ ...d, ...CLEARED_CONTENT }));
        }
      } else if (job?.phase === 'failed') {
        // A failed generation is refunded server-side. Without this the studio
        // still shows the pre-failure balance, and a creator who was down to
        // their last credit is told to buy the one just returned to them.
        void refreshEntitlements();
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
        if (next.phase === 'done' && next.trackId) {
          void refreshEntitlements();
        }
      } catch {
        /* transient poll failure: keep trying with backoff */
      }
      if (cancelled) return;
      if (pollDelay.current < 10000) pollDelay.current = Math.min(pollDelay.current * 1.6, 10000);
      // Held in a ref so cleanup can reach the timer this chain is actually
      // waiting on; a local would leave every re-run's chain alive beside it.
      pollTimer.current = setTimeout(tick, pollDelay.current);
    };
    pollTimer.current = setTimeout(tick, pollDelay.current);
    return () => {
      cancelled = true;
      if (pollTimer.current) clearTimeout(pollTimer.current);
    };
  }, [job, refreshEntitlements]);

  const promptLength = codePointLength(draft.prompt);
  const lyricsLength = codePointLength(draft.lyrics);

  /**
   * The server reads `mode` for exactly one thing: whether to pass the
   * creator's lyrics to the text model (worker/pipeline). So it is that
   * question, not a tab — and instrumental songs have no lyrics to pass.
   */
  const mode: 'simple' | 'custom' =
    writesOwnLyrics && draft.lyrics.trim() ? 'custom' : 'simple';

  /*
   * The on-ramp gets out of the way once the creator writes their own words.
   *
   * A preset replaces the description outright, which is fine over an empty
   * box or over another preset, and destructive over something someone typed.
   * Rather than ask "are you sure" — this file already carries a scar from
   * silently overwriting a stored draft — the row is simply not offered once
   * the text is the creator's own. It comes back if they clear the box.
   */
  const showPresets = useMemo(
    () =>
      draft.prompt.trim().length === 0 ||
      PRESETS.some((preset) => draft.prompt === t(preset.promptKey)),
    [draft.prompt, t],
  );

  const editSung = !!editSource && editSource.vocalMode !== 'instrumental';
  const editLyricsChanged = editSung && editLyrics.trim() !== (editSource?.lyrics ?? '').trim() && editLyrics.trim().length > 0;

  const canSubmit = useMemo(() => {
    if (submitting || credits < 1) return false;
    if (editTrackId) return instructions.trim().length > 0 || editLyricsChanged;
    // Mirrors createGenerationRequest: simple mode requires a description,
    // custom mode is satisfied by the lyrics that made it custom, and a song
    // for somebody is described by who and why — but needs the who.
    if (draft.gift && (!draft.giftTo.trim() || !draft.giftOccasion)) return false;
    return mode === 'custom' || draft.prompt.trim().length > 0 || draft.gift;
  }, [submitting, credits, editTrackId, instructions, editLyricsChanged, mode, draft.prompt, draft.gift, draft.giftTo, draft.giftOccasion]);

  /*
   * Why the button is off, when it is off for something the writer can fix.
   *
   * `canSubmit` had three reasons and the button showed none of them: it simply
   * greyed out. With styles, length and voice all chosen it looks finished, so
   * the missing description is invisible and the only number in view is the
   * credit balance — which is how a full balance got read as a credit fault.
   * Submitting is blocked by one thing at a time, so one line is enough.
   *
   * Nothing is said while submitting (the label already says so) or at zero
   * credits (that branch swaps in a link to buy some, with its own note).
   */
  const blockedReason = useMemo(() => {
    if (submitting || credits < 1 || canSubmit) return null;
    if (editTrackId) return editSung ? 'create.needChangeOrLyrics' : 'create.needInstructions';
    // A gift with nobody named said "describe the song" — about a field that
    // was not what was missing.
    if (draft.gift && !draft.giftTo.trim()) return 'create.needGiftTo';
    if (draft.gift && !draft.giftOccasion) return 'create.needOccasion';
    return 'create.needPrompt';
  }, [submitting, credits, canSubmit, editTrackId, editSung, draft.gift, draft.giftTo, draft.giftOccasion]);

  const promptAtLimit = promptLength >= PROMPT_MAX_CODEPOINTS;
  const lyricsAtLimit = lyricsLength >= LYRICS_MAX_CODEPOINTS;

  /*
   * Which field a refusal is about.
   *
   * The server names the rule it applied; the field follows from that. Without
   * this a refusal was a paragraph above the button and nothing else — the
   * reader had to work out which of two long text areas it meant, after
   * scrolling back up to find them. `lyrics.tooLong` is the only hint that can
   * only mean the lyrics; every other rule runs over whichever field tripped
   * it, and the description is the one in view, so it is the better default.
   */
  const toggleStyle = (style: string) => {
    setDraft((d) => ({
      ...d,
      styles: d.styles.includes(style)
        ? d.styles.filter((s) => s !== style)
        : [...d.styles, style].slice(0, MAX_STYLE_TAGS),
    }));
  };

  const customStyles = draft.styles.filter((s) => !STYLE_PRESETS.includes(s));
  const stylesFull = draft.styles.length >= MAX_STYLE_TAGS;

  const addStyle = () => {
    // Collapse internal runs of space so "city  pop" and "city pop" are one tag.
    const tag = styleInput.trim().replace(/\s+/gu, ' ').slice(0, STYLE_TAG_MAX_LENGTH);
    setStyleInput('');
    if (!tag || stylesFull) return;
    // Case-insensitive: the model reads "Lofi" and "lofi" as the same word, so
    // letting both in spends one of six slots on nothing.
    if (draft.styles.some((s) => s.toLowerCase() === tag.toLowerCase())) return;
    setDraft((d) => ({ ...d, styles: [...d.styles, tag] }));
  };

  /**
   * Drops a section marker at the cursor, on a line of its own.
   *
   * On its own line is the whole point: the parser only treats a bracketed
   * line as structure when nothing else shares it, and a marker that ends up
   * mid-line is sung instead.
   */
  const insertSection = (label: string) => {
    const el = lyricsRef.current;
    const tag = `[${label}]`;
    const at = el ? el.selectionStart : draft.lyrics.length;
    const before = draft.lyrics.slice(0, at).replace(/\s+$/u, '');
    const after = draft.lyrics.slice(at).replace(/^\s+/u, '');
    const head = before ? `${before}\n\n` : '';
    const next = [...`${head}${tag}\n${after}`].slice(0, LYRICS_MAX_CODEPOINTS).join('');
    patch({ lyrics: next });
    const caret = head.length + tag.length + 1;
    requestAnimationFrame(() => {
      el?.focus();
      el?.setSelectionRange(caret, caret);
    });
  };

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!canSubmit) return;
    setSubmitting(true);
    setError(null);
    setResult(null);
    try {
      const endpoint = editTrackId ? `/v1/tracks/${editTrackId}/edit` : '/v1/generations';
      const body = editTrackId
        ? { instructions: instructions.trim(), ...(editLyricsChanged ? { lyrics: editLyrics.trim() } : {}) }
        : {
            mode,
            ...(draft.title.trim() ? { title: draft.title.trim() } : {}),
            prompt: draft.prompt.trim(),
            ...(mode === 'custom' ? { lyrics: draft.lyrics.trim() } : {}),
            styles: draft.styles,
            voice: draft.voice,
            instrumental: draft.instrumental,
            energy: draft.energy,
            durationSeconds: draft.durationSeconds,
            visibility: draft.visibility,
            ...(draft.gift && draft.giftTo.trim() && draft.giftOccasion
              ? {
                  dedication: {
                    to: draft.giftTo.trim(),
                    occasion: draft.giftOccasion,
                    ...(draft.giftNote.trim() ? { note: draft.giftNote.trim() } : {}),
                    lang,
                  },
                }
              : {}),
          };
      const res = await apiFetch<JobView & { deduplicated: boolean }>(endpoint, {
        method: 'POST',
        idempotencyKey: idemKey.current,
        body,
      });
      setJob(res);
      if (!editTrackId) submittedFromDraft.current = res.jobId;
      void refreshEntitlements();
    } catch (err) {
      setError(err);
      /*
       * Move to the field, do not just describe it. WCAG 3.3.1 wants the error
       * identified; identifying it at the top of a form the reader has
       * scrolled past is identification they have to go looking for.
       * `preventScroll` then an explicit scroll, so the field lands with room
       * above it rather than jammed under the sticky header.
       */
      const field = focusFieldFor(err, Boolean(editTrackId));
      if (field) {
        // After the re-render that shows the message, so the field is measured
        // in its final position. Plain `focus()` — the browser's own scroll is
        // immediate, lands correctly whatever the scroll container, and honours
        // prefers-reduced-motion without being asked. `scroll-margin-block` on
        // the field keeps it clear of the sticky header. A smooth
        // `scrollIntoView` was tried first and animated for seconds across a
        // long page, with the field still out of view when the message arrived.
        // A field inside "more settings" is unmounted while that panel is
        // collapsed, so focusing it does nothing at all and the refusal points
        // at a box that is not on the screen. Open the panel first; the extra
        // frame lets it mount before we reach for it. This said `lyrics` long
        // after the lyrics left the drawer in b8f26b3, while the title — which
        // is in there — was not opened for. The list is in messages.ts now,
        // beside the routing, with a test that fails if the two disagree.
        if ((FIELDS_IN_MORE_PANEL as readonly string[]).includes(field)) setMore(true);
        requestAnimationFrame(() =>
          requestAnimationFrame(() => document.getElementById(field)?.focus()),
        );
      }
      // A used key means the browser retried a submission that already landed;
      // keep the key only for genuine retries of a failed request.
      if (err instanceof ApiError && err.code === 'IDEMPOTENCY_KEY_REUSED') {
        idemKey.current = newIdempotencyKey();
      }
    } finally {
      setSubmitting(false);
    }
  };

  const startAnother = () => {
    setJob(null);
    setResult(null);
    setError(null);
    idemKey.current = newIdempotencyKey();
    // Leaving an edit session is handled by the effect above, which also
    // covers the ways out that are not this button.
    if (!editTrackId) patch({ title: '', prompt: '', lyrics: '' });
    navigate('/create');
  };

  // ------------------------------------------------------------------ states

  if (job) {
    const failed = job.phase === 'failed';
    /*
     * `done` is a state of its own, not "still recording".
     *
     * This branched on `failed` only, so a finished job kept the "recording in
     * progress" eyebrow and fell through to the ETA line — whose estimate had
     * decayed to zero, printing "通常 0〜0 秒で完成します" under a heading that
     * said the take was still running, next to a link to open the finished
     * song. Seen on the acceptance run; it does not settle, because there is
     * no later state to settle into.
     */
    const done = job.phase === 'done';
    const stepIdx = PHASE_STEPS.indexOf(job.phase as (typeof PHASE_STEPS)[number]);
    const actions = (
      <div className="wait-page__actions">
        {failed ? (
          <>
            {/* The same settings, back in the form to read before anything is spent. */}
            <Link to={`/create?retry=${encodeURIComponent(job.jobId)}`} className="btn btn--primary">
              {t('job.retry')}
            </Link>
            <button type="button" className="btn" onClick={startAnother}>
              {t('create.job.startAnother')}
            </button>
          </>
        ) : (
          <>
            {/* A song written for somebody is finished when it reaches them: for a
                gift, sending it is the primary action and opening it the second.
                The song page's own `?share=1` asks before making it public. */}
            {result && result.previewUrl && result.dedication && (
              <Link to={`/song/${result.trackId}?share=1`} className="btn btn--primary">
                {t('create.job.sendGift', { to: result.dedication.to })}
              </Link>
            )}
            {/* The finished song first: it is what the page was waiting for. */}
            {result && result.previewUrl && (
              <Link to={`/song/${result.trackId}`} className={`btn${result.dedication ? '' : ' btn--primary'}`}>
                {t('create.job.open', { title: result.title })}
              </Link>
            )}
            {/* The song as a video, straight from here (it was only on the song page). */}
            {result && result.previewUrl && (
              <Link to={`/song/${result.trackId}?video=1`} className="btn">
                {t('video.title')}
              </Link>
            )}
            {/* Straight to sharing (docs/GROWTH_SPEC.md, part two). */}
            {result && result.previewUrl && !result.dedication && (
              <Link to={`/song/${result.trackId}?share=1`} className="btn">
                {t('create.job.share')}
              </Link>
            )}
            <Link to="/library" className="btn">
              {t('wait.goLibrary')}
            </Link>
            {/* Once it is made: the studio again, with a clean page (the draft
                that made this song was emptied when it finished). */}
            {done && (
              <button type="button" className="btn" onClick={startAnother}>
                {t('create.job.startAnother')}
              </button>
            )}
          </>
        )}
      </div>
    );
    return (
      <div className="wait-page" aria-live="polite">
        <p className="eyebrow">
          {failed ? t('wait.failedEyebrow') : done ? t('wait.doneEyebrow') : t('wait.eyebrow')}
        </p>
        <h1 className="wait-page__title">
          {failed
            ? t(job.failure === 'cancelled' ? 'create.job.cancelled' : 'create.job.failed')
            : (job.title ?? t('create.defaultTitle'))}
        </h1>
        <p className="muted wait-page__sub">
          {failed
            ? t(`job.failure.${job.failure ?? 'technical'}`)
            : done
              ? t('create.job.done')
              : etaText(job, t)}
        </p>
        {/* The provider cannot be stopped once it has the song; say so where the cancel button stops being offered. */}
        {!failed && !done && job.phase !== 'queued' && <p className="small muted">{t('create.job.noCancel')}</p>}

        {failed && <JobOutcome job={job} />}

        {/*
          Over, the next step comes straight after what happened to the credit.
          Below the score and the six steps it sat under the fold on a 760 px
          phone, behind a rail with every step grey — progress that never
          happened, drawn where the way forward should be.
        */}
        {(failed || done) && actions}

        <QueueStatus job={job} onUpdate={setJob} onCancelled={() => {
          setJob(null); setResult(null); setError(null);
          idemKey.current = newIdempotencyKey(); navigate('/create');
        }} />

        {/* The same recording surface as the home screen. There were two
            different progress UIs before, so one job looked like different
            progress depending on where you happened to be watching it. */}
        {/*
          The band draws the writing this song is made of — all of it.

          It read `prompt || lyrics`, so any description at all, however
          short, hid the lyrics completely. A song written as four hundred
          characters of verse and described as 「中国风 戏腔」 was drawn from
          the six: five notes spread across 880px, which looks like a fault
          rather than like a short description. Measured, not guessed —
          scoreFromText gives 5 notes for that prompt and 73 for the prompt
          and lyrics together.

          Lyrics only when they are actually sung: on an instrumental they
          are not part of the song, and drawing them would be drawing
          something the recording does not contain.

          From the job, not the composer: a lyrics-only song, a reload or a
          resumed generation used to reach the band as an empty string and
          draw the resting ticks (lib/score-text.ts).
        */}
        <PromptWave
          text={scoreTextForJob(job, job.mode === 'custom' && job.prompt === draft.prompt ? draft.lyrics : '')}
          progress={failed ? undefined : fractionOfPhase(job.phase)}
          still={failed}
          // A queued lyrics-only song with no title has no text yet (the
          // server returns lyrics once the engine has them): a quieter
          // example shape, as the composer shows, rather than a flat row.
          ghost={t('composer.placeholder')}
          className="wait-page__wave"
          label={t('wait.scoreAria')}
        />

        {!failed && <ol className="wait-page__rail">
          {PHASE_STEPS.map((phase, i) => (
            <li
              key={phase}
              className={i < stepIdx ? 'is-done' : i === stepIdx ? 'is-current' : 'is-future'}
              aria-current={i === stepIdx ? 'step' : undefined}
            >
              <span className="status-dot" aria-hidden="true" />
              {t(`create.phase.${phase}`)}
            </li>
          ))}
        </ol>}

        {!failed && !done && <WaitLyrics job={job} />}

        {!failed && !done && actions}

        {/* What the song is, in a person's terms. A job id prefix used to lead
            this line; it means nothing to the reader and support has the full
            id from the report form. */}
        <p className="small muted" style={{ marginTop: 'var(--s6)' }}>
          {job.durationSeconds}s ·{' '}
          {job.instrumental ? t('create.vocals.instrumental') : t('composer.vocals')}
          {runtime?.syntheticAudio ? ` · ${t('create.job.demoAudio')}` : ''}
        </p>
      </div>
    );
  }

  const balanceLine = (
    <span className="composer__cost">
      {t('create.aside.costValue')}
      <br />
      {t('create.balanceAfter', { n: Math.max(credits - 1, 0) })}
    </span>
  );

  const head = (
    <div className="studio__head">
      <h1>{editTrackId ? t('create.h1.edit') : t('create.h1')}<PaperNotebook className="title-art" /></h1>
      <div className="studio__balance" aria-live="polite">
        <span className="credit-pill">
          <span className="icon icon--note" aria-hidden="true" />
          {t('create.credits', { n: credits })}
        </span>
        {credits < 1 && (
          <Link to="/pricing?from=/create" className="btn btn--primary btn--sm">
            {t('create.getCredits')}
          </Link>
        )}
      </div>
    </div>
  );

  const outOfCreditsNote = credits < 1 && (
    <p className="small studio__oop">
      {t('create.outOfCredits')} <Link to="/pricing?from=/create">{t('create.pickPlan')}</Link>
      {t('create.pickPlanTail')}
    </p>
  );

  // -------------------------------------------------------------- edit a song
  /*
   * A rewrite sends the instructions and nothing else: the server keeps the
   * original's length, vocal mode and visibility, and the revision supplies
   * the title, styles and lyrics. The old screen prefilled the whole create
   * form here and let all of it be edited, and every one of those changes was
   * silently discarded at submit — the form said "2:00" was a choice when it
   * was a fact. So the rewrite surface states what carries over instead of
   * offering controls that do nothing.
   */
  if (editTrackId) {
    if (!editSource) {
      return (
        <div className="studio">
          {head}
          <ErrorNotice error={error} />
          {!error && <Loading label={t('create.edit.loading')} />}
        </div>
      );
    }
    const kept = [
      DURATIONS.find((d) => d.value === Math.round(editSource.durationSeconds))?.label ??
        `${Math.round(editSource.durationSeconds)}s`,
      editSource.vocalMode === 'instrumental' ? t('create.vocals.instrumental') : t('composer.vocals'),
      editSource.visibility === 'public' ? t('create.aside.linkOpen') : t('create.aside.private'),
    ].join(' · ');

    return (
      <div className="studio">
        {head}
        <Score
          text={instructions}
          ghost={t('create.edit.placeholder')}
          className="studio__score"
          height={148}
          label={t('create.scoreAria')}
        />
        <form className="composer panel studio__composer" onSubmit={submit} noValidate>
          <div className="studio__edit" role="status">
            <div className="studio__edit-icon" aria-hidden="true">
              <span className="icon icon--edit" />
            </div>
            <div>
              <strong>{t('create.edit.banner', { title: editSource.title })}</strong>
              <p className="small muted" style={{ margin: 0 }}>
                {t('create.edit.hint')}
              </p>
            </div>
          </div>

          <label htmlFor="instructions">{t('create.edit.label')}</label>
          <textarea
            id="instructions"
            value={instructions}
            onChange={(e) =>
              setInstructions(clampToCodePoints(e.target.value, PROMPT_MAX_CODEPOINTS))
            }
            placeholder={t('create.edit.placeholder')}
            aria-describedby="instructions-format instructions-count"
            required
          />
          <div className="composer__meta">
            <span id="instructions-format">{t('create.edit.keeps', { kept })}</span>
            <span id="instructions-count" className="num">
              {codePointLength(instructions)} / {PROMPT_MAX_CODEPOINTS}
            </span>
          </div>

          {/*
            The lyrics themselves, as the song has them: edit a word, put the
            cursor on a line for other ways to say it, or have three new
            versions written from the description above (or the title). What
            is here is sung as written; the description changes the rest.
          */}
          {editSung && (
            <div className="studio__edit-lyrics">
              <label htmlFor="edit-lyrics">{t('create.edit.lyrics')}</label>
              <p className="small muted" id="edit-lyrics-hint">{t('create.edit.lyricsHint')}</p>
              <textarea
                id="edit-lyrics"
                ref={editLyricsRef}
                rows={9}
                value={editLyrics}
                onChange={(e) => setEditLyrics([...e.target.value].slice(0, LYRICS_MAX_CODEPOINTS).join(''))}
                onSelect={(e) => setEditCaretLine(e.currentTarget.value.slice(0, e.currentTarget.selectionStart).split('\n').length - 1)}
                onClick={(e) => setEditCaretLine(e.currentTarget.value.slice(0, e.currentTarget.selectionStart).split('\n').length - 1)}
                onKeyUp={(e) => setEditCaretLine(e.currentTarget.value.slice(0, e.currentTarget.selectionStart).split('\n').length - 1)}
                aria-describedby="edit-lyrics-hint edit-lyrics-meter"
              />
              <div className="composer__meta">
                <span>{editLyricsChanged ? t('create.edit.lyricsChanged') : t('create.edit.lyricsSame')}</span>
                <span className="composer__meta-end">
                  <span className="num">{codePointLength(editLyrics)} / {LYRICS_MAX_CODEPOINTS}</span>
                  {editLyricsChanged && (
                    <button type="button" className="composer__clear" onClick={() => setEditLyrics(editSource.lyrics ?? '')}>
                      {t('create.edit.lyricsReset')}
                    </button>
                  )}
                </span>
              </div>
              <LyricMeter lyrics={editLyrics} id="edit-lyrics-meter" />
              {editLyrics.trim() && (
                <LineRewrite
                  lyrics={editLyrics}
                  line={editCaretLine}
                  prompt={instructions.trim() || editSource.title}
                  styles={editSource.styles ?? []}
                  onReplace={(line, text) => {
                    const lines = editLyrics.split('\n');
                    lines[line] = `${(lines[line] ?? '').match(/^\s*/u)?.[0] ?? ''}${text}`;
                    setEditLyrics([...lines.join('\n')].slice(0, LYRICS_MAX_CODEPOINTS).join(''));
                  }}
                />
              )}
              <LyricVersions
                prompt={instructions.trim() || editSource.title}
                styles={editSource.styles ?? []}
                durationSeconds={Math.round(editSource.durationSeconds) as 30 | 60 | 120 | 180 | 240}
                onPick={(lyrics) => {
                  setEditLyrics([...lyrics].slice(0, LYRICS_MAX_CODEPOINTS).join(''));
                  requestAnimationFrame(() => editLyricsRef.current?.focus());
                }}
              />
            </div>
          )}

          <SubmitError error={error} />

          <div className="composer__row studio__submit">
            {balanceLine}
            <div className="studio__submit-actions">
              <button type="button" className="btn" onClick={startAnother}>
                {t('create.edit.cancel')}
              </button>
              <button
                type="submit"
                className="btn btn--primary btn--lg"
                disabled={!canSubmit}
                aria-describedby={blockedReason ? 'submit-blocked' : undefined}
              >
                {submitting ? t('create.submitting') : t('create.submit')}
              </button>
            </div>
          </div>
          {blockedReason && (
            <p className="composer__feedback" id="submit-blocked">
              {t(blockedReason)}
            </p>
          )}
          {outOfCreditsNote}
          <p className="composer__feedback">{t('create.guarantee')}</p>
        </form>
      </div>
    );
  }

  // ------------------------------------------------------------------ studio

  const touched = advancedTouched(draft);
  const format = t('create.format', {
    length: DURATIONS.find((d) => d.value === draft.durationSeconds)?.label ?? '',
    vocals: draft.instrumental
      ? t('create.vocals.instrumental')
      : draft.lyrics.trim()
        ? t('create.aside.vocalsYours')
        : t('composer.vocals'),
    visibility: draft.visibility === 'public' ? t('create.aside.linkOpen') : t('create.aside.private'),
  });

  return (
    <div className="studio">
      {me && <OpenGenerations onResume={setJob} />}
      {me && <UnfinishedGenerations withinHours={24} />}
      {head}

      {retried && (
        <div className="studio__edit studio__air" role="status">
          <div className="studio__edit-icon" aria-hidden="true">
            <span className="icon icon--edit" />
          </div>
          <div>
            <strong>{t('job.retry.banner')}</strong>
            {setAside && (
              <div className="studio__air-choice">
                <span>{t('create.air.setAside')}</span>
                <button
                  type="button"
                  className="btn btn--sm"
                  onClick={() => {
                    setDraft(setAside);
                    setSetAside(null);
                    setRetried(false);
                  }}
                >
                  {t('create.air.restore')}
                </button>
              </div>
            )}
          </div>
        </div>
      )}

      {airNotice && (
        <div className="studio__edit studio__air" role="status">
          <div className="studio__edit-icon" aria-hidden="true">
            <span className="icon icon--edit" />
          </div>
          <div>
            <strong>{t(airNotice === 'invalid' ? 'create.air.invalid' : 'create.air.banner')}</strong>
            {airNotice === 'filled' && air.kind === 'fill' && (
              <p className="studio__air-note" aria-live="polite">
                {t(
                  air.fields.instrumental
                    ? 'create.air.instNote'
                    : airLyrics === 'done'
                      ? 'create.air.lyricsDone'
                      : airLyrics === 'limit'
                        ? 'create.air.lyricsLimit'
                        : airLyrics === 'failed'
                          ? 'create.air.lyricsFailed'
                          : 'create.air.lyricsWriting',
                )}
              </p>
            )}
            {airNotice === 'filled' && setAside && (
              <div className="studio__air-choice">
                <span>{t('create.air.setAside')}</span>
                <button
                  type="button"
                  className="btn btn--sm"
                  onClick={() => {
                    lyricsDropped.current = true;
                    setDraft(setAside);
                    setSetAside(null);
                    setAirNotice(null);
                  }}
                >
                  {t('create.air.restore')}
                </button>
              </div>
            )}
          </div>
        </div>
      )}

      {/* Their own words, read as music, before anything else on the page. */}
      <Score
        text={draft.prompt || draft.lyrics}
        ghost={t('create.prompt.placeholderSimple')}
        className="studio__score"
        height={148}
        label={t('create.scoreAria')}
      />

      <form className="composer panel studio__composer" onSubmit={submit} noValidate>
        {showPresets && (
          <div className="composer__presets">
            <span className="composer__presets-label" id="presets-label">
              {t('create.presets.label')}
            </span>
            <div className="composer__presets-row" role="group" aria-labelledby="presets-label">
              {PRESETS.map((preset) => (
                <button
                  key={preset.nameKey}
                  type="button"
                  className={`chip chip--btn chip--preset${draft.prompt === t(preset.promptKey) ? ' is-on' : ''}`}
                  aria-pressed={draft.prompt === t(preset.promptKey)}
                  onClick={() =>
                    patch({
                      prompt: t(preset.promptKey),
                      styles: preset.styles,
                      durationSeconds: preset.durationSeconds,
                      instrumental: preset.instrumental,
                    })
                  }
                >
                  {t(preset.nameKey)}
                </button>
              ))}
            </div>
            {/* A starter sets more than the words (UX audit #10): say what, so
                vocals turning off or a style appearing is not a surprise. */}
            {(() => {
              const on = PRESETS.find((p) => draft.prompt === t(p.promptKey));
              if (!on) return null;
              return (
                <p className="composer__presets-set" role="status">
                  {t('create.presets.set', {
                    mode: t(on.instrumental ? 'create.vocals.instrumental' : 'create.vocals.sing'),
                    styles: on.styles.map((x) => styleLabel(x, t)).join(t('common.listSep')),
                    length:
                      on.durationSeconds === 'auto'
                        ? t('create.length.auto')
                        : `${Math.floor(on.durationSeconds / 60)}:${String(on.durationSeconds % 60).padStart(2, '0')}`,
                  })}
                </p>
              );
            })()}
          </div>
        )}

        {/*
          A song for somebody (docs/GIFT_AND_SHARE_SPEC.md). Above the
          description, because it changes what the description is: who and
          why are enough on their own, and whatever is written below becomes
          detail about them.
        */}
        {!editTrackId && (
          <div className="studio__fork studio__gift">
            <span className="studio__fork-label" id="gift-label">
              {t('create.gift')}
            </span>
            <div className="seg" role="group" aria-labelledby="gift-label">
              <button
                type="button"
                className={`seg__btn${draft.gift ? '' : ' is-active'}`}
                aria-pressed={!draft.gift}
                onClick={() => patch({ gift: false })}
              >
                {t('create.gift.self')}
              </button>
              <button
                type="button"
                className={`seg__btn${draft.gift ? ' is-active' : ''}`}
                aria-pressed={draft.gift}
                onClick={() => patch({ gift: true })}
              >
                {t('create.gift.someone')}
              </button>
            </div>
            {draft.gift && (
              <div className="studio__fork-body stack" style={{ gap: 'var(--s2)' }}>
                <label htmlFor="gift-to">{t('create.gift.to')}</label>
                <input
                  id="gift-to"
                  type="text"
                  value={draft.giftTo}
                  onChange={(e) => patch({ giftTo: clampToCodePoints(e.target.value, DEDICATION_TO_MAX) })}
                  placeholder={t('create.gift.toPlaceholder')}
                  autoComplete="off"
                />
                <span className="studio__gift-label" id="occasion-label">
                  {t('create.gift.occasion')}
                </span>
                <div className="composer__presets-row" role="group" aria-labelledby="occasion-label">
                  {OCCASIONS.map((o) => (
                    <button
                      key={o}
                      type="button"
                      className={`chip chip--btn${draft.giftOccasion === o ? ' is-on' : ''}`}
                      aria-pressed={draft.giftOccasion === o}
                      onClick={() => patch({ giftOccasion: o })}
                    >
                      {t(`gift.occasion.${o}`)}
                    </button>
                  ))}
                </div>
                <label htmlFor="gift-note">{t('create.gift.note')}</label>
                <input
                  id="gift-note"
                  type="text"
                  value={draft.giftNote}
                  onChange={(e) => patch({ giftNote: clampToCodePoints(e.target.value, DEDICATION_NOTE_MAX) })}
                  placeholder={t('create.gift.notePlaceholder')}
                  autoComplete="off"
                />
                <span className="studio__fork-hint">
                  {/* Their own lyrics are sung as written: only the page and the brief carry the name then. */}
                  {t(writesOwnLyrics ? 'create.gift.hintOwn' : 'create.gift.hint')}
                </span>
              </div>
            )}
          </div>
        )}

        <label htmlFor="prompt">{t(draft.gift ? 'create.prompt.gift' : 'create.prompt.simple')}</label>
        {/*
          A holiday gift: a few ways to begin, because what makes the lyrics is
          a particular person and a particular memory, and a blank box rarely
          gets one. A tap puts the opening words in the box; the rest is theirs.
        */}
        {starterKeys.length > 0 && (
          <div className="composer__presets-row holiday-starters" role="group" aria-label={t('holiday.starters')}>
            {starterKeys.map((key) => {
              const words = t(key);
              return (
                <button
                  key={key}
                  type="button"
                  className="chip chip--btn"
                  onClick={() => patch({ prompt: clampToCodePoints(draft.prompt.trim() ? `${draft.prompt.trimEnd()}\n${words}` : words, PROMPT_MAX_CODEPOINTS) })}
                >
                  {words}
                </button>
              );
            })}
          </div>
        )}
        <textarea
          id="prompt"
          value={draft.prompt}
          onChange={(e) => {
            if (cleared) setCleared(null);
            patch({ prompt: clampToCodePoints(e.target.value, PROMPT_MAX_CODEPOINTS) });
          }}
          placeholder={t('create.prompt.placeholderSimple')}
          className={promptAtLimit ? 'is-full' : undefined}
          aria-describedby="prompt-format prompt-count"
        />
        <div className={`composer__meta${promptAtLimit ? ' is-full' : ''}`}>
          <span id="prompt-format">{promptAtLimit ? t('create.atLimit') : format}</span>
          <span className="composer__meta-end">
            <span id="prompt-count" className="num" aria-live="polite">
              {promptLength} / {PROMPT_MAX_CODEPOINTS}
            </span>
            {/* Empties what was written (description, title, lyrics, gift); settings stay. One undo. */}
            {(draft.prompt || draft.title || draft.lyrics || draft.gift) && (
              <button type="button" className="composer__clear" onClick={clearContent}>
                {t('create.clear')}
              </button>
            )}
          </span>
        </div>
        {replacedDraft !== null && !cleared && (
          <p className="composer__cleared" role="status">
            {t('create.fromHome')}{' '}
            <button
              type="button"
              className="composer__clear"
              onClick={() => {
                setDraft(replacedDraft);
                setMore(advancedTouched(replacedDraft) > 0);
                setReplacedDraft(null);
              }}
            >
              {t('create.fromHomeRestore')}
            </button>
          </p>
        )}
        {cleared && (
          <p className="composer__cleared" role="status">
            {t('create.cleared')}{' '}
            <button
              type="button"
              className="composer__clear"
              onClick={() => {
                setDraft((d) => ({ ...d, ...cleared }));
                setCleared(null);
              }}
            >
              {t('create.undo')}
            </button>
          </p>
        )}

        <div className="studio__dial studio__dial--styles">
          <span className="studio__dial-label" id="styles-label">
            {t('create.styles', { n: MAX_STYLE_TAGS })}
          </span>
          <div className="chips" role="group" aria-labelledby="styles-label">
            {STYLE_PRESETS.map((s) => (
              <button
                key={s}
                type="button"
                className={`chip chip--btn${draft.styles.includes(s) ? ' is-on' : ''}`}
                aria-pressed={draft.styles.includes(s)}
                disabled={stylesFull && !draft.styles.includes(s)}
                onClick={() => toggleStyle(s)}
                title={s}
              >
                {styleLabel(s, t)}
              </button>
            ))}
            {customStyles.map((s) => (
              <button
                key={s}
                type="button"
                className="chip chip--btn is-on"
                aria-pressed={true}
                aria-label={t('create.styles.remove', { s: styleLabel(s, t) })}
                onClick={() => toggleStyle(s)}
              >
                {styleLabel(s, t)} <span aria-hidden="true">×</span>
              </button>
            ))}
          </div>
          <div className="tag-add">
            <input
              id="style-add"
              type="text"
              value={styleInput}
              maxLength={STYLE_TAG_MAX_LENGTH}
              disabled={stylesFull}
              placeholder={t('create.styles.custom')}
              aria-label={t('create.styles.custom')}
              onChange={(e) => setStyleInput(e.target.value)}
              onKeyDown={(e) => {
                // Without this the form submits: Enter in a lone text input is
                // a form submit, and generating a song is not what Enter means
                // while someone is still naming the styles.
                if (e.key === 'Enter') {
                  e.preventDefault();
                  addStyle();
                }
              }}
            />
            <button type="button" className="btn btn--ghost btn--sm" disabled={stylesFull || !styleInput.trim()} onClick={addStyle}>
              {t('create.styles.add')}
            </button>
          </div>
        </div>

        <div className="studio__dials">
          <div className="studio__dial">
            <span className="studio__dial-label" id="dur-label">
              {t('create.length')}
            </span>
            <div className="chips" role="group" aria-labelledby="dur-label">
              {DURATIONS.map((d) => (
                <button
                  key={d.value}
                  type="button"
                  className={`chip chip--btn${draft.durationSeconds === d.value ? ' is-on' : ''}`}
                  aria-pressed={draft.durationSeconds === d.value}
                  onClick={() => patch({ durationSeconds: d.value })}
                >
                  {d.value === 'auto' ? t('create.length.auto') : d.label}
                </button>
              ))}
            </div>
            {draft.durationSeconds === 'auto' && (
              <span className="studio__dial-hint">{t('create.length.auto.hint')}</span>
            )}
          </div>

          {/*
            Who sings. Hidden on an instrumental, because there is nobody to
            choose — a control that cannot affect anything is worse than one
            that is absent. The choice reaches the music service as a word in
            the production brief, which is how that service has always read a
            voice, so none of this needed it redeployed.
          */}
          {!draft.instrumental && (
            <div className="studio__dial">
              <span className="studio__dial-label" id="voice-label">
                {t('create.voice')}
              </span>
              <div className="chips" role="group" aria-labelledby="voice-label">
                {VOICES.map((v) => (
                  <button
                    key={v}
                    type="button"
                    className={`chip chip--btn${draft.voice === v ? ' is-on' : ''}`}
                    aria-pressed={draft.voice === v}
                    onClick={() => patch({ voice: v })}
                  >
                    {t(`create.voice.${v}`)}
                  </button>
                ))}
              </div>
            </div>
          )}

          <div className="studio__dial">
            <span className="studio__dial-label" id="voc-label">
              {t('create.vocals')}
            </span>
            <div className="seg" role="group" aria-labelledby="voc-label">
              <button
                type="button"
                className={`seg__btn${!draft.instrumental ? ' is-active' : ''}`}
                aria-pressed={!draft.instrumental}
                onClick={() => patch({ instrumental: false })}
              >
                {t('create.vocals.sing')}
              </button>
              <button
                type="button"
                className={`seg__btn${draft.instrumental ? ' is-active' : ''}`}
                aria-pressed={draft.instrumental}
                onClick={() => patch({ instrumental: true })}
              >
                {t('create.vocals.instrumental')}
              </button>
            </div>
          </div>
        </div>

        {/*
          Who writes the words, in the open.
          -------------------------------------------------------------------
          This choice used to be implicit — type into a box inside a collapsed
          drawer and the request quietly became `custom`. The capability the
          product is built around was invisible unless you went looking, and
          sorted next to visibility and energy as though it were a preference.
          The control is the choice; the editor appears once it is made.

          Switching back to "written for you" keeps the text. `lyrics` is only
          sent when the mode is custom, so nothing has to be cleared to stop it
          being used — and a draft someone spent ten minutes on survives a
          misclick.
        */}
        {/*
          A fork, dressed as one.
          
          It came out of the drawer and was then still a `studio__dial`: a 12px
          muted label sitting under a row of 12px muted labels, visually
          identical to the length knob and the style tags. Right place, wrong
          clothes — the eye slid straight past the one decision this product is
          built around, which is why it read as *less* findable than when it
          was hidden behind a disclosure and at least had a name.
          
          So it is its own block, the label is at reading weight rather than
          caption weight, and the editor opens inside it. The choice and what
          the choice does are one thing, not a setting somewhere and a textarea
          somewhere else.
        */}
        {!draft.instrumental && (
          <div className="studio__fork">
            <span className="studio__fork-label" id="lyricsby-label">
              {t('create.lyricsBy')}
            </span>
            <div className="seg" role="group" aria-labelledby="lyricsby-label">
              <button
                type="button"
                className={`seg__btn${draft.lyricsBy === 'ai' ? ' is-active' : ''}`}
                aria-pressed={draft.lyricsBy === 'ai'}
                onClick={() => patch({ lyricsBy: 'ai' })}
              >
                {t('create.lyricsBy.ai')}
              </button>
              <button
                type="button"
                className={`seg__btn${draft.lyricsBy === 'me' ? ' is-active' : ''}`}
                aria-pressed={draft.lyricsBy === 'me'}
                onClick={() => patch({ lyricsBy: 'me' })}
              >
                {t('create.lyricsBy.me')}
              </button>
            </div>
            <span className="studio__fork-hint">
              {draft.lyricsBy === 'ai' && draft.lyrics.trim()
                ? t('create.lyricsBy.kept')
                : draft.lyricsBy === 'ai'
                  ? t('create.lyricsBy.aiHint')
                  : t('create.lyrics.hint')}
            </span>
            {/* Three versions to choose from before a credit is spent (docs/LYRIC_COWRITE_SPEC.md). */}
            {draft.lyricsBy === 'ai' && (
              <LyricVersions
                prompt={draft.prompt}
                styles={draft.styles}
                durationSeconds={draft.durationSeconds}
                onPick={(lyrics) => {
                  patch({ lyricsBy: 'me', lyrics: clampToCodePoints(lyrics, LYRICS_MAX_CODEPOINTS) });
                  // Into the box it was put in, to be edited.
                  requestAnimationFrame(() => lyricsRef.current?.focus());
                }}
              />
            )}

        {writesOwnLyrics && (
          <div className="studio__fork-body">
            <label htmlFor="lyrics">{t('create.lyrics')}</label>
            {/*
              The prompt box carries `maxLength` and this one did not, while
              the counter beside it promised a limit. `canSubmit` does not
              check it either, so pasting a long lyric sheet looked fine all
              the way to a VALIDATION_FAILED after pressing generate.
              Measured in code points, as the counter and the contract are.
            */}
            <textarea
              id="lyrics"
              ref={lyricsRef}
              rows={7}
              value={draft.lyrics}
              onChange={(e) => {
                const next = [...e.target.value].slice(0, LYRICS_MAX_CODEPOINTS).join('');
                patch({ lyrics: next });
              }}
              // Wherever the cursor lands: a tap, a click, the arrow keys, a selection.
              onSelect={(e) => noteCaret(e.currentTarget)}
              onClick={(e) => noteCaret(e.currentTarget)}
              onKeyUp={(e) => noteCaret(e.currentTarget)}
              placeholder={t('create.lyrics.placeholder')}
              aria-describedby="lyrics-hint lyrics-count lyrics-meter"
            />
            {draft.lyrics.trim() && (
              <LineRewrite
                lyrics={draft.lyrics}
                line={caretLine}
                prompt={draft.prompt}
                styles={draft.styles}
                onReplace={(line, text) => {
                  const lines = draft.lyrics.split('\n');
                  // Keep the line's own indentation; only the words change.
                  lines[line] = `${(lines[line] ?? '').match(/^\s*/u)?.[0] ?? ''}${text}`;
                  patch({ lyrics: [...lines.join('\n')].slice(0, LYRICS_MAX_CODEPOINTS).join('') });
                }}
              />
            )}
            <div className="chips chips--sections" role="group" aria-labelledby="sections-label">
              <span className="studio__dial-label" id="sections-label">
                {t('create.sections')}
              </span>
              {SECTION_PRESETS.map((id) => (
                <button
                  key={id}
                  type="button"
                  className="chip chip--btn"
                  onClick={() => insertSection(t(`create.section.${id}`))}
                >
                  {t(`create.section.${id}`)}
                </button>
              ))}
            </div>
            <div className={`composer__meta${lyricsAtLimit ? ' is-full' : ''}`}>
              <span id="lyrics-hint">{lyricsAtLimit ? t('create.atLimit') : t('create.lyrics.hint')}</span>
              <span id="lyrics-count" className="num" aria-live="polite">
                {lyricsLength} / {LYRICS_MAX_CODEPOINTS}
              </span>
            </div>
            {/* What a line has room for, and the lines that may not fit (components/LyricMeter.tsx). */}
            <LyricMeter lyrics={draft.lyrics} id="lyrics-meter" />
          </div>
        )}
          </div>
        )}

        <div className="studio__more">
          <button
            type="button"
            className="studio__more-toggle"
            aria-expanded={more}
            aria-controls="studio-more"
            onClick={() => setMore((v) => !v)}
          >
            <span className="studio__more-caret" aria-hidden="true" />
            {more ? t('create.more.hide') : t('create.more')}
            {!more && touched > 0 && (
              <span className="studio__more-badge">{t('create.more.count', { n: touched })}</span>
            )}
          </button>

          <div id="studio-more" className="studio__more-panel stack" hidden={!more}>
            <div>
              <label htmlFor="title">{t('create.title')}</label>
              <input
                id="title"
                value={draft.title}
                onChange={(e) => patch({ title: clampToCodePoints(e.target.value, TITLE_MAX_CODEPOINTS) })}
                placeholder={t('create.title.placeholder')}
              />
            </div>

            </div>

            {/*
              Three buttons, not a slider. `energy` reaches the music service
              as a float and is immediately compressed into one of three
              words, so a percentage readout promised a precision that nothing
              downstream could act on — and its default, 50%, sat in the band
              that adds nothing at all. See ENERGY_LEVELS.
            */}
            <div className="studio__dial">
              <span className="studio__dial-label" id="energy-label">
                {t('create.energy')}
              </span>
              <div className="chips" role="group" aria-labelledby="energy-label">
                {ENERGY_LEVELS.map((level) => (
                  <button
                    key={level.id}
                    type="button"
                    className={`chip chip--btn${draft.energy === level.value ? ' is-on' : ''}`}
                    aria-pressed={draft.energy === level.value}
                    onClick={() => patch({ energy: level.value })}
                  >
                    {t(`create.energy.${level.id}`)}
                  </button>
                ))}
              </div>
              <span className="studio__dial-hint">{t('create.energy.hint')}</span>
            </div>

            <div className="checkbox-row">
              <input
                id="visibility"
                type="checkbox"
                checked={draft.visibility === 'public'}
                onChange={(e) => patch({ visibility: e.target.checked ? 'public' : 'private' })}
              />
              <label htmlFor="visibility">{t('create.visibility')}</label>
            </div>
          </div>

        <SubmitError error={error} />

        <div className="composer__row studio__submit">
          {balanceLine}
          {credits < 1 ? (
            <Link to="/pricing?from=/create" className="btn btn--primary btn--lg">
              {t('create.getCredits')}
              <span aria-hidden="true">↗</span>
            </Link>
          ) : (
            <button
              type="submit"
              className="btn btn--primary btn--lg"
              disabled={!canSubmit}
              aria-describedby={blockedReason ? 'submit-blocked' : undefined}
            >
              {submitting ? t('create.submitting') : t('create.submit')}
            </button>
          )}
        </div>
        {blockedReason && (
          <p className="composer__feedback" id="submit-blocked">
            {t(blockedReason)}
          </p>
        )}
        {outOfCreditsNote}
        <p className="composer__feedback">{t('create.guarantee')}</p>
        {/*
          The draft is saved as it is typed, so there was no way to be rid of
          one: clearing every field by hand, or leaving it for the next visit.
          Not offered while editing a song, whose fields are the song's own.
        */}
        {!editTrackId && hasWriting(draft) && (
          <button
            type="button"
            className="btn btn--ghost btn--sm composer__discard"
            onClick={() => {
              if (!window.confirm(t('create.discard.confirm'))) return;
              setDraft(DEFAULT_DRAFT);
              setError(null);
            }}
          >
            {t('create.discard')}
          </button>
        )}
      </form>

      {recent && recent.length > 0 && (
        <section className="studio__recent" aria-labelledby="recent-heading">
          <div className="studio__recent-head">
            <h2 id="recent-heading">{t('create.recent.title')}</h2>
            <Link to="/library" className="studio__recent-all">
              {t('create.recent.all')}
            </Link>
          </div>
          <div className="studio__recent-row">
            {recent.map((song, i) => (
              <SongCard key={song.trackId} song={song} queue={recent} index={i} />
            ))}
          </div>
        </section>
      )}
    </div>
  );
}
