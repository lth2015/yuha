#!/usr/bin/env bash
# The production quality report (server/bench_quality.py), in one run from the Mac.
#
#     git pull && deploy/dgx/run-quality-report.sh
#
# It does, in order, and stops at the first thing that is wrong:
#   1. checks the Mac can reach dgxa and the benchmark has renders there
#      (~/yuha-spark/bench_out/production, written by bench_production.py);
#   2. copies the three scripts into dgxa's ~/yuha-spark/server — no image
#      rebuild, no restart: they run in a one-off container with server/
#      mounted over the image's, the same way the README's commands do;
#   3. `validate`: plants seven defects into one render and checks each
#      measure catches the one meant for it. A measure that does not is
#      marked "not validated" in the report and must not be used to judge;
#   4. `run`: measures every render (resumable: an interrupted run picks up
#      where it stopped) and writes quality.json and quality.html;
#   5. copies the results to the Mac and opens the report.
#
# Measured, not listened to (product owner, 2026-11-28). The report says what
# it cannot measure: whether a hook is memorable or a lyric moving.
#
# Options (env): DGX=dgxa  LOCAL=~/yuha-bench/production  OPEN=0 (don't open)
set -euo pipefail
cd "$(dirname "$0")"
DGX="${DGX:-dgxa}"
LOCAL="${LOCAL:-$HOME/yuha-bench/production}"
SERVER="music/server"

say() { printf '\n== %s\n' "$*"; }
die() { printf '\n!! %s\n' "$*" >&2; exit 1; }

# One-off container on dgxa: the server scripts and the bench output mounted.
in_music() {
  ssh "$DGX" "cd ~/yuha-spark && docker compose run --rm --no-deps -T \
    -v \"\$PWD/server:/opt/server\" -v \"\$PWD/bench_out:/bench\" music $1"
}

say "1/5 checking $DGX and the benchmark renders"
ssh -o BatchMode=yes -o ConnectTimeout=10 "$DGX" true || die "cannot ssh $DGX (is the VPN on?)"
count=$(ssh "$DGX" 'ls ~/yuha-spark/bench_out/production/audio/*.mp3 2>/dev/null | wc -l' | tr -d ' ')
[ "${count:-0}" -gt 0 ] || die "no renders in $DGX:~/yuha-spark/bench_out/production — run bench_production.py first (deploy/dgx/music/README.md)"
echo "$count audio files on $DGX"

say "2/5 copying the scripts (no rebuild, no restart)"
for f in bench_quality.py quality_metrics.py bench_production.py; do
  [ -f "$SERVER/$f" ] || die "missing $SERVER/$f — run this from an up-to-date checkout"
done
scp -q "$SERVER/bench_quality.py" "$SERVER/quality_metrics.py" "$SERVER/bench_production.py" "$DGX:yuha-spark/server/"

say "3/5 validate: does each measure catch the defect planted for it?"
validated=$(in_music "python /opt/server/bench_quality.py validate" | tee /dev/stderr)
missed=$(grep -cE '^(✗|\?)' <<<"$validated" || true)
caught=$(grep -c '^✓' <<<"$validated" || true)
[ "$caught" -gt 0 ] || die "validate printed no results — see its output above"
if [ "$missed" -gt 0 ]; then
  echo "!! $missed measure(s) did not catch their defect: the report marks them 「✗ 未通过，不作判断」 and their numbers judge nothing."
fi

say "4/5 run: measuring every render (resumable)"
in_music "python /opt/server/bench_quality.py run"

say "5/5 copying the report to $LOCAL"
mkdir -p "$LOCAL"
rsync -a "$DGX:yuha-spark/bench_out/production/" "$LOCAL/"
[ -f "$LOCAL/quality.html" ] || die "no quality.html came back — see the run's output above"
echo "report: $LOCAL/quality.html  (validated: $caught ✓, $missed not)"
if [ "${OPEN:-1}" = 1 ] && command -v open >/dev/null; then open "$LOCAL/quality.html"; fi
