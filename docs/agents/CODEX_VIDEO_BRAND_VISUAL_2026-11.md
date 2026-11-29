# Video brand canvas handoff — partial, not release acceptance

Source: PR212, `docs/VIDEO_BRAND_FRAME.md` §2/§4 at
`007149d99b4be5d9eadc5bef1cfd5ceb547554e5`.
Visual implementation base: PR213 `b4e9bde893fdbdf241b4ca3bdc0d367bd3ebb39e`.
This branch changes canvas artwork and its browser acceptance only. The exact
1.5-second appended ending, source-audio continuation and timed opening title
remain an encoder integration owned by Claude, requested in PR212 comment
7249451125. Do not treat the reference PNGs as a completed video contract.

## Implemented

- Both ordinary frame renderers use one watermark rule: the existing white
  brand SVG, 96px wide, 55% opacity, at (32,44) in a 720×1280 frame.
- Both can draw a closing frame: blurred/dimmed source, centered 300px logo,
  `yuha.studio` in 28px at 80%, no song footer, QR code or promotional copy.
- `drawVideoFrame(song, labels, line, head, true)` returns cover ending artwork;
  default calls are unchanged apart from the quieter watermark. The new
  argument draws artwork only and does not append any time.
- `drawPhotoFrame(..., true)` uses the same closing renderer. The current photo
  planner still places it within its legacy two-second ending, preserving the
  existing request duration until the encoder migration is ready.
- Native canvas blur is checked by rendered pixels. A down/up-sampling
  soft-focus fallback and independent darkening also work without filters.
  This fallback is an approximation, not a claim of identical boxblur output.
  Canvas filters have [limited availability](https://developer.mozilla.org/en-US/docs/Web/API/CanvasRenderingContext2D/filter).

![Synthetic reference frames](visual-previews/video-brand-20261129/contact-sheet.png)

The opaque checker patterns deliberately stress blur and bright/dark watermark
visibility. These contain no uploaded photographs or real users. Top row:
ordinary frames. Bottom row: closing artwork, not timed/encoded output.

## Reproduce and evidence

With a local Vite web server:

```sh
UI_BASE=http://127.0.0.1:5196 node scripts/check-video-brand.mjs
```

The script performs no API/account/model calls. It measures output pixels and
writes synthetic references to `/tmp/yuha-video-brand` (or `UI_SHOTS`).

- Red → green: old watermark peak white 255 versus required 140 over black;
  old closing mark was too small; cover had no closing artwork; unsupported
  filter simulation left a sharp/undimmed pattern. Each fails before its fix.
- 33 existing caption/trusted-timeline/excerpt tests pass.
- `check:ui --only song-photo-video`: all 12 zh/ja/en × 360/393/768/1280 views
  pass with zero problems/warnings in an isolated local demo.
- Actual demo photo export downloaded and decoded in system Chrome; playback
  advanced. ffprobe: H.264 + AAC, 720×1280, **30.000 seconds**. This confirms the
  current legacy duration, not the requested future 31.5 seconds.
- Build/typecheck and other gate receipts are recorded in the delivery comment.

## Remaining integration and acceptance

1. Keep request `duration` as the selected excerpt. Add 1.5 seconds after it;
   keep the song continuing across that boundary, fade on the ending, and pad
   silence only when the source ends. Current `renderShareVideo` clamps frame
   times and hard-cuts both audio and output to `duration`.
2. Add the opening title for two seconds with its specified fades. Reserve its
   region: y=1012 overlaps the current two-line canvas lyric area; waveform is
   y1072–1168. Current all-time song metadata is unchanged. The compositor and
   frame producer must agree on one layout rather than overlay duplicate text.
3. Wire cover closing artwork and replace the old photo in-excerpt ending only
   after that contract exists. Recheck the final MP4, captions through the full
   selected excerpt, audio continuity/fade, and the real timing at the tail.
4. Actual iPhone Safari/Android Chrome, audible fade/no-pop, and production are
   unverified. A forced unsupported-filter branch in Chromium is not Safari
   device acceptance.

## Standards

Independent static review found zero blocking standards issues or confirmed
baseline smells in this draft. The reviewer did not run tests or a browser.

## Spec

Independent static review found zero new defects within the partial visual
scope. Full-spec gaps remain: (1) timed opening title, (2) appended 1.5-second
ending/audio and actual export wiring, (3) exact encoder effects and physical
phones. This is not a full-spec pass. The reviewer ran no tests/browser.
