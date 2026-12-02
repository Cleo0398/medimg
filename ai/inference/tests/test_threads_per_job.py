from __future__ import annotations

import logging
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

import pytest
import redis

from tests.helpers import WORKER_ID, FakePipeline, job_fields, results
from worker.consumer import JobConsumer
from worker.control import ControlReader
from worker.memory import MemorySample
from worker.messages import control_key
from worker.pipelines.base import PipelineOutput, ProgressCallback
from worker.pipelines.registry import PipelineRegistry
from worker.threads import ThreadPolicy

STREAM = "ai.jobs.cpu"


def control(threads: int | None, version: int = 1) -> str:
    value = "null" if threads is None else str(threads)
    return f'{{"paused":false,"threads":{value},"minFreeMemoryBytes":null,"version":{version}}}'


@dataclass
class RecordingCt:
    model_code: str = "ct-fake"
    model_version: str = "0.0.1"
    _loaded: bool = False
    seen: list[int | None] = field(default_factory=list)
    during_run: Any = None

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
        self.seen.append(threads)
        if self.during_run:
            self.during_run()
        return PipelineOutput(model_version=self.model_version, findings=[])


class Env:
    def __init__(self, redis_client, storage, seg: int | None = None) -> None:
        self.redis = redis_client
        self.set_calls: list[int] = []
        self.ct = RecordingCt()
        self.reader = ControlReader(redis_client, control_key("ai"))
        self.consumer = JobConsumer(
            redis_client,
            storage,
            PipelineRegistry([FakePipeline(), self.ct]),
            "cpu",
            WORKER_ID,
            block_ms=50,
            control=self.reader,
            threads=ThreadPolicy(seg, cores=lambda: 4, torch_default=3),
            set_threads=self.set_calls.append,
        )
        self.consumer.ensure_group()
        self.n = 0

    def run(self, ct: bool = False) -> None:
        self.n += 1
        job_id = f"aaaaaaaa-0000-0000-0000-{self.n:012d}"
        fields = (
            job_fields(job_id, modelCode="ct-fake", task="SEGMENTATION_3D")
            if ct
            else job_fields(job_id)
        )
        self.redis.xadd(STREAM, fields)
        assert self.consumer.poll_once()


@pytest.fixture
def env(redis_client, storage, put_input) -> Env:
    put_input()
    return Env(redis_client, storage)


def thread_lines(caplog) -> list[logging.LogRecord]:
    return [r for r in caplog.records if r.getMessage().startswith("job threads")]


def test_admin_threads_apply_to_xray_and_ct_jobs(env, caplog):
    env.redis.set("control:ai", control(2))
    with caplog.at_level(logging.INFO):
        env.run()
        env.run(ct=True)

    assert env.set_calls == [2, 2]
    assert env.ct.seen == [2]
    lines = thread_lines(caplog)
    assert [r.getMessage() for r in lines] == ["job threads", "job threads"]
    assert all(r.source == "admin" and r.threads == 2 for r in lines)  # type: ignore[attr-defined]
    assert [m["type"] for m in results(env.redis)].count("DONE") == 2


def test_clearing_threads_restores_the_defaults_from_the_next_job(env):
    env.redis.set("control:ai", control(2, 1))
    env.run()
    env.redis.set("control:ai", control(None, 2))
    env.run()
    env.run(ct=True)
    assert env.set_calls == [2, 3, 4]  # torch default, then the CT job's cores
    assert env.ct.seen == [4]


def test_seg_threads_is_used_when_the_admin_value_is_empty(redis_client, storage, put_input):
    put_input()
    e = Env(redis_client, storage, seg=3)
    redis_client.set("control:ai", control(None))
    e.run(ct=True)
    redis_client.set("control:ai", control(2, 2))
    e.run(ct=True)
    assert e.ct.seen == [3, 2]  # the admin value wins


def test_a_value_above_the_cores_is_capped_once_and_not_stored(env, caplog):
    env.redis.set("control:ai", control(64))
    with caplog.at_level(logging.INFO):
        env.run(ct=True)

    assert env.ct.seen == [4]
    lines = thread_lines(caplog)
    assert [r.getMessage() for r in lines] == ["job threads capped to the container's cores"]
    assert (lines[0].requested, lines[0].threads, lines[0].cores) == (64, 4, 4)  # type: ignore[attr-defined]
    assert env.redis.get("control:ai") == control(64)


def test_a_running_job_keeps_its_threads(env):
    env.redis.set("control:ai", control(2, 1))
    env.ct.during_run = lambda: env.redis.set("control:ai", control(1, 2))
    env.run(ct=True)
    env.ct.during_run = None
    env.run(ct=True)
    assert env.ct.seen == [2, 1]


def test_a_control_written_just_before_the_job_is_used(env):
    env.reader.read()  # the loop already saw the old value
    env.redis.set("control:ai", control(1))
    env.run()
    assert env.set_calls == [1]


def test_a_failing_control_read_keeps_the_last_value(env, caplog):
    env.redis.set("control:ai", control(2))
    env.run()
    original = env.reader.read

    def broken() -> Any:
        raise redis.ConnectionError("down")

    env.reader.read = broken  # type: ignore[method-assign]
    with caplog.at_level(logging.WARNING):
        env.run(ct=True)
    env.reader.read = original  # type: ignore[method-assign]

    assert env.ct.seen == [2]
    assert [m["type"] for m in results(env.redis)][-1] == "DONE"
    warnings = [r for r in caplog.records if r.levelno == logging.WARNING]
    assert len(warnings) == 1


def test_running_threads_is_set_while_the_job_runs_and_cleared_after(env):
    env.redis.set("control:ai", control(2))
    during: list[int | None] = []
    env.ct.during_run = lambda: during.append(env.consumer.ai_workload.running_threads)
    env.run(ct=True)
    assert during == [2]
    assert env.consumer.ai_workload.running_threads is None


def test_a_held_ct_job_gets_its_threads_when_it_starts_not_when_held(
    redis_client, storage, put_input
):
    put_input()
    GIB = 1024**3

    class FakeMemory:
        available = 2 * GIB

        def read(self) -> MemorySample:
            return MemorySample(self.available, 16 * GIB)

    memory = FakeMemory()
    guard = '{"paused":false,"threads":%s,"minFreeMemoryBytes":6442450944,"version":%d}'
    ct = RecordingCt()
    consumer = JobConsumer(
        redis_client,
        storage,
        PipelineRegistry([FakePipeline(), ct]),
        "cpu",
        WORKER_ID,
        block_ms=50,
        control=ControlReader(redis_client, control_key("ai")),
        memory=memory,  # type: ignore[arg-type]
        threads=ThreadPolicy(None, cores=lambda: 4, torch_default=3),
        set_threads=lambda _: None,
    )
    consumer.ensure_group()
    redis_client.set("control:ai", guard % (2, 1))
    redis_client.xadd(
        STREAM,
        job_fields(
            "aaaaaaaa-0000-0000-0000-000000000001",
            modelCode="ct-fake",
            task="SEGMENTATION_3D",
        ),
    )
    consumer.check_paused()
    consumer.poll_once()
    assert len(consumer.held_jobs) == 1
    assert ct.seen == []

    redis_client.set("control:ai", guard % (1, 2))
    memory.available = 8 * GIB
    assert consumer._start_oldest_held() is True
    assert ct.seen == [1]
