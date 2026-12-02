"""How many CPU threads one AI job may use.

CT: the admin setting, then `SEG_THREADS`, then the container's cores. X-ray: the admin setting,
then torch's start-up default. The result is always capped to the container's cores, which are
read for every job (the cgroup quota can change between jobs of a long-lived process).
"""

from __future__ import annotations

import math
import os
from collections.abc import Callable
from dataclasses import dataclass
from pathlib import Path


def available_cpus(cpu_max: Path = Path("/sys/fs/cgroup/cpu.max")) -> int:
    """CPUs this process may use: the cgroup v2 quota (`docker --cpus`) when set, else affinity."""
    try:
        quota, period = cpu_max.read_text().split()
        if quota != "max":
            return max(1, math.ceil(int(quota) / int(period)))
    except (OSError, ValueError):
        pass
    try:
        return max(1, len(os.sched_getaffinity(0)))
    except AttributeError:  # not Linux
        return max(1, os.cpu_count() or 1)


@dataclass(frozen=True)
class JobThreads:
    count: int
    source: str
    """`admin`, `SEG_THREADS`, `cores` or `torchDefault`."""
    requested: int | None
    """The value before the cap."""
    cores: int
    capped: bool


def _torch_threads() -> int | None:
    try:
        import torch
    except ImportError:
        return None
    return int(torch.get_num_threads())


def set_torch_threads(count: int) -> None:
    try:
        import torch
    except ImportError:
        return
    torch.set_num_threads(count)


class ThreadPolicy:
    def __init__(
        self,
        seg_threads: int | None,
        cores: Callable[[], int] = available_cpus,
        torch_default: int | None = None,
    ) -> None:
        self._seg_threads = seg_threads
        self._cores = cores
        self._torch_default = torch_default if torch_default is not None else _torch_threads()

    def _resolve(self, candidates: list[tuple[str, int | None]]) -> JobThreads:
        cores = self._cores()
        for source, value in candidates:
            if value is not None:
                return JobThreads(min(value, cores), source, value, cores, value > cores)
        return JobThreads(cores, "cores", cores, cores, False)

    def for_ct(self, admin: int | None) -> JobThreads:
        return self._resolve([("admin", admin), ("SEG_THREADS", self._seg_threads)])

    def for_xray(self, admin: int | None) -> JobThreads:
        return self._resolve([("admin", admin), ("torchDefault", self._torch_default)])

    def next_job(self, admin: int | None) -> int:
        return self.for_ct(admin).count
