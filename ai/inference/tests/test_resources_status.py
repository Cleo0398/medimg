from __future__ import annotations

import json
from pathlib import Path

import pytest

from tests.helpers import WORKER_ID, job_fields
from tests.test_memory_guard import FakeCt
from worker.consumer import JobConsumer
from worker.control import ControlReader
from worker.heartbeat import Heartbeat
from worker.memory import MemorySample
from worker.pipelines.registry import PipelineRegistry
from worker.resources import ResourceMeter
from worker.status import WorkerStatus, ai_threads_reporter
from worker.threads import ThreadPolicy

GIB = 1024**3


def write_cgroup(root: Path, **files: str) -> Path:
    for name, text in files.items():
        (root / name.replace("_", ".")).write_text(text)
    return root


class Clock:
    def __init__(self) -> None:
        self.now = 100.0

    def __call__(self) -> float:
        return self.now


def test_meter_reads_the_container_limits_and_averages_cpu_between_samples(tmp_path):
    clock = Clock()
    root = write_cgroup(
        tmp_path,
        cpu_max="300000 100000",
        cpu_stat="usage_usec 5000000\nuser_usec 4000000\n",
        memory_current=str(2 * GIB),
        memory_max=str(6 * GIB),
        memory_peak=str(5 * GIB),
    )
    meter = ResourceMeter(root, clock)

    first = meter.sample()
    assert first.cpu_used_cores is None  # no earlier sample to compare with
    assert first.cpu_limit_cores == 3.0
    assert (first.memory_used_bytes, first.memory_limit_bytes, first.memory_peak_bytes) == (
        2 * GIB,
        6 * GIB,
        5 * GIB,
    )

    clock.now += 2.0
    write_cgroup(tmp_path, cpu_stat="usage_usec 8000000\n")
    assert meter.sample().cpu_used_cores == 1.5  # 3 s of CPU time in 2 s


def test_meter_reports_no_limit_as_none(tmp_path):
    root = write_cgroup(tmp_path, cpu_max="max 100000", memory_max="max", memory_current="10")
    usage = ResourceMeter(root).sample()
    assert usage.cpu_limit_cores is None
    assert usage.memory_limit_bytes is None
    assert usage.memory_used_bytes == 10


def test_meter_outside_a_container_reports_nothing(tmp_path):
    usage = ResourceMeter(tmp_path / "missing").sample()
    assert usage.to_json() == {
        "cpu": {"usedCores": None, "limitCores": None},
        "memory": {"usedBytes": None, "limitBytes": None, "peakBytes": None},
    }


@pytest.fixture
def meter(tmp_path) -> ResourceMeter:
    return ResourceMeter(write_cgroup(tmp_path, cpu_max="300000 100000", memory_max=str(6 * GIB)))


def test_status_of_an_idle_worker(consumer, meter, monkeypatch):
    monkeypatch.setenv("OMP_NUM_THREADS", "3")
    status = WorkerStatus(consumer, WORKER_ID, "ai", "cpu", meter)()
    assert status["workerId"] == WORKER_ID
    assert (status["role"], status["kind"], status["stream"]) == ("ai", "cpu", "ai.jobs.cpu")
    assert status["state"] == "idle"
    assert status["job"] is None
    assert status["cpu"]["limitCores"] == 3.0
    assert status["memory"]["limitBytes"] == 6 * GIB
    assert status["threads"] == 3
    assert status["startedAt"] <= status["reportedAt"]


def test_status_shows_the_running_job_and_its_progress(
    redis_client, consumer, pipeline, put_input, meter
):
    status = WorkerStatus(consumer, WORKER_ID, "ai", "cpu", meter)
    seen: list[dict] = []
    pipeline.before_run = lambda: seen.append(status())
    put_input()
    redis_client.xadd("ai.jobs.cpu", job_fields(jobId="job-42"))

    assert consumer.poll_once() is True

    during = seen[0]
    assert during["state"] == "busy"
    assert during["job"]["id"] == "job-42"
    assert during["job"]["modelCode"] == "cxr-multilabel"
    assert 0 <= during["job"]["progress"] < 100
    assert set(during["job"]) == {"id", "startedAt", "progress", "modelCode"}  # no patient data
    after = status()
    assert (after["state"], after["job"]) == ("idle", None)


def test_the_job_is_cleared_when_it_fails(redis_client, consumer, pipeline, put_input, meter):
    pipeline.error = RuntimeError("boom")
    put_input()
    redis_client.xadd("ai.jobs.cpu", job_fields())
    consumer.poll_once()
    assert consumer.current is None


def test_status_of_a_stopping_worker(consumer, meter):
    consumer.stop()
    assert WorkerStatus(consumer, WORKER_ID, "ai", "cpu", meter)()["state"] == "stopping"


def test_heartbeat_value_is_the_json_status(redis_client):
    beat = Heartbeat(redis_client, "ai:worker:cpu:w1", status=lambda: {"state": "idle"})
    beat.beat()
    assert json.loads(redis_client.get("ai:worker:cpu:w1")) == {"state": "idle"}
    assert 0 < redis_client.ttl("ai:worker:cpu:w1") <= 30


def test_a_broken_status_still_beats(redis_client):
    def broken() -> dict:
        raise RuntimeError("cannot read cgroup")

    Heartbeat(redis_client, "ai:worker:cpu:w1", status=broken).beat()
    assert redis_client.get("ai:worker:cpu:w1") == "1"


@pytest.fixture
def controlled(redis_client, storage, pipeline) -> JobConsumer:
    c = JobConsumer(
        redis_client,
        storage,
        PipelineRegistry([pipeline]),
        "cpu",
        WORKER_ID,
        block_ms=50,
        control=ControlReader(redis_client, "control:ai"),
    )
    c.ensure_group()
    return c


def test_status_of_a_paused_idle_worker_and_its_control_version(redis_client, controlled, meter):
    status = WorkerStatus(controlled, WORKER_ID, "ai", "cpu", meter)
    assert status()["control"] is None  # never read yet

    redis_client.set("control:ai", '{"paused":true,"version":3}')
    controlled.check_paused()
    reported = status()
    assert reported["state"] == "paused"
    assert reported["control"] == {"version": 3, "minFreeMemoryBytes": None}


def test_a_paused_worker_with_a_running_job_is_busy(
    redis_client, controlled, pipeline, put_input, meter
):
    status = WorkerStatus(controlled, WORKER_ID, "ai", "cpu", meter)
    seen: list[str] = []
    pipeline.before_run = lambda: seen.append(status()["state"])
    put_input()
    redis_client.xadd("ai.jobs.cpu", job_fields())
    redis_client.set("control:ai", '{"paused":true,"version":3}')
    controlled.check_paused()
    controlled.poll_once()
    assert seen == ["busy"]
    assert status()["state"] == "paused"


def test_stopping_wins_over_paused(redis_client, controlled, meter):
    redis_client.set("control:ai", '{"paused":true,"version":3}')
    controlled.check_paused()
    controlled.stop()
    assert WorkerStatus(controlled, WORKER_ID, "ai", "cpu", meter)()["state"] == "stopping"


def test_a_resumed_worker_is_idle(redis_client, controlled, meter):
    redis_client.set("control:ai", '{"paused":true,"version":3}')
    controlled.check_paused()
    redis_client.set("control:ai", '{"paused":false,"version":4}')
    controlled.check_paused()
    reported = WorkerStatus(controlled, WORKER_ID, "ai", "cpu", meter)()
    assert (reported["state"], reported["control"]) == (
        "idle",
        {"version": 4, "minFreeMemoryBytes": None},
    )


GUARD = '{"paused":false,"minFreeMemoryBytes":6442450944,"version":5}'
GUARD_PAUSED = '{"paused":true,"minFreeMemoryBytes":6442450944,"version":6}'
CT_ID = "cccccccc-0000-0000-0000-00000000000a"


class FakeMemory:
    def __init__(self, sample: MemorySample | None) -> None:
        self.sample = sample

    def read(self) -> MemorySample | None:
        return self.sample


@pytest.fixture
def holding(redis_client, storage, pipeline, put_input):
    """A consumer with the guard on, a machine short of memory and one CT job held."""
    memory = FakeMemory(MemorySample(2 * GIB, 16 * GIB))
    ct = FakeCt()
    c = JobConsumer(
        redis_client,
        storage,
        PipelineRegistry([pipeline, ct]),
        "cpu",
        WORKER_ID,
        block_ms=50,
        control=ControlReader(redis_client, "control:ai"),
        memory=memory,  # type: ignore[arg-type]
    )
    c.ensure_group()
    put_input()
    redis_client.set("control:ai", GUARD)
    redis_client.xadd("ai.jobs.cpu", job_fields(CT_ID, modelCode="ct-fake", task="SEGMENTATION_3D"))
    c.check_paused()
    c.poll_once()
    assert len(c.held_jobs) == 1
    return c, memory


def test_a_held_job_makes_an_idle_worker_wait_for_memory(holding, meter):
    consumer, memory = holding
    reported = WorkerStatus(consumer, WORKER_ID, "ai", "cpu", meter, memory)()  # type: ignore[arg-type]
    assert reported["state"] == "waitingForMemory"
    assert reported["control"] == {"version": 5, "minFreeMemoryBytes": 6 * GIB}
    assert [(h["id"], h["modelCode"]) for h in reported["heldJobs"]] == [(CT_ID, "ct-fake")]
    assert reported["heldJobs"][0]["heldSince"] <= reported["reportedAt"]
    assert set(reported["heldJobs"][0]) == {"id", "modelCode", "heldSince"}
    assert reported["machineMemory"] == {"availableBytes": 2 * GIB, "totalBytes": 16 * GIB}


def test_pause_wins_over_waiting_for_memory(redis_client, holding, meter):
    consumer, _ = holding
    redis_client.set("control:ai", GUARD_PAUSED)
    consumer.check_paused()
    reported = WorkerStatus(consumer, WORKER_ID, "ai", "cpu", meter)()
    assert reported["state"] == "paused"
    assert len(reported["heldJobs"]) == 1


def test_a_running_xray_job_is_busy_while_a_ct_job_is_held(redis_client, holding, pipeline, meter):
    consumer, _ = holding
    status = WorkerStatus(consumer, WORKER_ID, "ai", "cpu", meter)
    seen: list[dict] = []
    pipeline.before_run = lambda: seen.append(status())
    redis_client.xadd("ai.jobs.cpu", job_fields("dddddddd-0000-0000-0000-000000000001"))
    consumer.poll_once()
    assert seen[0]["state"] == "busy"
    assert len(seen[0]["heldJobs"]) == 1


def test_stopping_wins_over_waiting_for_memory(holding, meter):
    consumer, _ = holding
    consumer.stop()
    assert WorkerStatus(consumer, WORKER_ID, "ai", "cpu", meter)()["state"] == "stopping"


def test_unreadable_or_missing_machine_memory_is_null(consumer, meter):
    unreadable = WorkerStatus(consumer, WORKER_ID, "ai", "cpu", meter, FakeMemory(None))  # type: ignore[arg-type]
    assert unreadable()["machineMemory"] is None
    assert WorkerStatus(consumer, WORKER_ID, "ai", "cpu", meter)()["machineMemory"] is None


def test_an_idle_worker_has_no_held_jobs(consumer, meter):
    assert WorkerStatus(consumer, WORKER_ID, "ai", "cpu", meter)()["heldJobs"] == []


def test_status_reports_the_threads_callable_and_defaults_to_omp(
    redis_client, controlled, meter, monkeypatch
):
    monkeypatch.setenv("OMP_NUM_THREADS", "3")
    assert WorkerStatus(controlled, WORKER_ID, "ingest", None, meter)()["threads"] == 3
    status = WorkerStatus(controlled, WORKER_ID, "ai", "cpu", meter, threads=lambda: 7)
    assert status()["threads"] == 7


def ai_threads(consumer: JobConsumer, cores: int = 3, seg: int | None = None):
    return ai_threads_reporter(consumer, ThreadPolicy(seg, cores=lambda: cores, torch_default=2))


def test_ai_threads_follow_the_running_job_then_the_next_one(
    redis_client, controlled, pipeline, put_input, meter
):
    report = ai_threads(controlled)
    status = WorkerStatus(controlled, WORKER_ID, "ai", "cpu", meter, threads=report)
    redis_client.set("control:ai", '{"paused":false,"threads":2,"version":1}')
    controlled.check_paused()
    seen: list[int | None] = []
    pipeline.before_run = lambda: seen.append(status()["threads"])
    put_input()
    redis_client.xadd("ai.jobs.cpu", job_fields())
    controlled.poll_once()
    assert seen == [2]

    redis_client.set("control:ai", '{"paused":false,"threads":1,"version":2}')
    controlled.check_paused()
    assert status()["threads"] == 1  # idle: what the next job gets


def test_idle_ai_threads_without_an_admin_value_are_the_cores(redis_client, controlled):
    assert ai_threads(controlled)() == 3  # control never read
    redis_client.set("control:ai", '{"paused":false,"threads":null,"version":1}')
    controlled.check_paused()
    assert ai_threads(controlled)() == 3
    assert ai_threads(controlled, seg=2)() == 2


def test_idle_ai_threads_are_capped_to_the_cores(redis_client, controlled):
    redis_client.set("control:ai", '{"paused":false,"threads":64,"version":1}')
    controlled.check_paused()
    assert ai_threads(controlled, cores=3)() == 3
