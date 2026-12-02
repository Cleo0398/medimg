"""Reads the queue control that core publishes to Redis (`control:ai`, `control:ingest`).

The value is JSON: `{"paused": bool, "threads": int|null, "minFreeMemoryBytes": int|null,
"version": int}`. Core re-publishes it every 15 s, so a lost key comes back soon.

While the key is missing or unreadable the reader keeps the last good value, so a Redis that lost
its data does not silently resume a paused queue. Accepted risk: a worker that starts fresh
inside that window has no last value and acts as "not paused" until core writes the key again.
Redis connection errors are not caught here; the consumer's loop handles them.
"""

from __future__ import annotations

import json
import logging
from dataclasses import dataclass

import redis

log = logging.getLogger(__name__)


@dataclass(frozen=True)
class Control:
    paused: bool
    threads: int | None
    min_free_memory_bytes: int | None
    version: int | None


DEFAULT = Control(False, None, None, None)


def _optional_int(value: object) -> int | None:
    if value is None:
        return None
    if isinstance(value, bool) or not isinstance(value, int):
        raise ValueError("expected an integer or null")
    return value


def parse_control(raw: str) -> Control:
    """Raises ValueError for anything that is not a well-formed control value."""
    try:
        data = json.loads(raw)
    except json.JSONDecodeError as exc:
        raise ValueError(f"not valid JSON: {exc.msg}") from exc
    if not isinstance(data, dict) or not isinstance(data.get("paused"), bool):
        raise ValueError("'paused' must be a boolean")
    return Control(
        paused=data["paused"],
        threads=_optional_int(data.get("threads")),
        min_free_memory_bytes=_optional_int(data.get("minFreeMemoryBytes")),
        version=_optional_int(data.get("version")),
    )


class ControlReader:
    def __init__(self, client: redis.Redis, key: str) -> None:
        self._client = client
        self._key = key
        self.last: Control | None = None
        self._warned = False
        self._stale_logged = False

    def read(self) -> Control:
        raw = self._client.get(self._key)
        try:
            if raw is None:
                raise ValueError("key is missing")
            control = parse_control(raw)
        except ValueError as exc:
            if not self._warned:
                self._warned = True
                log.warning(
                    "control %s unusable (%s); using %s",
                    self._key,
                    exc,
                    "the last value" if self.last is not None else "the default (not paused)",
                )
            return self.last if self.last is not None else DEFAULT
        self._warned = False
        last = self.last
        if (
            last is not None
            and last.version is not None
            and control.version is not None
            and control.version < last.version
        ):
            if not self._stale_logged:
                self._stale_logged = True
                log.info(
                    "control %s has an older version (%s < %s); keeping the last value",
                    self._key,
                    control.version,
                    last.version,
                )
            return last
        self._stale_logged = False
        self.last = control
        return control
