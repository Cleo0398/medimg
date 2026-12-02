from __future__ import annotations

import threading
import time
from collections.abc import Callable, Iterator

import pytest

from tests.helpers import WORKER_ID, job_fields, results
from worker.consumer import JobConsumer
from worker.control import ControlReader
from worker.messages import CONSUMER_GROUP, control_key
from worker.pipelines.registry import PipelineRegistry

STREAM = "ai.jobs.cpu"
PAUSED = '{"paused":true,"threads":null,"minFreeMemoryBytes":null,"version":1}'
RUNNING = '{"paused":false,"threads":null,"minFreeMemoryBytes":null,"version":2}'


@pytest.fixture
def paused_consumer(redis_client, storage, pipeline) -> JobConsumer:
    c = JobConsumer(
        redis_client,
        storage,
        PipelineRegistry([pipeline]),
        "cpu",
        WORKER_ID,
        block_ms=50,
        control=ControlReader(redis_client, control_key("ai")),
        pause_recheck=0.05,
    )
    c.ensure_group()
    return c


@pytest.fixture
def running(paused_consumer) -> Iterator[Callable[[], threading.Thread]]:
    threads: list[threading.Thread] = []

    def start() -> threading.Thread:
        t = threading.Thread(target=paused_consumer.run, daemon=True)
        t.start()
        threads.append(t)
        return t

    yield start
    paused_consumer.stop()
    for t in threads:
        t.join(timeout=5)


def types(redis_client) -> list[str]:
    return [m["type"] for m in results(redis_client)]


def wait_for(condition: Callable[[], bool], seconds: float) -> bool:
    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline:
        if condition():
            return True
        time.sleep(0.02)
    return condition()


def test_a_paused_queue_takes_no_new_job_and_resumes(
    redis_client, paused_consumer, put_input, running
):
    put_input()
    redis_client.set("control:ai", PAUSED)
    redis_client.xadd(STREAM, job_fields())
    running()

    time.sleep(0.5)
    assert types(redis_client) == []
    assert redis_client.xpending(STREAM, CONSUMER_GROUP)["pending"] == 0  # never delivered
    assert paused_consumer.paused is True
    assert paused_consumer.control_state is not None
    assert paused_consumer.control_state.version == 1

    redis_client.set("control:ai", RUNNING)
    assert wait_for(lambda: "DONE" in types(redis_client), 3)
    assert paused_consumer.paused is False


def test_a_paused_queue_does_not_start_its_own_pending_entries(
    redis_client, paused_consumer, put_input, running
):
    put_input()
    redis_client.xadd(STREAM, job_fields())
    # delivered to this consumer before the pause, never acknowledged
    redis_client.xreadgroup(CONSUMER_GROUP, WORKER_ID, {STREAM: ">"}, count=1)
    redis_client.set("control:ai", PAUSED)
    running()

    time.sleep(0.5)
    assert types(redis_client) == []
    assert redis_client.xpending(STREAM, CONSUMER_GROUP)["pending"] == 1

    redis_client.set("control:ai", RUNNING)
    assert wait_for(lambda: "DONE" in types(redis_client), 3)
    assert redis_client.xpending(STREAM, CONSUMER_GROUP)["pending"] == 0


def test_a_long_pending_list_is_drained_in_order_past_one_batch(
    redis_client, paused_consumer, put_input, running
):
    put_input()
    ids = [f"00000000-0000-0000-0000-{n:012d}" for n in range(15)]
    for job_id in ids:
        redis_client.xadd(STREAM, job_fields(job_id))
    redis_client.xreadgroup(CONSUMER_GROUP, WORKER_ID, {STREAM: ">"}, count=15)
    running()

    assert wait_for(lambda: types(redis_client).count("DONE") == 15, 5)
    started = [m["jobId"] for m in results(redis_client) if m["type"] == "STARTED"]
    assert started == ids
    assert redis_client.xpending(STREAM, CONSUMER_GROUP)["pending"] == 0


def test_drain_loads_the_backlog_without_processing(redis_client, paused_consumer, put_input):
    put_input()
    for n in range(12):
        redis_client.xadd(STREAM, job_fields(f"00000000-0000-0000-0000-{n:012d}"))
    redis_client.xreadgroup(CONSUMER_GROUP, WORKER_ID, {STREAM: ">"}, count=12)

    paused_consumer.drain_pending()
    paused_consumer.drain_pending()  # a second drain (after an outage) must not duplicate

    assert len(paused_consumer.backlog) == 12
    assert types(redis_client) == []


def test_stop_ends_a_paused_consumer_quickly(redis_client, storage, pipeline):
    c = JobConsumer(
        redis_client,
        storage,
        PipelineRegistry([pipeline]),
        "cpu",
        WORKER_ID,
        block_ms=50,
        control=ControlReader(redis_client, control_key("ai")),
        pause_recheck=30.0,  # the stop must cut this wait short
    )
    c.ensure_group()
    redis_client.set("control:ai", PAUSED)
    thread = threading.Thread(target=c.run, daemon=True)
    thread.start()
    assert wait_for(lambda: c.paused, 2)

    started = time.monotonic()
    c.stop()
    thread.join(timeout=1)
    assert not thread.is_alive()
    assert time.monotonic() - started < 1


def test_without_a_control_key_the_consumer_works_as_before(
    redis_client, paused_consumer, put_input, running
):
    put_input()
    redis_client.xadd(STREAM, job_fields())
    running()
    assert wait_for(lambda: "DONE" in types(redis_client), 3)
    assert paused_consumer.paused is False


def test_without_a_control_reader_nothing_changes(redis_client, consumer, put_input):
    put_input()
    redis_client.xadd(STREAM, job_fields())
    redis_client.set("control:ai", PAUSED)  # ignored: no reader is wired
    assert consumer.paused is False
    assert consumer.poll_once() is True
