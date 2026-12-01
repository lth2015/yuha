#!/usr/bin/env bash
# Generate a new official BGM batch on dgxa and get it ready for the import page, in one run.
#
#     git pull && deploy/dgx/make-bgm-batch.sh batch-02
#
# 1. checks dgxa, its music service and python3;
# 2. copies make_official_batch.py to ~/yuha-spark/server (no rebuild, no restart);
# 3. prints the plan (30 tracks across genres, moods and uses) and asks once;
# 4. generates them through the running service, one at a time, so users' songs
#    keep their place in the queue (about 1–2 minutes a track). Interrupted? Run
#    the same command again: finished tracks are kept and not asked for twice;
# 5. hands over to prepare-bgm-batch.sh, which copies the batch to the Mac and
#    runs the import page's own checks over it.
# Then: /admin/marketplace →「导入 BGM 批次」→ choose ~/yuha-official-bgm/<batch>.
#
# Options (env): DGX=dgxa  YES=1 (skip the question)
set -euo pipefail
cd "$(dirname "$0")"
DGX="${DGX:-dgxa}"
BATCH="${1:-}"

say() { printf '\n== %s\n' "$*"; }
die() { printf '\n!! %s\n' "$*" >&2; exit 1; }

[[ "$BATCH" =~ ^[a-z0-9][a-z0-9._-]{0,20}$ ]] || die "usage: $0 batch-02   (a new folder name under ~/yuha-official-bgm on $DGX)"
SCRIPT=music/server/make_official_batch.py
[ -f "$SCRIPT" ] || die "missing deploy/dgx/$SCRIPT — run this from an up-to-date checkout"

say "1/5 checking $DGX"
ssh -o BatchMode=yes -o ConnectTimeout=10 "$DGX" true || die "cannot ssh $DGX (is the VPN on?)"
ssh "$DGX" 'command -v python3 >/dev/null' || die "no python3 on $DGX"
ssh "$DGX" 'curl -fsS -m 5 "http://127.0.0.1:$(grep -s "^HOST_PORT=" ~/yuha-spark/.env | cut -d= -f2 | grep . || echo 8000)/healthz" >/dev/null' \
  || die "the music service on $DGX does not answer — docker compose ps in ~/yuha-spark"

say "2/5 copying the generator (no rebuild, no restart)"
scp -q "$SCRIPT" "$DGX:yuha-spark/server/make_official_batch.py"

say "3/5 the plan"
ssh "$DGX" "python3 ~/yuha-spark/server/make_official_batch.py ~/yuha-official-bgm/$BATCH --plan"
if [ "${YES:-0}" != 1 ]; then
  read -r -p $'\nGenerate these 30 into ~/yuha-official-bgm/'"$BATCH"' on '"$DGX"'? [y/N] ' ok
  [[ "$ok" =~ ^[yY]$ ]] || die "nothing generated"
fi

say "4/5 generating (one at a time; run this command again to resume)"
ssh -o ServerAliveInterval=30 "$DGX" "python3 -u ~/yuha-spark/server/make_official_batch.py ~/yuha-official-bgm/$BATCH" \
  || die "not every track finished — run the same command again to retry the rest"

say "5/5 getting it ready for the import page"
YES=1 ./prepare-bgm-batch.sh "$BATCH"
