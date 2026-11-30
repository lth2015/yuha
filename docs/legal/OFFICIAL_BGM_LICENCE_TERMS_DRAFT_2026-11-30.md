# Official BGM licence and song licence: terms draft (2026-11-30)

**Status:** the product owner has agreed the direction (2026-11-30). The text awaits counsel. It is not yet on the live terms page.

Sales stay `staff` (`OFFICIAL_BGM_MARKETPLACE_SALES`) until three things are done:

1. Counsel has approved this text and the checkout wording.
2. It has been verified in production that a withdrawn track can still be downloaded, and that a full refund closes the download.
3. The decision to open to the public has been made, separately.

When the text is approved, three things happen in one PR:

- it goes into `apps/web/src/pages/Legal.tsx` as section 4b;
- `CONSENT_VERSION` moves on and its fingerprint is pinned in `tests/consent-version.test.ts`;
- the switch moves.

## The product owner's decisions (2026-11-30)

- **What is sold:** official BGM is sold one track at a time, as a one-time purchase.
- **Licence terms:**
  - the licence is non-exclusive;
  - it cannot be transferred or sublicensed;
  - it has no fixed end date;
  - copyright does not transfer.
- **A track withdrawn from the library:**
  - existing buyers can still use it;
  - they can find it in their account and download it again.
- **The confirmation screen:** each licence type says what is bought, where it is downloaded, and which conditions of use apply.
- **Refunds:**
  - Within 7 days of payment, before a successful download, a full refund is available.
  - After the first successful download, a change of mind is not refunded.
  - Non-delivery, a damaged file, a duplicate charge, or a refund the law requires is handled separately.
  - Anything else can be appealed to support and is handled by a person.
- **"Successful download" is not measured:** the API only signs download links, so issuing or clicking a link is not counted as a download. Support handles refunds. Where a successful download cannot be confirmed, "already downloaded" is not grounds to refuse.
- **What a full refund does:** it closes the licence and its downloads, and keeps the order record.
- **Sale rights:** they are decided track by track in `/admin/marketplace`, and marked `cleared` with a recorded basis only once these are confirmed:
  - the generation source;
  - the material licences;
  - the grounds for licensing the track to others.

  Publishing a track for listening and approving it for sale are two separate steps.

## Change to section 4a, last sentence

> Previews of the official catalogue at /marketplace are for listening; a licence for a catalogue track is described in section 4b.

## New section 4b. Official BGM licences

> At /marketplace you may buy a licence for one track of YUHA's official BGM catalogue, for the price shown before you pay. The purchase is one-time: it does not renew and there is nothing to cancel.
>
> The licence lets the account that bought it download the track's full audio and use it for the same purposes, and under the same prohibitions, as background music in section 4a. It is non-exclusive, cannot be transferred or sublicensed, and has no fixed end date. Licensed tracks are listed under "My songs", where they can be downloaded again at any time. If a track is later withdrawn from the catalogue, a licence already bought stays valid and its download stays available.
>
> This is a licence to use the music, not a transfer of copyright, and other people may license the same track.
>
> Refunds: within 7 days of payment, and before a successful download, you may ask for a full refund. After the first successful download, a change of mind is not refunded. A file that cannot be delivered or is damaged, a duplicate charge, or a refund the law requires is handled separately; anything else may be raised with support and is reviewed by a person. After a full refund the licence and its download end; the order record is kept.

The song licence (section 4) needs the same refund paragraph. The draft is the paragraph above, with "song" in place of "track".

## Confirmation screen (最終確認画面), as now implemented

Keys `checkout.{bgm,song}.*`, `checkout.licence.refund` and `checkout.label.terms` in `apps/web/src/lib/i18n-{zh,ja,en}.ts`.

| Row | 官方 BGM | 歌曲授权 |
| --- | --- | --- |
| 内容 | 官方 BGM《{title}》的使用授权 1 份，含完整音频下载 | 歌曲《{title}》的使用授权 1 份，含音频下载 |
| 交付 | 付款确认后，可在 BGM 曲库下载完整音频；之后也可以随时在「我的作品」里重新下载 | 付款确认后，可在这首歌的页面下载音频 |
| 有效期 | 授权长期有效；可使用的范围见服务条款 | 同左 |
| 使用条件 | 与 AI 背景音乐相同的使用范围（第 4a 条）……非独占、不可转让或转授权，著作权不转移 | 按第 4 条和这首歌生成时记录的使用条件……非独占、不可转让，著作权不转移 |
| 退款 | 成功下载前，付款后 7 天内可申请全额退款；首次成功下载后，单纯改变主意不予退款……全额退款后，授权和下载将关闭，订单记录保留 | 同左 |

## What the code does, so the text matches it

| The text says | The code |
| --- | --- |
| One-time, no renewal | Product `official_bgm_license`, `kind: one_time`, ¥980 |
| Download from the library, again from "My songs" | `GET /v1/marketplace/bgm/:id/master` for any active licence; `GET /v1/me/bgm-licences` lists them, withdrawn tracks included |
| A withdrawn track stays licensed and downloadable | The download checks the licence row, not the track's state (tested) |
| A full refund closes the licence and its download, and keeps the order | `charge.refunded` for the full amount sets `revoked_at` on the licence row (official BGM and song); downloads and exports refuse it. The order and the row stay (tested). |
| A partial refund leaves it | Revocation only when the refunded amount reaches the price (tested) |
| Buying again after a refund | One *active* licence per buyer per track (migrations 0047, 0048) |

## Open points

- **A stablecoin-paid licence has no refund path in the system.** A refund made by hand outside Stripe will not close the licence by itself. Support would need an admin action for it, which is not built yet.
- **"Successful download" is never recorded.** That is deliberate, per the owner's decision above. The rule is applied by support.
