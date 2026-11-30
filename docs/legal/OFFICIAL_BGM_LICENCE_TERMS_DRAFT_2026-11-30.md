# Official BGM licence: terms draft (2026-11-30)

**Status: draft for the product owner (and counsel) to review. Not yet on the live terms page.**

Sales of the official BGM licence stay `staff` (`OFFICIAL_BGM_MARKETPLACE_SALES`) until this text is approved. On approval, three things happen in one PR:

1. The text goes into `apps/web/src/pages/Legal.tsx` as section 4b.
2. `CONSENT_VERSION` moves on and its fingerprint is pinned in `tests/consent-version.test.ts`.
3. The production switch goes to `all`.

## Change to section 4a, last sentence

> Previews of the official catalogue at /marketplace are for listening; a licence for a catalogue track is described in section 4b.

## New section 4b. Official BGM licences

> At /marketplace you may buy a licence for one track of YUHA's official BGM catalogue, for the price shown before you pay. The purchase is one-time: it does not renew and there is nothing to cancel.
>
> The licence lets the account that bought it download the track's full audio and use it for the same purposes, and under the same prohibitions, as background music in section 4a. It is non-exclusive, cannot be transferred or sublicensed, and does not expire. If a track is later withdrawn from the catalogue, a licence already bought stays valid and its download stays available.
>
> This is a licence to use the music, not a transfer of copyright, and other people may license the same track. Refunds follow the refund terms shown on the purchase confirmation screen.

## What the code already does, so the text must match it

| The text says | The code |
| --- | --- |
| One-time, no renewal | Product `official_bgm_license`, `kind: one_time`, ¥980 (`apps/api/src/catalogue.ts`) |
| The buying account downloads the full audio | `GET /v1/marketplace/bgm/:id/master`, only with an `official_bgm_licenses` row for that buyer |
| Does not expire; a withdrawn track stays downloadable | The download checks the licence row, not the track's state |
| Non-exclusive | One licence row per buyer per track; any number of buyers |

## Purchase confirmation screen (最终確認画面) wording, also for review

Drafts of the three rows, in `checkout.bgm.*` and `checkout.song.*` in `apps/web/src/lib/i18n-{zh,ja,en}.ts`. The song licence's rows used to read 「歌曲生成 1 次 / 次数立即到账」.

| Row | 官方 BGM | 歌曲授权 |
| --- | --- | --- |
| 内容 | 官方 BGM《{title}》的使用授权 1 份，含完整音频下载 | 歌曲《{title}》的使用授权 1 份，含音频下载 |
| 交付 | 付款确认后，可在 BGM 曲库下载完整音频 | 付款确认后，可在这首歌的页面下载音频 |
| 有效期 | 授权长期有效；可使用的范围见服务条款 | 授权长期有效；可使用的范围见服务条款 |

The refund row is shared with the credit packs ("credits consumed by a technical failure are returned…"). It needs a decision on what a refund means for a licence that has already been downloaded.
