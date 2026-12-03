"""loop.py: a whole-bar loop cut from the body of a track, and a seam measure that hears a bad wrap."""
import unittest

import numpy as np

import loop

SR = 8000
BPM = 120.0
BAR = 4 * 60.0 / BPM  # 2 s
CHORDS = [(220.0, 277.2), (196.0, 246.9), (174.6, 220.0), (164.8, 207.7)]  # a four-bar progression


def track(bars=16, intro_s=3.0, outro_s=4.0, seed=0):
    """Fade-in intro, `bars` bars of beat + a progression that repeats every 4 bars, fade-out ending."""
    rng = np.random.default_rng(seed)
    n = int(SR * BAR)
    body = []
    for b in range(bars):
        t = np.arange(n) / SR
        lo, hi = CHORDS[b % 4]
        x = 0.2 * np.sin(2 * np.pi * lo * t) + 0.15 * np.sin(2 * np.pi * hi * t)
        for beat in range(4):
            i = int(beat * SR * 60 / BPM)
            x[i:i + 400] += 0.5 * rng.standard_normal(400) * np.exp(-np.arange(400) / 80)
        body.append(x)
    body = np.concatenate(body)
    intro = body[: int(SR * intro_s)] * np.linspace(0.02, 1.0, int(SR * intro_s))
    outro = body[-int(SR * outro_s):] * np.linspace(1.0, 0.0, int(SR * outro_s)) ** 2
    return np.concatenate([intro, body, outro]).astype(np.float32)


class FindLoop(unittest.TestCase):
    def test_the_loop_is_whole_progressions_inside_the_body(self):
        x = track()
        found = loop.find_loop(x, SR)
        self.assertIsNotNone(found)
        self.assertAlmostEqual(found["bpm"], BPM, delta=2)
        length_s = (found["end"] - found["start"]) / SR
        # The progression repeats every 4 bars (8 s); a wrap anywhere else changes chord.
        off = length_s % (4 * BAR)
        self.assertLess(min(off, 4 * BAR - off), 0.15, length_s)
        # It skips the fade-in and stops before the ending.
        self.assertGreaterEqual(found["start"], int(SR * 1.0))
        self.assertLessEqual(found["end"], len(x) - int(SR * 2.0))

    def test_a_track_without_a_beat_still_loops_on_phrases(self):
        # Ambient: a slightly drifting chord with air under it, swelling every 4 s, no percussion. (Not a pure
        # sine: a steady sine against a fixed frame hop aliases into a flux pattern that reads as a tempo.)
        rng = np.random.default_rng(1)
        t = np.arange(SR * 40) / SR
        swell = 0.75 + 0.25 * np.sin(2 * np.pi * t / 4.0)
        chord = sum(0.08 * np.sin(2 * np.pi * f * t * (1 + 0.002 * np.sin(2 * np.pi * t / 7)) + rng.uniform(0, 6))
                    for f in (196.0, 246.9, 293.7, 392.0))
        pad = ((chord + 0.01 * rng.standard_normal(t.size)) * swell).astype(np.float32)
        found = loop.find_loop(pad, SR)
        self.assertIsNotNone(found)
        self.assertIsNone(found["bpm"])
        self.assertTrue(loop.seam(loop.make_loop(pad, SR, found["start"], found["end"]), SR)["passes"])

    def test_silence_has_nothing_to_loop(self):
        self.assertIsNone(loop.find_loop(np.zeros(SR // 2, dtype=np.float32), SR))


class MakeLoop(unittest.TestCase):
    def test_the_loop_ends_on_the_sample_before_its_own_start(self):
        x = track()
        f = loop.find_loop(x, SR)
        out = loop.make_loop(x, SR, f["start"], f["end"])
        self.assertEqual(len(out), f["end"] - f["start"])
        self.assertAlmostEqual(float(out[-1]), float(x[f["start"] - 1]), places=5)
        self.assertAlmostEqual(float(out[0]), float(x[f["start"]]), places=6)

    def test_stereo_is_cut_the_same_way(self):
        x = track()
        st = np.stack([x, x * 0.5])
        out = loop.make_loop(st, SR, 30000, 120000)
        self.assertEqual(out.shape, (2, 90000))
        np.testing.assert_allclose(out[1], loop.make_loop(x, SR, 30000, 120000) * 0.5, atol=1e-6)


class Seam(unittest.TestCase):
    def test_a_cut_loop_passes(self):
        x = track()
        f = loop.find_loop(x, SR)
        s = loop.seam(loop.make_loop(x, SR, f["start"], f["end"]), SR)
        self.assertTrue(s["passes"], s)

    def test_the_whole_track_on_repeat_fails(self):
        # Fade-out straight into a fade-in: the join everybody hears.
        s = loop.seam(track(), SR)
        self.assertFalse(s["passes"])
        self.assertGreater(s["step_db"], loop.PASS_STEP_DB)

    def test_a_wrap_off_the_beat_is_heard(self):
        # 0.15 s late at 120 BPM is under a third of a beat. The spectrum alone would not object (a chord
        # change mid-bar looks like the change at any bar line); the stumble in the beat does.
        x = track()
        start = int(SR * (3.0 + BAR))
        out = loop.make_loop(x, SR, start, start + int(SR * (3 * BAR + 0.15)))
        s = loop.seam(out, SR)
        self.assertFalse(s["passes"])
        self.assertGreater(s["beat_jump"], loop.PASS_BEAT_JUMP)

    def test_a_wrap_on_the_beat_but_not_the_bar_keeps_time(self):
        x = track()
        start = int(SR * (3.0 + BAR))
        s = loop.seam(loop.make_loop(x, SR, start, start + int(SR * (3 * BAR + 0.5))), SR)
        self.assertLess(s["beat_jump"], loop.PASS_BEAT_JUMP)


if __name__ == "__main__":
    unittest.main()
