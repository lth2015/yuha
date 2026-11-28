"""
Vocal-level A/B on the production benchmark's songs: the same WAV with its
vocal raised 0, +2 and +4 dB, each through today's delivery master.

Why: the quality report found the vocal sitting low under the band in pop
(vocal minus accompaniment ≈ −5 dB, reference −3 to +8), and full-mix
intelligibility is the one measure that answers "can the words be heard"
without going through the stem or the sections. The mastering A/B
(bench_master.py) left the master chain as it is: +0.45 dB of chorus lift,
and intelligibility down in 15 of 24.

How: demucs separates the vocal from the kept WAV (bench_master.py's
`master_ab/raw/`), and the vocal is added back on top of the mix at the
gain: mix + (10^(g/20) − 1) · vocal. The band is never touched, and nothing
is subtracted, so a separation error is only scaled, never carved out.

What is judged: intelligibility (Whisper on the full mix, as delivered), and
that nothing else got worse — chorus lift, LRA, LUFS, true peak, on the same
sections for every arm. The vocal-to-band ratio rises by the gain by
construction; it is reported, not counted as evidence.

Needs bench_master.py's run first (it keeps the WAVs). Then, on the DGX:

    docker compose run --rm -v "$PWD/server:/opt/server" -v "$PWD/bench_out:/bench" music \\
        python /opt/server/bench_vocal.py run

Resumable. Writes bench_out/production/vocal_ab/vocal_ab.json and .html.
"""
from __future__ import annotations

import html
import json
import sys
from pathlib import Path
from typing import Dict, List

import numpy as np

import bench_master as bm
import bench_production as bp
import bench_quality as bq
import mastering
import quality_metrics as qm

GAINS_DB = (0, 2, 4)
COMPARED = ("intelligibility", "chorus_lift_db", "lra", "lufs", "true_peak_db")


def lift_vocal(mix: np.ndarray, vocal: np.ndarray, gain_db: float) -> np.ndarray:
    """[channels, n] mix with a mono vocal raised by gain_db: mix + (k − 1)·vocal, the band left as it is."""
    n = min(mix.shape[1], vocal.size)
    out = mix.copy()
    out[:, :n] += (10 ** (gain_db / 20) - 1) * vocal[None, :n]
    return out


def summarise(rows: Dict[str, dict]) -> dict:
    """Per gain above 0: per measure, median of each arm and of the paired difference, and the sign test."""
    done = {i: r for i, r in rows.items() if all(f"+{g}" in r for g in GAINS_DB)}
    out: Dict[str, dict] = {}
    for g in GAINS_DB[1:]:
        per: Dict[str, dict] = {}
        for m in COMPARED:
            base = [done[i]["+0"].get(m) for i in sorted(done)]
            arm = [done[i][f"+{g}"].get(m) for i in sorted(done)]
            deltas = [None if a is None or b is None else round(b - a, 3) for a, b in zip(base, arm)]
            med = lambda xs: (round(float(np.median([x for x in xs if x is not None])), 3)  # noqa: E731
                              if any(x is not None for x in xs) else None)
            per[m] = {"base": med(base), "arm": med(arm), "delta": med(deltas), **qm.sign_test(deltas),
                      "in_band_base": sum(1 for x in base if bm.in_band(m, x)),
                      "in_band_arm": sum(1 for x in arm if bm.in_band(m, x))}
        out[f"+{g}"] = per
    return {"songs": len(done), "gains": out}


def page(summary: dict) -> str:
    blocks = []
    for g, per in summary["gains"].items():
        rows = "".join(
            f"<tr><td>{html.escape(bm.LABELS[m])}</td><td>{s['base']}</td><td>{s['arm']}</td><td>{s['delta']}</td>"
            f"<td>{s['b_higher']} / {s['b_lower']}</td><td>{s['p']}</td></tr>"
            for m, s in per.items())
        blocks.append(f"<h2>人声 {g} dB</h2><table><tr><th>指标</th><th>原样</th><th>{g} dB</th><th>差（中位数）</th>"
                      f"<th>升 / 降</th><th>p</th></tr>{rows}</table>")
    return f"""<!doctype html><html lang=zh-CN><meta charset=utf-8><meta name=viewport content="width=device-width,initial-scale=1">
<title>人声电平对比</title><style>body{{font:15px/1.6 system-ui,sans-serif;max-width:960px;margin:24px auto;padding:0 16px;color:#222}}
table{{border-collapse:collapse;width:100%;margin-bottom:24px}}td,th{{border-bottom:1px solid #ddd;padding:6px 8px;text-align:left}}</style>
<h1>人声电平对比</h1><p>{summary['songs']} 首歌。同一个 WAV，人声分别提高 0 / 2 / 4 dB，都经过现在的母带链。
“能听清的歌词比例”是 Whisper 直接听完整混音，是这里唯一的判断依据；其余几项只看有没有变坏。</p>
{''.join(blocks)}"""


def main(argv: List[str]) -> None:
    cmd = argv[1] if len(argv) > 1 else "run"
    if cmd != "run":
        raise SystemExit(f"unknown command {cmd!r}: run [--only=brief,brief]")
    only = next((a.split("=", 1)[1].split(",") for a in argv if a.startswith("--only=")), None)
    import librosa
    import soundfile as sf
    import app
    import separate
    manifest = bp.load_manifest()
    raw_dir = bp.OUT / "master_ab" / "raw"
    ab = json.loads((bp.OUT / "master_ab" / "master_ab.json").read_text(encoding="utf-8"))
    out = bp.OUT / "vocal_ab"
    store = out / "vocal_ab.json"
    rows: Dict[str, dict] = json.loads(store.read_text(encoding="utf-8")) if store.exists() else {}
    entries = [e for e in manifest["entries"] if (not only or e["brief"] in only)
               and (raw_dir / f"{e['id']}.wav").exists() and ab.get(e["id"], {}).get("sections")]
    if not entries:
        raise SystemExit(f"no kept WAVs with sections under {raw_dir}: run bench_master.py first")
    todo = [e for e in entries if not all(f"+{g}" in rows.get(e["id"], {}) for g in GAINS_DB)]
    print(f"{len(entries) - len(todo)} done, {len(todo)} to do", flush=True)
    app.get_whisper()
    decode_mono = lambda p: separate.decode(p, 44100, 2).mean(axis=0)  # noqa: E731
    for n, e in enumerate(todo, 1):
        row = rows.setdefault(e["id"], {})
        row.pop("error", None)
        try:
            wav = raw_dir / f"{e['id']}.wav"
            mix = separate.decode(wav, 44100, 2)
            with app._gpu_lock:
                stem = separate.vocal_stem(wav)
            if stem is None:
                raise RuntimeError("no vocal stem (SEPARATE off or demucs unavailable)")
            vocal, vsr = stem
            if vsr != 44100:
                vocal = librosa.resample(vocal, orig_sr=vsr, target_sr=44100)
            want = app._probe_seconds(wav)
            lyrics = bq.lyrics_of(manifest, e["id"])
            sections = ab[e["id"]]["sections"]
            for g in GAINS_DB:
                src = out / "work" / f"{e['id']}+{g}.wav"
                src.parent.mkdir(parents=True, exist_ok=True)
                sf.write(src, lift_vocal(mix, vocal, g).T, 44100, subtype="FLOAT")
                mp3 = out / f"+{g}" / f"{e['id']}.mp3"
                bm.ffmpeg_master(src, mp3, mastering.build_filters(
                    tone=app.MASTER_TONE, lufs=app.MASTER_LUFS, true_peak=app.MASTER_TP, lra=app.MASTER_LRA,
                    fade_in_ms=app.FADE_IN_MS, fade_out_ms=app.FADE_OUT_MS, want_seconds=want), want)
                src.unlink(missing_ok=True)
                row[f"+{g}"] = {"audio": str(mp3), **bm.measure_arm(mp3, sections, lyrics, decode=decode_mono,
                                                                    loudness=bq.ebur128, intelligibility=app.intelligibility)}
        except Exception as err:  # one bad render is a finding, not the end of the run
            row["error"] = f"{type(err).__name__}: {str(err)[:200]}"
        print(f"[{n}/{len(todo)}] {e['id']}" + (f" — {row['error']}" if "error" in row else ""), flush=True)
        store.parent.mkdir(parents=True, exist_ok=True)
        store.write_text(json.dumps(rows, indent=1, ensure_ascii=False), encoding="utf-8")
    summary = summarise(rows)
    (out / "summary.json").write_text(json.dumps(summary, indent=1, ensure_ascii=False), encoding="utf-8")
    (out / "vocal_ab.html").write_text(page(summary), encoding="utf-8")
    print(json.dumps(summary, indent=1, ensure_ascii=False))
    print(f"wrote {out / 'vocal_ab.html'}")


if __name__ == "__main__":
    main(sys.argv)
