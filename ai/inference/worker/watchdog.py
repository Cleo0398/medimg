"""Deadline watchdog: a job that hangs must not stop the queue.

A daemon thread watches the job the consumer is running. Past the job's deadline it
1. sends SIGUSR1 to every process that handles it (faulthandler dumps their stacks),
2. takes the consumer's `result_lock` and marks the job abandoned, so the main thread, if it ever
   wakes up, writes nothing,
3. writes one retryable FAILED result and acks the entry,
4. removes the job's temporary folders and the heartbeat key,
5. exits the process with status 75 (the container's restart policy brings the worker back; the
   worker is PID 1, so every helper process dies with it).

A C-level faulthandler timer is armed around each job as a backstop (it works even when a
C extension holds the GIL and this thread cannot run). On startup `sweep_job_dirs` removes the
folders a dead run left behind.

Logs carry job ids, model codes, seconds and stacks only.
"""

from __future__ import annotations

import contextlib
import faulthandler
import logging
import math
import os
import shutil
import signal
import tempfile
import threading
import time
from collections.abc import Callable
from pathlib import Path
from typing import TYPE_CHECKING, Any, Protocol

import redis

from worker import diagnostics
from worker.diagnostics import CT_MODEL_CODE, JobLimits

if TYPE_CHECKING:
    from worker.stream_consumer import CurrentJob, StreamConsumer

log = logging.getLogger(__name__)

EXIT_CODE = 75
"""EX_TEMPFAIL: the worker stops because of a transient failure and is restarted."""
BACKSTOP_SECONDS = 60
"""The C-level timer fires this long after the deadline if the watchdog thread did not act."""
JOB_DIR_PREFIX = "job-"


class _Stoppable(Protocol):
    def stop(self, remove_key: bool = True) -> None: ...


def deadline_message(model_code: str | None, deadline_seconds: int) -> str:
    """The `error` of the FAILED result. The CT text is a contract: core maps it to a reason
    code with `^CT segmentation did not finish within (\\d+) min$`."""
    minutes = math.ceil(deadline_seconds / 60)
    if model_code == CT_MODEL_CODE:
        return f"CT segmentation did not finish within {minutes} min"
    return f"The job did not finish within {minutes} min and was stopped"


def sweep_job_dirs(root: Path | None = None) -> int:
    """Remove stale `job-*` folders (patient image data) left by a run that died. Returns how
    many were removed."""
    root = root or Path(tempfile.gettempdir())
    removed = 0
    try:
        candidates = [p for p in root.iterdir() if p.is_dir() and p.name.startswith(JOB_DIR_PREFIX)]
    except OSError:
        return 0
    for path in candidates:
        shutil.rmtree(path, ignore_errors=True)
        removed += 1
    if removed:
        log.info("removed stale job folders", extra={"count": removed})
    return removed


def _arm_backstop(seconds: float) -> None:
    faulthandler.dump_traceback_later(seconds, exit=True)


def _flush_logs() -> None:
    for handler in logging.getLogger().handlers:
        with contextlib.suppress(Exception):  # nothing may stop the exit
            handler.flush()


class JobWatchdog(threading.Thread):
    def __init__(
        self,
        consumer: StreamConsumer[Any],
        limit_for: Callable[[CurrentJob], JobLimits],
        *,
        heartbeat: _Stoppable | None = None,
        temp_root: Path | None = None,
        tick: float = 1.0,
        stack_wait: float = 2.0,
        lock_timeout: float = 30.0,
        exit_fn: Callable[[int], object] = os._exit,
        kill: Callable[[int, int], object] = os.kill,
        list_pids: Callable[[], list[int]] = diagnostics.stack_dump_pids,
        sigusr1: int | None = getattr(signal, "SIGUSR1", None),
        clock: Callable[[], float] = time.monotonic,
        sleep: Callable[[float], object] = time.sleep,
        arm: Callable[[float], object] = _arm_backstop,
        disarm: Callable[[], object] = faulthandler.cancel_dump_traceback_later,
    ) -> None:
        super().__init__(name="job-watchdog", daemon=True)
        self._consumer = consumer
        self._limit_for = limit_for
        self._heartbeat = heartbeat
        self._temp_root = temp_root
        self._tick = tick
        self._stack_wait = stack_wait
        self._lock_timeout = lock_timeout
        self._exit = exit_fn
        self._kill = kill
        self._list_pids = list_pids
        self._sigusr1 = sigusr1
        self._clock = clock
        self._sleep = sleep
        self._arm = arm
        self._disarm = disarm
        self._armed_for: object | None = None
        self._stop_event = threading.Event()

    def stop(self) -> None:
        self._stop_event.set()

    def run(self) -> None:
        while not self._stop_event.wait(self._tick):
            try:
                if self.check():
                    return
            except Exception:  # a watchdog bug must not kill the worker's other threads
                log.exception("job watchdog check failed")

    def check(self) -> bool:
        """One tick. Returns True when a job was failed and the exit was requested."""
        current = self._consumer.current
        self._track_backstop(current)
        if current is None:
            return False
        limits = self._limit_for(current)
        seconds = self._clock() - current.started_mono
        if seconds < limits.deadline:
            return False
        return self._expire(current, limits, seconds)

    def _track_backstop(self, current: CurrentJob | None) -> None:
        if current is self._armed_for:
            return
        self._disarm()
        self._armed_for = current
        if current is not None:
            self._arm(self._limit_for(current).deadline + BACKSTOP_SECONDS)

    def _expire(self, current: CurrentJob, limits: JobLimits, seconds: float) -> bool:
        model_code = current.details.get("modelCode")
        log.warning(
            "job passed its deadline, worker restarting",
            extra={
                "jobId": current.id,
                "attempt": current.attempt,
                "modelCode": model_code,
                "seconds": int(seconds),
                "deadlineSeconds": limits.deadline,
            },
        )
        self._dump_all_stacks()

        consumer = self._consumer
        locked = consumer.result_lock.acquire(timeout=self._lock_timeout)
        if not locked:
            # The main thread holds the lock, so it may be writing its own result right now: write
            # nothing. The entry stays pending (or is acked by the main thread) and the restarted
            # worker replays it.
            log.error(
                "result lock not acquired, restarting without writing a result",
                extra={"jobId": current.id, "attempt": current.attempt},
            )
        else:
            try:
                if consumer.current is not current:
                    consumer.result_lock.release()
                    return False  # the main thread finished the job meanwhile; its result stands
                consumer.abandoned = True
                self._write_failure(current, limits)
            except BaseException:
                consumer.result_lock.release()
                raise

        sweep_job_dirs(self._temp_root)
        if self._heartbeat is not None:
            self._heartbeat.stop()
        log.warning(
            "worker restarting after a job deadline",
            extra={"jobId": current.id, "attempt": current.attempt, "exitCode": EXIT_CODE},
        )
        _flush_logs()
        try:
            self._exit(EXIT_CODE)
        finally:
            # Reached only when `exit_fn` returns (tests). In production the process is gone and
            # the lock stays held, so a late main thread can never write a second result.
            if locked:
                consumer.result_lock.release()
        return True

    def _write_failure(self, current: CurrentJob, limits: JobLimits) -> None:
        consumer = self._consumer
        try:
            consumer.emit_and_ack(
                current.entry_id,
                consumer.results.failed(
                    current.id,
                    current.attempt,
                    consumer.worker_id,
                    deadline_message(current.details.get("modelCode"), limits.deadline),
                    retryable=True,
                    pct=current.progress.last,
                ),
            )
        except redis.RedisError:
            # The entry stays pending: the restarted worker replays it, and fails it once the job
            # has started MAX_STARTS times.
            log.exception("could not write the deadline failure")

    def _dump_all_stacks(self) -> None:
        if self._sigusr1 is None:
            return
        for pid in self._list_pids():
            try:
                self._kill(pid, self._sigusr1)
            except OSError:  # exited meanwhile, or not ours to signal
                continue
        self._sleep(self._stack_wait)
