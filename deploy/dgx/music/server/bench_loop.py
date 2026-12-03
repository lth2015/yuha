"""
How many BGM tracks can be made into a seamless loop? (BGM_STUDIO_PLAN §4)

The plan holds looping back from the product until the seam pass rate is
measured. This measures it: for each track in a folder, loop.py cuts the best
whole-bar loop out of its body, judges the seam, and writes two files to
<folder>/../loops/ for a person to listen to —

    <name>.loop.mp3      the loop itself, as a player would repeat it
    <name>.loop-x3.mp3   the loop three times, so the seam can be heard twice

and loop_report.csv/.json with, per track: tempo, bars, loop length, how much
of the track it keeps, the seam numbers and whether it passes — and the same
seam numbers for the whole track simply put on repeat, which is what a user
gets today and the baseline to beat.

The pass thresholds (loop.PASS_*) are first guesses. What decides whether
looping ships is the pass rate *after* people have listened to the x3 files
and said which seams they heard.

    python bench_loop.py <folder of mp3/wav>
    deploy/dgx/check-loop.sh batch-02          # from the Mac
"""
from __future__ import annotations

import csv
import json
import subprocess
import sys
from pathlib import Path
from typing import Callable, List, Tuple

import numpy as np

import loop

SR = 44100
AUDIO = (".mp3", ".wav", ".flac", ".m4a")
FIELDS = ["file", "bpm", "bars", "loop_seconds", "kept_share", "seam_ratio", "step_db", "beat_jump", "passes",
          "repeat_seam_ratio", "repeat_step_db", "repeat_passes", "error"]


def decode(path: Path) -> np.ndarray:
    raw = subprocess.run(["ffmpeg", "-nostdin", "-v", "error", "-i", str(path), "-f", "f32le", "-ac", "2",
                          "-ar", str(SR), "-"], check=True, capture_output=True).stdout
    return np.frombuffer(raw, dtype=np.float32).reshape(-1, 2).T.copy()


def encode(stereo: np.ndarray, path: Path) -> None:
    data = np.ascontiguousarray(stereo.T, dtype=np.float32).tobytes()
    subprocess.run(["ffmpeg", "-nostdin", "-v", "error", "-y", "-f", "f32le", "-ac", "2", "-ar", str(SR), "-i", "-",
                    "-codec:a", "libmp3lame", "-b:a", "192k", str(path)], input=data, check=True)


def measure(stereo: np.ndarray) -> Tuple[dict, np.ndarray]:
    """The report row (without file) and the loop, or an empty loop when there is none."""
    mono = stereo.mean(0)
    repeat = loop.seam(mono, SR)
    row = {"repeat_seam_ratio": repeat["seam_ratio"], "repeat_step_db": repeat["step_db"],
           "repeat_passes": repeat["passes"], "error": ""}
    found = loop.find_loop(mono, SR)
    if found is None:
        return {**row, "passes": False, "error": "no body to loop"}, np.zeros((2, 0), dtype=np.float32)
    cut = loop.make_loop(stereo, SR, found["start"], found["end"])
    s = loop.seam(cut.mean(0), SR)
    return {**row, "bpm": found["bpm"], "bars": found["bars"], "loop_seconds": round(cut.shape[1] / SR, 2),
            "kept_share": round(cut.shape[1] / stereo.shape[1], 3), "seam_ratio": s["seam_ratio"],
            "step_db": s["step_db"], "beat_jump": s["beat_jump"], "passes": s["passes"]}, cut


def run(folder: Path, read: Callable[[Path], np.ndarray] = decode,
        write: Callable[[np.ndarray, Path], None] = encode) -> List[dict]:
    out = folder.parent / "loops"
    out.mkdir(exist_ok=True)
    rows: List[dict] = []
    for path in sorted(p for p in folder.iterdir() if p.suffix.lower() in AUDIO):
        try:
            row, cut = measure(read(path))
            if cut.shape[1]:
                write(cut, out / f"{path.stem}.loop.mp3")
                write(np.concatenate([cut, cut, cut], axis=1), out / f"{path.stem}.loop-x3.mp3")
        except Exception as e:  # one bad file is a row, not the end of the run
            row = {"passes": False, "error": repr(e)[:200]}
        rows.append({"file": path.name, **row})
        r = rows[-1]
        print(f"{r['file']:<28} {'PASS' if r['passes'] else 'fail'}  loop {r.get('loop_seconds')} s  "
              f"seam {r.get('seam_ratio')}  step {r.get('step_db')} dB  beat {r.get('beat_jump')}"
              f"  (on repeat: {'pass' if r.get('repeat_passes') else 'fail'}){'  ' + r['error'] if r['error'] else ''}",
              flush=True)
    with (out / "loop_report.csv").open("w", newline="", encoding="utf-8") as fh:
        w = csv.DictWriter(fh, fieldnames=FIELDS, extrasaction="ignore")
        w.writeheader()
        w.writerows(rows)
    passed = sum(1 for r in rows if r["passes"])
    summary = {"files": len(rows), "loops_passing": passed, "repeat_passing": sum(1 for r in rows if r.get("repeat_passes")),
               "thresholds": {"seam_ratio": loop.PASS_RATIO, "step_db": loop.PASS_STEP_DB,
                              "beat_jump": loop.PASS_BEAT_JUMP, "listened": False}}
    (out / "loop_report.json").write_text(json.dumps({**summary, "rows": rows}, ensure_ascii=False, indent=2),
                                          encoding="utf-8")
    return rows


def main(argv: List[str]) -> int:
    if len(argv) != 1 or not Path(argv[0]).is_dir():
        print(__doc__)
        return 2
    rows = run(Path(argv[0]))
    passed = sum(1 for r in rows if r["passes"])
    print(f"\n{passed}/{len(rows)} loops pass the seam check "
          f"({sum(1 for r in rows if r.get('repeat_passes'))}/{len(rows)} as plain repeat). "
          f"Listen to loops/*.loop-x3.mp3 before believing either number.")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
