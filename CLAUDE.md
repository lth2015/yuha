# YUHA

An AI song studio: describe a feeling, get a finished song — instrumental or
sung, 30s to 4 minutes. pnpm monorepo: `apps/{api,web,worker}`,
`packages/{contracts,db,providers}`.

**The product is YUHA.** Two earlier names survive only where renaming is
unsafe: `0002_sonare_songs.sql` is an applied, checksum-tracked migration whose
name and bytes are frozen, and code comments throughout cite `PROJECT_TASK.md`
by section. That document and the four under `spec/` belonged to two other
companies and were **withdrawn from this repository on 2026-10-09** pending
advice; they are held outside git (`_legal-hold/`, gitignored). Do not restore
them, and do not rewrite the citations — they point at a real document that is
simply no longer public. Infrastructure identifiers (Helm chart,
Terraform resources, the dev database in `docker-compose.yml`) still read
`loopscene`; renaming those forces resource recreation, so it is a separate,
deliberate decision. Do not "tidy" either group.

**One environment: "QA" is production.** yuha.studio is served from the
`qa-music` namespace, deployed by the workflow named "Deploy QA" on every merge
to master, with `RUN_MODE=production` and live Stripe since 2026-10-20. "QA" in
those names is the SRE team's label; there is no other QA or production
environment and none is planned. Say "production" for it. Merging to master
**is** releasing to users. `deploy/envs/production.yaml` and the Terraform/Helm
path describe a separate account that was never built; they are not what is
live. The names stay, like `loopscene`, because renaming recreates resources.

**Apache-2.0, stewarded by NETX, operated by someone else.** The code is
donated to the NETX technical community (<https://www.netx.world/>), which is
the upstream steward: `LICENSE`, `NOTICE`, `GOVERNANCE.md`, `CONTRIBUTING.md`.
The service at yuha.studio was **not** donated — the Stripe account, the
特定商取引法 販売業者, the privacy controller, refunds and support all stay with
its operator. Two consequences bind every change you make:

- Every operator-identity value on a disclosure surface is an interpolation
  of what `GET /v1/legal/business-disclosure` served — never a literal, never a
  dictionary key. That is what keeps any name, the steward's included, out of a
  statutory field. And the operator's own name, address, telephone number and
  email go in **no file at all** — not a values file, not a ConfigMap, not a
  test fixture, not a comment. They come from the deployment's secret store.
  `pnpm check:stewardship` fails on either, row by row; its header is equally
  explicit about what a green run does *not* establish.
- NETX's own legal particulars are nowhere in this repository on purpose:
  netx.world publishes none, so there is nothing to copy and nothing to infer.
  If a file needs them, they come from the executed agreement, not from you.

## Agent skills

Development on this repo runs through **Matt Pocock's engineering skills**
(plugin `mattpocock-skills@mattpocock`, declared in `.claude/settings.json`).
Use them instead of ad-hoc improvisation:

| Situation | Skill |
| --- | --- |
| Unsure which flow fits | `/ask-matt` |
| Turning a conversation into a spec | `/to-spec` |
| Breaking a plan into tracer-bullet tickets | `/to-tickets` |
| Building the work a spec or ticket describes | `/implement` |
| Writing or changing behaviour-bearing code | `tdd` (red → green → refactor) |
| A hard bug or perf regression | `diagnosing-bugs` |
| Designing a module or its seams | `codebase-design` |
| Naming things / sharpening the domain | `domain-modeling` |
| Before committing a change | `code-review` |
| A merge or rebase conflict | `resolving-merge-conflicts` |
| Planning work larger than one session | `/wayfinder` |

Rules of engagement:

- Non-trivial features start at `/to-spec` or `/to-tickets`, not at the editor.
- Behaviour-bearing code is written under `tdd`. Test one vertical slice at a
  time; `pnpm test` (vitest) is the loop.
- Finish with `code-review` before committing.
- Never `git merge --abort` / `rebase --abort`; use `resolving-merge-conflicts`.

## Scope decisions

- **Payments follow one rule: [docs/PAYMENTS_DESIGN.md](docs/PAYMENTS_DESIGN.md).**
  What you buy (top-up pack / subscription / song licence) and how you pay
  (card / JPYC / USDC) are separate; the matrix is computed once in
  `apps/api/src/services/payment-methods.ts` and only rendered by the web app.
  Subscriptions are card-only because a stablecoin cannot be charged monthly;
  stablecoin buyers top up. Never add a per-price-key list of who may pay how.

- **No public feed, no likes, no visible counters.** There is no browsable
  feed and no like system: no list endpoint, no Explore page, and migration
  0005 dropped `song_likes` and `tracks.like_count`. Songs are private, and
  "public" means anyone holding the link can open it.

  This bullet used to claim the Explore *routes, schema and tests* were gone
  too. They were not — `routes/explore.ts`, `tracks.play_count` and
  `tests/explore.test.ts` all still existed, and the song page rendered a play
  count next to the creator's name. A scope decision that the code contradicts
  is worse than no decision, so this now describes what is actually true.

  Plays **are** still counted: `POST /v1/explore/:id/plays` increments
  `tracks.play_count`, because operations needs to know what gets listened to.
  They are never shown to customers — `playCount` is deliberately absent from
  the track view a client receives, so it cannot be rendered back onto a page
  by a later change. Showing the number turns a private song into a
  performance, and a song with two plays into a failure. Staff see them on the
  operations tab (`listeningSnapshot` in `packages/db/src/reporting.ts`), which
  is the reader the counter is kept for; `tests/admin-listening.test.ts` pins
  both halves.

  The home page's showcase of published songs, and the `GET /v1/explore`
  list behind it, were removed on 2026-11-25 by the product owner's decision;
  `tests/explore.test.ts` pins that the list route is gone.

  Do not reintroduce a browsable feed, a like system, or any user-visible
  engagement counter without asking.
- **No creator revenue sharing.** The platform sells its own service; the
  earnings ledger and per-sale share rate are removed. What a licence records
  is who authored a song, who holds usage rights, and what was paid.
- **Authorship records are load-bearing.** `track_licenses` is kept precisely
  because it is the authorship/rights proof intended to move on-chain later.
  Treat it as a system of record, not as leftover monetisation plumbing.
- **Full songs, with vocals.** The simple path on the home page makes one
  decision (vocals or instrumental) and commits to 2:00; everything else —
  length, style tags, your own lyrics, visibility — lives in `/create`.

Per-repo skill configuration (issue tracker, triage labels, domain docs) is not
scaffolded yet — run `/setup-matt-pocock-skills` once to generate
`docs/agents/*.md`.

## Verifying

Verify the **claim**, not the render. A screenshot and a passing typecheck say
the page drew; they do not say the thing it promises is true.

This is not abstract. The composer told users "what you wrote is saved" for
three commits while a race between the load and save effects wiped the draft
on every mount. The string rendered correctly in all three languages, the
`aria-label` was right, and every check run against it passed — because every
check was about the rendering.

- **A promise in the UI is a test.** "Saved" → reload and look. "No credit
  spent" → read the ledger. "Cancel anytime" → cancel.
- **Deleting a file: list its exports and grep each one first.** `wakeBeat`,
  the only thing that resumed the AudioContext, was lost by removing the
  component that happened to call it — a component correctly identified as
  decorative. `pnpm check:orphans` now catches that shape.
- **Run the command that establishes a fact before stating the fact.**
- **Third-party API semantics: check them or mark them unverified.** Passing
  `payment_method_types` to Stripe silently opts out of the account's other
  payment methods; the comment above that call confidently asserted the
  opposite.
- **A driver's "did that work" is not the database's.** mysql2 connects with
  CLIENT_FOUND_ROWS, so `affectedRows` counts rows MATCHED, not changed: an
  `INSERT ... ON DUPLICATE KEY UPDATE id = id` reports 1 when it inserted
  nothing, and an `UPDATE` that changes no value reports 1 too. `INSERT IGNORE`
  does report 0 for a skipped row. `grantLicense` returned `created: true` for
  every duplicate for as long as it existed, unnoticed because the caller
  discarded it — and the fix that started using it would have detected nothing
  while looking tested. Read the row back when the answer decides money.
- **An unrouted path does not 404 — it answers the SPA, with 200.** In front of
  the api sits `location / { try_files $uri /index.html; }`, so a POST to a
  path the proxy does not forward comes back 200 with the page shell. Stripe
  reads 200 as delivered and never retries, so a webhook on a path nobody
  routed is a customer charged, an event acknowledged, nothing granted, and no
  error in any log. `/health` has the same shape and is already noted in
  `deploy/dgx/README.md`. Check a new public path with a request only the API
  can answer correctly — an unsigned webhook POST must come back 400 — never
  with one that 200 proves nothing about.
- **Match on what the router decided, not on what the client typed.**
  `find-my-way` percent-decodes the path before matching; `req.url` keeps the
  raw target. So `POST /api/%77ebhooks/stripe` was routed to the Stripe webhook
  while a `req.url.startsWith('/api/webhooks/')` predicate said no — the body
  arrived parsed, the signature could not be checked, and the refusal happened
  before the audit row was written. `req.routeOptions.url` is available inside
  a content-type parser and is the string Fastify itself settled on. Decoding
  by hand closes two encodings and leaves the next one.
- **A check must look at the thing that acts, not at the thing that configures
  it.** The Stripe price check compared `STRIPE_PRICE_ID_*` against Stripe, and
  Checkout reads `product_catalog.stripe_price_id`, which only `pnpm seed`
  writes. The documented release path — edit the ConfigMap, roll the pods —
  therefore moved the variable, left the column, and the check printed four
  ticks about ids no purchase touches. A green check on the wrong object is
  worse than no check, because it ends the search.
- **Concatenating a client-supplied path onto an origin is not building a URL.**
  `${PUBLIC_WEB_URL}${successPath}` with `successPath: "@evil.example/"`
  produced `https://yuha.studio@evil.example/` — userinfo, not a path — and a
  leading `.` extends the hostname instead. The schema said
  `z.string().max(200)`, which is not a guard. Build with `new URL` and then
  assert the origin came back unchanged.
- **A self-contained OAuth `state` binds nothing.** It was HMAC-signed, carried
  the PKCE verifier and expired in ten minutes, and its comment claimed that
  "binds the callback to the start request". It bound the callback to *a* start
  request from *any* browser: an attacker who completes consent as themselves
  and hands the callback URL to somebody else signs that person into the
  attacker's account. `state` needs a second half the attacker cannot deliver —
  a cookie — and `SameSite=Lax` is required, because the callback is a
  cross-site top-level GET that `Strict` drops.
- **A check that greps for a name is defeated by spelling the name
  differently.** `check-stewardship` searched the 特商法 page for the steward:
  `Next` passed a case-sensitive `\bNEXT\b`, `スイス` passed `/瑞士|Swiss/i`,
  and a dictionary key passed everything. What cannot be spelled around is the
  *absence* of the right expression — the 販売業者 row must render
  `d.entityName` — so assert that the value comes from the one place that can
  be correct, and no name, the steward's or anyone's, can be in it. Check the
  value, not the vocabulary.
- **A list of needles that can come back empty passes vacuously.** The operator
  scan read its search terms from `deploy/envs/*.yaml`, and `legal:` had to be
  alone on its line — so `legal:   # 販売業者 block` emptied the list, the whole
  scan was inside `if (needles.size)`, and the run printed three confident
  ticks over a repository with the home address pasted into the README. If a
  check derives what to look for, it must fail when it derived nothing.
- **A length floor on a search term drops the shortest thing that matters.**
  The same scan ignored needles under six characters to avoid matching prose,
  which silently excluded the operator's name — a Japanese personal name is
  three characters, and the name was the point. (Writing that name here to
  illustrate the bug is how `pnpm check:stewardship` first failed on this
  file. The check was right and the sentence was wrong.)
- **`git checkout <file>` to undo a planted mutation also discards your own
  session's work on that file.** Testing the new check by appending a line to
  `README.md` and reverting it threw away the Licence section written an hour
  earlier. Back up to a scratch copy and restore from that; the five new
  provenance files are untracked, so `git checkout` would not have restored
  them at all.
- **`filter-repo --replace-text` does not touch commit messages, and a
  wrapped address is not one string.** The first rewrite left the operator's
  name in a commit *subject* (`--replace-message` takes the same file and was
  simply not passed) and left part of the address in a message body, because
  the address had been line-wrapped mid-address and the long literal therefore
  matched nothing. Author and committer identities are a third place a rewrite
  does not reach without `--mailmap`. So verify a redaction by reading every
  blob reachable from every ref, every message, every identity field and every
  annotated tag — `git log -S` counts commits where the number of occurrences
  *changed*, which is a different question and under-reports.
- **"It is private" is a claim about a remote, and remotes are checkable.** A
  whole day's reasoning about how urgent a leak was rested on the repository
  being private. It has been public since the day it was created: one anonymous
  `git ls-remote` and one unauthenticated API read said so in a second, and
  neither was run until after the plan had been written down. The repository's
  visibility, who has access, and whether a fork exists are facts about a
  server, not properties of the local checkout — ask the server.
- **A permission the code needs is a fact about a cloud account, and code
  cannot see it.** Official BGM import wrote a new bucket prefix that the API's
  IAM role had never been granted. Every test passed (they use local
  storage), the feature shipped, and the product owner's upload came back 500;
  two more rounds of "please retry" went by before the error even named the
  step, by which time the SRE who could grant it was gone for the weekend.
  So: a change that needs something new from the account — a prefix, a queue,
  a secret, an outbound host — names it *in the PR*, and asks for it the day
  it is written, not the day it fails. And what the deployment can do is
  checked under the deployment's own identity: the last step of Deploy QA
  writes, reads and deletes under every prefix the API writes
  (`services/storage-probe.ts`; a test fails if API code builds a key under a
  folder that list does not name).
- **Writing down what you redacted re-publishes it.** Three times in one
  session: the operator's name went into a `CLAUDE.md` lesson and into a
  comment in `check-stewardship.mjs` as an example of what the check catches,
  and a piece of the address went into the lesson above — each time as an
  illustration, each time in a committed file. The check caught two of the
  three; a place-name fragment has no shape, so only `.git/stewardship-needles`
  (which git cannot carry) would have caught the third. Describe the class, not
  the value: "part of the address", never the part.
- **A repair that cannot tell "still broken" from "already fixed" destroys
  work.** `mutation-check --repair` copied its backup over the file
  unconditionally, so interrupting a run, restoring by hand and then editing
  for an hour ended with a stale backup stamped over the lot and the word
  "repaired" printed. It now records the mutation's own text and restores only
  when that text is still there.
- **A layout nobody measured at 390 px is a layout nobody has seen at 390 px.**
  1041 tests passed while the admin console on a phone wrapped its tab bar onto
  a second row, cut the customer list's only action button off at the right
  edge and hid a search button past the screen; signed-out visitors on a 360 px
  phone could not see the whole 「登录」 button. Every check was about behaviour
  and every screenshot was 1280 px wide. `document.scrollWidth` would not have
  helped: `body` has `overflow-x: clip`, so too-wide content is silently cut,
  not scrollable, and the page reports its width as fine. `pnpm check:ui`
  drives every routed page at 360/393/768/1280 px in all three languages with
  real data and fails on what a person would call broken; it runs in CI.
  A UI change is not done until it passes — and a new route is not covered
  until it is in that script's page list (the script fails if it is not).
- **Prefer a scripted invariant to an eye.** The ones in this repo — brace
  balance after CSS edits, SQL placeholder counts, contrast maths, dictionary
  key parity, orphaned exports, mutation anchors — have each caught real
  defects. Eyeballing caught none of them.
- **A mutation run that is interrupted leaves its defect in the tree, and a
  mutation whose anchor has moved tests nothing.** `scripts/mutation-check.mjs`
  writes each defect, runs a suite, then restores — so a Ctrl-C or a timeout in
  between leaves one file wrong, and the closing "tree clean" line never
  prints. Two such defects (a scan start block, an agreed-receipt log order)
  sat in the tree after two interrupted runs. Separately, four mutations had
  silently died when the SQL they were written against was rewritten; a dead
  mutation reads exactly like a passing one. Both are now caught: the script
  repairs an interrupted run on its next start (`--repair`), and
  `tests/mutation-anchors.test.ts` fails if any `from` text no longer matches.
  After interrupting a mutation run, check `git diff` before believing a green
  suite.
- **Before declaring yourself blocked, look.** "The tests cannot run here" was
  repeated for fourteen commits on the strength of `node -v` printing v20 and
  Docker not being up. nvm had Node 24 installed the whole time and Docker
  Desktop was sitting in /Applications; the suite runs in twenty seconds.
  That block cost this branch its only real validation — including whether
  two irreversible migrations applied — and it was never real. Reading one
  symptom and declaring the environment insufficient is the same move as
  reading a screenshot and declaring the feature working.

### Two sessions, one test database

Worktrees are cheap and the test database is not: every session on this machine
shares `loopscene_test` on 53307, and `resetData()` truncates between tests. Two
suites running at once interleave truncations and produce failures that look
like deep breakage — foreign keys to `users` failing, "job vanished", "Table
definition has changed", deadlocks — in files the running change never touched.

29 such failures arrived once while a spawned background task was running its
own suite in a sibling worktree. Nothing was wrong. The tell is the *shape*: a
change to a string table cannot deadlock InnoDB, and a failure list that spans
files with no relation to the diff is about the environment, not the diff.

Before believing a broad failure, run one of the failing files alone. If it
passes, nothing is wrong with the change. `ps aux | grep [v]itest` says whether
another suite is running and `git worktree list` says whether there is a
sibling to blame. Do not start fixing.

Then do not wait, either — a session doing TDD runs the suite every few
minutes, and waiting for a gap costs more than the collision. `TEST_DATABASE_URL`
overrides the connection, so give each session its own schema on the same
container:

```bash
docker exec loopscene-mysql-test sh -lc 'mysql -uroot -p"$MYSQL_ROOT_PASSWORD" \
  -e "CREATE DATABASE IF NOT EXISTS loopscene_test_b CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci;
      GRANT ALL ON loopscene_test_b.* TO '"'"'loopscene'"'"'@'"'"'%'"'"'; FLUSH PRIVILEGES;"'
TEST_DATABASE_URL='mysql://loopscene:loopscene_local_test@localhost:53307/loopscene_test_b' pnpm test
```

Migrations run from the harness, so a fresh schema needs nothing else. 386 of
386 passed on `_b` while the sibling was still running on the default schema,
which is both the fix and the proof that the collision was all it ever was.

The other session can be your own. Killing `concurrently` to stop `pnpm dev`
leaves its `tsx watch` children running, so a dev API and worker kept
working against the test database through later suites: three failures that
passed alone, and a probe song submitted by one worker and polled by another
that had never heard of it (the demo provider keeps jobs in memory), waiting
forever. Before a suite, `ps aux | grep -E '[t]sx/dist/cli.mjs|[c]oncurrently'`
must print nothing; kill those by pid, and never with `pkill -f` on a pattern
your own shell's command line also matches.

### Running the suite from outside this machine

An agent session that runs in a cloud container cannot reach this machine's
MySQL and cannot execute the macOS `rollup`/`esbuild` binaries, so it works
from a clone inside the container, carried in as `git bundle create
yuha.bundle --all` plus a `git diff --cached --binary` patch — both written to
the repo root, because that is the only place such a session can copy files
out of, and both gitignored for that reason. `pnpm build` before `pnpm test` —
tests import `@yuha/*` by package name and resolve to `dist/`, not `src/` —
and `mysqld` on 53307 with `docker-compose.yml`'s flags.

**Do not leave the bundle configured as that clone's `origin`.** `git clone`
sets it as a remote, and a bundle cannot be pushed to, so the clone reads as
permanently ahead of its remote. The Stop hook that checks for unpushed work
then fires every single turn — about a throwaway clone, demanding a push that
cannot succeed, while the repository it is really asking about sits on this
machine, clean and outside the container entirely. Fetch by path instead:

```bash
git remote remove origin
git fetch /path/to/yuha.bundle 'refs/heads/*:refs/remotes/bundle/*'
```

This is the same failure as the bullet above, inverted: there the environment
was declared insufficient when it was not, here the environment reports a
problem that is not in this repository. Both are a check believed over the
thing it claims to describe.


## Copy

UI text is product copy, not a log of what the system does: one point per
message, no vendors or mechanics, at most one reassurance. Rules and the list
of contractual text that stays long: [docs/COPY_STYLE.md](docs/COPY_STYLE.md).

## Commands

```bash
pnpm dev             # api + worker + web
pnpm test            # vitest (needs MySQL: pnpm db:up)
pnpm typecheck
pnpm check:orphans   # exports nothing imports, baselined
pnpm check:stewardship  # the steward/operator split, enforced
pnpm check:css-vars  # every var(--x) the web app reads is defined
pnpm check:ui        # every page at phone/tablet/desktop widths (needs pnpm dev + pnpm seed)
pnpm check:invariants  # the logic rules over a database; read-only (docs/agents/CODEX_COLLABORATION.md)
pnpm build
```

`pnpm` needs Node >= 22; the repo has no linter.

## Docs

Architecture, API, configuration and operations live in `docs/`.
Start at [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).
