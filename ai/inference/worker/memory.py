"""The machine's memory, read from `/proc/meminfo`, for the free-memory guard and the status.

Inside Docker this is the memory of the Docker VM (WSL2 on a laptop), not the host's, and not the
container's cgroup limit. It is a best-effort number: when it cannot be read the reader returns
`None` (one warning per process) and callers must carry on without it.
"""

from __future__ import annotations

import logging
from dataclasses import dataclass
from pathlib import Path

log = logging.getLogger(__name__)

MEMINFO = Path("/proc/meminfo")


@dataclass(frozen=True)
class MemorySample:
    available_bytes: int
    total_bytes: int


class MachineMemory:
    def __init__(self, path: Path = MEMINFO) -> None:
        self._path = path
        self._warned = False

    def read(self) -> MemorySample | None:
        try:
            values = self._parse(self._path.read_text())
            return MemorySample(values["MemAvailable"], values["MemTotal"])
        except (OSError, KeyError, ValueError, IndexError) as exc:
            if not self._warned:
                self._warned = True
                log.warning("machine memory not readable (%s): %s", self._path, exc)
            return None

    @staticmethod
    def _parse(text: str) -> dict[str, int]:
        values: dict[str, int] = {}
        for line in text.splitlines():
            name, _, rest = line.partition(":")
            if name in ("MemAvailable", "MemTotal"):
                values[name] = int(rest.split()[0]) * 1024  # kB
        return values
