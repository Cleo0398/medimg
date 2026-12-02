from __future__ import annotations

import threading
import time
from collections.abc import Callable, Iterator
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

import pytest

from tests.helpers import WORKER_ID, FakePipeline, job_fields, results
from worker import messages
from worker.consumer import JobConsumer
from worker.control import ControlReader
from worker.diagnostics import JobLimits
from worker.memory import MemorySample
from worker.messages import CONSUMER_GROUP, control_key
from worker.pipelines.base import PipelineOutput, ProgressCallback
from worker.pipelines.registry import PipelineRegistry
from worker.watchdog import JobWatchdog

STREAM = "ai.jobs.cpu"
GIB = 1024**3
TOTAL = 16 * GIB
OFF = '{"paused":false,"threads":null,"minFreeMemoryBytes":null,"version":4}'
GUARD = '{"paused":false,"threads":null,"minFreeMemoryBytes":6442450944,"version":2}'
GUARD_PAUSED = '{"paused":true,"threads":null,"minFreeMemoryBytes":6442450944,"version":3}'
GUARD_AGAIN = '{"paused":false,"threads":null,"minFreeMemoryBytes":6442450944,"version":5}'
CT_A = "cccccccc-0000-0000-0000-00000000000a"
CT_B = "cccccccc-0000-0000-0000-00000000000b"
XRAY = "dddddddd-0000-0000-0000-000000000001"


@dataclass
class FakeCt:
    """A 3D pipeline: a `FilePipeline` (it has `run_file`), without torch or a real volume."""

    model_code: str = "ct-fake"
    model_version: str = "0.0.1"
    _loaded: bool = False
    calls: list[Path] = field(default_factory=list)

    @property
    def loaded(self) -> bool:
        return self._loaded

    def warmup(self) -> None:
        self._loaded = True

    def run_file(
        self,
        input_path: Path,
        params: dict[str, Any],
        progress_cb: ProgressCallback,
        workdir: Path,
        threads: int | None = None,
    ) -> PipelineOutput:
        self.calls.append(input_path)
        progress_cb(50)
        return PipelineOutput(model_version=self.model_version, findings=[])


class FakeMemory:
    def __init__(self, available: int | None) -> None:
        self.available = available
        self.reads = 0

    def read(self) -> MemorySample | None:
        self.reads += 1
        if self.available is None:
            return None
        return MemorySample(self.available, TOTAL)


@pytest.fixture
def memory() -> FakeMemory:
    return FakeMemory(2 * GIB)


@pytest.fixture
def guarded(redis_client, storage, memory) -> JobConsumer:
    c = JobConsumer(
        redis_client,
        storage,
        PipelineRegistry([FakePipeline(), FakeCt()]),
        "cpu",
        WORKER_ID,
        block_ms=50,
        control=ControlReader(redis_client, control_key("ai")),
        pause_recheck=0.05,
        memory=memory,  # type: ignore[arg-type]
    )
    c.ensure_group()
    return c


@pytest.fixture
def running(guarded) -> Iterator[Callable[[], threading.Thread]]:
    threads: list[threading.Thread] = []

    def start() -> threading.Thread:
        t = threading.Thread(target=guarded.run, daemon=True)
        t.start()
        threads.append(t)
        return t

    yield start
    guarded.stop()
    for t in threads:
        t.join(timeout=5)


def add_ct(redis_client, job_id: str = CT_A, attempt: str = "1") -> str:
    return redis_client.xadd(
        STREAM, job_fields(job_id, modelCode="ct-fake", attempt=attempt, task="SEGMENTATION_3D")
    )


def add_xray(redis_client, job_id: str = XRAY) -> str:
    return redis_client.xadd(STREAM, job_fields(job_id))


def done_ids(redis_client) -> list[str]:
    return [m["jobId"] for m in results(redis_client) if m["type"] == "DONE"]


def started_ids(redis_client) -> list[str]:
    return [m["jobId"] for m in results(redis_client) if m["type"] == "STARTED"]


def pending(redis_client) -> int:
    return redis_client.xpending(STREAM, CONSUMER_GROUP)["pending"]


def wait_for(condition: Callable[[], bool], seconds: float) -> bool:
    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline:
        if condition():
            return True
        time.sleep(0.02)
    return condition()


def held_ids(consumer: JobConsumer) -> list[str]:
    return [h.id for h in consumer.held_jobs]


def test_a_ct_job_waits_for_memory_then_runs(redis_client, guarded, memory, put_input, running):
    put_input()
    redis_client.set("control:ai", GUARD)
    add_ct(redis_client)
    running()

    assert wait_for(lambda: held_ids(guarded) == [CT_A], 3)
    time.sleep(0.3)
    assert results(redis_client) == []  # no STARTED
    assert pending(redis_client) == 1
    guarded.refresh_hold_markers()
    assert redis_client.get(messages.held_key(CT_A, 1)) == "1"
    assert 0 < redis_client.ttl(messages.held_key(CT_A, 1)) <= 30

    memory.available = 8 * GIB
    assert wait_for(lambda: done_ids(redis_client) == [CT_A], 6)
    assert not redis_client.exists(messages.held_key(CT_A, 1))
    assert guarded.held_jobs == ()
    assert pending(redis_client) == 0


def test_xray_jobs_run_while_a_ct_job_is_held(redis_client, guarded, put_input, running):
    put_input()
    redis_client.set("control:ai", GUARD)
    add_ct(redis_client)
    running()
    assert wait_for(lambda: held_ids(guarded) == [CT_A], 3)

    add_xray(redis_client)

    assert wait_for(lambda: done_ids(redis_client) == [XRAY], 3)
    assert held_ids(guarded) == [CT_A]
    assert started_ids(redis_client) == [XRAY]


def test_two_held_ct_jobs_start_in_order(redis_client, guarded, memory, put_input, running):
    put_input()
    redis_client.set("control:ai", GUARD)
    add_ct(redis_client, CT_A)
    add_ct(redis_client, CT_B)
    running()
    assert wait_for(lambda: held_ids(guarded) == [CT_A, CT_B], 3)

    memory.available = 8 * GIB

    assert wait_for(lambda: done_ids(redis_client) == [CT_A, CT_B], 6)
    assert started_ids(redis_client) == [CT_A, CT_B]


def test_a_ct_job_cancelled_while_held_is_dropped(redis_client, guarded, put_input, running):
    put_input()
    redis_client.set("control:ai", GUARD)
    add_ct(redis_client, attempt="2")
    running()
    assert wait_for(lambda: held_ids(guarded) == [CT_A], 3)
    guarded.refresh_hold_markers()

    redis_client.set(messages.cancelled_key(CT_A, 2), "1", ex=86400)

    assert wait_for(lambda: guarded.held_jobs == (), 6)
    assert results(redis_client) == []
    assert pending(redis_client) == 0
    assert not redis_client.exists(messages.held_key(CT_A, 2))


def test_a_held_job_cancelled_during_a_pause_is_dropped_at_once(
    redis_client, guarded, put_input, running
):
    put_input()
    redis_client.set("control:ai", GUARD)
    add_ct(redis_client, attempt="2")
    running()
    assert wait_for(lambda: held_ids(guarded) == [CT_A], 3)
    redis_client.set("control:ai", GUARD_PAUSED)
    time.sleep(0.3)

    redis_client.set(messages.cancelled_key(CT_A, 2), "1", ex=86400)

    assert wait_for(lambda: guarded.held_jobs == (), 3)
    assert results(redis_client) == []
    assert pending(redis_client) == 0
    assert started_ids(redis_client) == []


def test_pause_while_held_keeps_the_job_until_resume(
    redis_client, guarded, memory, put_input, running
):
    put_input()
    redis_client.set("control:ai", GUARD)
    add_ct(redis_client)
    running()
    assert wait_for(lambda: held_ids(guarded) == [CT_A], 3)

    redis_client.set("control:ai", GUARD_PAUSED)
    time.sleep(0.2)
    memory.available = 8 * GIB
    time.sleep(0.5)
    assert results(redis_client) == []

    redis_client.set("control:ai", GUARD_AGAIN)
    assert wait_for(lambda: done_ids(redis_client) == [CT_A], 6)


def test_stop_while_held_ends_the_thread_and_keeps_the_entry(
    redis_client, guarded, put_input, running
):
    put_input()
    redis_client.set("control:ai", GUARD)
    add_ct(redis_client)
    thread = running()
    assert wait_for(lambda: held_ids(guarded) == [CT_A], 3)

    started = time.monotonic()
    guarded.stop()
    thread.join(timeout=1)

    assert not thread.is_alive()
    assert time.monotonic() - started < 1
    assert pending(redis_client) == 1
    assert results(redis_client) == []


def test_a_restarted_worker_holds_the_pending_job_again(redis_client, storage, memory, put_input):
    put_input()
    redis_client.set("control:ai", GUARD)
    add_ct(redis_client)
    # delivered to the previous process, never acknowledged
    redis_client.xgroup_create(STREAM, CONSUMER_GROUP, id="0", mkstream=True)
    redis_client.xreadgroup(CONSUMER_GROUP, WORKER_ID, {STREAM: ">"}, count=1)
    fresh = JobConsumer(
        redis_client,
        storage,
        PipelineRegistry([FakePipeline(), FakeCt()]),
        "cpu",
        WORKER_ID,
        block_ms=50,
        control=ControlReader(redis_client, control_key("ai")),
        memory=memory,  # type: ignore[arg-type]
    )
    thread = threading.Thread(target=fresh.run, daemon=True)
    thread.start()
    try:
        assert wait_for(lambda: held_ids(fresh) == [CT_A], 3)
        assert results(redis_client) == []
        assert pending(redis_client) == 1
    finally:
        fresh.stop()
        thread.join(timeout=5)


def test_an_unreadable_memory_does_not_hold(redis_client, guarded, memory, put_input, running):
    put_input()
    memory.available = None
    redis_client.set("control:ai", GUARD)
    add_ct(redis_client)
    running()
    assert wait_for(lambda: done_ids(redis_client) == [CT_A], 3)


def test_with_the_guard_off_memory_is_never_read(redis_client, guarded, memory, put_input, running):
    put_input()
    redis_client.set("control:ai", OFF)
    add_ct(redis_client)
    add_xray(redis_client)
    running()

    assert wait_for(lambda: len(done_ids(redis_client)) == 2, 3)
    assert memory.reads == 0
    assert redis_client.keys("ai:job:*:held") == []


def test_turning_the_guard_off_releases_a_held_job(
    redis_client, guarded, memory, put_input, running
):
    put_input()
    redis_client.set("control:ai", GUARD)
    add_ct(redis_client)
    running()
    assert wait_for(lambda: held_ids(guarded) == [CT_A], 3)

    redis_client.set("control:ai", OFF)

    assert wait_for(lambda: done_ids(redis_client) == [CT_A], 6)


def test_a_held_entry_does_not_loop_the_drain(redis_client, guarded, put_input):
    put_input()
    redis_client.set("control:ai", GUARD)
    for n in range(12):
        add_ct(redis_client, f"cccccccc-0000-0000-0000-{n:012d}")
    redis_client.xreadgroup(CONSUMER_GROUP, WORKER_ID, {STREAM: ">"}, count=12)

    assert guarded.drain_pending() == 12  # terminates: the cursor moves past every entry
    guarded.check_paused()
    while guarded.handle_next_backlog():
        pass

    assert len(guarded.held_jobs) == 12
    assert guarded.drain_pending() == 12  # still in the PEL; the held list is rebuilt
    assert guarded.held_jobs == ()


# ------------------------------------------------------------------ with the deadline watchdog
def hold_one_ct(redis_client, guarded) -> str:
    """Read one CT job and hold it, without the run loop."""
    redis_client.set("control:ai", GUARD)
    entry_id = add_ct(redis_client)
    guarded.check_paused()
    guarded.poll_once()
    assert held_ids(guarded) == [CT_A]
    return entry_id


def test_a_held_job_counts_one_start_only_when_it_starts(redis_client, guarded, memory, put_input):
    put_input()
    entry_id = hold_one_ct(redis_client, guarded)
    for _ in range(3):  # restarts or Redis outages: re-read and held again, never started
        guarded.drain_pending()
        while guarded.handle_next_backlog():
            pass
    assert held_ids(guarded) == [CT_A]
    assert guarded.start_count(entry_id) == 0
    assert results(redis_client) == []  # not failed as a job that "started too many times"

    memory.available = 8 * GIB
    assert guarded._start_oldest_held() is True

    assert guarded.start_count(entry_id) == 1
    assert [m["type"] for m in results(redis_client) if m["type"] != "PROGRESS"] == [
        "STARTED",
        "DONE",
    ]
    assert pending(redis_client) == 0


def test_the_watchdog_ignores_a_held_job(redis_client, guarded, put_input, tmp_path):
    put_input()
    hold_one_ct(redis_client, guarded)
    exits: list[int] = []
    watchdog = JobWatchdog(
        guarded,
        lambda cur: JobLimits(running_long=1, deadline=1),
        temp_root=tmp_path,
        stack_wait=0,
        exit_fn=exits.append,
        kill=lambda pid, sig: None,
        list_pids=lambda: [],
        clock=lambda: 1e9,  # far past any deadline
        sleep=lambda _s: None,
        arm=lambda _s: None,
        disarm=lambda: None,
    )

    assert guarded.current is None
    assert watchdog.check() is False
    assert exits == []
    assert results(redis_client) == []
    assert pending(redis_client) == 1


def test_a_cancelled_held_job_is_acked_in_one_transaction_without_a_result(
    redis_client, guarded, put_input
):
    put_input()
    entry_id = hold_one_ct(redis_client, guarded)
    calls: list[tuple[str, Any]] = []
    real = guarded.emit_and_ack

    def spy(entry: str, result: dict[str, str] | None) -> None:
        calls.append((entry, result))
        real(entry, result)

    guarded.emit_and_ack = spy  # type: ignore[method-assign]
    redis_client.set(messages.cancelled_key(CT_A, 1), "1", ex=86400)

    guarded._drop_cancelled_held()

    assert calls == [(entry_id, None)]
    assert guarded.held_jobs == ()
    assert results(redis_client) == []
    assert pending(redis_client) == 0
    assert guarded.start_count(entry_id) == 0
