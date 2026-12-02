"""The status a worker reports in its heartbeat, for the admin resources page."""

from __future__ import annotations

import os
from datetime import UTC, datetime
from typing import Any

from worker.resources import ResourceMeter
from worker.stream_consumer import StreamConsumer


def omp_threads() -> int | None:
    value = os.environ.get("OMP_NUM_THREADS", "")
    return int(value) if value.isdigit() else None


class WorkerStatus:
    """Builds the JSON status: who the worker is, what it runs now, and its CPU and memory."""

    def __init__(
        self,
        consumer: StreamConsumer[Any],
        worker_id: str,
        role: str,
        kind: str | None,
        meter: ResourceMeter | None = None,
    ) -> None:
        self._consumer = consumer
        self._worker_id = worker_id
        self._role = role
        self._kind = kind
        self._meter = meter or ResourceMeter()
        self._started_at = datetime.now(UTC)

    def __call__(self) -> dict[str, Any]:
        current = self._consumer.current
        if self._consumer.stopping:
            state = "stopping"
        elif current is not None:
            state = "busy"
        elif self._consumer.paused:
            state = "paused"
        else:
            state = "idle"
        control = self._consumer.control_state
        return {
            "workerId": self._worker_id,
            "role": self._role,
            "kind": self._kind,
            "stream": self._consumer.stream,
            "state": state,
            "job": current.to_json() if current is not None else None,
            "control": {"version": control.version} if control is not None else None,
            **self._meter.sample().to_json(),
            "threads": omp_threads(),
            "startedAt": self._started_at.isoformat(timespec="seconds"),
            "reportedAt": datetime.now(UTC).isoformat(timespec="seconds"),
        }
