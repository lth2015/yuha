"""make_official_batch.py: the plan, the words it sends, and a run against a stand-in service."""
import csv
import json
import os
import re
import tempfile
import threading
import unittest
from unittest import mock
from collections import Counter
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import make_official_batch as mob

BGM_TS = Path(__file__).resolve().parents[4] / "packages" / "contracts" / "src" / "bgm.ts"


class Words(unittest.TestCase):
  def test_sends_the_words_yuhas_ai_bgm_sends(self):
    # A drifted copy would make the official batch sound unlike the AI BGM it sells beside.
    ts = BGM_TS.read_text(encoding="utf-8")
    for use, words in mob.SCENARIO_WORDS.items():
        assert f"{use}: '{words}'" in ts
    for genre, (styles, instruments, words) in mob.GENRES.items():
        line = next(l for l in ts.splitlines() if re.match(rf"\s*{genre}: \{{ styles:", l))
        assert f"words: '{words}'" in line
        assert "instruments: [" + ", ".join(f"'{i}'" for i in instruments) + "]" in line
        assert "styles: [" + ", ".join(f"'{s}'" for s in styles) + "]" in line
    assert "Steady groove, soft intro, clean natural ending, no vocals, sits under narration without competing for attention." in ts
    assert "slow: 0.2, medium: 0.5, fast: 0.85" in ts and "slow: 'slow', medium: 'mid', fast: 'fast'" in ts


class Plan(unittest.TestCase):
  def test_the_plan_is_thirty_valid_tracks_spread_across_the_catalogue(self):
    rows = mob.plan_rows("batch-02")
    assert len(rows) == 30
    assert len({r["id"] for r in rows}) == 30 and len({r["title"] for r in rows}) == 30
    for r in rows:
        assert re.fullmatch(r"[a-z0-9][a-z0-9._-]{0,31}", r["id"])  # the import's id rule
        assert r["genre"] in mob.GENRES and r["mood"] in mob.MOOD_WORDS and r["use"] in mob.SCENARIO_WORDS
        req = r["request"]
        assert req["instrumental"] is True and 60 <= req["duration_seconds"] <= 240
        assert len(req["prompt"]) <= 400 and "Image: " in req["prompt"]
    # batch-01 was 17 of 30 lo-fi: no genre dominates this one, and every value is used.
    for key, allowed, most in (("genre", mob.GENRES, 6), ("mood", mob.MOOD_WORDS, 6), ("use", mob.SCENARIO_WORDS, 6)):
        counts = Counter(r[key] for r in rows)
        assert set(counts) == set(allowed), key
        assert max(counts.values()) <= most, key


class FakeService:
    """POST /v1/jobs (429 once), GET /v1/jobs/<id>, GET /v1/audio/<id>.mp3 — the shapes app.py serves."""

    def __init__(self, fail_titles=()):
        self.jobs, self.submits, self.busy_once = {}, [], True
        self.fail_prompts = fail_titles
        self.fail_once, self.fail_all = [], False
        svc = self

        class H(BaseHTTPRequestHandler):
            def log_message(self, *a):
                pass

            def _json(self, code, body):
                data = json.dumps(body).encode()
                self.send_response(code)
                self.send_header("Content-Type", "application/json")
                self.end_headers()
                self.wfile.write(data)

            def do_POST(self):
                assert self.headers["Authorization"] == "Bearer k"
                body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
                if svc.busy_once:
                    svc.busy_once = False
                    return self._json(429, {"error": "queue_full"})
                svc.submits.append(self.headers["Idempotency-Key"])
                jid = f"j{len(svc.jobs)}"
                once = next((p for p in svc.fail_once if p in body["prompt"]), None)
                if once:
                    svc.fail_once.remove(once)
                bad = svc.fail_all or bool(once) or any(p in body["prompt"] for p in svc.fail_prompts)
                svc.jobs[jid] = {"id": jid, "status": "failed" if bad else "succeeded", "error": "boom" if bad else None,
                                 "audio_url": None if bad else f"http://public.example/v1/audio/{jid}.mp3?exp=9&sig=s"}
                self._json(200, {"id": jid, "status": "queued"})

            def do_GET(self):
                if self.path.startswith("/v1/jobs/"):
                    return self._json(200, svc.jobs[self.path.rsplit("/", 1)[1]])
                assert self.path.endswith("?exp=9&sig=s")
                self.send_response(200)
                self.end_headers()
                self.wfile.write(b"ID3fake-mp3")

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), H)
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        self.base = f"http://127.0.0.1:{self.server.server_port}"


class Run(unittest.TestCase):
  def setUp(self):
    self.tmp = Path(tempfile.mkdtemp())
    patches = [mock.patch.dict(os.environ, {"YUHA_API_KEY": "k"}), mock.patch.object(mob.time, "sleep", lambda s: None)]
    for p in patches:
        p.start()
        self.addCleanup(p.stop)

  def test_a_run_fills_the_batch_resumes_and_writes_a_manifest_the_import_reads(self):
    folder = self.tmp / "batch-02"
    # One track fails: the batch goes on, and says so.
    svc = FakeService(fail_titles=("a misty lake at dawn",))
    assert mob.main([str(folder), "--base", svc.base]) == 1
    masters = sorted(p.name for p in (folder / "masters").glob("*.mp3"))
    assert len(masters) == 29 and "batch-02-08.mp3" not in masters
    assert (folder / "masters" / "batch-02-01.mp3").read_bytes() == b"ID3fake-mp3"
    # Run again: only the failed one is asked for.
    svc.fail_prompts = ()
    before = len(svc.submits)
    assert mob.main([str(folder), "--base", svc.base]) == 0
    assert len(svc.submits) == before + 1
    with (folder / "manifest.csv").open(encoding="utf-8") as fh:
        rows = list(csv.DictReader(fh))
    assert len(rows) == 30
    # The columns packages/contracts/src/official-bgm-batch.ts requires, and the three the import page reads.
    required = ["id", "file", "title", "series", "style", "mood", "scenario", "cover", "model", "model_version",
                "seed", "prompt", "generated_at", "note"]
    assert all(c in rows[0] for c in required + ["genre", "catalog_scenario", "catalog_mood"])
    first = rows[0]
    assert (first["id"], first["file"], first["title"], first["genre"], first["catalog_mood"], first["catalog_scenario"]) == \
        ("batch-02-01", "masters/batch-02-01.mp3", "雨夜爵士吧", "jazz", "mysterious", "food")
    assert json.loads((folder / "generation" / "batch-02-01.json").read_text(encoding="utf-8"))["request"]["instrumental"] is True
    svc.server.shutdown()


  def test_a_track_that_fails_once_is_asked_for_again_with_a_new_key(self):
    # A rerun used to send the same key, and the service answered with the job that had failed.
    folder = self.tmp / "batch-03"
    svc = FakeService()
    svc.busy_once = False
    svc.fail_once = ["a misty lake at dawn"]
    assert mob.main([str(folder), "--base", svc.base]) == 0
    assert len(list((folder / "masters").glob("*.mp3"))) == 30
    assert len(svc.submits) == 31 and len(set(svc.submits)) == 31
    # A second run asks with keys of its own, never one already used.
    first = set(svc.submits)
    (folder / "masters" / "batch-03-02.mp3").unlink()
    assert mob.main([str(folder), "--base", svc.base]) == 0
    assert not set(svc.submits[31:]) & first
    svc.server.shutdown()

  def test_a_run_stops_when_the_engine_fails_track_after_track(self):
    folder = self.tmp / "batch-04"
    svc = FakeService()
    svc.busy_once = False
    svc.fail_all = True
    assert mob.main([str(folder), "--base", svc.base]) == 1
    # Five tracks, two attempts each — not thirty tracks of fast failures.
    assert len(svc.submits) == mob.STOP_AFTER * mob.ATTEMPTS
    svc.server.shutdown()

  def test_a_failed_engine_task_keeps_the_engines_log_beside_the_track(self):
    calls = []
    log = "INFO Phase 1 completed. Generated metadata: ['caption']\nINFO: POST /query_result 200\nERROR bpm missing for task\n"
    def docker(cmd, **kw):
        calls.append(cmd)
        return type("R", (), {"stdout": log, "stderr": ""})()
    reason = 'RuntimeError(\'acestep15 task failed: [{"file": "", "status": 2, "create_time": 1796113209, "stage": "failed"}]\')'
    dest = self.tmp / "a.log"
    lines = mob.engine_log(reason, dest, run_docker=docker)
    # The minute around the task, from the engine's container, polling noise left out.
    self.assertEqual(calls[0][:6], ["docker", "logs", "--since", "1796113204", "--until", "1796113299"])
    self.assertNotIn("query_result", dest.read_text())
    self.assertEqual(lines, ["INFO Phase 1 completed. Generated metadata: ['caption']", "ERROR bpm missing for task"])
    # No create_time, no docker call; no docker at all, the run goes on.
    self.assertEqual(mob.engine_log("HTTPError 500", dest, run_docker=docker), [])
    def missing(*a, **k):
        raise FileNotFoundError("docker")
    self.assertEqual(mob.engine_log(reason, dest, run_docker=missing), ["(engine log unavailable: FileNotFoundError)"])

  def test_the_service_address_follows_the_port_deploy_chose(self):
    env = self.tmp / ".env"
    env.write_text("HOST_PORT=8012\nYUHA_API_KEY=secret\n", encoding="utf-8")
    os.environ.pop("HOST_PORT", None)
    assert mob.setting("HOST_PORT", env) == "8012"
    with mock.patch.dict(os.environ, {"YUHA_API_KEY": ""}):
        assert mob.setting("YUHA_API_KEY", env) == "secret"


if __name__ == "__main__":
    unittest.main()
