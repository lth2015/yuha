# Operations

Runbook for LOOPSCENE. `PROJECT_TASK.md` §12.3 and §13.

The QA deployment path is implemented by GitHub Actions. Commits to `main`,
`master` or `yuha` run CI, then build and push separate API and worker images,
and finally deploy QA with immutable ECR digests.

---

## 1. Deploying

### Prerequisites (one-time)

1. **RDS parameter group** must set `log_bin_trust_function_creators = 1`.
   The licence-immutability trigger (SEC-08) cannot be created without it, and
   the migration **fails with an explicit message** rather than skipping the
   trigger. Terraform sets this in `infra/terraform/data.tf`; changing it
   requires a reboot of the instance.
2. **Secrets** — Terraform creates the Secrets Manager containers with
   placeholders and `ignore_changes` on the value. Write the real values out of
   band:

```bash
aws secretsmanager put-secret-value --secret-id loopscene-<env>/app --secret-string '{
  "STRIPE_SECRET_KEY": "...", "STRIPE_WEBHOOK_SECRET": "...",
  "TOKENSTARS_API_KEY": "...", "MUSIC_API_KEY": "..."
}'
```

Never put a real key in `values.yaml`, in git, or in Terraform state.

### Release

The normal path is Actions → Deploy QA (`.github/workflows/deploy.yml`), and
`deploy/runbook.md` is the procedure. What follows is the same thing by hand,
for when the workflow cannot run.

```bash
# 1. Build and push each workload separately. Tags are not acceptable deploy references.
docker build -f Dockerfile.api -t $ECR/music/api:$SHA .
docker push $ECR/music/api:$SHA
API_DIGEST=$(docker inspect --format='{{index .RepoDigests 0}}' $ECR/music/api:$SHA | cut -d@ -f2)

docker build -f Dockerfile.worker -t $ECR/music/worker:$SHA .
docker push $ECR/music/worker:$SHA
WORKER_DIGEST=$(docker inspect --format='{{index .RepoDigests 0}}' $ECR/music/worker:$SHA | cut -d@ -f2)

# 2. Deploy. Migrations run as a pre-upgrade hook, before any new pod starts.
helm upgrade --install yuha infra/helm/loopscene \
  --namespace qa-music --create-namespace \
  --values deploy/envs/$ENV.yaml \
  --set image.api.repository=music/api \
  --set image.worker.repository=music/worker \
  --set image.api.digest=$API_DIGEST --set image.worker.digest=$WORKER_DIGEST \
  --atomic --timeout 10m
```

The shared ECR repositories are intentionally named `music/api` and
`music/worker`; QA and production are distinguished by the immutable image
tag/digest and deployment environment, not by separate repository names. The
namespace is `qa-music`, and despite the name it **is** production: it serves
yuha.studio, and no separate environment is planned (see CLAUDE.md,
"One environment").

The chart **refuses to render** without a digest. A mutable tag would make
"roll back to the previous release" ambiguous, which is unacceptable on a path
that moves money.

### Post-deploy checks

```bash
kubectl -n yuha get pods
curl -sf https://$HOST/health
curl -s https://$HOST/v1/runtime | jq '{mode, demo, features}'
```

Confirm `mode` is what you intended and that `features.commercialDeliveryEnabled`
matches the actual signed agreement. If it says `true` without one, stop and fix
the configuration before announcing anything.

---

## 2. Rollback

```bash
helm rollback yuha <REVISION> --namespace yuha --wait
```

**Before rolling back, check whether the release ran a migration.** Application
rollback is instant; schema rollback is not. Migrations must therefore be
written forward-compatible: the previous image has to keep working against the
new schema. In practice:

- adding a nullable column or a new table — safe to roll back;
- dropping or renaming a column, or adding a NOT NULL without a default — **not**
  safe. Split it across two releases (add → backfill → switch reads → drop later).

If a migration failed part-way, note that MySQL DDL is not transactional: the
schema may be partly applied. The runner names the exact failing statement.
Repair forward with a new migration file; never edit an applied one — the
checksum guard will reject it (`§12.3 向前修复`).

---

## 3. Daily reconciliation

Run every day, or watch the alarms that cover the same ground.

### Credit ledger

```bash
curl -s -H "Authorization: Bearer $STAFF" https://$HOST/v1/admin/reconciliation | jq
```

`ok: true` means the per-batch counters agree with the append-only ledger.

The same check is on the console's operations tab (「台账不一致」). When it is
not zero, the card lists each affected account by email with the counter that
disagrees (granted / reserved / used) and both values, at most 20 batches;
the email opens the customer console on that account, where compensation is.

**A discrepancy is never auto-corrected.** It means a bug wrote a counter
without a matching entry; automatically "fixing" it destroys the evidence needed
to find the cause. Instead:

1. Note the affected `batch_id`s and freeze further manual adjustments.
2. Read `ledger_entries` for those batches to reconstruct the intended state.
3. Find and fix the code path that produced the divergence.
4. Correct the user's balance through the **compensation** flow, which adds a
   new batch and leaves the original history intact.

### Payments

```bash
curl -s -H "Authorization: Bearer $STAFF" https://$HOST/v1/admin/overview \
  | jq '.revenue'
```

`ungrantedPaidOrders` should be 0. Non-zero means a payment succeeded but the
entitlement never landed; the worker's `recoverUngrantedOrders` sweep repairs
these automatically each minute, so a persistent non-zero value means the sweep
is not running or is failing — check the worker logs.

---

## 4. Alerts and responses

| Alarm | Means | Response |
| --- | --- | --- |
| `queue-age` > 180s | Users are waiting; the UI already says "delayed" | Check worker pods and provider latency. Do **not** scale past the provider's concurrency quota — it will not help. |
| `dlq-not-empty` | A job failed every retry | Inspect the DLQ message and the job's `generation_attempts`. Credits are already released; confirm before replaying. |
| `upstream-failure-rate` > 5% | Below the §12.3 target | Check the provider's status. Consider pausing generation via the runtime switch; order lookup and existing downloads keep working. |
| `daily-budget` > 80% | Approaching the spend cap | Decide deliberately whether to raise `DAILY_BUDGET_MINOR`. At 100% new generation pauses. |
| `webhook-backlog` > 20 | Entitlements are delayed | Check the worker's webhook loop. Events are persisted, so nothing is lost — it is a delay, not a loss. |
| `ledger-discrepancy` > 0 | Counters disagree with the ledger | Section 3. Investigate; do not auto-correct. |
| `ungranted-paid-orders` > 0 | Charged but no credits | Should self-heal. If not, the worker is down. |
| `stale-unknown-jobs` > 0 | Jobs past the 15-minute verification window | Should self-heal (fail + release). If not, the maintenance loop is down. |
| Console banner "the music engine may be down" | Three or more engine failures (not content refusals) since the newest delivery | The engine, not the words. A CUDA fault is restarted on its own within five minutes by the host watchdog (`engine_watchdog.py`, cron, installed by `update.sh`; at most three restarts in six hours) — read `~/yuha-spark/watchdog.log` first: `restart` lines mean it acted, `give_up` means it stopped trying. Otherwise, on the DGX: `nvidia-smi` (what holds the GPU), then `docker restart yuha-acestep15` and wait a minute for the model to load. Confirm with `deploy/dgx/music/server/probe_v15.py`: its jazz control must render. 2026-12-02: `CUBLAS_STATUS_INTERNAL_ERROR` on every request, jazz included. The failure's reason is the end of the engine traceback, which the service records since #257. |

The application-published alarms use `treat_missing_data = "breaching"`. An
alarm on a metric that nothing publishes looks healthy while being blind, which
is worse than no alarm at all.

---

## 5. Refunds

A refund arrives as a Stripe webhook and is processed automatically:

- unused units are revoked;
- **reserved** units (in-flight jobs) and **consumed** units (delivered work) are
  **not** clawed back;
- a `refund_partial_fulfilment` event is recorded when either remains, for a
  human to look at;
- a licence (a song licence or an official BGM licence) closes on a **full**
  refund: its download and exports stop, and the order and the licence row stay
  as the record. A partial refund leaves it standing;
- the order becomes `refunded` or `partially_refunded`.

Refunds are idempotent on the refund object id, so a redelivered event revokes
nothing further.

**A refund made outside Stripe** (stablecoin: JPYC / USDC / NETX sent back from
the operator's wallet) is invisible to the system until it is recorded:

1. Send the refund from the wallet.
2. In the console, go to **订单 / Orders** and find the stablecoin order. Choose
   「记录站外退款」 and fill in three things:
   - the **running total refunded** (yen, as the order shows it);
   - the transfer hash as evidence;
   - a reason.
3. The same code as a card refund then runs:
   - unused credits are withdrawn, or the licence is closed on a full refund;
   - the order status moves;
   - an `order.manual_refund` audit row is written;
   - the buyer gets the refund notice ("sent to your wallet").

   Entering the same total twice adds nothing.

Card orders do not offer this: their refund is made in Stripe, whose webhook
records it, and recording it twice would double it.

**Licence refunds** (product owner, 2026-11-30):
- Within 7 days of payment, before a successful download, the buyer can have a
  full refund.
- After the first successful download, a change of mind is not refunded.
- Non-delivery, a damaged file, a duplicate charge or a refund the law requires
  is handled separately. Anything else is reviewed by a person.
- The system never records a successful download, because it only signs links.
  If support cannot confirm a download, "already downloaded" is not grounds to
  refuse.

**Manual decision needed** when a user requests a refund for credits they have
already spent. The system will not revoke delivered work automatically. The
proposed policy — unused and within 7 days of purchase — is **not yet legally
reviewed** (see `docs/LAUNCH_READINESS.md`), so until it is, escalate rather
than applying it as if it were settled.

---

### Customer notices for refunds and cancellations

Customers are emailed (Japanese, Chinese and English in one body) when a refund
is recorded, when their subscription is set to end at the close of its period,
and when it has ended — whether the change was made in the app, in Stripe's
portal or by an operator in the Stripe dashboard. Each is sent once
(`customer_notices`, migration 0024), however Stripe redelivers the event.
`services/billing-notices.ts`.

## 5a. Opening official BGM sales

Three people, in this order. The API refuses to start with
`OFFICIAL_BGM_MARKETPLACE_SALES` on and no Price id, so step 2 comes before
step 3, never after.

1. **A Stripe administrator (live mode)** creates the Product and its Price:
   - Product name `Official BGM licence — one track`
   - Price **980 JPY, one-time** (not recurring), tax behaviour *inclusive* or
     left unspecified — never *exclusive*, which adds tax on top of the ¥980
     the page shows; active.
   - Copies the Price id (`price_…`). It is not a secret.
2. **SRE** adds one key to the `qa-music-api-config` ConfigMap in namespace
   `qa-music` (it is not in git):
   `STRIPE_PRICE_ID_OFFICIAL_BGM_LICENSE=<price id>`. No restart is needed:
   step 3's deploy rolls the API, which reads the ConfigMap at start.
3. **A pull request** sets `OFFICIAL_BGM_MARKETPLACE_SALES` (`staff`, or `all` — production has been `all` since 2026-12-01) in
   `deploy/k8s/qa/resources.yaml`. Deploy QA then writes the id into
   `product_catalog` ("Write the price catalogue": it asks Stripe and fails,
   writing nothing, if the id is wrong) and `check-prices` compares amount,
   currency, interval, tax and active state. Both steps green means Checkout
   will charge that Price.

Then test with a real card: buy, download from the library, re-download from
我的作品 → BGM licences, and refund in full from Stripe (the licence and its
download must close; the order stays). Whatever the switch says, a track shows
a price only once its sale right is recorded on /admin/marketplace.

## 6. Compensation

For a user who lost credits to something that was our fault:

```bash
curl -X POST https://$HOST/v1/admin/users/$USER_ID/compensate \
  -H "Authorization: Bearer $STAFF" -H 'content-type: application/json' \
  -d '{"units": 2, "reason": "upstream outage 2026-09-10, goodwill credit"}'
```

This creates a **new** compensation batch. It never edits the original
consumption, so the history of what actually happened stays intact. The reason
is mandatory and is written to `audit_logs` with the operator and the before/
after state.

Most cases need no intervention: technical failure, provider rejection, failed
output checks and verification timeouts all release the credit automatically.

### Compensation is not a gift

Compensation says, in the ledger, that we broke something and are putting it
right. It is capped at 20 units per call, at
`ADMIN_COMPENSATION_MAX_UNITS_PER_DAY` per operator per rolling day, and dated
by `EXPIRED_BATCH_COMPENSATION_DAYS`. The daily total was added late: capped
per call is not capped, and this route is open to `support`, which is the
wider of the two doors. If what you actually want is to **give**
somebody credits — a friend trying the product, an apology that is not for a
technical failure, a small giveaway — use §6a instead. Routing a giveaway
through this endpoint would say in the books that a failure happened, and
"how much have we given away" would stop having an answer.

---

## 6a. Giving credits to somebody

In the console: the **Customers and credits** panel on `/admin`, below the
overview, cost, revenue and rights-case sections. Search by email, open the
account, read where the credits they already hold came from and when they
expire, then enter a number and a reason.

This screen exists because none of it did. The only route that granted units
took a user UUID in its path, there was no way anywhere in the product to turn
an email address into that UUID, and `services/purchase-cap.ts` meanwhile
assured the reader that an operator "can issue credits directly from the
console" — offering that as the reason not to worry about the purchase cap
stopping a real customer. The escape hatch was not there.

By API, if you have the account id already:

```bash
curl -X POST https://$HOST/v1/admin/users/$USER_ID/grant \
  -H "Authorization: Bearer $ADMIN" -H 'content-type: application/json' \
  -d '{"units": 50, "reason": "friend trying the product"}'
```

What it will refuse, and why each one exists:

| Refusal | Reason |
| --- | --- |
| more than `ADMIN_GRANT_MAX_UNITS` (100) in one gift | 500 instead of 50 is one keystroke |
| more than `ADMIN_GRANT_MAX_UNITS_PER_DAY` (500) **per operator** | the per-gift cap bounds nothing on its own — fifty gifts of fifty is still two and a half thousand generations of provider cost. This is the limit that matters if an operator account is compromised |
| a validity longer than `ADMIN_GRANT_VALIDITY_DAYS` (90) | a giveaway that never expires is a liability nobody remembers agreeing to. You may shorten it per gift, never lengthen it |
| a suspended account | somebody decided to stop serving it |
| a deleted account | granting credits to the row an executed erasure left behind would quietly undo the erasure |
| no reason | the audit row is the only record of why, and the column is NOT NULL |
| `support` calling it at all | a credit is a generation and a generation is provider cost, so this spends money. Support can compensate — an apology for a failure of ours, 20 per call and now a daily total of its own (`ADMIN_COMPENSATION_MAX_UNITS_PER_DAY`) — but giving credits away is a different authority |

Asking twice gives twice — each gift is its own batch. That is the opposite of
the order and invoice paths, which key on a business reference so a replayed
webhook grants once, and it is right here: a person clicking "Give 50" twice
meant it twice.

A **retry** is a different thing, and `idempotencyKey` is how the two are told
apart. The console generates one per attempt and replaces it only once a gift
lands, so pressing the button again after a lost response is the same gift —
the response says `replayed: true` and nothing new is written. A deliberate
second gift sends a new key. By API, pass your own: without one, every call is
a new gift, which is what a lost response used to turn into two.

The customer panel's credit and order lists are capped (100 and 50) and say so
when there is more; the order list used to cap silently at 50 on the screen
whose purpose is to show what an account has bought.

Credits given this way appear in the ledger as `operator_gift`, which is what
makes the question answerable later. `GET /v1/admin/audit-logs` carries the
operator, the reason and the expiry for each one.

---

## 6b. Credit reset

An admin tops every active account up to 5 and gives accounts that paid since
the previous reset 5 more, from the console's 运营 tab, whenever they decide.
The previous reset's credits expire at that moment; reset credits are spent
first. The card shows exactly what a reset will give before the button, and
offers 继续 if a pod roll interrupted one. Rules and implementation:
[CREDIT_RESET.md](CREDIT_RESET.md).

## 6c. Re-aligning lyrics

After `deploy/dgx/update.sh` ships an aligner change, songs made before it
keep their old timing until an admin runs 重新对齐歌词 on the same 运营 tab.
It re-aligns sung songs one at a time on the DGX, rewrites a song only when
the aligner heard it, never touches an owner's correction, and offers 继续 if
a pod roll interrupted it. Rules: [LYRIC_ALIGNMENT.md](LYRIC_ALIGNMENT.md).

## 6d. Someone cannot pass two-step sign-in

Read what the page said first: 「验证码不匹配」 is a wrong or stale code (five in
a row locks the account for 15 minutes), and 「出了点问题」 with a request id is a
server error that never looked at the code — check the log before anything
else. A recovery code works even when the stored authenticator secret cannot
be decrypted. When nothing the owner holds works, `deploy/k8s/qa/mfa-reset.yaml`
removes the factor and records why in `audit_logs`. Steps:
[OPERATIONS_MFA_RESET.md](OPERATIONS_MFA_RESET.md).

## 7. Rights complaints

1. A complaint arrives at `POST /v1/rights-cases` — no account, no payment.
2. It is recorded and audited (`rights_case.received`); nothing is paused yet.
   Until 2026-10-29 a claim naming a track suspended it on arrival, which let
   one anonymous, evidence-free request take any song offline.
3. Acknowledge the reporter within one business day, and check the console's
   rights tab daily: a received case waits on a person.
4. If there are reasonable grounds, take it up — **審査開始・配信停止**
   (`under_review`): distribution is suspended and the licence snapshot moves
   to `suspended`; new download links stop being issued.
5. Investigate, then resolve as `dismissed` / `restored` (track returns to
   deliverable) or `upheld` (track stays suspended, licence revoked).

Every resolution requires a reason and is audited. Admin role only.

Two things to state honestly, in this order, whenever a suspension happens:

- a suspension is **not** a finding of infringement — the user gets to respond;
- files already downloaded to a device or posted to an external platform
  **cannot** be technically recalled. Offer notification and cooperation; do not
  promise retrieval.

A track under an open case cannot be deleted by its owner, so evidence survives.

---

## 7b. Keys that hash people's data

Two hashes are kept about people, both HMAC-SHA256 with a server-side key
(docs/legal/PRIVACY_CHANGES_2026-11.md; second round of advice, 7: no fixed
rotation period is promised in the policy, but rotation, revocation, access
and incident response are kept here). The privacy text promises the records,
not the key, are deleted at 7 days; the key's lifetime is managed separately.

| Hash | Table | Key, first one set wins | Record kept |
| --- | --- | --- | --- |
| Guest-trial device and network (`apps/api/src/services/guest-trial.ts`) | `guest_trials.device_ref`, `ip_ref` | `STORAGE_SIGNING_SECRET`, then `GOOGLE_SESSION_SECRET`, then `DEV_AUTH_SECRET`; **none: no trial** (no public fallback) | 7 days, claimed or not |
| Sign-in source (`apps/api/src/services/notices.ts`) | `known_sign_in_sources.source_hash` | `STORAGE_SIGNING_SECRET`, then `DEV_AUTH_SECRET`; **none: nothing recorded, no notice** (no public fallback) | while the account exists |

**Access.** The keys live only in the `qa-music-api-secrets-kv` secret in AWS
Secrets Manager. Nobody reads them for routine work; reading or changing that
secret is an operator action with a reason in the change log.

**Rotation.** Rotate when someone with access to the secret leaves, when the
secret may have been exposed, and otherwise once a year. What a rotation of
each key also changes:

- `STORAGE_SIGNING_SECRET` also signs audio links (`routes/files.ts`, the
  local storage adapter). Links already handed out stop working at once;
  they are short-lived and re-issued on the next page load. Every account's
  known sign-in sources stop matching, so **each user gets one "new sign-in"
  email** on their next sign-in. Rotate in a quiet hour and expect it.
- `GOOGLE_SESSION_SECRET` (only when `STORAGE_SIGNING_SECRET` is unset):
  signs every session, so **everyone is signed out**.
- For guest trials, a rotation only means that, for at most 7 days, a device
  or network that already had a trial may get another. Nothing else.

Steps: put the new value in the secret, roll the API and worker pods
(`kubectl -n qa-music rollout restart deploy/yuha-api deploy/yuha-worker`),
check `/health`, sign in once, open one song (audio plays), and note the date
and reason here.

**Revocation / suspected exposure.** Rotate immediately as above. Then: the
guest-trial hashes still in the table were made with the exposed key, so
delete them early (`UPDATE guest_trials SET device_ref = NULL, ip_ref = NULL
WHERE device_ref IS NOT NULL OR ip_ref IS NOT NULL`); the only cost is that
the trial limits restart. Record what was exposed, when, and to whom, and
treat it as a personal-data incident: an IPv4 address hashed under a known key
can be recovered by trying them all.

| Date | Key | Reason |
| --- | --- | --- |
| | | |

## 7a. Browser security headers on the web app

The web app's HTML is served by S3 behind CloudFront, so its response headers
are a CloudFront **response headers policy** on that distribution. Nothing in
this repository sets them, and the API's own headers do not reach those pages.
The security review of 2026-10-29 found none set. Attach a policy with:

| Header | Value |
| --- | --- |
| `X-Frame-Options` | `DENY` |
| `Content-Security-Policy` | `frame-ancestors 'none'` first. Add a full policy in **Report-Only** until Google sign-in, Stripe redirects, audio, downloads and fonts are confirmed, then enforce it |
| `X-Content-Type-Options` | `nosniff` |
| `Referrer-Policy` | `strict-origin-when-cross-origin` |
| `Strict-Transport-Security` | `max-age=31536000` once every subdomain serves HTTPS. Decide `includeSubDomains`/`preload` separately |
| `Permissions-Policy` | `camera=(self), microphone=(), geolocation=()` (Air uses the camera) |

Check it against the real entry point, with `curl -sI https://yuha.studio/`,
and by framing the site from another origin. The API sets the first four
itself (`server.ts`).

---

## 8. Pausing generation

Without a deploy. This writes the whole `feature_overrides` object; the NETX
pause is a separate setting (below) and is not touched by it.

```bash
curl -X PUT https://$HOST/v1/admin/settings/feature_overrides \
  -H "Authorization: Bearer $ADMIN" -H 'content-type: application/json' \
  -d '{"value": {"generationEnabled": false}, "reason": "provider outage, ref INC-123"}'
```

The console's operations tab shows the result on the **运行开关 / 機能スイッチ /
Feature switches** card: every feature, on or off, and for one an operator
turned off, the reason given and when — first and in red. Resume with the same
call and `"value": {}` once the incident is over; the card is how anyone can
tell that it has not been.

### Pausing NETX

Console → 運用指標 → NETX card, with a reason; or:

```bash
curl -X PUT https://$HOST/v1/admin/netx-payments \
  -H "Authorization: Bearer $ADMIN" -H 'content-type: application/json' \
  -d '{"accepting": false, "reason": "market below ¥40, ref OPS-123"}'
```

New NETX quotes stop at once; payments for quotes already issued are still
found and credited. Pause rather than setting `STABLECOIN_NETX_ENABLED=false`,
which also stops the BSC scanner (docs/NETX_PAYMENT.md §4).

New generation stops; order lookup, the library and existing downloads continue
to work (§12.3 requires exactly that split).

Runtime switches can only turn things **off**. Re-enabling something the run
mode forbids is impossible from here by design — an operator must not be able to
enable commercial delivery from a console.

---

## 9. Backup and recovery

- **Automated backups** with PITR: 14 days in production.
- **Targets: RPO 15 minutes, RTO 4 hours.** These are targets from §12.3, and
  they remain **unverified** until a restore drill is performed. Do not report
  them as met before then.

Drill procedure (not yet run):

```bash
aws rds restore-db-instance-to-point-in-time \
  --source-db-instance-identifier loopscene-production \
  --target-db-instance-identifier loopscene-restore-test \
  --restore-time <ISO8601>

# Then, against the restored instance:
#  1. run the reconciliation query — counters must match the ledger
#  2. confirm no entitlement_batches row violates the CHECK constraints
#  3. confirm license_snapshots rows are intact and the trigger exists
#  4. record actual elapsed time as the measured RTO
```

S3 delivery is versioned; the quarantine zone expires after 30 days and is not
part of recovery — it holds raw provider output for failure investigation only.

---

## 10. Shutting down cleanly

If generation must stop permanently or for a long period, §12.3 requires order
lookup and lawful historical downloads to keep working:

1. Set `generationEnabled: false`.
2. Leave the API, the database and the delivery bucket running.
3. Notify users with a date after which downloads will end, giving enough time
   to retrieve their files.
4. Only then consider decommissioning storage.

Do **not** delete the delivery bucket while telling users their existing tracks
remain usable. Their licence records say the usage rights survive; the files
have to survive with them.
