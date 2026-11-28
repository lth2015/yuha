"""bench_vocal: the vocal-level A/B. Pure parts only; no GPU, no model."""
import unittest

import numpy as np

import bench_vocal as bv


class LiftVocal(unittest.TestCase):
    def setUp(self):
        rng = np.random.default_rng(0)
        self.band = rng.normal(0, 0.1, (2, 44100))
        self.vocal = np.sin(2 * np.pi * 440 * np.arange(44100) / 44100) * 0.2
        self.mix = self.band + self.vocal[None, :]

    def test_zero_db_is_the_mix_itself(self):
        np.testing.assert_allclose(bv.lift_vocal(self.mix, self.vocal, 0), self.mix)

    def test_raises_only_the_vocal_and_leaves_the_band_as_it_was(self):
        out = bv.lift_vocal(self.mix, self.vocal, 6.0206)  # ×2
        np.testing.assert_allclose(out - 2 * self.vocal[None, :], self.band, atol=1e-6)

    def test_a_stem_shorter_than_the_mix_leaves_the_tail_alone(self):
        out = bv.lift_vocal(self.mix, self.vocal[:1000], 4)
        np.testing.assert_allclose(out[:, 1000:], self.mix[:, 1000:])


class Summary(unittest.TestCase):
    def test_pairs_each_gain_with_the_untouched_arm(self):
        arm = lambda intel, lift: {"intelligibility": intel, "chorus_lift_db": lift, "lra": 3.0, "lufs": -14.0,  # noqa: E731
                                   "true_peak_db": -2.5}
        rows = {f"s{i}": {"+0": arm(0.70, 1.0), "+2": arm(0.75, 1.0), "+4": arm(0.72, 0.8)} for i in range(6)}
        rows["broken"] = {"error": "boom"}
        s = bv.summarise(rows)
        self.assertEqual(s["songs"], 6)
        self.assertEqual(s["gains"]["+2"]["intelligibility"]["delta"], 0.05)
        self.assertEqual((s["gains"]["+2"]["intelligibility"]["b_higher"], s["gains"]["+2"]["intelligibility"]["b_lower"]), (6, 0))
        self.assertEqual(s["gains"]["+4"]["chorus_lift_db"]["b_lower"], 6)
        self.assertIn("人声 +4 dB", bv.page(s))


if __name__ == "__main__":
    unittest.main()
