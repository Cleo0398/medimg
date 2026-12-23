"""The workers add and acknowledge entries of their streams and never remove any.

Core trims the streams. Both consumers (the AI worker's and the ingest worker's) go through the
same `StreamConsumer`, so every rule below is checked on each of them.
"""

from __future__ import annotations

import logging
from collections.abc import Iterator

import pytest
import redis

from tests.helpers import BUCKET, WORKER_ID, job_fields, results
from worker.messages import (
    CONSUMER_GROUP,
    IMAGING_JOBS_STREAM,
    IMAGING_RESULTS_STREAM,
    INGEST_CONSUMER_GROUP,
)
from worker.stream_consumer import StreamConsumer

AI_STREAM = "ai.jobs.cpu"
UPLOAD_ID = "22222222-2222-2222-2222-222222222222"
REMOVING = {"XTRIM", "XDEL"}
CAPPING = {"MAXLEN", "MINID", "LIMIT", "~"}


@pytest.fixture
def commands(monkeypatch: pytest.MonkeyPatch) -> Iterator[list[tuple]]:
    """Every command sent to Redis, whether alone or in a transaction."""
    seen: list[tuple] = []
    send = redis.Redis.execute_command
    queue = redis.client.Pipeline.pipeline_execute_command

    def spy_send(self, *args, **options):
        seen.append(args)
        return send(self, *args, **options)

    def spy_queue(self, *args, **options):
        seen.append(args)
        return queue(self, *args, **options)

    monkeypatch.setattr(redis.Redis, "execute_command", spy_send)
    monkeypatch.setattr(redis.client.Pipeline, "pipeline_execute_command", spy_queue)
    yield seen


def ingest_fields() -> dict[str, str]:
    return {
        "uploadId": UPLOAD_ID,
        "attempt": "1",
        "inputType": "NIFTI",
        "inputUri": f"s3://{BUCKET}/uploads/{UPLOAD_ID}/f1/ct.nii.gz",
        "outputPrefix": f"s3://{BUCKET}/studies/st1/series/se1/",
        "modalityHint": "",
        "bodyPartHint": "CHEST",
    }


@pytest.fixture
def ingest(redis_client, storage) -> StreamConsumer:
    from worker.ingest.archive import ZipLimits
    from worker.ingest.workload import IngestWorkload

    consumer = StreamConsumer(
        redis_client, IngestWorkload(storage, ZipLimits(max_entries=200)), WORKER_ID, block_ms=50
    )
    consumer.ensure_group()
    return consumer


def word(arg: object) -> str:
    return (arg.decode() if isinstance(arg, bytes) else str(arg)).upper()


def assert_nothing_removed_or_capped(seen: list[tuple]) -> None:
    names = [word(args[0]) for args in seen if args]
    assert "XADD" in names and "XACK" in names, "the job did not run"
    assert not REMOVING & set(names)
    for args in seen:
        if args and word(args[0]) == "XADD":
            assert not CAPPING & {word(arg) for arg in args[1:]}


def test_the_ai_worker_never_trims_or_deletes(redis_client, consumer, put_input, commands):
    put_input()
    redis_client.xadd(AI_STREAM, job_fields())

    assert consumer.poll_once() is True

    assert_nothing_removed_or_capped(commands)
    assert redis_client.xpending(AI_STREAM, CONSUMER_GROUP)["pending"] == 0
    assert len(results(redis_client)) > 1


def test_the_ingest_worker_never_trims_or_deletes(redis_client, ingest, commands):
    redis_client.xadd(IMAGING_JOBS_STREAM, ingest_fields())

    assert ingest.poll_once() is True

    assert_nothing_removed_or_capped(commands)
    assert redis_client.xpending(IMAGING_JOBS_STREAM, INGEST_CONSUMER_GROUP)["pending"] == 0
    assert redis_client.xlen(IMAGING_RESULTS_STREAM) > 0


def _delivered_then_deleted(redis_client, stream: str, group: str, fields: dict[str, str]) -> None:
    entry_id = redis_client.xadd(stream, fields)
    redis_client.xreadgroup(group, WORKER_ID, {stream: ">"}, count=1)
    redis_client.xdel(stream, entry_id)


@pytest.mark.parametrize("kind", ["ai", "ingest"])
def test_a_pending_entry_deleted_behind_the_worker_is_acknowledged_and_the_next_job_runs(
    kind, request, redis_client, caplog
):
    if kind == "ai":
        worker = request.getfixturevalue("consumer")
        stream, group = AI_STREAM, CONSUMER_GROUP
        fields, next_fields = job_fields(), job_fields("33333333-3333-3333-3333-333333333333")
        request.getfixturevalue("put_input")()
    else:
        worker = request.getfixturevalue("ingest")
        stream, group = IMAGING_JOBS_STREAM, INGEST_CONSUMER_GROUP
        fields, next_fields = ingest_fields(), ingest_fields()
    _delivered_then_deleted(redis_client, stream, group, fields)

    with caplog.at_level(logging.WARNING):
        worker.drain_pending()

    assert redis_client.xpending(stream, group)["pending"] == 0
    assert "empty job entry" in caplog.text
    redis_client.xadd(stream, next_fields)
    assert worker.poll_once() is True


def test_a_worker_whose_consumer_was_removed_takes_the_next_new_entry(
    redis_client, consumer, put_input
):
    put_input()
    redis_client.xadd(AI_STREAM, job_fields())
    redis_client.xreadgroup(CONSUMER_GROUP, WORKER_ID, {AI_STREAM: ">"}, count=1)
    assert redis_client.xpending(AI_STREAM, CONSUMER_GROUP)["pending"] == 1

    assert redis_client.xgroup_delconsumer(AI_STREAM, CONSUMER_GROUP, WORKER_ID) == 1

    assert consumer.drain_pending() == 0
    redis_client.xadd(AI_STREAM, job_fields("44444444-4444-4444-4444-444444444444"))
    assert consumer.poll_once() is True
    done = [m for m in results(redis_client) if m["type"] == "DONE"]
    assert [m["jobId"] for m in done] == ["44444444-4444-4444-4444-444444444444"]
