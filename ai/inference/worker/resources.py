"""CPU and memory of this worker's container, read from cgroup v2 (`/sys/fs/cgroup`).

Inside Docker these are the container's own figures and its limits (`--cpus`, `--memory`).
Outside a container, or on cgroup v1, every figure is None: the status page then shows it as
unknown rather than guessing from the host.
"""

from __future__ import annotations

import time
from collections.abc import Callable
from dataclasses import dataclass
from pathlib import Path

CGROUP_ROOT = Path("/sys/fs/cgroup")


@dataclass(frozen=True)
class Usage:
    cpu_used_cores: float | None
    """Average CPU use since the previous sample, in cores (1.5 = one and a half cores busy)."""
    cpu_limit_cores: float | None
    """`cpu.max` quota / period; None without a limit."""
    memory_used_bytes: int | None
    memory_limit_bytes: int | None
    """`memory.max`; None without a limit."""
    memory_peak_bytes: int | None
    """`memory.peak`: the highest use since the container started (Linux 5.19+)."""

    def to_json(self) -> dict[str, dict[str, float | int | None]]:
        return {
            "cpu": {"usedCores": self.cpu_used_cores, "limitCores": self.cpu_limit_cores},
            "memory": {
                "usedBytes": self.memory_used_bytes,
                "limitBytes": self.memory_limit_bytes,
                "peakBytes": self.memory_peak_bytes,
            },
        }


def _read(path: Path) -> str | None:
    try:
        return path.read_text().strip()
    except OSError:
        return None


def _int(text: str | None) -> int | None:
    if text is None or text == "max":
        return None
    try:
        return int(text)
    except ValueError:
        return None


class ResourceMeter:
    """Samples the cgroup; CPU use is the average between two samples."""

    def __init__(
        self, root: Path = CGROUP_ROOT, clock: Callable[[], float] = time.monotonic
    ) -> None:
        self._root = root
        self._clock = clock
        self._last: tuple[float, int] | None = None

    def _cpu_usage_usec(self) -> int | None:
        stat = _read(self._root / "cpu.stat")
        if stat is None:
            return None
        for line in stat.splitlines():
            name, _, value = line.partition(" ")
            if name == "usage_usec":
                return _int(value)
        return None

    def _cpu_limit(self) -> float | None:
        parts = (_read(self._root / "cpu.max") or "").split()
        if len(parts) != 2 or parts[0] == "max":
            return None
        quota, period = _int(parts[0]), _int(parts[1])
        if not quota or not period:
            return None
        return round(quota / period, 2)

    def _cpu_used(self) -> float | None:
        usage, now = self._cpu_usage_usec(), self._clock()
        if usage is None:
            return None
        previous, self._last = self._last, (now, usage)
        if previous is None or now <= previous[0]:
            return None
        cores = (usage - previous[1]) / 1_000_000 / (now - previous[0])
        return round(max(0.0, cores), 2)

    def sample(self) -> Usage:
        return Usage(
            cpu_used_cores=self._cpu_used(),
            cpu_limit_cores=self._cpu_limit(),
            memory_used_bytes=_int(_read(self._root / "memory.current")),
            memory_limit_bytes=_int(_read(self._root / "memory.max")),
            memory_peak_bytes=_int(_read(self._root / "memory.peak")),
        )
