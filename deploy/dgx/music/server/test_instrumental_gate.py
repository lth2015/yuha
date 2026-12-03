"""The music service measures every instrumental it renders, and in gate mode re-renders a voiced one once."""
import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch


class InstrumentalGate(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.data = tempfile.TemporaryDirectory()
        cls.env = patch.dict(os.environ, {"DATA_DIR": cls.data.name})
        cls.env.start()
        import app
        cls.app = app

    @classmethod
    def tearDownClass(cls):
        cls.env.stop()
        cls.data.cleanup()

    def generate(self, request, checks, mode):
        """run_generation with rendering, mastering and separation replaced; returns (job, renders)."""
        renders = []
        self.app.AUDIO_DIR.mkdir(parents=True, exist_ok=True)  # another test class may have removed its DATA_DIR

        def render(req, work, seed=None, **kw):
            work.mkdir(parents=True, exist_ok=True)
            wav = work / f"take-{len(renders)}.wav"
            wav.write_bytes(b"x")
            renders.append(wav)
            return wav

        measured = iter(checks)
        job = {"id": f"job-{mode}-{len(checks)}", "request": request}
        with patch.object(self.app, "render", render), \
                patch.object(self.app, "check_instrumental", lambda path: next(measured)), \
                patch.object(self.app, "_master", lambda src, dst, want_seconds: (dst.write_bytes(src.name.encode()), {})[1]), \
                patch.object(self.app, "_probe_seconds", lambda path: 30.0), \
                patch.object(self.app, "INSTRUMENTAL_CHECK", mode):
            self.app.run_generation(job)
        return job, renders

    @staticmethod
    def check(share, flagged):
        return {"voiced_share": share, "p95_db": -3.0, "measured_seconds": 30.0, "flagged": flagged}

    def test_measure_keeps_the_result_and_renders_once(self):
        job, renders = self.generate({"instrumental": True, "duration_seconds": 30}, [self.check(0.4, True)], "measure")
        self.assertEqual(len(renders), 1)
        self.assertEqual(job["instrumental_check"]["voiced_share"], 0.4)
        self.assertEqual(self.app.public_view({**job, "status": "running", "created_at": 0})["instrumental_check"]["voiced_share"], 0.4)

    def test_a_song_with_vocals_is_not_checked(self):
        job, _ = self.generate({"instrumental": False, "lyrics": "la", "duration_seconds": 30}, [], "measure")
        self.assertNotIn("instrumental_check", job)

    def test_gate_rerenders_a_voiced_take_once_and_delivers_the_cleaner(self):
        job, renders = self.generate({"instrumental": True, "duration_seconds": 30},
                                     [self.check(0.4, True), self.check(0.01, False)], "gate")
        self.assertEqual(len(renders), 2)
        self.assertEqual((self.app.AUDIO_DIR / f"{job['id']}.mp3").read_bytes(), renders[1].name.encode())
        self.assertEqual(job["instrumental_check"]["first_voiced_share"], 0.4)
        self.assertFalse(job["instrumental_check"]["flagged"])

    def test_gate_keeps_the_first_when_the_second_is_no_better(self):
        job, renders = self.generate({"instrumental": True, "duration_seconds": 30},
                                     [self.check(0.4, True), None], "gate")
        self.assertEqual(len(renders), 2)
        self.assertEqual((self.app.AUDIO_DIR / f"{job['id']}.mp3").read_bytes(), renders[0].name.encode())
        self.assertTrue(job["instrumental_check"]["flagged"])
        self.assertTrue(job["instrumental_check"]["rerendered"])

    def test_gate_leaves_a_clean_take_alone(self):
        _, renders = self.generate({"instrumental": True, "duration_seconds": 30}, [self.check(0.0, False)], "gate")
        self.assertEqual(len(renders), 1)

    def test_a_check_that_cannot_run_costs_nobody_their_song(self):
        with patch.dict("sys.modules", {"separate": None}):
            self.assertIsNone(self.app.check_instrumental(Path("/nonexistent.wav")))


if __name__ == "__main__":
    unittest.main()
