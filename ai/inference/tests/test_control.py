from __future__ import annotations

import logging

import fakeredis
import pytest

from worker import messages
from worker.control import DEFAULT, Control, ControlReader

PAUSED = '{"paused":true,"threads":null,"minFreeMemoryBytes":null,"version":3}'


@pytest.fixture
def reader(redis_client) -> ControlReader:
    return ControlReader(redis_client, messages.control_key("ai"))


def test_key_names():
    assert messages.control_key("ai") == "control:ai"
    assert messages.control_key("ingest") == "control:ingest"


def test_reads_a_valid_value(redis_client, reader):
    redis_client.set("control:ai", PAUSED)
    assert reader.read() == Control(True, None, None, 3)
    assert reader.last == Control(True, None, None, 3)


def test_reads_the_limits(redis_client, reader):
    redis_client.set(
        "control:ai", '{"paused":false,"threads":2,"minFreeMemoryBytes":1024,"version":4}'
    )
    assert reader.read() == Control(False, 2, 1024, 4)


def test_a_missing_key_on_a_fresh_reader_is_not_paused_and_warns_once(
    reader, caplog: pytest.LogCaptureFixture
):
    with caplog.at_level(logging.WARNING, logger="worker.control"):
        for _ in range(4):
            assert reader.read() == DEFAULT
    assert len([r for r in caplog.records if r.levelno == logging.WARNING]) == 1
    assert reader.last is None


def test_bad_json_on_a_fresh_reader_is_not_paused(redis_client, reader):
    redis_client.set("control:ai", "{not json")
    assert reader.read() == DEFAULT


def test_a_missing_key_keeps_the_last_value(redis_client, reader):
    redis_client.set("control:ai", PAUSED)
    assert reader.read().paused is True
    redis_client.delete("control:ai")
    assert reader.read() == Control(True, None, None, 3)


def test_bad_json_keeps_the_last_value(redis_client, reader):
    redis_client.set("control:ai", PAUSED)
    assert reader.read().paused is True
    redis_client.set("control:ai", "garbage")
    assert reader.read().paused is True


def test_a_wrongly_typed_value_counts_as_bad(redis_client, reader):
    redis_client.set("control:ai", '{"paused":"yes"}')
    assert reader.read() == DEFAULT


def test_a_good_value_after_a_bad_spell_warns_again_on_the_next_one(
    redis_client, reader, caplog: pytest.LogCaptureFixture
):
    with caplog.at_level(logging.WARNING, logger="worker.control"):
        reader.read()
        reader.read()
        redis_client.set("control:ai", PAUSED)
        reader.read()
        redis_client.delete("control:ai")
        reader.read()
    assert len([r for r in caplog.records if r.levelno == logging.WARNING]) == 2


def test_a_fresh_reader_after_a_redis_loss_is_not_paused():
    """Accepted risk: a worker starting after Redis lost its data has no last value."""
    first = fakeredis.FakeRedis(server=fakeredis.FakeServer(), decode_responses=True)
    first.set("control:ai", PAUSED)
    assert ControlReader(first, "control:ai").read().paused is True

    after_loss = fakeredis.FakeRedis(server=fakeredis.FakeServer(), decode_responses=True)
    assert ControlReader(after_loss, "control:ai").read().paused is False


def _versioned(version: int, paused: bool) -> str:
    return (
        f'{{"paused":{str(paused).lower()},"threads":null,'
        f'"minFreeMemoryBytes":null,"version":{version}}}'
    )


def test_an_older_version_is_ignored_and_the_last_one_kept(
    redis_client, reader, caplog: pytest.LogCaptureFixture
):
    redis_client.set("control:ai", _versioned(5, True))
    assert reader.read().version == 5
    redis_client.set("control:ai", _versioned(4, False))
    with caplog.at_level(logging.DEBUG, logger="worker.control"):
        for _ in range(3):
            assert reader.read() == Control(True, None, None, 5)
    assert reader.last == Control(True, None, None, 5)
    assert len([r for r in caplog.records if "older" in r.getMessage()]) == 1
    assert not [r for r in caplog.records if r.levelno >= logging.WARNING]


def test_a_newer_version_is_accepted(redis_client, reader):
    redis_client.set("control:ai", _versioned(5, True))
    reader.read()
    redis_client.set("control:ai", _versioned(6, False))
    assert reader.read() == Control(False, None, None, 6)


def test_an_equal_version_is_accepted(redis_client, reader):
    redis_client.set("control:ai", _versioned(5, True))
    reader.read()
    redis_client.set("control:ai", _versioned(5, False))
    assert reader.read() == Control(False, None, None, 5)
