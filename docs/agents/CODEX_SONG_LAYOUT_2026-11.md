# Song and device-video layout acceptance

## User request and presentation scope

The owner reported two layout failures: local video actions wrapping into a
stack beside unrelated song filters; and a song detail page whose right column
contained gift and video forms while the left held only a sleeve.

Acceptance requirements:

- Local video file actions share a row with usable touch targets. Song filters
  belong to their own labelled region. Keep account-scoped local storage,
  download/share, playback and confirmation before deletion.
- The song hero contains the sleeve, playback transport, song information and
  common actions. Gift/video authoring forms do not stretch that hero.
- Lyrics follow the hero. A labelled, full-width tool section follows lyrics;
  a hero link makes it reachable without scrolling through a long song.
- Gift authoring starts folded. Video creation first reveals its available
  methods, then the selected method's settings. Keep edits across folds,
  previews paused while hidden, and the existing generation APIs/feature gates.
- Secondary editing/report/delete actions belong to a named management fold.
  Public readers and guest owners retain their existing permission boundaries.
- Chinese/Japanese/English and phone/tablet/desktop layouts stay usable.

Base: `c87696a617f342db4f08fa8c10250094fb60df13`. The supplied private
screenshots/PDF and production account data are not included in this change.
No payment, worker, model, deployment or production configuration changes.

## Verified locally so far

- Existing local-video layout reproduced the action-row/section failures before
  implementation; the strengthened browser assertions pass after it.
- Library: 28 page states, including all 12 device-video language/viewport
  combinations, with zero layout problems or warnings.
- Chrome with synthetic MP4: playback advances; downloaded bytes match the
  stored file; deletion cancellation retains it; confirmed deletion survives
  reload and retains the other videos; four/show-all and song filters work.
- File sharing: capability and File handoff tested with a browser boundary
  stub; this is not a native iPhone share-sheet acceptance.
- High-contrast mode uses an opaque local-video card without backdrop blur.
- New video-method fold test failed first, then passed. Scene-MV UI,
  local-video and excerpt suites: 31 tests pass, including storyboard edit retention.

- Song pages: 192 layout states with zero problems or warnings, including all
  languages at 360/393/768/1280px, owner/public/guest, gift authoring, both video
  methods, scene-MV states and lyric-sync states.
- System Chrome: keyboard disclosure controls; rename survives reload; hero
  tool link; gift message retention and a real PNG download without changing
  song visibility; excerpt playback advances; actual demo cover-video export,
  download and muted playback; folded preview pauses; duration and result file
  remain after reopening; `?video=1` works; public readers have no author tools.
- The exported demo file probes as 30.000s, H.264 + AAC, 720x1280. Synthetic
  media does not establish real-model output quality.
- Web build/prerender, workspace typecheck, i18n, type scale, contrast,
  stewardship and orphan-export checks pass. No full database suite was run
  for this presentation change.

## Standards

Independent static review: no blocking documented-standard violation or
confirmed actionable baseline smell. No tests were run by the reviewer.

## Spec

Independent static review: no confirmed missing requirement, scope expansion
or incorrect implementation. No browser acceptance was claimed by the reviewer.

Findings: Standards 0; Spec 0. Parent-run acceptance is recorded above.

Real iPhone/Safari and production deployment are outside this local acceptance.

## Integration handoff

This is a separate implementation against the pinned master. Pending PR210
also touches PhotoVideo/SongDetail/dictionaries; integration must reconcile the
presentation hunks with its AI Lite changes and keep both sets of acceptance.
Neither PR is merged or deployed by this work. Private evidence remains local.
