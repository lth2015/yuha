#!/usr/bin/env bash
# Can the tracks of a BGM batch loop seamlessly? Measures it, and writes the loops to listen to.
#
#     deploy/dgx/check-loop.sh batch-02
#
# Copies loop.py and bench_loop.py to ~/yuha-spark/server on the DGX (no
# rebuild, no restart) and runs them in a one-off container of the music image
# against ~/yuha-official-bgm/<batch>/masters. Writes ~/yuha-official-bgm/<batch>/loops/:
# <name>.loop.mp3 (the loop), <name>.loop-x3.mp3 (three times round, to hear the
# seam twice) and loop_report.csv/.json. CPU only, a few seconds a track.
#
# Then on the Mac, to listen:
#     scp -r dgxa:yuha-official-bgm/batch-02/loops ~/yuha-official-bgm/batch-02/
#
# The pass numbers are first guesses; whether looping ships is decided by
# the seams people hear in the x3 files (BGM_STUDIO_PLAN §4).
#
# Options (env): DGX=dgxa
set -euo pipefail
cd "$(dirname "$0")"
DGX="${DGX:-dgxa}"
[ $# -eq 1 ] && [[ "$1" =~ ^[a-z0-9][a-z0-9._-]{0,20}$ ]] || { echo "usage: $0 batch-02" >&2; exit 2; }
BATCH="$1"
for f in loop.py bench_loop.py; do
  [ -f "music/server/$f" ] || { echo "missing deploy/dgx/music/server/$f — run from an up-to-date checkout" >&2; exit 2; }
done

ssh -o BatchMode=yes -o ConnectTimeout=10 "$DGX" "test -d ~/yuha-official-bgm/$BATCH/masters" \
  || { echo "no ~/yuha-official-bgm/$BATCH/masters on $DGX" >&2; exit 1; }
scp -q music/server/loop.py music/server/bench_loop.py "$DGX:yuha-spark/server/"
ssh -t "$DGX" "cd ~/yuha-spark && docker compose run --rm --no-deps \
  -v \"\$HOME/yuha-official-bgm/$BATCH:/batch\" \
  -v \"\$HOME/yuha-spark/server/loop.py:/opt/server/loop.py:ro\" \
  -v \"\$HOME/yuha-spark/server/bench_loop.py:/opt/server/bench_loop.py:ro\" \
  --entrypoint '' music python /opt/server/bench_loop.py /batch/masters"
