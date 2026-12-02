from __future__ import annotations

import re
import subprocess
import sys
import textwrap
import threading
import time
from datetime import UTC, datetime
from pathlib import Path

import pytest

from tests.helpers import WORKER_ID, FakePipeline, job_fields, results
from worker.consumer import JobConsumer
from worker.diagnostics import JobLimits
from worker.heartbeat import Heartbeat
from worker.messages import CONSUMER_GROUP
from worker.pipelines.registry import PipelineRegistry
from worker.stream_consumer import STARTS_TTL_SECONDS, CurrentJob
from worker.watchdog import EXIT_CODE, JobWatchdog, deadline_message, sweep_job_dirs

STREAM = "ai.jobs.cpu"
SIGUSR1 = 10  # any number: the kill function is a recorder


def pending_count(redis_client) -> int:
    return redis_client.xpending(STREAM, CONSUMER_GROUP)["pending"]


def kinds(redis_client) -> list[str]:
    return [m["type"] for m in results(redis_client) if m["type"] != "PROGRESS"]


class Env:
    """A consumer whose pipeline blocks until released, plus a watchdog around it."""

    def __init__(self, redis_client, storage, put_input, tmp_path, model_code="ct-totalseg"):
        put_input()
        self.release = threading.Event()
        self.started = threading.Event()

        def hang() -> None:
            self.started.set()
            self.release.wait(10)

        self.pipeline = FakePipeline(model_code=model_code, before_run=hang)
        self.consumer = JobConsumer(
            redis_client,
            storage,
            PipelineRegistry([self.pipeline]),
            "cpu",
            WORKER_ID,
            block_ms=50,
        )
        self.consumer.ensure_group()
        self.redis = redis_client
        self.tmp = tmp_path
        self.exits: list[int] = []
        self.kills: list[tuple[int, int]] = []
        self.now = 0.0
        self.heartbeat_key = "ai:worker:cpu:test"
        redis_client.set(self.heartbeat_key, "1")
        self.heartbeat = Heartbeat(redis_client, self.heartbeat_key)
        self.watchdog = JobWatchdog(
            self.consumer,
            lambda cur: JobLimits(running_long=50, deadline=100),
            heartbeat=self.heartbeat,
            temp_root=tmp_path,
            stack_wait=0,
            exit_fn=self.exits.append,
            kill=lambda pid, sig: self.kills.append((pid, sig)),
            list_pids=lambda: [1, 7],
            sigusr1=SIGUSR1,
            clock=lambda: self.now,
            sleep=lambda _s: None,
            arm=lambda _s: None,
            disarm=lambda: None,
        )

    def start_job(self, **overrides) -> threading.Thread:
        self.redis.xadd(STREAM, job_fields(modelCode=self.pipeline.model_code, **overrides))
        thread = threading.Thread(target=self.consumer.poll_once, daemon=True)
        thread.start()
        assert self.started.wait(5)
        assert self.consumer.current is not None
        self.now = self.consumer.current.started_mono
        return thread


@pytest.fixture
def env(redis_client, storage, put_input, tmp_path) -> Env:
    return Env(redis_client, storage, put_input, tmp_path)


def test_nothing_happens_before_the_deadline(env):
    thread = env.start_job()
    env.now += 99
    assert env.watchdog.check() is False
    assert env.exits == []
    env.release.set()
    thread.join(5)
    assert kinds(env.redis) == ["STARTED", "DONE"]


def test_idle_worker_is_left_alone(env):
    assert env.watchdog.check() is False
    assert env.exits == []


def test_hung_job_fails_once_with_the_contract_message_and_the_worker_exits(env):
    stale = env.tmp / "job-abc"
    stale.mkdir()
    (stale / "input.nii").write_bytes(b"x")
    other = env.tmp / "keep-me"
    other.mkdir()
    thread = env.start_job()
    env.now += 101

    assert env.watchdog.check() is True

    assert kinds(env.redis) == ["STARTED", "FAILED"]
    failed = results(env.redis)[-1]
    assert failed["error"] == "CT segmentation did not finish within 2 min"
    assert failed["retryable"] == "true"
    assert failed["attempt"] == "1"
    assert pending_count(env.redis) == 0
    assert not stale.exists()
    assert other.exists()
    assert env.redis.exists(env.heartbeat_key) == 0
    assert env.exits == [EXIT_CODE]
    assert env.kills == [(1, SIGUSR1), (7, SIGUSR1)]

    # The hung thread wakes up later (in production the process is gone by now): it writes nothing.
    env.release.set()
    thread.join(5)
    assert kinds(env.redis) == ["STARTED", "FAILED"]
    assert pending_count(env.redis) == 0


def test_lock_timeout_writes_no_result_and_still_restarts(env):
    env.watchdog._lock_timeout = 0.05
    thread = env.start_job()
    env.now += 101
    holder_ready, holder_go = threading.Event(), threading.Event()

    def hold() -> None:
        with env.consumer.result_lock:  # the main thread, busy writing its own result
            holder_ready.set()
            holder_go.wait(5)

    holder = threading.Thread(target=hold, daemon=True)
    holder.start()
    assert holder_ready.wait(5)

    assert env.watchdog.check() is True

    holder_go.set()
    holder.join(5)
    assert kinds(env.redis) == ["STARTED"]  # no second result without the lock
    assert env.consumer.abandoned is False
    assert pending_count(env.redis) == 1  # replayed after the restart
    assert env.exits == [EXIT_CODE]
    env.release.set()
    thread.join(5)


def test_xray_deadline_uses_the_generic_message(redis_client, storage, put_input, tmp_path):
    env = Env(redis_client, storage, put_input, tmp_path, model_code="cxr-multilabel")
    thread = env.start_job()
    env.now += 101
    assert env.watchdog.check() is True
    failed = results(redis_client)[-1]
    assert failed["error"] == "The job did not finish within 2 min and was stopped"
    assert failed["retryable"] == "true"
    env.release.set()
    thread.join(5)


def test_job_finishing_during_the_deadline_gives_exactly_one_result(env):
    emitting = threading.Event()
    proceed = threading.Event()
    real = env.consumer.emit_and_ack

    def slow_emit_and_ack(entry_id, result):
        if result is not None and result["type"] == "DONE":
            emitting.set()
            proceed.wait(5)
        real(entry_id, result)

    env.consumer.emit_and_ack = slow_emit_and_ack  # type: ignore[method-assign]
    env.release.set()  # the pipeline returns at once
    thread = env.start_job()
    assert emitting.wait(5)  # the main thread holds result_lock and is writing DONE
    env.now += 101

    outcome: list[bool] = []
    watcher = threading.Thread(target=lambda: outcome.append(env.watchdog.check()), daemon=True)
    watcher.start()
    time.sleep(0.2)
    assert outcome == []  # blocked on the lock

    proceed.set()
    thread.join(5)
    watcher.join(5)

    assert outcome == [False]
    assert env.exits == []
    assert kinds(env.redis) == ["STARTED", "DONE"]
    assert pending_count(env.redis) == 0


def test_redis_failure_while_failing_the_job_still_exits(env):
    import redis

    def boom(_entry_id, _result):
        raise redis.ConnectionError("down")

    thread = env.start_job()
    env.consumer.emit_and_ack = boom  # type: ignore[method-assign]
    env.now += 101
    assert env.watchdog.check() is True
    assert env.exits == [EXIT_CODE]
    assert pending_count(env.redis) == 1  # not acked: replayed after the restart
    env.release.set()
    thread.join(5)


def test_backstop_is_armed_per_job_and_disarmed_when_idle(env):
    armed: list[float] = []
    disarmed: list[int] = []
    env.watchdog._arm = armed.append
    env.watchdog._disarm = lambda: disarmed.append(1)

    env.watchdog.check()
    assert armed == []
    thread = env.start_job()
    env.watchdog.check()
    env.watchdog.check()
    assert armed == [160]  # deadline 100 + 60
    env.release.set()
    thread.join(5)
    env.watchdog.check()
    assert len(disarmed) == 2  # when the job began, and when it ended


def test_deadline_message_contract():
    assert deadline_message("ct-totalseg", 600) == "CT segmentation did not finish within 10 min"
    assert deadline_message("ct-totalseg", 601) == "CT segmentation did not finish within 11 min"
    assert deadline_message("cxr-multilabel", 300).endswith("within 5 min and was stopped")


def test_sweep_removes_only_job_dirs(tmp_path):
    for name in ("job-1", "job-2"):
        (tmp_path / name).mkdir()
        (tmp_path / name / "scan.nii").write_bytes(b"x")
    (tmp_path / "ingest-1").mkdir()
    (tmp_path / "job-file").write_text("not a dir")

    assert sweep_job_dirs(tmp_path) == 2
    assert sorted(p.name for p in tmp_path.iterdir()) == ["ingest-1", "job-file"]
    assert sweep_job_dirs(tmp_path / "missing") == 0


# ------------------------------------------------------------------ poison entries
def read_again(redis_client, count: int) -> None:
    """Deliver the pending entry `count` more times, as restarts, drains and holds do."""
    for _ in range(count):
        redis_client.xreadgroup(CONSUMER_GROUP, WORKER_ID, {STREAM: "0"}, count=10)


def run_pending(consumer) -> None:
    """What `run` does after a restart: load the pending entries, then handle them in order."""
    consumer.drain_pending()
    while consumer.handle_next_backlog():
        pass


def test_job_started_twice_is_failed_not_run_a_third_time(redis_client, consumer, pipeline):
    redis_client.xadd(STREAM, job_fields())
    redis_client.xreadgroup(CONSUMER_GROUP, WORKER_ID, {STREAM: ">"}, count=1)
    entry_id = redis_client.xrange(STREAM)[0][0]
    consumer.record_start(entry_id)
    consumer.record_start(entry_id)  # two earlier runs that never finished

    run_pending(consumer)

    out = results(redis_client)
    assert [m["type"] for m in out] == ["FAILED"]
    assert out[0]["retryable"] == "true"
    assert out[0]["attempt"] == "1"
    assert "started 2 times" in out[0]["error"]
    assert pipeline.calls == []
    assert pending_count(redis_client) == 0


def test_entry_read_many_times_but_never_started_still_runs(
    redis_client, consumer, pipeline, put_input
):
    put_input()
    redis_client.xadd(STREAM, job_fields())
    redis_client.xreadgroup(CONSUMER_GROUP, WORKER_ID, {STREAM: ">"}, count=1)
    read_again(redis_client, 5)  # held, paused or drained: read, never started
    entry_id = redis_client.xrange(STREAM)[0][0]
    assert consumer.start_count(entry_id) == 0

    run_pending(consumer)

    assert kinds(redis_client) == ["STARTED", "DONE"]
    assert len(pipeline.calls) == 1


def test_a_start_is_counted_before_started_and_expires(redis_client, consumer, put_input):
    put_input()
    redis_client.xadd(STREAM, job_fields())
    consumer.poll_once()
    entry_id = redis_client.xrange(STREAM)[0][0]
    assert consumer.start_count(entry_id) == 1
    assert 0 < redis_client.ttl(consumer.starts_key(entry_id)) <= STARTS_TTL_SECONDS


def test_result_and_ack_are_written_in_one_transaction(redis_client, consumer, monkeypatch):
    redis_client.xadd(STREAM, job_fields())
    redis_client.xreadgroup(CONSUMER_GROUP, WORKER_ID, {STREAM: ">"}, count=1)
    entry_id = redis_client.xrange(STREAM)[0][0]
    seen = {}
    real = redis_client.pipeline

    def spy(transaction=True, **kw):
        pipe = real(transaction=transaction, **kw)
        seen["transaction"] = transaction
        return pipe

    monkeypatch.setattr(redis_client, "pipeline", spy)
    consumer.emit_and_ack(entry_id, consumer.results.failed("j1", 1, WORKER_ID, "x", True))

    assert seen == {"transaction": True}
    assert kinds(redis_client) == ["FAILED"]
    assert pending_count(redis_client) == 0


def test_current_job_requires_entry_attempt_and_start_time():
    with pytest.raises(TypeError):
        CurrentJob("j1", datetime.now(UTC), {}, None)  # type: ignore[call-arg]


def test_entry_delivered_twice_still_runs(redis_client, consumer, pipeline, put_input):
    put_input()
    redis_client.xadd(STREAM, job_fields())
    redis_client.xreadgroup(CONSUMER_GROUP, WORKER_ID, {STREAM: ">"}, count=1)

    run_pending(consumer)  # second delivery

    assert kinds(redis_client) == ["STARTED", "DONE"]
    assert len(pipeline.calls) == 1


# ------------------------------------------------------------------ Linux process test
HANGING_WORKER = textwrap.dedent(
    """
    import os, sys, threading
    import fakeredis
    from worker import diagnostics, messages
    from worker.logging_setup import configure_logging
    from worker.stream_consumer import StreamConsumer
    from worker.watchdog import JobWatchdog

    configure_logging("INFO")
    diagnostics.install()

    class Job:
        id = "j1"
        attempt = 1

    class Hang:
        jobs_stream = "ai.jobs.cpu"
        group = "ai-workers"
        results = messages.AI_RESULTS

        def parse(self, fields): return Job()
        def is_cancelled(self, job): return False
        def describe(self, job): return {"modelCode": "ct-totalseg"}
        def summarize(self, payload): return {}
        def execute(self, job, progress, control):
            print("running", flush=True)
            threading.Event().wait()

    client = fakeredis.FakeRedis(decode_responses=True)
    consumer = StreamConsumer(client, Hang(), "w1", block_ms=50)
    consumer.ensure_group()
    client.xadd("ai.jobs.cpu", {"jobId": "j1", "attempt": "1"})
    JobWatchdog(
        consumer,
        lambda cur: diagnostics.JobLimits(1, 1),
        tick=0.2,
        stack_wait=0.3,
        list_pids=lambda: [os.getpid()],  # never signal the test runner's processes
    ).start()
    consumer.poll_once()
    print("unreachable", flush=True)
    """
)


@pytest.mark.skipif(sys.platform != "linux", reason="POSIX signals and os._exit")
def test_hanging_workload_exits_75_within_5_seconds():
    root = Path(__file__).resolve().parent.parent
    proc = subprocess.Popen(
        [sys.executable, "-c", HANGING_WORKER],
        cwd=root,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
    )
    try:
        assert proc.stdout is not None
        # The worker's JSON log lines also go to stdout; wait for the script's own marker.
        before = []
        while (line := proc.stdout.readline()) and line.strip() != "running":
            before.append(line)
            assert len(before) < 50, "".join(before)
        assert line.strip() == "running", "".join(before)
        t0 = time.monotonic()
        code = proc.wait(timeout=5)
        elapsed = time.monotonic() - t0
        stdout, stderr = proc.stdout.read(), proc.stderr.read() if proc.stderr else ""
    finally:
        if proc.poll() is None:
            proc.kill()
    assert code == EXIT_CODE
    assert elapsed < 5
    assert "unreachable" not in stdout
    assert "worker restarting" in stdout
    assert re.search(r"(Current thread|Thread) 0x", stderr)  # the SIGUSR1 stack dump
