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


if __name__ == "__main__":
    unittest.main()
