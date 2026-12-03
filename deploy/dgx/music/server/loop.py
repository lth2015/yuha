"""
A seamless loop out of a finished BGM track, and a measure of its seam.

ACE-Step writes a piece with an intro and an ending, not a loop: played on
repeat, a track jumps from its last bar (often a fade) back to its first (often
quiet) and the join is audible. BGM_STUDIO_PLAN §4 asks for the seam pass rate
to be measured before anything is promised, so this is the arithmetic for that
bench (bench_loop.py), numpy only, tested in CI.

How a loop is cut:

  1. The body: frames within BODY_DB of the median level. The intro build-up
     and the ending (and the master's fade) fall outside it.
  2. The bar: four beats at the tempo the onset envelope repeats at
     (quality_metrics.periodicity_bpm, if it repeats strongly enough to be a
     beat at all — beat_bpm); a track with no steady beat uses
     FALLBACK_BAR_S, which is about where ambient phrases turn.
  3. The start S is early in the body; the end E is a whole number of bars
     later, at least MIN_SHARE of the body long, chosen so the music around E
     (a bar before, two after) runs most like the music around S, frame by
     frame in band spectrum and level.
  4. The last XFADE_S of the loop is an equal-gain crossfade from x[E-C:E]
     into x[S-C:S], so the loop ends on exactly the sample that precedes its
     own first sample in the original: the wrap is continuous by construction,
     and what can still be wrong is musical (a chord or a pattern that does
     not follow), which is what seam() measures.

How a seam is judged, independently of how it was cut: on the loop played
twice, the spectral change across the wrap against the spectral change at
every other point of the loop — as a ratio to the 90th percentile, not as a
rank, because in a smooth pad every moment changes by nearly the same tiny
amount and a rank among equals is noise — the level step, and the beat: its
phase over two bars before the wrap against two bars after (a tenth of a beat
is about where a stumble becomes audible). The spectrum cannot hear rhythm: a
cut a third of a beat late changes chord exactly where a bar line would. A
seam that changes no more than a lively moment of the track, at the level it
was, on the beat, is one nobody hears as a seam. The thresholds are first guesses until people have listened.
"""
from __future__ import annotations

from typing import Dict, Optional

import numpy as np

from quality_metrics import periodicity_bpm

HOP_S = 0.05
BANDS = 24
BODY_DB = 6.0          # frames this far under the median level are intro, ending or fade
FALLBACK_BAR_S = 2.0
MIN_SHARE = 0.5        # the loop keeps at least half the body
XFADE_S = 0.5
PASS_RATIO = 1.25      # the wrap changes at most 1.25× what the 90th-percentile ordinary moment does
PASS_STEP_DB = 2.0
MIN_BEAT_STRENGTH = 0.3  # onset autocorrelation at the beat, below which a track has no beat to keep
PASS_BEAT_JUMP = 0.1   # the beat may arrive at most a tenth of a beat early or late across the wrap


def features(mono: np.ndarray, sr: int) -> Dict[str, np.ndarray]:
    """Per HOP_S frame: level (dBFS), log band spectrum (BANDS, log-spaced), spectral flux."""
    hop = max(1, int(round(sr * HOP_S)))
    win = 1 << int(np.ceil(np.log2(hop * 2)))
    frames = max(0, (len(mono) - win) // hop + 1)
    if frames == 0:
        return {"db": np.zeros(0), "bands": np.zeros((0, BANDS)), "flux": np.zeros(0)}
    idx = np.arange(win)[None, :] + hop * np.arange(frames)[:, None]
    x = mono[idx].astype(np.float64) * np.hanning(win)
    mag = np.abs(np.fft.rfft(x, axis=1))
    freqs = np.fft.rfftfreq(win, 1.0 / sr)
    edges = np.geomspace(40.0, min(16000.0, sr / 2), BANDS + 1)
    bands = np.stack([mag[:, (freqs >= lo) & (freqs < hi)].sum(axis=1) for lo, hi in zip(edges[:-1], edges[1:])], axis=1)
    logb = np.log10(bands + 1e-6)
    rms = np.sqrt(np.mean(mono[idx].astype(np.float64) ** 2, axis=1))
    flux = np.concatenate([[0.0], np.maximum(np.diff(logb, axis=0), 0).sum(axis=1)])
    return {"db": 20 * np.log10(np.maximum(rms, 1e-9)), "bands": logb, "flux": flux}


def beat_bpm(flux: np.ndarray) -> Optional[float]:
    """The tempo, or None when there is no beat worth keeping.

    periodicity_bpm always finds its strongest lag, and in a sustained pad that
    is a peak of noise; how strongly the envelope repeats at it says whether
    anything is there."""
    bpm = periodicity_bpm(flux, HOP_S, lo_bpm=60.0, hi_bpm=180.0)
    if not bpm:
        return None
    e = np.asarray(flux, dtype=np.float64)
    e = e - e.mean()
    lag = int(round(60.0 / bpm / HOP_S))
    energy = float(np.dot(e, e))
    if energy <= 0 or lag >= e.size:
        return None
    strength = float(np.dot(e[:-lag], e[lag:])) / energy * e.size / (e.size - lag)
    return bpm if strength >= MIN_BEAT_STRENGTH else None


def _bar_frames(f: Dict[str, np.ndarray]) -> tuple:
    bpm = beat_bpm(f["flux"])
    bar_s = 4 * 60.0 / bpm if bpm else FALLBACK_BAR_S
    return bpm, bar_s / HOP_S


def _context_distance(f: Dict[str, np.ndarray], a: int, b: int, before: int, after: int) -> float:
    """How differently the music runs around frame a and around frame b, frame by frame (0 = identical).

    Frame by frame, not averaged: two chords of one progression share most of
    their spectrum, and a bar's mean cannot tell them apart; their order can."""
    ba, bb = f["bands"][a - before:a + after], f["bands"][b - before:b + after]
    la, lb = f["db"][a - before:a + after], f["db"][b - before:b + after]
    return float(np.mean(np.linalg.norm(ba - bb, axis=1)) / np.sqrt(BANDS) + np.mean(np.abs(la - lb)) / 6.0)


def find_loop(mono: np.ndarray, sr: int) -> Optional[Dict]:
    """Start and end sample of the best whole-bar loop, or None when the track has no body to loop."""
    f = features(mono, sr)
    if f["db"].size < 40:
        return None
    level = f["db"]
    body = np.where(level > np.median(level) - BODY_DB)[0]
    if body.size < 40:
        return None
    first, last = int(body[0]), int(body[-1])
    bpm, bar = _bar_frames(f)
    xf = int(round(XFADE_S / HOP_S))
    # One bar into the body, not at its edge: the edge is still the intro's
    # build-up, and the crossfade borrows x[S-C:S], so a loop starting there
    # would wrap into music that is still getting louder.
    s = max(first + int(round(bar)), int(np.ceil(bar)), xf)
    min_bars = max(1, int(np.ceil(MIN_SHARE * (last - first) / bar)))
    # Around the wrap: the bar before (what the crossfade blends) and two bars
    # after (what playing on from E would have sounded like, against what the
    # loop plays instead: x from S).
    before, after = max(4, int(round(bar))), max(4, int(round(2 * bar)))
    best = None
    k = min_bars
    while True:
        e = int(round(s + k * bar))
        if e > last or e + after > level.size:
            break
        d = _context_distance(f, e, s, before, after)
        if best is None or d < best[0]:
            best = (d, e, k)
        k += 1
    if best is None:
        return None
    hop = int(round(sr * HOP_S))
    return {"start": s * hop, "end": best[1] * hop, "bars": best[2], "bpm": round(bpm, 1) if bpm else None,
            "match": round(best[0], 3)}


def make_loop(mono: np.ndarray, sr: int, start: int, end: int) -> np.ndarray:
    """x[start:end] whose last XFADE_S crossfades into what precedes `start`, so it repeats without a join.

    Works on [samples] or [channels, samples]."""
    c = min(int(round(XFADE_S * sr)), start, end - start)
    x = np.asarray(mono, dtype=np.float32)
    loop = x[..., start:end].copy()
    if c > 0:
        # Equal gain, not equal power: at a good loop point the two sides are
        # nearly the same music, and an equal-power fade of correlated signals
        # swells by up to 3 dB in the middle — a bump on every repeat.
        t = np.linspace(0.0, 1.0, c, dtype=np.float32)
        loop[..., -c:] = x[..., end - c:end] * (1.0 - t) + x[..., start - c:start] * t
    return loop


def _beat_phase(flux: np.ndarray, i0: int, i1: int, period: float) -> float:
    n = np.arange(i0, i1)
    e = flux[i0:i1] - flux[i0:i1].mean()
    return float(np.angle(np.sum(e * np.exp(-2j * np.pi * n / period))))


def seam(loop: np.ndarray, sr: int) -> Dict[str, Optional[float]]:
    """The wrap of `loop` (mono) against its ordinary moments: percentile of spectral change, and level step."""
    n = len(loop)
    twice = np.concatenate([loop, loop])
    f = features(twice, sr)
    hop = int(round(sr * HOP_S))
    w = max(2, int(round(0.25 / HOP_S)))
    wrap = int(round(n / hop))
    frames = f["db"].size
    # Silence repeats seamlessly and says nothing; nothing audible is no loop.
    if wrap - w < 0 or wrap + w > frames or f["db"].max() < -60.0:
        return {"seam_percentile": None, "seam_ratio": None, "step_db": None, "beat_jump": None, "bpm": None,
                "passes": False}

    def change(i: int) -> float:
        return float(np.linalg.norm(f["bands"][i - w:i].mean(0) - f["bands"][i:i + w].mean(0)))

    at_wrap = change(wrap)
    ordinary = np.array([change(i) for i in range(w, min(wrap, frames - w))])
    if not ordinary.size:
        return {"seam_percentile": None, "seam_ratio": None, "step_db": None, "beat_jump": None, "bpm": None,
                "passes": False}
    pct = float((ordinary < at_wrap).mean())
    ratio = at_wrap / max(float(np.percentile(ordinary, 90)), 1e-6)
    step = float(abs(f["db"][wrap - w:wrap].mean() - f["db"][wrap:wrap + w].mean()))
    # The beat, where there is one: read from the loop itself, phase before vs after the wrap.
    jump = None
    bpm = beat_bpm(f["flux"][:wrap])
    if bpm:
        period = 60.0 / bpm / HOP_S
        span = int(round(8 * period))
        if wrap - span >= 0 and wrap + span <= frames:
            d = _beat_phase(f["flux"], wrap, wrap + span, period) - _beat_phase(f["flux"], wrap - span, wrap, period)
            jump = round(abs((d + np.pi) % (2 * np.pi) - np.pi) / (2 * np.pi), 3)
    return {"seam_percentile": round(pct, 3), "seam_ratio": round(ratio, 2), "step_db": round(step, 2),
            "beat_jump": jump, "bpm": round(bpm, 1) if bpm else None,
            "passes": ratio <= PASS_RATIO and step <= PASS_STEP_DB and (jump is None or jump <= PASS_BEAT_JUMP)}
