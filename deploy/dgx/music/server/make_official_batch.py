"""Generate an official BGM batch for the Marketplace, through the running music service.

batch-01 was made by a script that was never committed, and it came out 17 of
30 lo-fi, 21 of 30 "warm" and 22 of 30 for vlogs (product owner, 2026-12-01:
"都是 lo-fi 风格的"). This one is in the repository, and its plan is written
down below: thirty tracks spread across the catalogue's genres, moods and uses,
weighted toward what batch-01 lacks (jazz, ambient and cinematic had none).

Each track is asked for exactly as YUHA's AI BGM asks (packages/contracts/src/
bgm.ts `bgmIntent`, then the HTTP provider's `engineSubmitBody`): the same
template words for genre, mood, use and tempo, the same instruments and style
tags, instrumental. One concrete image per track is added to the brief, so two
jazz tracks are not the same jazz track twice. test_make_official_batch.py
holds the words here to bgm.ts.

It goes through the service's own POST /v1/jobs, so it queues with users'
songs on the model already in memory, rendered and mastered exactly as
production is — never a second model loaded beside the service on a box whose
128 GB is shared between CPU and GPU. One job at a time: the queue holds eight
(MAX_QUEUE) and users' songs come first.

Writes, under the batch folder, the layout the import page reads
(deploy/dgx/music/README.md, "Official BGM batches"):
    manifest.csv      the inventory columns plus genre / catalog_scenario / catalog_mood, filled from the plan
    masters/<id>.mp3  the service's own master, as delivered
    generation/<id>.json  the request sent and the job the service reported
Resumable: a track whose master exists is not asked for again. A track that
fails is asked for once more after a minute; five failed tracks in a row stop
the run (2026-12-01: ACE-Step failed eight in a row for four minutes, then
recovered). Each attempt has its own idempotency key — the service remembers
keys, and a fixed one per track answered every retry with the old failure.

Runs on the Spark's host (stdlib only), not in a container:
    python3 make_official_batch.py ~/yuha-official-bgm/batch-02            # generate
    python3 make_official_batch.py ~/yuha-official-bgm/batch-02 --plan     # print the plan, send nothing
The service key is read from YUHA_API_KEY, or from ~/yuha-spark/.env.
"""
from __future__ import annotations

import argparse
import csv
import hashlib
import json
import os
import re
import subprocess
import sys
import time
import uuid
import urllib.error
import urllib.parse
import urllib.request
from collections import Counter
from datetime import datetime, timezone
from pathlib import Path

DURATION = 72
ATTEMPTS = 2        # a track that fails is asked for once more before it counts as failed
RETRY_WAIT = 60     # seconds between those attempts: the engine's bad spells have been minutes long
STOP_AFTER = 5      # this many failed tracks in a row stops the run  # seconds; the import takes 60 s and up, and the preview is the first 60

# ---- the words YUHA's AI BGM sends (packages/contracts/src/bgm.ts), held to it by the test
SCENARIO_WORDS = {
    "travel": "a travel video, open and bright",
    "food": "a food and cooking video, cozy",
    "pet": "a pet video, light and playful",
    "vlog": "a daily vlog, unobtrusive",
    "ad": "a product advertisement, polished and clean",
    "tech": "a technology product video, modern and precise",
    "holiday": "a festive holiday video",
}
GENRES = {
    "japanese_healing": (["japanese healing", "acoustic"], ["acoustic guitar", "piano", "glockenspiel"], "gentle Japanese healing acoustic"),
    "lofi": (["lo-fi", "chillhop"], ["dusty drums", "electric piano", "bass"], "lo-fi chillhop"),
    "jazz": (["jazz", "smooth jazz"], ["upright bass", "piano", "brushed drums"], "smooth jazz"),
    "pop": (["pop", "upbeat pop"], ["synth", "electric guitar", "drums"], "bright pop"),
    "ambient": (["ambient"], ["warm pad", "soft synth", "texture"], "airy ambient"),
    "electronic": (["electronic"], ["synth bass", "drum machine", "arpeggiator"], "clean electronic"),
    "cinematic": (["cinematic", "orchestral"], ["strings", "piano", "soft percussion"], "cinematic orchestral"),
}
MOOD_WORDS = {"warm": "warm", "romantic": "romantic", "cheerful": "cheerful", "calm": "calm", "energetic": "energetic", "mysterious": "mysterious"}
TEMPO_ENERGY = {"slow": 0.2, "medium": 0.5, "fast": 0.85}
TEMPO_WORDS = {"slow": "slow", "medium": "mid", "fast": "fast"}

# ---- the plan: (title, genre, mood, use, tempo, one image). Titles are the authored
# Chinese names; the API's worker drafts ja/en for them after import.
PLAN = [
    ("雨夜爵士吧", "jazz", "mysterious", "food", "slow", "a rainy-night jazz bar, brushed snare and a muted trumpet"),
    ("周日早午餐", "jazz", "cheerful", "food", "medium", "a Sunday brunch, bossa nova guitar and light piano"),
    ("老街唱片行", "jazz", "warm", "vlog", "medium", "a record shop on an old street, walking bass"),
    ("夜航酒店", "jazz", "romantic", "travel", "slow", "a hotel lounge after a night flight, mellow saxophone"),
    ("窗边猫午睡", "jazz", "calm", "pet", "slow", "a cat napping by the window, soft piano trio"),
    ("发布会之后", "jazz", "energetic", "ad", "fast", "an upbeat swing for a launch party"),
    ("极光营地", "ambient", "mysterious", "travel", "slow", "a campsite under the northern lights, shimmering pads"),
    ("晨雾湖面", "ambient", "calm", "travel", "slow", "a misty lake at dawn, distant bells"),
    ("深海光点", "ambient", "mysterious", "tech", "slow", "deep-sea light, slow evolving textures"),
    ("安静书房", "ambient", "calm", "vlog", "slow", "a quiet reading room, soft drone and rain"),
    ("数据星河", "ambient", "romantic", "tech", "medium", "a galaxy of data, glassy synth pads"),
    ("初雪清晨", "ambient", "warm", "holiday", "slow", "the first snowy morning, gentle chimes"),
    ("远航启程", "cinematic", "energetic", "travel", "medium", "a ship setting sail, rising strings"),
    ("城市黎明", "cinematic", "warm", "ad", "medium", "a city waking at dawn, piano over strings"),
    ("冬日庆典", "cinematic", "cheerful", "holiday", "fast", "a winter festival, sleigh bells and pizzicato strings"),
    ("告白之前", "cinematic", "romantic", "vlog", "slow", "the moment before a confession, solo piano then strings"),
    ("秘密花园", "cinematic", "mysterious", "pet", "medium", "a curious puppy in a secret garden, playful woodwinds"),
    ("新年倒数", "cinematic", "energetic", "holiday", "fast", "a new year countdown, building percussion"),
    ("夏日风铃", "japanese_healing", "calm", "vlog", "slow", "summer wind chimes on a wooden veranda"),
    ("便当时光", "japanese_healing", "cheerful", "food", "medium", "making a bento, ukulele and glockenspiel"),
    ("小镇邮局", "japanese_healing", "warm", "travel", "medium", "a small-town post office, fingerpicked guitar"),
    ("柴犬散步", "japanese_healing", "cheerful", "pet", "medium", "a shiba on a morning walk, whistled melody"),
    ("樱花便签", "japanese_healing", "romantic", "holiday", "slow", "cherry blossom notes, music box"),
    ("周末出逃", "pop", "energetic", "travel", "fast", "a weekend road trip, bright strummed guitars"),
    ("霓虹购物街", "pop", "cheerful", "ad", "fast", "a neon shopping street, funky bass"),
    ("晚霞自拍", "pop", "romantic", "vlog", "medium", "a sunset selfie, city pop groove"),
    ("芯片之城", "electronic", "energetic", "tech", "fast", "a circuit-board city, punchy synth arpeggios"),
    ("节日灯光秀", "electronic", "cheerful", "holiday", "fast", "a festival light show, future bass chords"),
    ("猫咖下午", "lofi", "warm", "pet", "slow", "an afternoon in a cat café, warm vinyl crackle"),
    ("雨天自习室", "lofi", "calm", "vlog", "slow", "a rainy study room, soft keys"),
]

MANIFEST_COLUMNS = ["id", "file", "title", "series", "style", "mood", "scenario", "cover", "model", "model_version",
                    "seed", "prompt", "generated_at", "note", "genre", "catalog_scenario", "catalog_mood"]


def track_id(batch: str, n: int) -> str:
    return f"{batch}-{n:02d}"


def request_for(genre: str, mood: str, use: str, tempo: str, image: str) -> dict:
    """The body YUHA's HTTP music provider would send for this AI BGM choice, plus the image."""
    styles, instruments, words = GENRES[genre]
    m = MOOD_WORDS[mood]
    brief = (f"Instrumental background music for {SCENARIO_WORDS[use]}. {words}, {m} mood, {TEMPO_WORDS[tempo]} tempo. "
             "Steady groove, soft intro, clean natural ending, no vocals, sits under narration without competing for attention. "
             f"Image: {image}.")
    return {
        "duration_seconds": DURATION,
        "prompt": brief[:400],
        "tempo": tempo,
        "energy": TEMPO_ENERGY[tempo],
        "instruments": instruments,
        "style_tags": [*styles, m],
        "format": "mp3",
        "instrumental": True,
    }


def plan_rows(batch: str) -> list[dict]:
    rows = []
    for n, (title, genre, mood, use, tempo, image) in enumerate(PLAN, 1):
        rows.append({"id": track_id(batch, n), "title": title, "genre": genre, "mood": mood, "use": use,
                     "tempo": tempo, "request": request_for(genre, mood, use, tempo, image)})
    return rows


def setting(name: str, env_file: Path | None = None) -> str:
    """From the environment, else from the service's own .env (never printed)."""
    value = os.environ.get(name, "").strip()
    if value:
        return value
    env = env_file or Path.home() / "yuha-spark" / ".env"
    if env.exists():
        for line in env.read_text(encoding="utf-8").splitlines():
            if line.startswith(f"{name}="):
                return line.split("=", 1)[1].strip().strip('"').strip("'")
    return ""


def api_key() -> str:
    return setting("YUHA_API_KEY") or sys.exit("no YUHA_API_KEY in the environment or ~/yuha-spark/.env")


def service_base() -> str:
    # 01_deploy.sh picks another port when 8000 is taken and writes it to .env.
    return setting("MUSIC_BASE") or f"http://127.0.0.1:{setting('HOST_PORT') or '8000'}"


class Service:
    def __init__(self, base: str, key: str):
        self.base, self.key = base.rstrip("/"), key

    def _call(self, method: str, path: str, body: dict | None = None, headers: dict | None = None) -> dict:
        data = json.dumps(body).encode() if body is not None else None
        req = urllib.request.Request(self.base + path, data=data, method=method, headers={
            "Authorization": f"Bearer {self.key}", "Content-Type": "application/json", **(headers or {})})
        with urllib.request.urlopen(req, timeout=60) as res:
            return json.loads(res.read().decode())

    def submit(self, body: dict, key: str) -> dict:
        while True:
            try:
                return self._call("POST", "/v1/jobs", body, {"Idempotency-Key": key})
            except urllib.error.HTTPError as err:
                if err.code != 429:
                    raise
                time.sleep(60)  # the queue is full of users' songs: theirs first

    def wait(self, job_id: str) -> dict:
        while True:
            job = self._call("GET", f"/v1/jobs/{job_id}")
            if job["status"] in ("succeeded", "failed", "rejected", "cancelled"):
                return job
            time.sleep(10)

    def download(self, audio_url: str, dest: Path) -> None:
        # The link names the service's public address; fetch the same signed path from this host.
        u = urllib.parse.urlsplit(audio_url)
        with urllib.request.urlopen(f"{self.base}{u.path}?{u.query}", timeout=120) as res:
            tmp = dest.with_suffix(".part")
            tmp.write_bytes(res.read())
            tmp.replace(dest)


ENGINE = os.environ.get("ACESTEP_CONTAINER", "yuha-acestep15")
KEY_LINES = re.compile(r"Phase|metadata|error|exception|traceback|fail|warn|bpm:|caption:", re.I)


def engine_log(reason: str, dest: Path, run_docker=subprocess.run) -> list[str]:
    """
    The engine's own account of a failed task, kept beside the track.

    "acestep15 task failed … progress 0.0" says that it failed, never why, and
    the ambient tracks of batch-02 failed every time while the rest rendered
    (2026-12-01). Asking for the log by hand took three rounds; the batch runs
    on the same host, so it reads the minute around the task's create_time
    itself, writes it to `dest`, and returns the lines worth reading first.
    """
    m = re.search(r'"create_time":\s*(\d{9,})', reason)
    if not m:
        return []
    t = int(m.group(1))
    try:
        out = run_docker(["docker", "logs", "--since", str(t - 5), "--until", str(t + 90), ENGINE],
                         capture_output=True, text=True, timeout=30)
    except Exception as err:  # no docker here, or not allowed: the run goes on without the log
        return [f"(engine log unavailable: {type(err).__name__})"]
    text = "\n".join(l for l in (out.stdout + out.stderr).splitlines() if "query_result" not in l and "release_task" not in l)
    dest.write_text(text, encoding="utf-8")
    return [l.strip() for l in text.splitlines() if KEY_LINES.search(l)][-8:]


def write_manifest(folder: Path, rows: list[dict], done: dict[str, dict]) -> None:
    with (folder / "manifest.csv").open("w", encoding="utf-8", newline="") as fh:
        w = csv.DictWriter(fh, fieldnames=MANIFEST_COLUMNS, lineterminator="\n")
        w.writeheader()
        for r in rows:
            if r["id"] not in done:
                continue
            g = done[r["id"]]
            w.writerow({
                "id": r["id"], "file": f"masters/{r['id']}.mp3", "title": r["title"], "series": folder.name,
                "style": r["genre"], "mood": r["mood"], "scenario": r["use"], "cover": "",
                "model": g.get("model", ""), "model_version": "", "seed": "", "prompt": r["request"]["prompt"],
                "generated_at": g["generated_at"], "note": f"tempo {r['tempo']}",
                "genre": r["genre"], "catalog_scenario": r["use"], "catalog_mood": r["mood"],
            })


def main(argv: list[str]) -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("folder", type=Path)
    ap.add_argument("--plan", action="store_true", help="print the plan and its spread; send nothing")
    ap.add_argument("--base", default=None, help="the service, default http://127.0.0.1:$HOST_PORT")
    a = ap.parse_args(argv)
    folder = a.folder.expanduser()
    rows = plan_rows(folder.name)
    if a.plan:
        for r in rows:
            print(f"{r['id']}  {r['title']:<8}\t{r['genre']:<17}{r['mood']:<11}{r['use']:<8}{r['tempo']}")
        for name in ("genre", "mood", "use"):
            print(f"{name}: " + ", ".join(f"{k} {v}" for k, v in Counter(r[name] for r in rows).most_common()))
        return 0
    (folder / "masters").mkdir(parents=True, exist_ok=True)
    (folder / "generation").mkdir(exist_ok=True)
    svc = Service(a.base or service_base(), api_key())
    done: dict[str, dict] = {}
    for p in sorted((folder / "generation").glob("*.json")):
        rec = json.loads(p.read_text(encoding="utf-8"))
        if (folder / "masters" / f"{rec['id']}.mp3").exists():
            done[rec["id"]] = rec
    failed = []
    run = uuid.uuid4().hex  # per run: two runs in the same second must not share keys
    in_a_row = 0
    for n, r in enumerate(rows, 1):
        if r["id"] in done:
            continue
        t0 = time.time()
        print(f"[{n}/{len(rows)}] {r['id']} {r['title']} ({r['genre']}, {r['mood']}, {r['use']})", flush=True)
        job, reason = None, ""
        for attempt in range(1, ATTEMPTS + 1):
            # A key per run and attempt. One key per track made the service answer a rerun with
            # the job that had already failed (it remembers keys), so nothing was ever retried.
            key = "official-" + hashlib.sha256(f"{r['id']}:{run}:{attempt}".encode()).hexdigest()[:32]
            try:
                job = svc.wait(svc.submit(r["request"], key)["id"])
                if job["status"] == "succeeded" and job.get("audio_url"):
                    break
                reason = f"{job['status']} {job.get('error') or ''}".strip()
            except Exception as err:  # one bad track is a finding, not the end of the batch
                reason = f"{type(err).__name__}: {str(err)[:400]}"
            job = None
            for line in engine_log(reason, folder / "generation" / f"{r['id']}.attempt{attempt}.log"):
                print(f"      engine: {line[:160]}", flush=True)
            if attempt < ATTEMPTS:
                print(f"   attempt {attempt} failed ({reason[:120]}); retrying in {RETRY_WAIT}s", flush=True)
                time.sleep(RETRY_WAIT)
        if job is None:
            failed.append(f"{r['id']}: {reason}")
            print(f"   failed: {failed[-1]}", flush=True)
            in_a_row += 1
            if in_a_row >= STOP_AFTER:
                # 2026-12-01: eight tracks in a row failed inside ACE-Step within four minutes, then
                # it recovered. Thirty fast failures help nobody; stop and say so.
                print(f"\n!! {STOP_AFTER} tracks in a row failed: the music engine looks unwell. "
                      "Check `docker logs yuha-acestep15` on the Spark, then run the same command again.", flush=True)
                break
            continue
        in_a_row = 0
        svc.download(job["audio_url"], folder / "masters" / f"{r['id']}.mp3")
        rec = {"id": r["id"], "request": r["request"], "job": {k: v for k, v in job.items() if k != "audio_url"},
               "generated_at": datetime.now(timezone.utc).isoformat(timespec="seconds"), "model": ""}
        (folder / "generation" / f"{r['id']}.json").write_text(json.dumps(rec, ensure_ascii=False, indent=1), encoding="utf-8")
        done[r["id"]] = rec
        write_manifest(folder, rows, done)
        print(f"   ok in {time.time() - t0:.0f}s", flush=True)
    write_manifest(folder, rows, done)
    print(f"\n{len(done)} of {len(rows)} in {folder}" + (f"; {len(failed)} failed — run again to retry them:" if failed else ""))
    for f in failed:
        print("  " + f)
    return 0 if len(done) == len(rows) else 1


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
