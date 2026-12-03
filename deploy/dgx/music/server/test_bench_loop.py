"""bench_loop.py: a loop and an x3 listening copy per track, and a report with the plain-repeat baseline."""
import csv
import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import numpy as np

import bench_loop as bl
import test_loop as tl


class Run(unittest.TestCase):
    def test_each_track_gets_a_loop_a_listening_copy_and_a_row(self):
        tracks = {"groove.mp3": np.stack([tl.track(), tl.track()]),
                  "silent.mp3": np.zeros((2, tl.SR // 2), dtype=np.float32)}
        written = {}
        with tempfile.TemporaryDirectory() as d, patch.object(bl, "SR", tl.SR):
            masters = Path(d) / "masters"
            masters.mkdir()
            for name in tracks:
                (masters / name).write_bytes(b"x")
            rows = bl.run(masters, read=lambda p: tracks[p.name], write=lambda a, p: written.__setitem__(p.name, a))
            report = json.loads((Path(d) / "loops" / "loop_report.json").read_text(encoding="utf-8"))
            with (Path(d) / "loops" / "loop_report.csv").open(encoding="utf-8") as fh:
                self.assertEqual(len(list(csv.DictReader(fh))), 2)
        groove = next(r for r in rows if r["file"] == "groove.mp3")
        self.assertTrue(groove["passes"])
        self.assertFalse(groove["repeat_passes"])  # the fade-out into the fade-in, as a user hears it today
        self.assertEqual(written["groove.loop-x3.mp3"].shape[1], 3 * written["groove.loop.mp3"].shape[1])
        silent = next(r for r in rows if r["file"] == "silent.mp3")
        self.assertFalse(silent["passes"])
        self.assertIn("no body", silent["error"])
        self.assertNotIn("silent.loop.mp3", written)
        self.assertEqual((report["files"], report["loops_passing"], report["repeat_passing"]), (2, 1, 0))
        self.assertFalse(report["thresholds"]["listened"])

    def test_a_file_that_cannot_be_read_is_a_row(self):
        with tempfile.TemporaryDirectory() as d:
            masters = Path(d) / "masters"
            masters.mkdir()
            (masters / "broken.mp3").write_bytes(b"x")

            def boom(p):
                raise RuntimeError("decode failed")

            rows = bl.run(masters, read=boom, write=lambda a, p: None)
        self.assertFalse(rows[0]["passes"])
        self.assertIn("decode failed", rows[0]["error"])


if __name__ == "__main__":
    unittest.main()
