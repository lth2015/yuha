#!/usr/bin/env bash
# Get an official BGM batch ready for /admin/marketplace →「导入 BGM 批次」, in one run.
#
# Run on the Mac that can `ssh dgxa`, from an up-to-date checkout:
#     git pull && deploy/dgx/prepare-bgm-batch.sh batch-01
#
# It does, in order, and stops at the first thing that is wrong:
#   1. checks the batch is on dgxa (manifest.csv + masters/) and the Mac can check it;
#   2. copies the two batch scripts into dgxa's ~/yuha-spark/server — no image rebuild,
#      no restart: they run in a one-off container with server/ mounted over the image's;
#   3. proposes genre / scenario / mood per track and prints the table — nothing written yet;
#   4. asks once; on yes keeps manifest.orig.csv, writes the three columns into manifest.csv
#      (values already in the sheet are kept), and rebuilds inventory.json;
#   5. copies the batch to the Mac (~/yuha-official-bgm/<batch>);
#   6. runs the API's own import checks over that copy (`pnpm marketplace:bgm`, read-only:
#      no database, nothing uploaded) — the same decode / length / cover / inventory /
#      category checks an upload meets — and fails unless every track is eligible.
# Then the only step left is choosing that folder on the import page.
#
# Options (env): DGX=dgxa  LOCAL=~/yuha-official-bgm  YES=1 (skip the question)
set -euo pipefail
cd "$(dirname "$0")"
ROOT="$(cd ../.. && pwd)"
DGX="${DGX:-dgxa}"
LOCAL="${LOCAL:-$HOME/yuha-official-bgm}"
BATCH="${1:-}"

say() { printf '\n== %s\n' "$*"; }
die() { printf '\n!! %s\n' "$*" >&2; exit 1; }

[[ "$BATCH" =~ ^[a-z0-9][a-z0-9._-]{0,90}$ ]] || die "usage: $0 batch-01   (the folder name under ~/yuha-official-bgm on $DGX)"

# One-off container on dgxa with the batch folder mounted read-write.
# $1 must not contain single quotes; BATCH is checked above.
in_music() {
  ssh "$DGX" "cd ~/yuha-spark && docker compose run --rm --no-deps -T \
    -v \"\$PWD/server:/opt/server\" -v \"\$HOME/yuha-official-bgm:/bgm\" \
    --entrypoint '' music bash -c '$1'"
}

# ------------------------------------------------------------- 1. preflight
say "1/6 checking $DGX and this Mac"
command -v ffprobe >/dev/null || die "ffprobe is not installed on this Mac (brew install ffmpeg); step 6 needs it"
command -v pnpm >/dev/null || die "pnpm is not on PATH"
[[ -d "$ROOT/node_modules" ]] || (cd "$ROOT" && pnpm install --frozen-lockfile)
ROWS=$(ssh "$DGX" "cd ~/yuha-official-bgm/$BATCH 2>/dev/null && test -f manifest.csv && test -d masters && \
  echo \$(( \$(grep -cv '^[[:space:]]*\$' manifest.csv) - 1 )) \$(ls masters | wc -l)") \
  || die "$DGX:~/yuha-official-bgm/$BATCH has no manifest.csv or masters/ (or ssh $DGX failed)"
read -r NROWS NMASTERS <<<"$ROWS"
echo "   $BATCH on $DGX: $NROWS rows in manifest.csv, $NMASTERS files in masters/"
[[ "$NROWS" -ge 1 && "$NROWS" -le 30 ]] || die "manifest.csv must list 1–30 tracks"
[[ "$NROWS" == "$NMASTERS" ]] || echo "   (row and master counts differ; the inventory below names which)"

# ------------------------------------------------------- 2. scripts to dgxa
say "2/6 copying the batch scripts to $DGX:~/yuha-spark/server"
scp -q music/server/tag_official_batch.py music/server/bench_official_inventory.py "$DGX:yuha-spark/server/"

# --------------------------------------------------------------- 3. preview
say "3/6 proposed categories (nothing written yet)"
in_music "python tag_official_batch.py /bgm/$BATCH" || die "tagging failed; nothing was changed"
echo
echo "   Sources: generation = what generated it, manif = the sheet's own columns,"
echo "   title = the title, audio = tempo/loudness/brightness. Each can be changed on the import page later."

# ------------------------------------------------------------- 4. write
if [[ "${YES:-}" != "1" ]]; then
  read -r -p $'\n   Write these into manifest.csv and rebuild inventory.json? [y/N] ' ok </dev/tty
  [[ "$ok" == "y" || "$ok" == "Y" ]] || die "stopped; nothing was changed"
fi
say "4/6 writing manifest.csv (original kept as manifest.orig.csv) and inventory.json"
in_music "python tag_official_batch.py /bgm/$BATCH --apply >/dev/null"
# Exit 1 means "report written, some tracks have notes" (e.g. empty style column);
# 2 means it could not run. The file is checked by count below either way.
set +e
in_music "python bench_official_inventory.py /bgm/$BATCH --json > /bgm/$BATCH/inventory.json"
inv=$?
set -e
[[ $inv -le 1 ]] || die "inventory failed (exit $inv)"

# --------------------------------------------------------------- 5. to the Mac
say "5/6 copying $BATCH to $LOCAL/$BATCH"
mkdir -p "$LOCAL"
rsync -a "$DGX:yuha-official-bgm/$BATCH" "$LOCAL/"
HASHES=$(grep -c '"sha256"' "$LOCAL/$BATCH/inventory.json" || true)
[[ "$HASHES" == "$NROWS" ]] || die "inventory.json has $HASHES audio records for $NROWS rows"

# ----------------------------------------------- 6. the import's own checks
say "6/6 running the import checks over $LOCAL/$BATCH (read-only)"
(cd "$ROOT" && pnpm -s --filter './packages/*' build >/dev/null) || die "pnpm build of packages failed"
OUT=$(mktemp)
set +e
(cd "$ROOT" && pnpm -s marketplace:bgm --dir "$LOCAL/$BATCH") >"$OUT" 2>&1
dry=$?
set -e
grep '"status"' "$OUT" | grep -v '"inventory-notes"' | node -e '
  let s = ""; process.stdin.on("data", (d) => (s += d)).on("end", () => {
    for (const line of s.trim().split("\n").filter(Boolean)) {
      const r = JSON.parse(line);
      console.log(`   ${r.status === "eligible" ? "ok " : "!! "} ${r.take}  ${r.title}  ${r.status === "eligible" ? Math.round(r.durationMs / 1000) + " s" : r.message}`);
    }
  });'
OKS=$(grep -c '"status":"eligible"' "$OUT" || true)
if [[ $dry -ne 0 || "$OKS" != "$NROWS" ]]; then
  grep -v '"status"' "$OUT" | grep -v 'env not found' | sed 's/^/   /' || true
  die "$OKS of $NROWS tracks pass; fix the ones marked !! and run this again (it is safe to re-run)"
fi

say "ready: $OKS of $NROWS tracks pass the import checks"
cat <<EOF

   Last step, in the browser:
     /admin/marketplace →「导入 BGM 批次」→ choose the folder
     $LOCAL/$BATCH
   Every row should show its three categories filled in; press import.
EOF
