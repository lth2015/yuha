"""
YUHA music generation service on DGX Spark (ACE-Step 3.5B).

Contract (see 部署需求 §4):
  POST /v1/jobs            -> {"id", "status", ...}  returns immediately
  GET  /v1/jobs/{id}       -> {"id", "status", "audio_url", ...}
  GET  /v1/audio/{id}.mp3?exp=..&sig=..   (signed, no auth header needed)
  GET  /healthz            (no auth)

Status words:  queued | running  -> pending
               succeeded         -> completed
               failed            -> failed   (retryable)
               rejected          -> rejected (not retryable)
"""
from __future__ import annotations

import hashlib
import hmac
import inspect
import json
import logging
import os
import queue
import re
import shutil
import subprocess
import tempfile
import threading
import time
import uuid
from pathlib import Path
from typing import List, Literal, Optional

from fastapi import FastAPI, Header, HTTPException, Request
from fastapi.exceptions import RequestValidationError
from fastapi.responses import FileResponse, JSONResponse
from pydantic import BaseModel, ConfigDict, Field, field_validator
from mastering import build_filters, validate_tone

# ---------------------------------------------------------------- config
API_KEY = os.environ.get("YUHA_API_KEY", "")
SIGNING_SECRET = os.environ.get("AUDIO_SIGNING_SECRET", API_KEY)
AUDIO_BASE_URL = os.environ.get("AUDIO_BASE_URL", "http://127.0.0.1:8000").rstrip("/")
AUDIO_URL_TTL = int(os.environ.get("AUDIO_URL_TTL_SECONDS", "86400"))
DATA_DIR = Path(os.environ.get("DATA_DIR", "/data"))
CHECKPOINT_DIR = os.environ.get("ACE_CHECKPOINT_DIR", "/root/.cache/ace-step/checkpoints")
MAX_QUEUE = int(os.environ.get("MAX_QUEUE", "8"))
INFER_STEPS = int(os.environ.get("ACE_INFER_STEPS", "60"))
MP3_BITRATE = os.environ.get("MP3_BITRATE", "192k")
# Mastering, applied while the render is still a lossless WAV and before the
# one-and-only MP3 encode.  Set MASTER_POLISH=off to disable the chain for
# future deliveries without a code deploy; set MASTER_TONE=off to retain level
# matching/fades but remove the tonal treatment.  Source WAVs are deliberately
# ephemeral, so this is a forward-only rollout switch, not a remaster feature.
MASTER_POLISH = os.environ.get("MASTER_POLISH", "on").lower() != "off"
MASTER_TONE = validate_tone(os.environ.get("MASTER_TONE", "conservative"))
MASTER_LUFS = float(os.environ.get("MASTER_LUFS", "-14"))     # streaming-era target
# A little extra margin protects against MP3 encoder inter-sample peaks.  This
# is still louder than most source renders and was measured on the DGX A/B.
MASTER_TP = float(os.environ.get("MASTER_TP", "-2.5"))        # true-peak ceiling, dBTP
MASTER_LRA = float(os.environ.get("MASTER_LRA", "11"))        # loudness range
FADE_IN_MS = int(os.environ.get("FADE_IN_MS", "30"))          # kills the click on the first sample
FADE_OUT_MS = int(os.environ.get("FADE_OUT_MS", "1500"))      # an ending, instead of a cut
# Below this, the render is near-silent and must stay that way: the app's own
# output check (`silent_or_near_silent`) is what catches an empty generation,
# and normalising one up to -14 LUFS would hide it behind a wall of amplified
# noise. See the note on _master().
MASTER_SILENCE_FLOOR_DB = float(os.environ.get("MASTER_SILENCE_FLOOR_DB", "-45"))
MIN_DUR, MAX_DUR = 10, 240
WHISPER_MODEL = os.environ.get("WHISPER_MODEL", "turbo")
# A timing track is worse than no timing track when it follows only a small
# part of the vocal.  The app retains its honest estimated/unsynchronised
# presentation when this gate refuses an alignment.
ALIGN_MIN_COVERAGE = float(os.environ.get("ALIGN_MIN_COVERAGE", "0.85"))
# Between this and ALIGN_MIN_COVERAGE a Whisper alignment comes back partial:
# every line carries its own confidence (align.py), and YUHA's trusted-line
# rule leaves the unsure ones unlit rather than the whole song estimated.
# Off by default (equal to ALIGN_MIN_COVERAGE): YUHA applies that rule to
# staff only while LYRIC_STRICT_TIMELINE=staff, and for everyone else an
# unsure line would be lit as if it had been heard. Set it (e.g. 0.5) once
# the rule is on for all.
ALIGN_PARTIAL_MIN_COVERAGE = float(os.environ.get("ALIGN_PARTIAL_MIN_COVERAGE", str(ALIGN_MIN_COVERAGE)))
# How the lyrics are placed on the vocal (forced.py): `forced` places the known
# lyrics with a CTC acoustic model and falls back to Whisper; `whisper` is the
# transcribe-and-match path alone. Forced coverage is the share of lettered
# units the model found with some confidence — a different measure from
# Whisper's, so it has its own gate.
#
# Default `whisper` (product owner, 2026-11-27): MMS_FA's weights are CC-BY-NC
# (docs/legal/MUSIC_LICENSE_AUDIT_2026-11-27.md), so a box built from this
# repository does not run them unless `.env` says ALIGN_METHOD=forced.
ALIGN_METHOD = os.environ.get("ALIGN_METHOD", "whisper").lower()
ALIGN_FORCED_MIN_COVERAGE = float(os.environ.get("ALIGN_FORCED_MIN_COVERAGE", "0.6"))
# ALIGN_METHOD=qwen: below this share of trusted lines the Qwen result is not
# used and Whisper's stands (README, "Qwen3-ForcedAligner").
ALIGN_QWEN_MIN_TRUSTED = float(os.environ.get("ALIGN_QWEN_MIN_TRUSTED", "0.6"))
# Where Qwen and Whisper agree, a weighted average of the two, Whisper's own
# early offset taken out first (align.fuse_lines). 1.0 = Qwen alone. 0.5 until
# hand-timed songs say which clock deserves more.
ALIGN_QWEN_WEIGHT = float(os.environ.get("ALIGN_QWEN_WEIGHT", "0.5"))
# Vocal-quality knobs, chosen from bench_vocals.py results rather than by ear.
TAG_STYLE = os.environ.get("TAG_STYLE", "v1")            # v1 = original prompt, v2 = short tags + vocal descriptor
VOCAL_TAKES = max(1, int(os.environ.get("VOCAL_TAKES", "1")))  # >1: render N seeds, keep the most intelligible
LYRIC_GUIDANCE = float(os.environ.get("LYRIC_GUIDANCE", "0"))  # ACE-Step guidance_scale_lyric (0 = off)
# Did an instrumental come back instrumental? (AI-07, bench_instrumental.py)
# measure: separate every instrumental render and keep how much of it is voiced
#          with the job — no behaviour change, the data calibration needs.
# gate:    as measure, and a render over the threshold is rendered once more
#          and the less voiced of the two delivered. Only after calibration:
#          the threshold below is a first guess, and a re-render doubles GPU time.
# off:     neither.
INSTRUMENTAL_CHECK = os.environ.get("INSTRUMENTAL_CHECK", "measure").lower()
INSTRUMENTAL_VOICED_DB = float(os.environ.get("INSTRUMENTAL_VOICED_DB", "-12"))
INSTRUMENTAL_MAX_SHARE = float(os.environ.get("INSTRUMENTAL_MAX_SHARE", "0.05"))
# Engine: v1 = ACE-Step 3.5B in this process; v15 = the ACE-Step 1.5 REST server
# running beside us (compose service `acestep15`). Switch only after the bench.
ENGINE = os.environ.get("ENGINE", "v1")
V15_URL = os.environ.get("V15_URL", "http://acestep15:8001").rstrip("/")
V15_KEY = os.environ.get("V15_API_KEY", "")
V15_MODEL = os.environ.get("V15_MODEL", "")          # DiT slot name, e.g. acestep-v15-xl-sft; empty = server default
V15_STEPS = int(os.environ.get("V15_STEPS", "8"))     # turbo: 8, sft/base: ~50
V15_THINKING = os.environ.get("V15_THINKING", "true").lower() == "true"  # let the 5Hz LM plan the song

# What YUHA sent (brief, lyrics) and what came back are kept this many days,
# then deleted (docs/legal/PRIVACY_CHANGES_2026-11.md). YUHA copies a finished
# song into its own storage within minutes, and a signed audio URL lives a day,
# so nothing here is needed for long. 0 keeps everything (benchmarks only).
#
# Six, not thirty: a song made without an account is promised gone, with what
# was written to make it, seven days after it was made, and the copy here is
# one of its copies. Six days plus the hourly sweep is always inside seven.
RETENTION_DAYS = float(os.environ.get("RETENTION_DAYS", "6"))

JOBS_DIR = DATA_DIR / "jobs"
AUDIO_DIR = DATA_DIR / "audio"
# Songs sent to /v1/align, each for the length of its request (see align()).
TMP_DIR = DATA_DIR / "tmp"
TMP_DIR.mkdir(parents=True, exist_ok=True)
# A whole four-minute song at 320 kbps is under 10 MB; base64 adds a third.
MAX_ALIGN_AUDIO_B64 = 20_000_000
for d in (JOBS_DIR, AUDIO_DIR):
    d.mkdir(parents=True, exist_ok=True)

logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
log = logging.getLogger("yuha-music")

# ---------------------------------------------------------------- job store
_lock = threading.Lock()
_idem: dict[str, str] = {}
_q: "queue.Queue[str]" = queue.Queue()


def _job_path(job_id: str) -> Path:
    return JOBS_DIR / f"{job_id}.json"


def save_job(job: dict) -> None:
    tmp = _job_path(job["id"]).with_suffix(".tmp")
    tmp.write_text(json.dumps(job, ensure_ascii=False))
    tmp.replace(_job_path(job["id"]))


def load_job(job_id: str) -> Optional[dict]:
    p = _job_path(job_id)
    if not p.exists():
        return None
    return json.loads(p.read_text())


def sign(job_id: str, exp: int) -> str:
    msg = f"{job_id}:{exp}".encode()
    return hmac.new(SIGNING_SECRET.encode(), msg, hashlib.sha256).hexdigest()


def audio_url(job_id: str) -> str:
    exp = int(time.time()) + AUDIO_URL_TTL
    return f"{AUDIO_BASE_URL}/v1/audio/{job_id}.mp3?exp={exp}&sig={sign(job_id, exp)}"


def public_view(job: dict) -> dict:
    out = {
        "id": job["id"],
        "status": job["status"],
        "audio_url": None,
        "error": job.get("error"),
        "duration_seconds": job["request"]["duration_seconds"],
        "created_at": job["created_at"],
        "queue_wait_seconds": job.get("queue_wait_seconds"),
        "generation_seconds": job.get("generation_seconds"),
        "audio_seconds": job.get("audio_seconds"),
        "instrumental_check": job.get("instrumental_check"),
    }
    if job["status"] == "succeeded":
        out["audio_url"] = audio_url(job["id"])
    return out


def recover_jobs() -> None:
    """On restart: re-queue anything that was queued/running."""
    items = []
    for p in JOBS_DIR.glob("*.json"):
        try:
            job = json.loads(p.read_text())
        except Exception:
            continue
        if job.get("idempotency_key"):
            _idem[job["idempotency_key"]] = job["id"]
        if job["status"] in ("queued", "running"):
            job["status"] = "queued"
            save_job(job)
            items.append(job)
    for job in sorted(items, key=lambda j: j["created_at"]):
        _q.put(job["id"])
    if items:
        log.info("recovered %d unfinished jobs", len(items))


def purge_old(now: Optional[float] = None) -> int:
    """Delete finished jobs and audio older than RETENTION_DAYS; returns jobs removed.

    Only jobs that are over: a queued or running job is never touched, however
    old. Audio files are judged by their own age, so an upload or a take that
    no job record names still goes.
    """
    # A song sent to /v1/align is removed when its request ends; one left by a
    # crash mid-request goes here, within the hour, whatever the retention.
    tmp_cutoff = (now if now is not None else time.time()) - 3600
    for t in TMP_DIR.glob("align-*"):
        try:
            if t.stat().st_mtime < tmp_cutoff:
                t.unlink()
        except FileNotFoundError:
            pass
    if RETENTION_DAYS <= 0:
        return 0
    cutoff = (now if now is not None else time.time()) - RETENTION_DAYS * 86400
    removed = 0
    for p in JOBS_DIR.glob("*.json"):
        try:
            job = json.loads(p.read_text())
        except Exception:
            continue
        if job.get("status") in ("queued", "running") or float(job.get("created_at", cutoff)) >= cutoff:
            continue
        with _lock:
            if job.get("idempotency_key"):
                _idem.pop(job["idempotency_key"], None)
            (AUDIO_DIR / f"{job['id']}.mp3").unlink(missing_ok=True)
            p.unlink(missing_ok=True)
        removed += 1
    for a in AUDIO_DIR.iterdir():
        try:
            if a.is_file() and a.stat().st_mtime < cutoff:
                a.unlink()
        except FileNotFoundError:
            pass
    if removed:
        log.info("retention: removed %d jobs older than %g days", removed, RETENTION_DAYS)
    return removed


def _retention_loop() -> None:
    while True:
        try:
            purge_old()
        except Exception:  # a failed sweep is retried next hour, never fatal
            log.exception("retention sweep failed")
        time.sleep(3600)


# ---------------------------------------------------------------- model
_pipeline = None
_model_state = {"loaded": False, "error": None, "load_seconds": None}
# ACE-Step generation and Whisper word timing share one GPU.  FastAPI serves
# alignment requests in a different thread from the generation worker, so the
# worker's single-job queue alone cannot prevent two CUDA graphs from running
# together.  On the Spark that showed up as intermittent CUBLAS internal
# errors.  This lock deliberately covers inference, not ffmpeg/mastering, so
# CPU post-processing and HTTP polling remain concurrent.
_gpu_lock = threading.RLock()


def _patch_torchaudio_save():
    """torchaudio>=2.9 routes save() through torchcodec (not installed); write wav via soundfile."""
    import soundfile as sf
    import torchaudio

    def _save(uri, src, sample_rate, channels_first=True, format=None, **_):
        data = src.detach().float().cpu()
        if channels_first and data.ndim == 2:
            data = data.transpose(0, 1)
        sf.write(str(uri), data.numpy(), int(sample_rate), subtype="PCM_16", format="WAV")

    torchaudio.save = _save


def get_pipeline():
    global _pipeline
    # worker() warms the pipeline before it consumes the queue, outside
    # render().  Loading is CUDA work too, so keep it inside the shared lock.
    with _gpu_lock:
        if _pipeline is None:
            t0 = time.time()
            _patch_torchaudio_save()
            from acestep.pipeline_ace_step import ACEStepPipeline  # noqa

            _pipeline = ACEStepPipeline(
                checkpoint_dir=CHECKPOINT_DIR,
                dtype="bfloat16",
                torch_compile=False,
            )
            # Some versions load lazily on first call; force it if available.
            if hasattr(_pipeline, "load_checkpoint") and not getattr(_pipeline, "loaded", True):
                _pipeline.load_checkpoint(CHECKPOINT_DIR)
            _model_state["loaded"] = True
            _model_state["load_seconds"] = round(time.time() - t0, 1)
            log.info("ACE-Step pipeline ready in %.1fs", time.time() - t0)
    return _pipeline


# ---------------------------------------------------------------- lyric alignment
_whisper = None
_whisper_lock = threading.Lock()
_align_state = {"loaded": False, "error": None}


def get_whisper():
    global _whisper
    # Model loading allocates and runs CUDA kernels too.  It must use the same
    # ordering as transcription (GPU first, then Whisper) or a first alignment
    # can still overlap an ACE-Step render before transcription reaches its
    # critical section.
    with _gpu_lock, _whisper_lock:
        if _whisper is None:
            import whisper  # openai-whisper; plain PyTorch, so it runs on the NGC arm64 build
            t0 = time.time()
            _whisper = whisper.load_model(WHISPER_MODEL, device="cuda", download_root="/root/.cache/whisper")
            _align_state["loaded"] = True
            log.info("whisper %s ready in %.1fs", WHISPER_MODEL, time.time() - t0)
    return _whisper


def transcribe_words(audio, lyrics: str):
    """Whisper words for `audio` — a path (the mix) or a 16 kHz mono array (the vocal stem)."""
    from align import guess_language, parse_lyrics
    prompt = " ".join(t for _, t in parse_lyrics(lyrics))[:200]
    # Keep the lock order consistent with every GPU path: GPU first, then the
    # model-specific lock.  That prevents an alignment request colliding with
    # an ACE-Step render while still serialising two Whisper requests.
    with _gpu_lock:
        model = get_whisper()
        with _whisper_lock:
            res = model.transcribe(
                str(audio) if isinstance(audio, Path) else audio,
                language=guess_language(lyrics),
                word_timestamps=True,
                initial_prompt=prompt or None,
                condition_on_previous_text=False,
                fp16=True,
            )
    words = []
    for seg in res.get("segments", []):
        for w in seg.get("words", []) or []:
            words.append((w["word"], float(w["start"]), float(w["end"])))
    return words


VOCALISE = (
    "[verse]\nooh ooh, la la la\nmm mm, la la la\n"
    "[chorus]\nla la la, ooh\nla la la, ooh ooh\n"
    "[verse]\nooh ooh, la la la\nmm mm, la la la\n"
    "[chorus]\nla la la, ooh\nla la la, ooh ooh\n"
)


def build_tags_v1(req: dict) -> str:
    """The original prompt: style + instruments + tempo/energy words + the whole English brief."""
    tags: List[str] = []
    tags += [t.replace("_", " ") for t in req.get("style_tags") or []]
    tags += [t.replace("_", " ") for t in req.get("instruments") or []]
    if req.get("tempo"):
        tags.append(f"{req['tempo']} tempo")
    e = req.get("energy")
    if e is not None:
        tags.append("low energy" if e < 0.35 else "high energy" if e > 0.7 else "medium energy")
    if req.get("instrumental"):
        tags.append("instrumental")
    tags.append(req["prompt"])
    return ", ".join(t for t in tags if t)


_VOICE_WORDS = [
    (r"\b(female|woman|girl|女声|女性ボーカル)\b", "female vocals"),
    (r"\b(male|man|boy|男声|男性ボーカル)\b", "male vocals"),
    (r"\b(choir|chorus vocals|合唱)\b", "choir"),
    (r"\b(duet|对唱|デュエット)\b", "duet"),
]
_FILLER = re.compile(r"^(a|an|the|with|and|of|in|for|some|very|little|bit)\s+", re.I)


def build_tags_v2(req: dict) -> str:
    """Short comma tags the model was trained on, plus an explicit voice.

    v1 handed ACE-Step a long English sentence, which dilutes the style tags
    and says nothing about who sings. Here the brief is cut into short phrases
    (at most four), and a vocal song always names a voice.
    """
    tags: List[str] = []
    tags += [t.replace("_", " ").strip() for t in req.get("style_tags") or []]
    tags += [t.replace("_", " ").strip() for t in req.get("instruments") or []]
    brief = (req.get("prompt") or "").strip()
    if req.get("instrumental"):
        tags.append("instrumental")
    else:
        voice = next((v for pat, v in _VOICE_WORDS if re.search(pat, brief, re.I)), None)
        tags += [voice or "lead vocals", "clear vocals"]
    tempo = req.get("tempo")
    if tempo:
        tags.append({"slow": "slow tempo", "medium": "mid-tempo", "fast": "fast tempo"}.get(tempo, f"{tempo} tempo"))
    e = req.get("energy")
    if e is not None:
        tags.append("mellow" if e < 0.35 else "energetic" if e > 0.7 else "")
    phrases = []
    for frag in re.split(r"[,.;:!?\n]+", brief):
        frag = _FILLER.sub("", frag.strip().lower())
        if frag and len(frag.split()) <= 6:
            phrases.append(frag)
    tags += phrases[:4]
    seen, out = set(), []
    for t in tags:
        k = t.lower()
        if t and k not in seen:
            seen.add(k)
            out.append(t)
    return ", ".join(out[:14])


def build_tags(req: dict, style: Optional[str] = None) -> str:
    return (build_tags_v2 if (style or TAG_STYLE) == "v2" else build_tags_v1)(req)


def lyrics_for(req: dict) -> str:
    # Never turn a vocal request into an instrumental behind the caller's back:
    # ACE-Step sings only what it is given, so with no lyrics a vocal song gets
    # a wordless vocal line instead of "[instrumental]".
    if req.get("instrumental"):
        return "[instrumental]"
    return req.get("lyrics") or VOCALISE


# A CUDA fault breaks the engine process, not one request: after the first,
# every later request fails the same way until the container restarts
# (2026-12-02, CUBLAS_STATUS_INTERNAL_ERROR then "CUDA error: unknown error").
# engine_watchdog.py on the host restarts it on this signal.
CUDA_FAULT = re.compile(r"CUDA error|CUBLAS_STATUS|cudaError|AcceleratorError|CUDA out of memory|device-side assert", re.I)
_engine = {"fault_at": None, "fault": None, "ok_at": None}


def note_engine(ok: bool, message: str = "", *, now: Optional[float] = None) -> None:
    """Record an engine task's outcome. Only a CUDA-level failure counts as a fault."""
    now = time.time() if now is None else now
    if ok:
        _engine["ok_at"] = now
    elif CUDA_FAULT.search(message or ""):
        _engine["fault_at"], _engine["fault"] = now, message[-400:]


def engine_health() -> dict:
    """A fault stands until a task succeeds after it."""
    at, ok = _engine["fault_at"], _engine["ok_at"]
    fault = at is not None and (ok is None or ok < at)
    return {"fault": fault, "fault_at": at if fault else None, "fault_reason": _engine["fault"] if fault else None,
            "last_ok_at": ok}


def engine_failure(item: dict) -> str:
    """Why an ACE-Step 1.5 task failed, as far as the engine said.

    `result` only says it failed; the exception is at the end of
    `progress_text` (the engine's traceback), and its log at ERROR level is
    empty. `result` stays first, because make_official_batch.engine_log reads
    create_time from it.
    """
    message = f"acestep15 task failed: {str(item.get('result'))[:300]}"
    lines = [l.strip() for l in str(item.get("progress_text") or "").splitlines()]
    # Loguru annotates each frame with "│ └ <value>" lines: values, not the error.
    lines = [l for l in lines if l and l[0] not in "│└├─┬"]
    if lines:
        message += " | " + " / ".join(lines[-6:])[-800:]
    return message


def render_v15(req: dict, out_dir: Path, *, seed: Optional[int] = None, tag_style: str = "v2",
               infer_steps: Optional[int] = None, model: Optional[str] = None, timeout_s: int = 900) -> Path:
    """Render through the ACE-Step 1.5 REST server (/release_task -> /query_result -> /v1/audio)."""
    import urllib.parse
    import urllib.request
    from align import guess_language

    def call(method: str, path: str, body: Optional[dict] = None, raw: bool = False):
        headers = {"content-type": "application/json"}
        if V15_KEY:
            headers["authorization"] = f"Bearer {V15_KEY}"
        data = json.dumps(body).encode() if body is not None else None
        r = urllib.request.Request(V15_URL + path, data=data, method=method, headers=headers)
        with urllib.request.urlopen(r, timeout=120) as resp:
            payload = resp.read()
        if raw:
            return payload
        j = json.loads(payload)
        return j.get("data", j) if isinstance(j, dict) else j

    out_dir.mkdir(parents=True, exist_ok=True)
    lyrics = lyrics_for(req)
    if lyrics == "[instrumental]":
        lyrics = "[Instrumental]"
    body = {
        "prompt": build_tags(req, tag_style),
        "lyrics": lyrics,
        "vocal_language": (guess_language(lyrics) if not req.get("instrumental") else None) or "en",
        "audio_duration": float(req["duration_seconds"]),
        "thinking": V15_THINKING,
        "inference_steps": infer_steps or V15_STEPS,
        "audio_format": "wav",
        "batch_size": 1,
        "use_random_seed": seed is None,
        "seed": seed if seed is not None else -1,
    }
    if model or V15_MODEL:
        body["model"] = model or V15_MODEL
    task = call("POST", "/release_task", body)
    task_id = task.get("task_id") if isinstance(task, dict) else None
    if not task_id:
        raise RuntimeError(f"acestep15 release_task gave no task_id: {str(task)[:300]}")
    t0 = time.time()
    while True:
        time.sleep(2)
        items = call("POST", "/query_result", {"task_id_list": [task_id]})
        item = items[0] if isinstance(items, list) and items else {}
        status = item.get("status")
        if status == 1:
            note_engine(True)
            break
        if status == 2:
            message = engine_failure(item)
            note_engine(False, message)
            raise RuntimeError(message)
        if time.time() - t0 > timeout_s:
            raise RuntimeError("acestep15 task timed out")
    result = item.get("result")
    if isinstance(result, str):
        try:
            result = json.loads(result)
        except json.JSONDecodeError:
            pass
    first = result[0] if isinstance(result, list) and result else result if isinstance(result, dict) else {}
    ref = first.get("file") or first.get("audio_path") or first.get("path") if isinstance(first, dict) else None
    if not ref:
        raise RuntimeError(f"acestep15 result has no file: {str(result)[:300]}")
    if ref.startswith("/v1/audio?path="):
        ref = urllib.parse.unquote(ref[len("/v1/audio?path="):])
    url = "/v1/audio?path=" + urllib.parse.quote(ref, safe="")
    wav_path = out_dir / f"take-{seed if seed is not None else 'r'}.wav"
    wav_path.write_bytes(call("GET", url, raw=True))
    return wav_path


def render(req: dict, out_dir: Path, *, seed: Optional[int] = None, tag_style: Optional[str] = None,
           lyric_guidance: Optional[float] = None, infer_steps: Optional[int] = None,
           engine: Optional[str] = None, v15_model: Optional[str] = None) -> Path:
    """One render to a wav in out_dir. Every knob defaults to the service setting."""
    if (engine or ENGINE) == "v15":
        # v15 runs in a sibling process, but it receives the same GPU.  Hold
        # the lock until its task has completed so local Whisper cannot race it.
        with _gpu_lock:
            return render_v15(req, out_dir, seed=seed, tag_style=tag_style or "v2", infer_steps=infer_steps, model=v15_model)
    # The whole ACE-Step call must be exclusive with Whisper.  Do not move the
    # lock to run_generation: vocal-take scoring invokes Whisper between
    # renders and needs to release the GPU in that interval.
    with _gpu_lock:
        pipe = get_pipeline()
        out_dir.mkdir(parents=True, exist_ok=True)
        # Isolate this invocation: a broad directory scan can otherwise pick
        # another queued take as its output. The worker removes `work` after
        # mastering, so this has the same lifecycle as the old output file.
        invocation_dir = Path(tempfile.mkdtemp(prefix="render-", dir=out_dir)).resolve()
        wav_path = invocation_dir / f"take-{seed if seed is not None else 'r'}.wav"
        lg = LYRIC_GUIDANCE if lyric_guidance is None else lyric_guidance
        kwargs = dict(
            audio_duration=float(req["duration_seconds"]),
            prompt=build_tags(req, tag_style),
            lyrics=lyrics_for(req),
            infer_step=infer_steps or INFER_STEPS,
            guidance_scale=15.0,
            scheduler_type="euler",
            cfg_type="apg",
            omega_scale=10.0,
            manual_seeds=[seed] if seed is not None else None,
            guidance_interval=0.5,
            guidance_interval_decay=0.0,
            min_guidance_scale=3.0,
            use_erg_tag=True,
            use_erg_lyric=True,
            use_erg_diffusion=True,
            oss_steps=None,
            guidance_scale_text=0.0,
            guidance_scale_lyric=lg,
            save_path=str(wav_path),
            format="wav",
            batch_size=1,
        )
        # Tolerate signature drift between ACE-Step versions.
        sig = inspect.signature(pipe.__call__)
        if not any(p.kind == p.VAR_KEYWORD for p in sig.parameters.values()):
            kwargs = {k: v for k, v in kwargs.items() if k in sig.parameters}
        result = pipe(**kwargs)
    if wav_path.is_file():
        return wav_path
    if isinstance(result, (list, tuple)):
        for r in result:
            if isinstance(r, str) and r.endswith(".wav"):
                candidate = Path(r).resolve()
                if candidate.is_relative_to(invocation_dir) and candidate.is_file():
                    return candidate
    # A directory scan can pick another take or another person's song. Only
    # an output explicitly associated with this invocation is deliverable.
    raise RuntimeError("ACE-Step returned no wav file")


def _probe_seconds(path: Path) -> float:
    out = subprocess.run(
        ["ffprobe", "-v", "error", "-show_entries", "format=duration",
         "-of", "default=nw=1:nk=1", str(path)],
        capture_output=True, text=True, check=True,
    ).stdout.strip()
    return float(out)


def _mean_volume_db(path: Path) -> Optional[float]:
    """Mean volume in dBFS, or None when ffmpeg does not report it."""
    proc = subprocess.run(
        ["ffmpeg", "-hide_banner", "-nostats", "-i", str(path),
         "-af", "volumedetect", "-f", "null", "-"],
        capture_output=True, text=True,
    )
    m = re.search(r"mean_volume:\s*(-?\d+(?:\.\d+)?) dB", proc.stderr)
    return float(m.group(1)) if m else None


def _master(src: Path, dst: Path, *, want_seconds: float) -> dict:
    """
    Encode the delivered MP3 from the original WAV, with conservative polish.

    The export path in the main repo
    (`packages/providers/src/audio/ffmpeg.ts`) runs
    `loudnorm` and a fade before encoding, so a 30-second
    clip someone downloads is levelled and ends cleanly. The master — the thing
    everyone actually listens to — was a bare `libmp3lame` transcode of
    whatever ACE-Step produced. Two songs in a row therefore arrive at two
    different volumes, and a diffusion render tends to start and stop mid-air,
    which is the "unpolished" the trial group hears first.

    Three deliberate limits:

      - **Duration is not touched.** Trimming leading or trailing silence would
        be the obvious third improvement, and it would break the product: the
        worker rejects a delivery whose length differs from the request by more
        than `AUDIO_DURATION_TOLERANCE_MS` (750ms) with
        `duration_out_of_tolerance`, refunding the credit. The output is pinned
        to the source length instead; trimming needs that contract changed
        first, deliberately, not as a side effect of mastering.
      - **A near-silent render is left alone.** `loudnorm` would happily lift an
        empty generation to -14 LUFS, and the check that exists to catch
        exactly that (`silent_or_near_silent`, on mean volume) would then pass.
        A failed render must keep looking like one.
      - **No blanket denoise or source separation.** Those processes can
        damage cymbals, ambience, and consonants.  They belong to an explicitly
        identified bad render, not every song.
      - **Single-pass `loudnorm`.** Two-pass is more accurate and doubles the
        ffmpeg work on a box that is already the bottleneck. The error is a
        fraction of a dB, well under what anyone hears across two songs.
    """
    applied: dict = {"polish": False}
    filters: list[str] = []

    if MASTER_POLISH:
        mean_db = _mean_volume_db(src)
        applied["mean_volume_db"] = mean_db
        if mean_db is not None and mean_db < MASTER_SILENCE_FLOOR_DB:
            applied["skipped"] = "near_silent"
            log.warning("master: %s is near-silent (%.1f dB), leaving it unnormalised",
                        src.name, mean_db)
        else:
            # build_filters always runs tone shaping first, then loudness and
            # fades.  It is deliberately called before the single MP3 encode.
            filters.extend(build_filters(
                tone=MASTER_TONE, lufs=MASTER_LUFS, true_peak=MASTER_TP,
                lra=MASTER_LRA, fade_in_ms=FADE_IN_MS,
                fade_out_ms=FADE_OUT_MS, want_seconds=want_seconds,
            ))
            if MASTER_TONE == "conservative":
                applied["tone"] = MASTER_TONE
            applied.update(polish=True, lufs=MASTER_LUFS, tp=MASTER_TP,
                           fade_in_ms=FADE_IN_MS, fade_out_ms=FADE_OUT_MS)

    args = ["ffmpeg", "-y", "-loglevel", "error", "-i", str(src)]
    if filters:
        args += ["-af", ",".join(filters)]
    # `-t` bounds the filtered stream so `loudnorm` cannot decide the length.
    # It does not make the file exact: libmp3lame adds its own encoder delay and
    # frame padding, measured here at +42.4ms on a 12.000s source — and the same
    # +42.4ms comes out of today's bare transcode, so this is the format, not
    # this chain. The worker tolerates 750ms.
    args += ["-t", f"{want_seconds:.3f}", "-codec:a", "libmp3lame",
             "-b:a", MP3_BITRATE, "-ar", "44100", str(dst)]
    subprocess.run(args, check=True)
    return applied


def intelligibility(path: Path, lyrics: str) -> float:
    """Share of the lyric characters Whisper heard, in order (0..1)."""
    from align import align_lines
    words = transcribe_words(path, lyrics)
    return float(align_lines(lyrics, words, 600.0)["coverage"])


def check_instrumental(path: Path) -> Optional[dict]:
    """How voiced an instrumental render is, or None when it cannot be measured.

    Never raises: a check that cannot run must not cost anybody their song."""
    try:
        import separate
        from bench_instrumental import vocal_presence
        with _gpu_lock:
            stem = separate.vocal_stem(path)
        if stem is None:
            return None
        vocal, sr = stem
        p = vocal_presence(vocal, separate.decode(path, sr, 2).mean(0), sr, INSTRUMENTAL_VOICED_DB)
        share = p["voiced_share"]
        return {"voiced_share": share, "p95_db": p["p95_db"], "measured_seconds": p["measured_seconds"],
                "flagged": share is not None and share > INSTRUMENTAL_MAX_SHARE}
    except Exception:
        log.exception("instrumental check failed")
        return None


def run_generation(job: dict) -> None:
    req = job["request"]
    work = DATA_DIR / "tmp" / job["id"]
    sung = not req.get("instrumental") and bool(req.get("lyrics"))
    takes = VOCAL_TAKES if sung else 1
    if takes == 1:
        produced = render(req, work)
    else:
        # Same request, different seeds: keep the take whose words come through.
        scored = []
        for i in range(takes):
            seed = int.from_bytes(os.urandom(4), "big") % 2_000_000_000
            wav = render(req, work, seed=seed)
            try:
                score = intelligibility(wav, req["lyrics"])
            except Exception:
                log.exception("take scoring failed")
                score = -1.0
            scored.append((score, seed, wav))
        scored.sort(key=lambda t: t[0], reverse=True)
        produced = scored[0][2]
        job["takes"] = [{"seed": sd, "intelligibility": round(sc, 3)} for sc, sd, _ in scored]
        job["intelligibility"] = round(scored[0][0], 3)

    if req.get("instrumental") and INSTRUMENTAL_CHECK in ("measure", "gate"):
        check = check_instrumental(produced)
        if check and check["flagged"] and INSTRUMENTAL_CHECK == "gate":
            seed = int.from_bytes(os.urandom(4), "big") % 2_000_000_000
            again = render(req, work, seed=seed)
            second = check_instrumental(again)
            # The less voiced of the two goes out; a second take that cannot be
            # measured is no reason to believe it over the first.
            if second is not None and second["voiced_share"] is not None and \
                    second["voiced_share"] < (check["voiced_share"] if check["voiced_share"] is not None else 2.0):
                produced = again
                check = {**second, "rerendered": True, "first_voiced_share": check["voiced_share"]}
            else:
                check = {**check, "rerendered": True, "second_voiced_share": (second or {}).get("voiced_share")}
        if check and check["flagged"]:
            log.warning("job %s: instrumental sounds voiced (share %s)", job["id"], check["voiced_share"])
        job["instrumental_check"] = check

    mp3_path = AUDIO_DIR / f"{job['id']}.mp3"
    # The render's own length, not the requested one: ACE-Step is close but not
    # exact, and pinning to the request would cut or pad every song by its error.
    job["master"] = _master(produced, mp3_path, want_seconds=_probe_seconds(produced))
    shutil.rmtree(work, ignore_errors=True)
    job["audio_seconds"] = round(_probe_seconds(mp3_path), 2)
    job["audio_bytes"] = mp3_path.stat().st_size


def worker() -> None:
    try:
        if ENGINE == "v1":
            get_pipeline()
        else:
            _model_state["loaded"] = True  # the v15 server owns its own model
    except Exception as e:  # keep serving; jobs will fail with this error
        _model_state["error"] = repr(e)
        log.exception("model load failed")
    try:
        get_whisper()
    except Exception as e:  # alignment is optional; YUHA falls back to estimated timings
        _align_state["error"] = repr(e)
        log.exception("whisper load failed")
    while True:
        job_id = _q.get()
        job = load_job(job_id)
        if not job or job["status"] != "queued":
            continue
        job["status"] = "running"
        job["started_at"] = time.time()
        job["queue_wait_seconds"] = round(job["started_at"] - job["created_at"], 1)
        save_job(job)
        try:
            run_generation(job)
            job["status"] = "succeeded"
        except Exception as e:
            log.exception("job %s failed", job_id)
            job["status"] = "failed"
            job["error"] = repr(e)[:500]
        job["finished_at"] = time.time()
        job["generation_seconds"] = round(job["finished_at"] - job["started_at"], 1)
        save_job(job)
        log.info("job %s %s gen=%.1fs audio=%s", job_id, job["status"],
                 job["generation_seconds"], job.get("audio_seconds"))


# ---------------------------------------------------------------- API
app = FastAPI(title="YUHA music (ACE-Step)", redirect_slashes=False,
              docs_url=None, redoc_url=None, openapi_url=None)


class SubmitRequest(BaseModel):
    model_config = ConfigDict(extra="ignore")

    model: Optional[str] = None
    duration_seconds: int = Field(..., ge=MIN_DUR, le=MAX_DUR)
    prompt: str = Field(..., min_length=1, max_length=1000)
    tempo: Optional[Literal["slow", "medium", "fast"]] = None
    energy: Optional[float] = Field(None, ge=0.0, le=1.0)
    instruments: Optional[List[str]] = None
    style_tags: Optional[List[str]] = None
    format: Literal["mp3"] = "mp3"
    instrumental: bool = False
    lyrics: Optional[str] = Field(None, max_length=6000)

    @field_validator("instruments", "style_tags")
    @classmethod
    def _short_list(cls, v):
        if v is not None and len(v) > 20:
            raise ValueError("too many items")
        return v


def check_auth(authorization: Optional[str]) -> None:
    if not API_KEY:
        raise HTTPException(500, "server misconfigured: YUHA_API_KEY empty")
    expected = f"Bearer {API_KEY}"
    if not authorization or not hmac.compare_digest(authorization.encode(), expected.encode()):
        raise HTTPException(401, "unauthorized")


@app.exception_handler(RequestValidationError)
async def _validation(_: Request, exc: RequestValidationError):
    return JSONResponse(status_code=422, content={"status": "rejected", "error": "invalid_request",
                                                  "detail": jsonable_errors(exc)})


def jsonable_errors(exc: RequestValidationError):
    return [{"loc": list(e.get("loc", [])), "msg": e.get("msg")} for e in exc.errors()]


@app.get("/healthz")
def healthz():
    return {"ok": True, "model_loaded": _model_state["loaded"],
            "model_error": _model_state["error"], "load_seconds": _model_state["load_seconds"],
            "queue_depth": _q.qsize(), "engine": ENGINE, "aligner_loaded": _align_state["loaded"],
            "aligner_error": _align_state["error"], "separation": _separation_status(),
            "align_method": ALIGN_METHOD, "qwen": _qwen_status(), "engine_health": engine_health()}


def _qwen_status():
    # Always reported: a request can ask for qwen whatever ALIGN_METHOD says.
    try:
        import qwen_align
        return qwen_align.status()
    except Exception as e:
        return {"installed": False, "error": repr(e)[:200]}


def _separation_status():
    try:
        import separate
        return separate.status()
    except Exception as e:  # numpy/demucs missing: alignment runs on the mix
        return {"enabled": False, "error": repr(e)[:200]}


@app.post("/v1/jobs")
def submit(body: SubmitRequest,
           authorization: Optional[str] = Header(None),
           idempotency_key: Optional[str] = Header(None)):
    check_auth(authorization)
    with _lock:
        if idempotency_key and idempotency_key in _idem:
            job = load_job(_idem[idempotency_key])
            if job:
                return JSONResponse(status_code=200, content=public_view(job))
        if _q.qsize() >= MAX_QUEUE:
            return JSONResponse(status_code=429, content={"error": "queue_full"},
                                headers={"Retry-After": "60"})
        req = body.model_dump()
        if req["instrumental"]:
            req["lyrics"] = None
        job = {
            "id": uuid.uuid4().hex,
            "status": "queued",
            "created_at": time.time(),
            "request": req,
            "idempotency_key": idempotency_key,
        }
        save_job(job)
        if idempotency_key:
            _idem[idempotency_key] = job["id"]
        _q.put(job["id"])
    return JSONResponse(status_code=200, content=public_view(job))


@app.get("/v1/jobs/{job_id}")
def poll(job_id: str, authorization: Optional[str] = Header(None)):
    check_auth(authorization)
    # YUHA polls by its own request key (= Idempotency-Key) when it never saw our id
    # (e.g. the submit timed out). Resolve that too; anything unknown is a plain 404.
    job = load_job(job_id) if job_id.isalnum() else None
    if not job and job_id in _idem:
        job = load_job(_idem[job_id])
    if not job:
        raise HTTPException(404, "not found")
    return public_view(job)


class AlignRequest(BaseModel):
    model_config = ConfigDict(extra="ignore")
    lyrics: str = Field(..., min_length=1, max_length=6000)
    # One of the two: a render this server made (kept RETENTION_DAYS), or the
    # song itself, sent by YUHA — which keeps every song, so a song older than
    # the retention, or made elsewhere, can still be aligned.
    audio_url: Optional[str] = Field(None, min_length=1, max_length=2000)
    audio_b64: Optional[str] = Field(None, min_length=4, max_length=MAX_ALIGN_AUDIO_B64)
    duration_seconds: float = Field(..., gt=0, le=600)
    # Which aligner, for this request only (YUHA's LYRIC_ALIGNER decides per
    # song owner). Absent: this box's ALIGN_METHOD. MMS_FA cannot be asked for
    # here: its weights are non-commercial, so only this box's .env turns it on.
    method: Optional[Literal["whisper", "qwen"]] = None


@app.post("/v1/align")
def align(body: AlignRequest, authorization: Optional[str] = Header(None)):
    """YUHA's alignment contract: {lyrics, audio_url | audio_b64, duration_seconds} -> lines[]."""
    check_auth(authorization)
    import base64
    import binascii
    import re
    if body.audio_b64:
        try:
            raw = base64.b64decode(body.audio_b64, validate=True)
        except (binascii.Error, ValueError):
            raise HTTPException(422, "audio_b64 is not base64")
        # Written for the length of this request only, then removed whatever happens.
        tmp = TMP_DIR / f"align-{uuid.uuid4().hex}.mp3"
        tmp.write_bytes(raw)
        try:
            return _align_path(body, tmp, "sent")
        finally:
            tmp.unlink(missing_ok=True)
    if not body.audio_url:
        raise HTTPException(422, "audio_url or audio_b64 is required")
    m = re.search(r"([0-9a-f]{32})(?:\.mp3)?(?:\?|$)", body.audio_url)
    if not m:
        raise HTTPException(422, "audio_url does not name a job on this server")
    path = AUDIO_DIR / f"{m.group(1)}.mp3"
    if not path.exists():
        raise HTTPException(404, "audio not found")
    return _align_path(body, path, m.group(1))


def _align_path(body: AlignRequest, path: Path, label: str):
    """The alignment itself, on a file on this server."""
    from align import align_lines
    t0 = time.time()
    method = body.method or ALIGN_METHOD
    # Listen to the singer, not the band: Whisper on the separated vocal, and
    # the stem's loudness as the record of where singing is (see separate.py).
    # If the stem hears less of the lyrics than the mix would have, the mix is
    # tried too and the better one kept, so separation can only help coverage.
    voiced = None
    stem16 = None
    try:
        import separate
        from align import voiced_intervals
        with _gpu_lock:
            stem = separate.vocal_stem(path)
        if stem is not None:
            mono, sr = stem
            voiced = voiced_intervals(separate.loudness_envelope(mono, sr), 0.02)
            stem16 = separate.to_16k(mono, sr)
    except Exception:
        log.exception("vocal separation failed; aligning on the mix")
        voiced, stem16 = None, None
    voiced = voiced or None  # a stem with no singing in it says nothing about timing
    out = None
    # The known lyrics placed on the stem (forced.py). Whisper below is the
    # fallback, and the only path when separation is unavailable.
    if stem16 is not None and method == "forced":
        try:
            import forced
            with _gpu_lock:
                fa = forced.force_align(body.lyrics, stem16, body.duration_seconds, device="cuda")
            log.info("forced alignment %s coverage=%.2f", label, fa["coverage"])
            if fa["coverage"] >= ALIGN_FORCED_MIN_COVERAGE:
                out = {**fa, "heard": "vocal_stem", "method": "forced"}
        except Exception:
            log.exception("forced alignment failed; trying Whisper")
    if out is None and stem16 is not None:
        try:
            out = align_lines(body.lyrics, transcribe_words(stem16, body.lyrics),
                              body.duration_seconds, voiced=voiced)
            out["heard"] = "vocal_stem"
        except Exception:
            log.exception("alignment on the vocal stem failed; trying the mix")
            out = None
    # Qwen3-ForcedAligner (ALIGN_METHOD=qwen; qwen_align.py): the known lyrics
    # placed on the stem, every line timed; each line's confidence comes from
    # where the voice is and from what Whisper just heard (align.qwen_lines).
    # Any failure leaves the Whisper result below exactly as it was.
    if stem16 is not None and method == "qwen":
        try:
            import qwen_align
            from align import guess_language, qwen_lines
            with _gpu_lock:
                units = qwen_align.align(stem16, body.lyrics, guess_language(body.lyrics))
            lines = qwen_lines(body.lyrics, units, body.duration_seconds, voiced=voiced,
                               heard=(out or {}).get("lines"))
            offset = None
            if out and out.get("lines") and ALIGN_QWEN_WEIGHT < 1.0:
                from align import fuse_lines
                lines, offset = fuse_lines(lines, out["lines"], w_qwen=ALIGN_QWEN_WEIGHT)
            trusted = sum(1 for l in lines if l["confidence"] >= 0.5) / max(1, len(lines))
            q = {"lines": lines, "coverage": round(trusted, 3), "heard": "vocal_stem", "method": "qwen",
                 "model": "qwen3-forced-aligner-0.6b", "voice_activity": voiced is not None,
                 "whisper_coverage": (out or {}).get("coverage"), "whisper_offset": offset,
                 "qwen_weight": ALIGN_QWEN_WEIGHT, "seconds": round(time.time() - t0, 1)}
            log.info("aligned %s method=qwen trusted=%.2f whisper=%s in %.1fs", label, trusted,
                     q["whisper_coverage"], q["seconds"])
            if trusted >= ALIGN_QWEN_MIN_TRUSTED:
                if trusted < 1.0:
                    q["partial"] = True
                return q
            log.warning("qwen trusted only %.2f of %s; using Whisper", trusted, label)
        except Exception:
            log.exception("qwen alignment failed; using Whisper")
    try:
        if out is None or (out.get("method") != "forced" and out["coverage"] < ALIGN_MIN_COVERAGE):
            mix = align_lines(body.lyrics, transcribe_words(path, body.lyrics),
                              body.duration_seconds, voiced=voiced)
            mix["heard"] = "mix"
            if out is None or mix["coverage"] > out["coverage"]:
                out = mix
    except Exception as e:
        log.exception("alignment failed")
        raise HTTPException(500, f"alignment failed: {e!r}"[:300])
    out["seconds"] = round(time.time() - t0, 1)
    forced_ok = out.get("method") == "forced"
    out.setdefault("method", "whisper")
    out["model"] = "mms-fa" if forced_ok else f"whisper-{WHISPER_MODEL}"
    out["voice_activity"] = voiced is not None
    log.info("aligned %s coverage=%.2f heard=%s voiced=%s in %.1fs", label, out["coverage"],
             out["heard"], out["voice_activity"], out["seconds"])
    if not forced_ok and out["coverage"] < ALIGN_MIN_COVERAGE:
        if out["coverage"] >= ALIGN_PARTIAL_MIN_COVERAGE:
            # Part of it was heard: the lines go back with their own
            # confidence, and only the ones heard are trusted by YUHA.
            out["partial"] = True
            return out
        # Too little of the lyrics was heard to trust any of it; YUHA keeps
        # its estimated (and labelled) timeline instead.
        return JSONResponse(status_code=422, content={"error": "low_coverage", **out})
    return out


@app.get("/v1/audio/{name}")
def audio(name: str, exp: int, sig: str):
    if not name.endswith(".mp3"):
        raise HTTPException(404)
    job_id = name[:-4]
    if not job_id.isalnum():
        raise HTTPException(404)
    if exp < time.time() or not hmac.compare_digest(sig, sign(job_id, exp)):
        raise HTTPException(403, "expired or bad signature")
    path = AUDIO_DIR / name
    if not path.exists():
        raise HTTPException(404)
    return FileResponse(path, media_type="audio/mpeg")


@app.on_event("startup")
def _startup():
    recover_jobs()
    threading.Thread(target=worker, daemon=True, name="gen-worker").start()
    threading.Thread(target=_retention_loop, daemon=True, name="retention").start()
