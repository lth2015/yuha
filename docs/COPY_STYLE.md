# Copy style

Product owner, 2026-11-30: the interface read like a system explaining itself
— long, defensive, with no point — not like a commercial product. The fix was
a pass over every dictionary string (`apps/web/src/lib/i18n-*.ts`). These are
the rules it applied; new copy follows them.

## The rules

1. **One message, one point.** Say what the person gets or what they should
   do. "带上 YUHA 标识，与朋友一起分享创意", not a paragraph on how the end
   card is composed.
2. **No implementation.** Vendors, storage, servers, models, queues and ledgers
   are ours to know. Name a third party only where the law needs it, and say it
   once, briefly.
3. **At most one reassurance, and only where money is at stake.** "未扣额度"
   after a failure, yes. "不会…也不会…也不会…", no.
4. **No second sentence in parentheses.** If it matters, it is its own short
   sentence; usually it does not matter.
5. **Errors: what happened, then what to do.** Two short sentences at most.
6. **Do not explain the UI's own logic.** "Refresh only checks this task and
   does not resubmit" is an engineer's worry written onto the user's screen.
7. **The three languages say the same thing natively**, each as short as its
   language allows — not a translation of the longest one.

## What stays long on purpose

Some text is a contract or a statutory display, and its length is its content.
It changes only with the product owner's decision and, where marked, a lawyer's:

- the 特定商取引法 final-confirmation rows at checkout (`checkout.*.terms`,
  `checkout.licence.refund`, `checkout.refund`, validity and renewal rows);
- licence scope at the point of sale (`checkout.*.terms`, `rights.*`). Not repeated
  beside every generate button: the AI BGM page's licence paragraph and its "1 credit,
  free if it fails" line went on 2026-12-01 (product owner: the terms say the first,
  and the second is said wherever a credit is spent);
- consent and account deletion (`consent.*`, `acct.deleteBody`) — consent
  wording is versioned (`CONSENT_VERSION`);
- the photo rights confirmation (`photo.rights`);
- the steward notice (`legal.steward`) and the 特商法 page.

## Open item

`sceneMv.privacy` still names Google in one line, because the privacy policy
(Legal §4) does not yet list a video model provider. Once counsel has added the
provider there, that line can be removed.
