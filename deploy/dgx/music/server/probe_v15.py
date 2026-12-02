"""Which words make ACE-Step 1.5 fail? A direct A/B against the engine, one command.

batch-02's ambient tracks (2026-12-01) failed inside the engine on every
attempt — "task failed … progress 0.0", nothing in its log — while jazz,
healing and cinematic rendered. This sends the engine the same request as the
service would, then the same with one thing changed at a time, and prints
which pass. 30 s each, one at a time; about five minutes.

    ssh dgxa 'docker exec -i yuha-music python3 -' < deploy/dgx/music/server/probe_v15.py

Runs inside the music container, which already has V15_URL and V15_API_KEY.
It goes to the engine directly, beside the service's queue: run it when the
site is quiet. Nothing is kept; the audio is not downloaded.
"""
import json
import os
import time
import urllib.request

URL = os.environ.get("V15_URL", "http://acestep15:8001").rstrip("/")
KEY = os.environ.get("V15_API_KEY", "")
STEPS = int(os.environ.get("V15_STEPS", "8"))
MODEL = os.environ.get("V15_MODEL", "")

# Exactly what build_tags_v2 made for batch-02-08 (晨雾湖面) and batch-02-02 (周日早午餐).
AMBIENT = "ambient, calm, warm pad, soft synth, texture, instrumental, slow tempo, mellow, open and bright, airy ambient, calm mood"
JAZZ = "jazz, smooth jazz, cheerful, upright bass, piano, brushed drums, instrumental, mid-tempo, cozy, cheerful mood, mid tempo"

VARIANTS = [
    ("jazz (control: rendered)", JAZZ, True),
    ("ambient as sent (failed)", AMBIENT, True),
    ("ambient, LM planning off", AMBIENT, False),
    ("ambient without 'texture'", AMBIENT.replace(" texture,", ""), True),
    ("ambient without 'ambient' words", AMBIENT.replace("ambient, ", "").replace(" airy ambient,", ""), True),
    ("ambient as 'atmospheric'", AMBIENT.replace("airy ambient", "atmospheric").replace("ambient, ", "atmospheric, "), True),
]


def call(path, body):
    headers = {"content-type": "application/json"}
    if KEY:
        headers["authorization"] = f"Bearer {KEY}"
    req = urllib.request.Request(URL + path, data=json.dumps(body).encode(), method="POST", headers=headers)
    with urllib.request.urlopen(req, timeout=120) as res:
        j = json.loads(res.read())
    return j.get("data", j) if isinstance(j, dict) else j


def tail(item, n=12):
    """The end of the engine's traceback: the exception is on the last lines, not the first."""
    text = item.get("progress_text") or json.dumps(item, ensure_ascii=False)
    lines = [l for l in str(text).splitlines() if l.strip() and l.strip()[0] not in "│└├─┬"]
    return "\n         ".join(lines[-n:])


def run(prompt, thinking):
    body = {"prompt": prompt, "lyrics": "[Instrumental]", "vocal_language": "en", "audio_duration": 30.0,
            "thinking": thinking, "inference_steps": STEPS, "audio_format": "wav", "batch_size": 1,
            "use_random_seed": False, "seed": 42}
    if MODEL:
        body["model"] = MODEL
    task = call("/release_task", body).get("task_id")
    t0 = time.time()
    while time.time() - t0 < 300:
        time.sleep(2)
        items = call("/query_result", {"task_id_list": [task]})
        item = items[0] if isinstance(items, list) and items else {}
        if item.get("status") == 1:
            return "ok", time.time() - t0, ""
        if item.get("status") == 2:
            return "FAILED", time.time() - t0, tail(item)
    return "timeout", time.time() - t0, ""


print(f"engine {URL}, steps {STEPS}, model {MODEL or '(default)'}")
for name, prompt, thinking in VARIANTS:
    status, secs, detail = run(prompt, thinking)
    print(f"{status:<8} {secs:5.0f}s  {name}", flush=True)
    if detail:
        print(f"         {detail}", flush=True)
