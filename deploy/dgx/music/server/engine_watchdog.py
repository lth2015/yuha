"""
Restart the ACE-Step 1.5 engine when its GPU state is broken. Runs on the DGX
host from cron every five minutes (deploy/dgx/update.sh installs it); stdlib only.

2026-12-02: one CUBLAS_STATUS_INTERNAL_ERROR left the engine process with a
broken CUDA context, and every request after it failed — every user's song,
every style — for a morning, until somebody restarted the container by hand.
A restart was all it needed. The music service now tells a CUDA fault from an
ordinary failure (app.note_engine) and reports it in /healthz; this reads that
and restarts the engine container, once per fault.

Limits, so a broken GPU does not become a restart loop: at most three restarts
in six hours. After that it logs "give_up" every run and leaves the machine to
a person (docs/OPERATIONS.md §4: nvidia-smi, then a reboot). An unreachable
music service is not the engine's fault and restarts nothing.

    python3 ~/yuha-spark/server/engine_watchdog.py     # one check, one log line
"""
from __future__ import annotations

import json
import os
import subprocess
import sys
import time
import urllib.request
from pathlib import Path
from typing import Callable, List, Optional

ENGINE_CONTAINER = os.environ.get("ENGINE_CONTAINER", "yuha-acestep15")
MAX_RESTARTS = 3
WINDOW_S = 6 * 3600
HOME = Path(os.environ.get("YUHA_SPARK", str(Path.home() / "yuha-spark")))
STATE = HOME / "watchdog.json"


def decide(engine: Optional[dict], history: List[dict], now: float) -> str:
    """ok | restart | waiting (this fault was already restarted) | give_up | unreachable."""
    if engine is None:
        return "unreachable"
    if not engine.get("fault"):
        return "ok"
    fault_at = engine.get("fault_at") or 0.0
    if any(h.get("fault_at") is not None and h["fault_at"] >= fault_at for h in history):
        return "waiting"
    if sum(1 for h in history if now - h["at"] < WINDOW_S) >= MAX_RESTARTS:
        return "give_up"
    return "restart"


def _port() -> str:
    try:
        for line in (HOME / ".env").read_text(encoding="utf-8").splitlines():
            if line.startswith("HOST_PORT="):
                return line.split("=", 1)[1].strip() or "8000"
    except OSError:
        pass
    return "8000"


def _fetch() -> Optional[dict]:
    try:
        with urllib.request.urlopen(f"http://127.0.0.1:{_port()}/healthz", timeout=10) as res:
            return json.loads(res.read())
    except Exception:
        return None


def _restart() -> None:
    subprocess.run(["docker", "restart", ENGINE_CONTAINER], check=True, capture_output=True, timeout=180)


def run(fetch: Callable[[], Optional[dict]] = _fetch, restart: Callable[[], None] = _restart,
        state: Path = STATE, now: Optional[float] = None) -> str:
    now = time.time() if now is None else now
    try:
        history = json.loads(state.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        history = []
    health = fetch()
    stamp = time.strftime("%Y-%m-%dT%H:%M:%S", time.localtime(now))
    if health is not None and "engine_health" not in health:
        return f"{stamp} no engine_health in /healthz (music service older than this watchdog); nothing done"
    engine = health["engine_health"] if health is not None else None
    action = decide(engine, history, now)
    reason = (engine or {}).get("fault_reason") or ""
    if action == "restart":
        restart()
        history = [h for h in history if now - h["at"] < WINDOW_S] + [{"at": now, "fault_at": engine.get("fault_at")}]
        state.write_text(json.dumps(history), encoding="utf-8")
    line = f"{stamp} {action}"
    if action in ("restart", "give_up", "waiting"):
        line += f" {ENGINE_CONTAINER}: {reason[-200:]}"
    if action == "give_up":
        line += f" — {MAX_RESTARTS} restarts in {WINDOW_S // 3600} h did not hold; check nvidia-smi, then reboot"
    return line


if __name__ == "__main__":
    out = run()
    # Quiet when healthy: cron appends every line to watchdog.log, and 288 "ok" a day bury the one that matters.
    if not out.endswith(" ok"):
        print(out, flush=True)
    sys.exit(0)
