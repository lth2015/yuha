"""The engine's fault as the service sees it, and the watchdog that restarts it."""
import json
import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import engine_watchdog as wd

CUDA = ('acestep15 task failed: [{"status": 2}] | torch.AcceleratorError: CUDA error: unknown error')
CUBLAS = ('acestep15 task failed: x | RuntimeError: CUDA error: CUBLAS_STATUS_INTERNAL_ERROR when calling cublasGemmEx')


class Fault(unittest.TestCase):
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

    def setUp(self):
        self.app._engine.update({"fault_at": None, "fault": None, "ok_at": None})

    def test_a_cuda_failure_is_a_fault_until_the_next_success(self):
        self.app.note_engine(False, CUBLAS, now=100.0)
        h = self.app.engine_health()
        self.assertTrue(h["fault"])
        self.assertEqual(h["fault_at"], 100.0)
        self.assertIn("CUBLAS_STATUS_INTERNAL_ERROR", h["fault_reason"])
        self.app.note_engine(True, now=200.0)
        self.assertFalse(self.app.engine_health()["fault"])

    def test_an_ordinary_failure_is_not_a_fault(self):
        # A bad request, a timeout, a missing file: the engine is fine; restarting it would only cost a minute.
        self.app.note_engine(False, "acestep15 task timed out", now=100.0)
        self.app.note_engine(False, "acestep15 result has no file: []", now=101.0)
        self.assertFalse(self.app.engine_health()["fault"])

    def test_healthz_reports_it(self):
        self.app.note_engine(False, CUDA, now=100.0)
        self.assertTrue(self.app.healthz()["engine_health"]["fault"])


class Decide(unittest.TestCase):
    def test_a_new_fault_is_restarted(self):
        action = wd.decide({"fault": True, "fault_at": 500.0}, [], now=600.0)
        self.assertEqual(action, "restart")

    def test_no_fault_does_nothing(self):
        self.assertEqual(wd.decide({"fault": False, "fault_at": None}, [], now=600.0), "ok")

    def test_the_same_fault_is_not_restarted_twice(self):
        # Until a song succeeds the service still reports the fault it saw before the restart.
        history = [{"at": 550.0, "fault_at": 500.0}]
        self.assertEqual(wd.decide({"fault": True, "fault_at": 500.0}, history, now=900.0), "waiting")

    def test_a_fault_after_the_restart_is_restarted_again(self):
        history = [{"at": 550.0, "fault_at": 500.0}]
        self.assertEqual(wd.decide({"fault": True, "fault_at": 700.0}, history, now=900.0), "restart")

    def test_it_gives_up_after_three_restarts_in_six_hours(self):
        now = 100_000.0
        history = [{"at": now - 3600 * k, "fault_at": now - 3600 * k - 10} for k in (1, 2, 3)]
        self.assertEqual(wd.decide({"fault": True, "fault_at": now - 5}, history, now=now), "give_up")
        # Older restarts do not count.
        old = [{"at": now - 7 * 3600, "fault_at": 1.0}] * 3
        self.assertEqual(wd.decide({"fault": True, "fault_at": now - 5}, old, now=now), "restart")

    def test_an_unreachable_service_is_not_the_engine(self):
        # The music service down is docker's job (restart: unless-stopped), not a reason to restart the engine.
        self.assertEqual(wd.decide(None, [], now=1.0), "unreachable")


class Run(unittest.TestCase):
    def test_a_run_restarts_records_and_the_next_run_waits(self):
        with tempfile.TemporaryDirectory() as d:
            state = Path(d) / "watchdog.json"
            calls = []
            health = {"ok": True, "engine_health": {"fault": True, "fault_at": 500.0, "fault_reason": CUBLAS}}
            for _ in range(2):
                line = wd.run(fetch=lambda: health, restart=lambda: calls.append("restart"), state=state, now=600.0)
            self.assertEqual(calls, ["restart"])
            self.assertIn("waiting", line)
            self.assertEqual(json.loads(state.read_text())[0]["fault_at"], 500.0)

    def test_a_service_without_the_field_is_left_alone(self):
        # An older app.py: no engine_health in /healthz. Nothing to decide on, nothing restarted.
        with tempfile.TemporaryDirectory() as d:
            calls = []
            line = wd.run(fetch=lambda: {"ok": True}, restart=lambda: calls.append(1), state=Path(d) / "s.json", now=1.0)
            self.assertEqual(calls, [])
            self.assertIn("no engine_health", line)


if __name__ == "__main__":
    unittest.main()
