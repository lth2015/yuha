#!/usr/bin/env bash
# Which tracks of an official BGM batch might have a voice in them? (AI-07)
#
#     deploy/dgx/check-instrumental.sh batch-02
#
# Copies bench_instrumental.py to ~/yuha-spark/server on the DGX (no rebuild,
# no restart) and runs it in a one-off container of the music image, which has
# demucs, against ~/yuha-official-bgm/<batch>/masters. Prints every track, the
# ones to listen to marked, and leaves instrumental_check.csv/.json in that
# folder. It uses the GPU beside the service: run it when the site is quiet.
# The thresholds are first guesses; a flagged track is one to listen to before
# approving it, not a rejected one.
#
# Options (env): DGX=dgxa
set -euo pipefail
cd "$(dirname "$0")"
DGX="${DGX:-dgxa}"
BATCH="${1:-}"
[[ "$BATCH" =~ ^[a-z0-9][a-z0-9._-]{0,20}$ ]] || { echo "usage: $0 batch-02" >&2; exit 2; }
SCRIPT=music/server/bench_instrumental.py
[ -f "$SCRIPT" ] || { echo "missing deploy/dgx/$SCRIPT — run from an up-to-date checkout" >&2; exit 2; }

ssh -o BatchMode=yes -o ConnectTimeout=10 "$DGX" "test -d ~/yuha-official-bgm/$BATCH/masters" \
  || { echo "no ~/yuha-official-bgm/$BATCH/masters on $DGX" >&2; exit 1; }
scp -q "$SCRIPT" "$DGX:yuha-spark/server/bench_instrumental.py"
ssh -t "$DGX" "cd ~/yuha-spark && docker compose run --rm --no-deps \
  -v \"\$HOME/yuha-official-bgm/$BATCH:/batch\" \
  -v \"\$HOME/yuha-spark/server/bench_instrumental.py:/opt/server/bench_instrumental.py:ro\" \
  --entrypoint '' music python /opt/server/bench_instrumental.py /batch/masters"
