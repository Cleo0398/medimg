"""Worker liveness key read by core-service: `ai:worker:{kind}:{workerId}` (routes AI jobs to
the GPU queue when a GPU worker is alive) or `imaging:worker:{workerId}` (ingest).

The key exists while the worker is alive. Its value is the worker's JSON status (what it runs,
its CPU and memory), shown on the admin resources page; "1" when no status is given."""

from __future__ import annotations

import json
import logging
import threading
from collections.abc import Callable
from typing import Any

import redis

log = logging.getLogger(__name__)

HEARTBEAT_TTL_SECONDS = 30
HEARTBEAT_INTERVAL_SECONDS = 5.0


class Heartbeat(threading.Thread):
    def __init__(
        self,
        client: redis.Redis,
        key: str,
        interval: float = HEARTBEAT_INTERVAL_SECONDS,
        ttl: int = HEARTBEAT_TTL_SECONDS,
        status: Callable[[], dict[str, Any]] | None = None,
        on_beat: Callable[[], None] | None = None,
    ) -> None:
        super().__init__(name="heartbeat", daemon=True)
        self._client = client
        self.key = key
        self._interval = interval
        self._ttl = ttl
        self._status = status
        self._on_beat = on_beat
        self._stop_event = threading.Event()

    def value(self) -> str:
        if self._status is None:
            return "1"
        try:
            return json.dumps(self._status(), separators=(",", ":"))
        except Exception:  # a broken status must not stop the liveness beat
            log.exception("could not build the worker status")
            return "1"

    def beat(self) -> None:
        self._client.set(self.key, self.value(), ex=self._ttl)
        if self._on_beat is not None:
            try:
                self._on_beat()
            except Exception:  # extra work on the beat must not stop the liveness beat
                log.exception("heartbeat callback failed")

    def run(self) -> None:
        while not self._stop_event.is_set():
            try:
                self.beat()
            except redis.RedisError as exc:
                log.warning("heartbeat failed: %s", exc)
            self._stop_event.wait(self._interval)

    def stop(self, remove_key: bool = True) -> None:
        """Stop beating; by default delete the key so core stops routing to us right away."""
        self._stop_event.set()
        if remove_key:
            try:
                self._client.delete(self.key)
            except redis.RedisError as exc:
                log.warning("could not remove heartbeat key: %s", exc)
