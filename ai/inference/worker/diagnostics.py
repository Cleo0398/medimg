"""Permanent diagnostics for a worker that may hang.

- `install()`: faulthandler for fatal signals, and SIGUSR1 dumps the stacks of every thread
  (`kill -USR1 <pid>` on a stuck worker).
- `process_snapshot()`: what every process in the container is doing, from `/proc`.
- `LongJobWatch`: once per job that runs past its "running long" limit, logs a record with the
  snapshot and the stacks of every thread.

Logs carry job ids, model codes, seconds, pids, kernel wait channels and process command lines
only: never file names, URLs, environment variables or credentials.
"""

from __future__ import annotations

import faulthandler
import logging
import signal
import sys
import threading
import time
from collections.abc import Callable
from dataclasses import dataclass
from pathlib import Path
from typing import IO, TYPE_CHECKING, Any

if TYPE_CHECKING:
    from worker.config import Settings
    from worker.stream_consumer import CurrentJob, StreamConsumer

log = logging.getLogger(__name__)

CMDLINE_MAX = 200
LONG_JOB_CHECK_SECONDS = 5.0

CT_MODEL_CODE = "ct-totalseg"
XRAY_RUNNING_LONG_SECONDS = 60
XRAY_DEADLINE_SECONDS = 300


@dataclass(frozen=True)
class JobLimits:
    running_long: int
    """Seconds after which the job is logged with every stack."""
    deadline: int
    """Seconds after which the watchdog fails the job and restarts the worker."""


def limits_for(model_code: str | None, settings: Settings) -> JobLimits:
    if model_code == CT_MODEL_CODE:
        return JobLimits(settings.seg_running_long_seconds, settings.seg_timeout_seconds)
    return JobLimits(XRAY_RUNNING_LONG_SECONDS, XRAY_DEADLINE_SECONDS)


def install(file: IO[str] | None = None) -> None:
    """Enable faulthandler (crash dumps) and, where available, a SIGUSR1 all-thread dump."""
    target = file or sys.stderr
    faulthandler.enable(file=target, all_threads=True)
    sigusr1 = getattr(signal, "SIGUSR1", None)
    if sigusr1 is not None:
        faulthandler.register(sigusr1, file=target, all_threads=True, chain=False)


def _read(path: Path) -> str | None:
    try:
        return path.read_text(errors="replace").strip()
    except OSError:
        return None


def _status_fields(text: str) -> dict[str, str]:
    fields: dict[str, str] = {}
    for line in text.splitlines():
        key, _, value = line.partition(":")
        fields[key] = value.strip()
    return fields


def _kb(value: str | None) -> int | None:
    if not value:
        return None
    head = value.split()[0]
    return int(head) if head.isdigit() else None


def _syscall(text: str | None) -> str | None:
    """`running`, or the blocked syscall number and its first argument (the fd for read/poll)."""
    if not text:
        return None
    parts = text.split()
    if parts[0] == "running":
        return "running"
    if len(parts) >= 2:
        return f"nr={parts[0]} arg0={parts[1]}"
    return f"nr={parts[0]}"


def process_snapshot(proc_root: Path = Path("/proc")) -> list[dict[str, Any]]:
    """One record per process: pid, ppid, state, wchan, syscall, VmRSS/VmSwap (kB), cmdline and
    the wait channel of every thread. A process that exits meanwhile is skipped."""
    try:
        entries = sorted(
            (p for p in proc_root.iterdir() if p.name.isdigit()), key=lambda p: int(p.name)
        )
    except OSError:
        return []
    out: list[dict[str, Any]] = []
    for entry in entries:
        status_text = _read(entry / "status")
        if status_text is None:
            continue
        status = _status_fields(status_text)
        cmdline = (_read(entry / "cmdline") or "").replace("\0", " ").strip()
        threads = []
        try:
            tasks = sorted((entry / "task").iterdir(), key=lambda p: int(p.name))
        except (OSError, ValueError):
            tasks = []
        for task in tasks:
            wchan = _read(task / "wchan")
            if wchan is not None:
                threads.append({"tid": int(task.name), "wchan": wchan})
        out.append(
            {
                "pid": int(entry.name),
                "ppid": int(status.get("PPid", "0") or 0),
                "state": status.get("State", "?")[:1],
                "wchan": _read(entry / "wchan"),
                "syscall": _syscall(_read(entry / "syscall")),
                "vmRssKb": _kb(status.get("VmRSS")),
                "vmSwapKb": _kb(status.get("VmSwap")),
                "cmdline": cmdline[:CMDLINE_MAX],
                "threads": threads,
            }
        )
    return out


def pids(proc_root: Path = Path("/proc")) -> list[int]:
    try:
        return sorted(int(p.name) for p in proc_root.iterdir() if p.name.isdigit())
    except OSError:
        return []


def catches_sigusr1(pid: int, proc_root: Path = Path("/proc")) -> bool:
    """True when the process has a SIGUSR1 handler (the `SigCgt` mask of its `/proc` status).
    SIGUSR1's default action ends a process, so only these may be signalled."""
    sigusr1 = getattr(signal, "SIGUSR1", None)
    if sigusr1 is None:
        return False
    try:
        for line in (proc_root / str(pid) / "status").read_text().splitlines():
            if line.startswith("SigCgt:"):
                return bool(int(line.split(":", 1)[1].strip(), 16) & (1 << (sigusr1 - 1)))
    except (OSError, ValueError):
        pass
    return False


def stack_dump_pids(proc_root: Path = Path("/proc")) -> list[int]:
    """The processes that dump their stacks on SIGUSR1."""
    return [pid for pid in pids(proc_root) if catches_sigusr1(pid, proc_root)]


class LongJobWatch(threading.Thread):
    """Logs `job running long` once per job that passes its per-model limit."""

    def __init__(
        self,
        consumer: StreamConsumer[Any],
        limit_for: Callable[[CurrentJob], JobLimits],
        *,
        interval: float = LONG_JOB_CHECK_SECONDS,
        snapshot: Callable[[], list[dict[str, Any]]] = process_snapshot,
        dump: Callable[[], None] | None = None,
    ) -> None:
        super().__init__(name="long-job-watch", daemon=True)
        self._consumer = consumer
        self._limit_for = limit_for
        self._interval = interval
        self._snapshot = snapshot
        self._dump = dump or (lambda: faulthandler.dump_traceback(all_threads=True))
        self._logged: object | None = None
        self._stop_event = threading.Event()

    def check(self, now: float) -> None:
        current = self._consumer.current
        if current is None or current is self._logged:
            return
        seconds = now - current.started_mono
        if seconds < self._limit_for(current).running_long:
            return
        self._logged = current
        log.warning(
            "job running long",
            extra={
                "jobId": current.id,
                "attempt": current.attempt,
                "modelCode": current.details.get("modelCode"),
                "seconds": int(seconds),
                "processes": self._snapshot(),
            },
        )
        self._dump()

    def run(self) -> None:
        while not self._stop_event.wait(self._interval):
            try:
                self.check(time.monotonic())
            except Exception:  # diagnostics must never take the worker down
                log.exception("long job check failed")

    def stop(self) -> None:
        self._stop_event.set()
