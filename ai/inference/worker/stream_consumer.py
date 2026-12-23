"""Generic Redis Streams job consumer: jobs stream (consumer group) -> workload -> results stream.

Ordering guarantees, for every workload:
- STARTED, PROGRESS..., then exactly one DONE or FAILED per processed delivery.
- The DONE/FAILED result is XADDed *before* the job is XACKed, so a crash in between leaves the
  job in this consumer's PEL and it is reprocessed on restart (core ignores stale or duplicate
  results).
- Cancelled jobs (when the workload supports cancellation) are ACKed without a result.
- core-service trims these streams; the worker never trims them.

What a job is and what processing it means is up to the `Workload`; this module owns the
stream mechanics only.
"""

from __future__ import annotations

import logging
import threading
import time
from collections import deque
from dataclasses import dataclass
from datetime import UTC, datetime
from typing import Any, Protocol

import redis

from worker.control import DEFAULT, Control, ControlReader
from worker.errors import InvalidJobError, JobCancelled, JobError, RejectedUpload, classify
from worker.logging_setup import job_context
from worker.memory import MachineMemory
from worker.messages import ResultSchema, held_key
from worker.pipelines.base import ProgressCallback

log = logging.getLogger(__name__)

BLOCK_MS = 5000
PAUSE_RECHECK_SECONDS = 2.0
MEMORY_RECHECK_SECONDS = 5.0
HELD_MARKER_TTL_SECONDS = 30
MAX_STARTS = 2
"""A pending entry whose job already started this many times is failed instead of run again: a job
that keeps killing the worker must not loop restarts. Starts are counted, not Redis deliveries, so
an entry that was only read (held, paused, drained) is never failed by this rule."""
STARTS_TTL_SECONDS = 24 * 3600
"""How long the start counter of an entry is kept."""


class Job(Protocol):
    @property
    def id(self) -> str: ...

    @property
    def attempt(self) -> int: ...


class Workload[JobT: Job](Protocol):
    """One kind of job: where it comes from, how it is parsed and what processing it means."""

    jobs_stream: str
    group: str
    results: ResultSchema

    def parse(self, fields: dict[str, str]) -> JobT:
        """Raise InvalidJobError for a malformed message (reported as non-retryable)."""
        ...

    def is_cancelled(self, job: JobT) -> bool: ...

    def needs_free_memory(self, job: JobT) -> bool:
        """True for a heavy job that the free-memory guard may hold before it starts."""
        ...

    def execute(self, job: JobT, progress: ProgressCallback, control: Control) -> dict[str, Any]:
        """Process the job and return the DONE payload. Exceptions become FAILED results.
        `control` is the queue control read just before the job started."""
        ...

    def describe(self, job: JobT) -> dict[str, Any]:
        """Log fields for the `job started` record."""
        ...

    def summarize(self, payload: dict[str, Any]) -> dict[str, Any]:
        """Log fields for the `job done` record."""
        ...


def reported_attempt(raw: str | None) -> int:
    """Attempt echoed in the FAILED result of a malformed job: 0 when it is not a valid attempt,
    which core treats as a permanent failure of the job's current attempt."""
    try:
        attempt = int(raw or "")
    except ValueError:
        return 0
    return attempt if attempt >= 1 else 0


def _attempt_or_none(raw: str | None) -> int | None:
    attempt = reported_attempt(raw)
    return attempt or None


@dataclass(frozen=True)
class HeldJob:
    """A job read but not started for lack of free memory (no patient data)."""

    entry_id: str
    job: Any
    held_since: datetime
    details: dict[str, Any]

    @property
    def id(self) -> str:
        return str(self.job.id)

    @property
    def attempt(self) -> int:
        return int(self.job.attempt)


@dataclass
class _Progress:
    """Emits PROGRESS events (monotonic) and checks for cancellation between steps."""

    consumer: StreamConsumer[Any]
    job: Job
    last: int = 0

    def __call__(self, pct: int) -> None:
        self.consumer.raise_if_cancelled(self.job)
        pct = max(self.last, min(99, int(pct)))
        self.last = pct
        self.consumer.emit(
            self.consumer.results.progress(
                self.job.id, self.job.attempt, self.consumer.worker_id, pct
            )
        )


@dataclass(frozen=True)
class CurrentJob:
    """The job a consumer is running, for the status it reports (no patient data)."""

    id: str
    started_at: datetime
    details: dict[str, Any]
    progress: _Progress
    entry_id: str
    attempt: int
    started_mono: float
    """`time.monotonic()` when the job started; the deadline is measured from here."""

    def to_json(self) -> dict[str, Any]:
        return {
            "id": self.id,
            "startedAt": self.started_at.isoformat(timespec="seconds"),
            "progress": self.progress.last,
            **self.details,
        }


class StreamConsumer[JobT: Job]:
    def __init__(
        self,
        client: redis.Redis,
        workload: Workload[JobT],
        worker_id: str,
        block_ms: int = BLOCK_MS,
        control: ControlReader | None = None,
        pause_recheck: float = PAUSE_RECHECK_SECONDS,
        memory: MachineMemory | None = None,
    ) -> None:
        self.client = client
        self.workload = workload
        self.worker_id = worker_id
        self.stream = workload.jobs_stream
        self.group = workload.group
        self.results = workload.results
        self.block_ms = block_ms
        self.control = control
        self.pause_recheck = pause_recheck
        self.memory = memory
        self.paused = False
        self.backlog: deque[tuple[str, dict[str, str]]] = deque()
        """This consumer's own pending entries, oldest first, loaded by `drain_pending`."""
        self._held: deque[HeldJob] = deque()
        self.held_jobs: tuple[HeldJob, ...] = ()
        """Snapshot of `_held` for the heartbeat thread; replaced as a whole, never changed."""
        self.control_state: Control | None = None
        """Last control read, for the heartbeat thread; replaced as a whole, never changed."""
        self._stop = threading.Event()
        self.current: CurrentJob | None = None
        """Read by the heartbeat thread; replaced as a whole, never changed in place."""
        self.result_lock = threading.Lock()
        """Held while a job's final result is written (and by the watchdog while it fails the
        job), so exactly one of them writes it."""
        self.abandoned = False
        """Set by the watchdog under `result_lock`: the main thread must emit nothing."""

    # ------------------------------------------------------------------ lifecycle
    def ensure_group(self) -> None:
        try:
            self.client.xgroup_create(self.stream, self.group, id="0", mkstream=True)
            log.info("created consumer group", extra={"stream": self.stream, "group": self.group})
        except redis.ResponseError as exc:
            if "BUSYGROUP" not in str(exc):
                raise

    def stop(self) -> None:
        self._stop.set()

    @property
    def stopping(self) -> bool:
        return self._stop.is_set()

    def run(self) -> None:
        """Main loop: own pending entries first, then new ones, until stop() is called.

        Step order: stop, drop held jobs that were cancelled, pause (nothing starts while
        paused), backlog, the oldest held job if memory allows, a new entry."""
        needs_group = needs_drain = True
        while not self._stop.is_set():
            try:
                if needs_group:  # Redis may still be starting (compose)
                    self.ensure_group()
                    needs_group = False
                if needs_drain:
                    # Also after a Redis outage: a job whose result could not be written is
                    # still in this consumer's PEL and must be retried before taking new work.
                    self.drain_pending()
                    needs_drain = False
                paused = self.check_paused()
                self._drop_cancelled_held()  # also while paused: a cancelled job leaves at once
                if paused:
                    self._stop.wait(self.pause_recheck)
                    continue
                if self.handle_next_backlog():
                    continue
                if self._start_oldest_held():
                    continue
                self.poll_once(block=self._poll_block())
            except (redis.ConnectionError, redis.TimeoutError) as exc:
                log.warning("redis unavailable, retrying: %s", exc)
                needs_drain = True
                self._stop.wait(2.0)

    def check_paused(self) -> bool:
        """Reads the queue control; True while no new job may be taken."""
        if self.control is None:
            return False
        state = self.control.read()
        self.control_state = self.control.last
        if state.paused != self.paused:
            self.paused = state.paused
            log.info("queue paused: taking no new jobs" if state.paused else "queue resumed")
        return state.paused

    def drain_pending(self) -> int:
        """Load the entries delivered to this consumer before a crash/restart into `backlog`.

        Nothing is processed here, so a paused queue starts nothing. The read moves a cursor
        past the last id seen: entries that stay un-ACKed (a held job) must not come back."""
        self.backlog.clear()
        self._held.clear()  # held jobs come back through the backlog and the same gate
        self._publish_held()
        cursor = "0"
        while not self._stop.is_set():
            batch = self._read(start_id=cursor, block=None, count=10)
            if not batch:
                break
            for entry_id, fields in batch:
                cursor = entry_id
                if fields:
                    self.backlog.append((entry_id, fields))
                else:  # entry was trimmed/deleted while pending
                    self.handle(entry_id, fields)
        if self.backlog:
            log.info("pending entries to process", extra={"count": len(self.backlog)})
        return len(self.backlog)

    def handle_next_backlog(self) -> bool:
        """Handle the oldest pending entry. Returns False when there is none.

        The poison check is here, where a pending job is about to start, not in the drain: a
        held job is re-read on every drain but only its real starts count."""
        if not self.backlog:
            return False
        entry_id, fields = self.backlog.popleft()
        if not self.fail_if_poison(entry_id, fields):
            self.handle(entry_id, fields)
        return True

    def poll_once(self, block: int | None = None) -> bool:
        """Read and process at most one new job. Returns True if a job was handled."""
        batch = self._read(start_id=">", block=block or self.block_ms, count=1)
        for entry_id, fields in batch:
            self.handle(entry_id, fields)
        return bool(batch)

    def _read(self, start_id: str, block: int | None, count: int) -> list[tuple[str, Any]]:
        response = self.client.xreadgroup(
            self.group, self.worker_id, {self.stream: start_id}, count=count, block=block
        )
        if not response:
            return []
        # RESP2 shape (redis-py default): [[stream, [(id, fields), ...]]]
        entries = response[0][1]
        return [(entry_id, fields) for entry_id, fields in entries]

    def starts_key(self, entry_id: str) -> str:
        return f"ai:job-starts:{self.stream}:{self.group}:{entry_id}"

    def start_count(self, entry_id: str) -> int:
        """How many times the job of this entry started (see `record_start`)."""
        return int(self.client.get(self.starts_key(entry_id)) or 0)

    def record_start(self, entry_id: str) -> int:
        key = self.starts_key(entry_id)
        pipe = self.client.pipeline(transaction=True)
        pipe.incr(key)
        pipe.expire(key, STARTS_TTL_SECONDS)
        return int(pipe.execute()[0])

    def fail_if_poison(self, entry_id: str, fields: dict[str, str] | None) -> bool:
        """Fail (retryable) and ack a pending entry whose job already started MAX_STARTS times."""
        if not fields:
            return False
        starts = self.start_count(entry_id)
        if starts < MAX_STARTS:
            return False
        job_id = fields.get(self.results.id_field)
        log.error(
            "job started too many times, failing it instead of running it again",
            extra={"entryId": entry_id, "starts": starts, "jobId": job_id},
        )
        self.emit_and_ack(
            entry_id,
            self.results.failed(
                job_id,
                reported_attempt(fields.get("attempt")),
                self.worker_id,
                f"The job was started {starts} times and never finished",
                retryable=True,
            )
            if job_id
            else None,
        )
        return True

    # ------------------------------------------------------------------ redis helpers
    def emit(self, fields: dict[str, str]) -> None:
        self.client.xadd(self.results.stream, fields)

    def emit_and_ack(self, entry_id: str, result: dict[str, str] | None) -> None:
        """Write the result (if any) and ack in one transaction: both happen or neither does."""
        pipe = self.client.pipeline(transaction=True)
        if result is not None:
            pipe.xadd(self.results.stream, result)
        pipe.xack(self.stream, self.group, entry_id)
        pipe.execute()

    def ack(self, entry_id: str) -> None:
        self.client.xack(self.stream, self.group, entry_id)

    def raise_if_cancelled(self, job: JobT) -> None:
        if self.workload.is_cancelled(job):
            raise JobCancelled(job.id)

    # ------------------------------------------------------------------ job handling
    def handle(self, entry_id: str, fields: dict[str, str] | None) -> None:
        if not fields:  # entry was trimmed/deleted while pending
            log.warning("empty job entry, acking", extra={"entryId": entry_id})
            self.ack(entry_id)
            return

        id_field = self.results.id_field
        job_id = fields.get(id_field) or None
        with job_context(job_id, id_field, _attempt_or_none(fields.get("attempt"))):
            try:
                job = self.workload.parse(fields)
            except InvalidJobError as exc:
                log.error("invalid job message: %s", exc, extra={"entryId": entry_id})
                self.emit_and_ack(
                    entry_id,
                    self.results.failed(
                        job_id,
                        reported_attempt(fields.get("attempt")),
                        self.worker_id,
                        str(exc),
                        retryable=False,
                    )
                    if job_id
                    else None,
                )
                return
            self.process(entry_id, job)

    # ------------------------------------------------------------------ free-memory guard
    def _min_free_memory(self) -> int | None:
        state = self.control_state
        return state.min_free_memory_bytes if state is not None else None

    def _memory_short(self, minimum: int) -> bool:
        """True when the machine has less than `minimum` free; an unreadable value fails open."""
        sample = self.memory.read() if self.memory is not None else None
        return sample is not None and sample.available_bytes < minimum

    def _publish_held(self) -> None:
        self.held_jobs = tuple(self._held)

    def _poll_block(self) -> int:
        """Wake up often enough to re-check held jobs while waiting for a new entry."""
        if self._held:
            return min(self.block_ms, int(MEMORY_RECHECK_SECONDS * 1000))
        return self.block_ms

    def refresh_hold_markers(self) -> None:
        """Called by the heartbeat thread: tells core which attempts are held right now."""
        for held in self.held_jobs:
            self.client.set(held_key(held.id, held.attempt), "1", ex=HELD_MARKER_TTL_SECONDS)

    def _release(self, held: HeldJob) -> None:
        self._held.remove(held)
        self._publish_held()
        self.client.delete(held_key(held.id, held.attempt))

    def _drop_cancelled_held(self) -> None:
        for held in list(self._held):
            if self.workload.is_cancelled(held.job):
                with job_context(held.id, self.results.id_field, held.attempt):
                    log.info("held job cancelled, dropping without a result")
                self._release(held)
                # Never started, so never `current`: the watchdog cannot be writing for it.
                with self.result_lock:
                    self.emit_and_ack(held.entry_id, None)

    def _start_oldest_held(self) -> bool:
        if not self._held:
            return False
        minimum = self._min_free_memory()
        if minimum is not None and self._memory_short(minimum):
            return False
        held = self._held[0]
        self._release(held)
        with job_context(held.id, self.results.id_field, held.attempt):
            self._start(held.entry_id, held.job)  # counts the start, right before STARTED
        return True

    def _hold_for_memory(self, job: JobT) -> bool:
        """The gate: True when a heavy job must wait (older held jobs go first, in order)."""
        minimum = self._min_free_memory()
        if minimum is None or not self.workload.needs_free_memory(job):
            return False
        return bool(self._held) or self._memory_short(minimum)

    def process(self, entry_id: str, job: JobT) -> None:
        if self.workload.is_cancelled(job):
            log.info("job cancelled before start, skipping")
            self.ack(entry_id)
            return
        if self._hold_for_memory(job):
            details = self.workload.describe(job)
            self._held.append(HeldJob(entry_id, job, datetime.now(UTC), details))
            self._publish_held()
            log.info("not enough free memory, holding the job", extra=details)
            return
        self._start(entry_id, job)

    def _job_control(self) -> Control:
        """The control as it is right now, so a job enqueued just after a Save gets it. A Redis
        error keeps the last value read."""
        last = self.control_state or DEFAULT
        if self.control is None:
            return last
        try:
            state = self.control.read()
        except redis.RedisError as exc:
            log.warning("control unreadable before the job, using the last value: %s", exc)
            return last
        self.control_state = self.control.last
        return state

    def _start(self, entry_id: str, job: JobT) -> None:
        progress = _Progress(self, job)
        started_at = time.monotonic()
        log.info(
            "job started",
            extra={**self.workload.describe(job), "attempt": job.attempt, "entryId": entry_id},
        )
        control = self._job_control()
        self.record_start(entry_id)  # before STARTED: a crash from here on counts as a start
        self.emit(self.results.started(job.id, job.attempt, self.worker_id))
        with self.result_lock:
            self.abandoned = False
            self.current = CurrentJob(
                job.id,
                datetime.now(UTC),
                self.workload.describe(job),
                progress,
                entry_id,
                job.attempt,
                started_at,
            )
        try:
            self._run(entry_id, job, progress, started_at, control)
        finally:
            self.current = None

    def _finish(self, entry_id: str, result: dict[str, str] | None) -> bool:
        """Write the job's final result (if any) and ack, unless the watchdog already did.
        Returns False when the job was abandoned and nothing was written."""
        with self.result_lock:
            if self.abandoned:
                return False
            self.emit_and_ack(entry_id, result)
            self.current = None
            return True

    def _run(
        self, entry_id: str, job: JobT, progress: _Progress, started_at: float, control: Control
    ) -> None:
        try:
            payload = self.workload.execute(job, progress, control)
            self.raise_if_cancelled(job)
        except JobCancelled:
            log.info("job cancelled while running, acking without result")
            self._finish(entry_id, None)
            return
        except Exception as exc:
            error, retryable = classify(exc)
            rejected = exc if isinstance(exc, RejectedUpload) else None
            if rejected is not None:
                # The sentence can hold a name from inside the file: the log gets the code only.
                log.error(
                    "job failed: %s",
                    rejected.reason.value,
                    extra={"retryable": retryable, "reasonNumbers": rejected.numbers},
                )
            else:
                log.error(
                    "job failed: %s",
                    error,
                    exc_info=not isinstance(exc, JobError),  # traceback only for unexpected errors
                    extra={"retryable": retryable},
                )
            self._finish(
                entry_id,
                self.results.failed(
                    job.id,
                    job.attempt,
                    self.worker_id,
                    error,
                    retryable,
                    progress.last,
                    reason=rejected.reason.value if rejected else None,
                    reason_numbers=rejected.numbers if rejected else None,
                ),
            )
            return

        if not self._finish(
            entry_id, self.results.done(job.id, job.attempt, self.worker_id, payload)
        ):
            return
        log.info(
            "job done",
            extra={
                **self.workload.summarize(payload),
                "totalMs": int((time.monotonic() - started_at) * 1000),
            },
        )
