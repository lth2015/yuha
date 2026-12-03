"""bench_instrumental.py: how much of an 'instrumental' is a voice, measured on the separated vocal stem."""
import csv
import json
import tempfile
import unittest
from pathlib import Path

import numpy as np

import bench_instrumental as bi

SR = 8000


def tone(seconds, freq=220.0, amp=0.3):
    t = np.arange(int(SR * seconds)) / SR
    return (amp * np.sin(2 * np.pi * freq * t)).astype(np.float32)


class Presence(unittest.TestCase):
    def test_a_clean_instrumental_has_no_voiced_time(self):
        band = tone(10)
        leak = band * 0.005  # what separation always leaves behind: −46 dB under the band
        p = bi.vocal_presence(leak, band, SR)
        self.assertEqual(p["voiced_share"], 0.0)
        self.assertLess(p["p95_db"], -40)

    def test_a_voice_through_part_of_the_track_is_the_share_of_time_it_sings(self):
        band = tone(10)
        voice = np.zeros_like(band)
        voice[: SR * 3] = tone(3, 440.0, 0.25)  # sings for the first 3 of 10 seconds, about −1.6 dB to the band
        p = bi.vocal_presence(voice, band + voice, SR)
        self.assertAlmostEqual(p["voiced_share"], 0.3, delta=0.03)
        self.assertGreater(p["p95_db"], -6)

    def test_silence_is_not_counted_either_way(self):
        # A long fade or tail is quiet in both: neither voiced nor proof of an instrumental.
        band = np.concatenate([tone(5), np.zeros(SR * 5, dtype=np.float32)])
        voice = np.concatenate([tone(5, 440.0, 0.25), np.zeros(SR * 5, dtype=np.float32)])
        p = bi.vocal_presence(voice, band + voice, SR)
        self.assertAlmostEqual(p["voiced_share"], 1.0, delta=0.03)
        self.assertAlmostEqual(p["measured_seconds"], 5.0, delta=0.2)

    def test_nothing_audible_reports_nothing_rather_than_zero(self):
        quiet = np.zeros(SR * 4, dtype=np.float32)
        p = bi.vocal_presence(quiet, quiet, SR)
        self.assertIsNone(p["voiced_share"])
        self.assertEqual(p["measured_seconds"], 0.0)


class Run(unittest.TestCase):
    def test_the_report_ranks_the_most_voiced_first_and_marks_them(self):
        stems = {
            "clean.mp3": (tone(10) * 0.005, tone(10)),
            "sung.mp3": (tone(10, 440.0, 0.25), tone(10) + tone(10, 440.0, 0.25)),
        }
        with tempfile.TemporaryDirectory() as d:
            folder = Path(d)
            for name in stems:
                (folder / name).write_bytes(b"x")
            rows = bi.run(folder, separate=lambda p: (stems[p.name][0], stems[p.name][1], SR))
            self.assertEqual([r["file"] for r in rows], ["sung.mp3", "clean.mp3"])
            self.assertTrue(rows[0]["listen"])
            self.assertFalse(rows[1]["listen"])
            with (folder / "instrumental_check.csv").open(encoding="utf-8") as fh:
                self.assertEqual(len(list(csv.DictReader(fh))), 2)
            saved = json.loads((folder / "instrumental_check.json").read_text(encoding="utf-8"))
            self.assertEqual(saved["threshold"]["voiced_share"], bi.LISTEN_SHARE)

    def test_a_file_that_cannot_be_separated_is_listed_not_skipped(self):
        with tempfile.TemporaryDirectory() as d:
            folder = Path(d)
            (folder / "broken.mp3").write_bytes(b"x")

            def boom(p):
                raise RuntimeError("decode failed")

            rows = bi.run(folder, separate=boom)
            self.assertEqual(rows[0]["file"], "broken.mp3")
            self.assertTrue(rows[0]["listen"])
            self.assertIn("decode failed", rows[0]["error"])


def row(name, share_at):
    """A run() row whose share at each candidate level is share_at(db)."""
    return {"file": name, "voiced_share": share_at(-12.0), "shares": {str(d): share_at(d) for d in bi.CANDIDATE_DB}}


class Calibrate(unittest.TestCase):
    def test_separated_sets_give_a_threshold_between_them_at_the_widest_level(self):
        # Separation residue reaches −15 dB in the instrumentals; songs read 0.5 above −9 dB and 0.7 below.
        # Widest gap: −12 dB (0.02 vs 0.7), threshold half way.
        inst = [row(f"i{k}", lambda d: 0.3 if d <= -15 else 0.02) for k in range(3)]
        sung = [row(f"s{k}", lambda d: 0.5 if d >= -9 else 0.7) for k in range(3)]
        c = bi.calibrate(inst, sung)
        self.assertTrue(c["ok"])
        self.assertEqual(c["voiced_db"], -12.0)
        self.assertAlmostEqual(c["voiced_share"], 0.36, delta=0.001)

    def test_overlapping_sets_are_not_calibrated_and_name_the_suspects(self):
        inst = [row("clean1", lambda d: 0.0), row("clean2", lambda d: 0.01), row("hummed", lambda d: 0.6)]
        sung = [row(f"s{k}", lambda d: 0.5) for k in range(3)]
        c = bi.calibrate(inst, sung)
        self.assertFalse(c["ok"])
        self.assertEqual(c["overlap"], ["hummed"])

    def test_too_few_files_are_refused(self):
        c = bi.calibrate([row("a", lambda d: 0.0)], [row("b", lambda d: 0.9)])
        self.assertFalse(c["ok"])
        self.assertIn("at least 3", c["reason"])

    def test_unmeasured_files_do_not_count(self):
        inst = [row(f"i{k}", lambda d: 0.0) for k in range(3)] + [{"file": "broken", "voiced_share": None, "shares": {}}]
        sung = [row(f"s{k}", lambda d: 0.8) for k in range(3)]
        self.assertEqual(bi.calibrate(inst, sung)["instrumental_files"], 3)


if __name__ == "__main__":
    unittest.main()
