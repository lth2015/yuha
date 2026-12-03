"""
Is an "instrumental" really instrumental? A listening list, not a verdict (AI-07).

The music model is asked for no vocals, and nothing checked that it obeyed:
decodability, length, silence and integrity are all measured, and none of them
hears a voice. Official BGM is sold as instrumental, and the AI BGM page says
「只生成纯音乐」, so a track with a stray choir or a hummed line is a promise
broken — and today only a person listening to all thirty would catch it.

How: demucs (separate.py, already in the image for alignment) takes the vocal
stem out of each file; in every 0.1 s where the mix is audible, the stem's
level against the mix says whether something is singing. Separation always
leaves a residue — reverb, a lead synth, breath-like noise — tens of dB under
the mix, so a frame counts as voiced only above VOICED_DB.

What it is not, yet: a gate. LISTEN_SHARE and VOICED_DB are first guesses.
Calibrate them on a folder of tracks known to be instrumental (an approved
batch, listened to) and one known to be sung:

    python bench_instrumental.py --calibrate <instrumental dir> <sung dir>

which measures both at several VOICED_DB levels, picks the level that
separates them widest, and puts the share threshold half way across the gap
(calibration.json in the instrumental folder). If the two overlap it says so
and names the instrumental files that sit among the sung ones — listen to
those first; they may simply have a voice in them. Until calibrated, every
flagged file is one to listen to, nothing more; a file that could not be
measured is flagged too.

The music service runs the same measure on every instrumental it renders
(app.INSTRUMENTAL_CHECK) and keeps the result with the job.

From the Mac, for a batch made by make-bgm-batch.sh:

    deploy/dgx/check-instrumental.sh batch-02
    deploy/dgx/check-instrumental.sh --calibrate batch-02 <sung folder under ~/yuha-official-bgm>

Writes instrumental_check.csv and .json beside the files, most voiced first.
"""
from __future__ import annotations

import csv
import json
import math
import sys
from pathlib import Path
from typing import Callable, Dict, List, Optional, Tuple

import numpy as np

HOP_S = 0.1
AUDIBLE_DBFS = -45.0   # quieter than this in the mix: a fade or a tail, not evidence either way
VOICED_DB = -12.0      # stem within 12 dB of the mix: something is singing (uncalibrated)
LISTEN_SHARE = 0.05    # voiced in more than 5% of the audible time: listen (uncalibrated)
AUDIO = (".mp3", ".wav", ".flac", ".m4a")
CANDIDATE_DB = (-6.0, -9.0, -12.0, -15.0, -18.0)  # VOICED_DB levels calibration chooses between


def _rms_db(x: np.ndarray, n: int) -> np.ndarray:
    frames = len(x) // n
    if frames == 0:
        return np.zeros(0)
    rms = np.sqrt(np.mean(x[: frames * n].reshape(frames, n).astype(np.float64) ** 2, axis=1))
    return 20 * np.log10(np.maximum(rms, 1e-9))


def vocal_presence(vocal: np.ndarray, mix: np.ndarray, sr: int, voiced_db: float = VOICED_DB) -> Dict:
    """Share of audible time in which the vocal stem is near the mix, and how near it gets.

    `shares` is the same share at every CANDIDATE_DB, for calibrate()."""
    n = max(1, int(round(sr * HOP_S)))
    length = min(len(vocal), len(mix))
    v, m = _rms_db(vocal[:length], n), _rms_db(mix[:length], n)
    audible = m > AUDIBLE_DBFS
    measured = float(audible.sum()) * HOP_S
    if not audible.any():
        return {"voiced_share": None, "p95_db": None, "measured_seconds": 0.0, "shares": {}}
    ratio = (v - m)[audible]
    return {
        "voiced_share": round(float((ratio > voiced_db).mean()), 3),
        "shares": {str(d): round(float((ratio > d).mean()), 3) for d in CANDIDATE_DB},
        "p95_db": round(float(np.percentile(ratio, 95)), 1),
        "measured_seconds": round(measured, 1),
    }


def _demucs(path: Path) -> Tuple[np.ndarray, np.ndarray, int]:
    import separate
    stem = separate.vocal_stem(path)
    if stem is None:
        raise RuntimeError(f"vocal separation unavailable: {separate.status().get('error')}")
    vocal, sr = stem
    mix = separate.decode(path, sr, 2).mean(0)
    return vocal, mix, sr


def run(folder: Path, separate: Callable[[Path], Tuple[np.ndarray, np.ndarray, int]] = _demucs) -> List[dict]:
    rows: List[dict] = []
    for path in sorted(p for p in folder.iterdir() if p.suffix.lower() in AUDIO):
        try:
            vocal, mix, sr = separate(path)
            p = vocal_presence(vocal, mix, sr)
            share = p["voiced_share"]
            rows.append({"file": path.name, **p, "listen": share is None or share > LISTEN_SHARE, "error": ""})
        except Exception as e:  # one bad file is a row to look at, not the end of the run
            rows.append({"file": path.name, "voiced_share": None, "p95_db": None, "measured_seconds": 0.0,
                         "shares": {}, "listen": True, "error": repr(e)[:200]})
        print(f"{rows[-1]['file']:<28} voiced {rows[-1]['voiced_share']}  p95 {rows[-1]['p95_db']} dB"
              f"{'  ← listen' if rows[-1]['listen'] else ''}{'  ' + rows[-1]['error'] if rows[-1]['error'] else ''}",
              flush=True)
    rows.sort(key=lambda r: (-(r["voiced_share"] if r["voiced_share"] is not None else math.inf), r["file"]))
    with (folder / "instrumental_check.csv").open("w", newline="", encoding="utf-8") as fh:
        w = csv.DictWriter(fh, fieldnames=["file", "voiced_share", "p95_db", "measured_seconds", "listen", "error"],
                           extrasaction="ignore")
        w.writeheader()
        w.writerows(rows)
    (folder / "instrumental_check.json").write_text(json.dumps({
        "threshold": {"voiced_db": VOICED_DB, "voiced_share": LISTEN_SHARE, "audible_dbfs": AUDIBLE_DBFS,
                      "calibrated": False},
        "rows": rows,
    }, ensure_ascii=False, indent=2), encoding="utf-8")
    return rows


def calibrate(instrumental: List[dict], sung: List[dict]) -> dict:
    """The VOICED_DB that separates the two sets widest, and a share threshold half way across.

    Rows are run()'s. Unmeasured files say nothing either way and are left out;
    calibrating on fewer than three of either is refused, since one file per
    side always "separates"."""
    a = [r for r in instrumental if r.get("shares")]
    b = [r for r in sung if r.get("shares")]
    if len(a) < 3 or len(b) < 3:
        return {"ok": False, "reason": f"need at least 3 measured files each; have {len(a)} instrumental, {len(b)} sung"}
    best = None
    for d in CANDIDATE_DB:
        top = max(r["shares"][str(d)] for r in a)
        bottom = min(r["shares"][str(d)] for r in b)
        if best is None or bottom - top > best["gap"]:
            best = {"voiced_db": d, "instrumental_max": top, "sung_min": bottom, "gap": round(bottom - top, 3)}
    d = str(best["voiced_db"])
    out = {"ok": best["gap"] > 0, **best, "voiced_share": round((best["instrumental_max"] + best["sung_min"]) / 2, 3),
           "instrumental_files": len(a), "sung_files": len(b)}
    if not out["ok"]:
        # Instrumentals that measure like songs: most likely a voice really is in them.
        out["overlap"] = sorted(r["file"] for r in a if r["shares"][d] >= best["sung_min"])
        out["reason"] = "the sets overlap at every level; listen to the overlapping instrumentals first"
    return out


def main(argv: List[str]) -> int:
    if len(argv) == 3 and argv[0] == "--calibrate" and all(Path(x).is_dir() for x in argv[1:]):
        result = calibrate(run(Path(argv[1])), run(Path(argv[2])))
        (Path(argv[1]) / "calibration.json").write_text(json.dumps(result, ensure_ascii=False, indent=2),
                                                        encoding="utf-8")
        print("\n" + json.dumps(result, ensure_ascii=False, indent=2))
        if result["ok"]:
            print(f"\nSet on the music service: INSTRUMENTAL_VOICED_DB={result['voiced_db']} "
                  f"INSTRUMENTAL_MAX_SHARE={result['voiced_share']}")
        return 0 if result["ok"] else 1
    if len(argv) != 1 or not Path(argv[0]).is_dir():
        print(__doc__)
        return 2
    rows = run(Path(argv[0]))
    flagged = [r["file"] for r in rows if r["listen"]]
    print(f"\n{len(rows)} files, {len(flagged)} to listen to"
          f"{': ' + ', '.join(flagged) if flagged else ''}. Thresholds are uncalibrated (see the docstring).")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
