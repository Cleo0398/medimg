from __future__ import annotations

import logging

from worker.memory import MachineMemory, MemorySample

MEMINFO = """MemTotal:       16384000 kB
MemFree:          500000 kB
MemAvailable:    2097152 kB
Buffers:          100000 kB
"""


def test_reads_available_and_total_in_bytes(tmp_path):
    path = tmp_path / "meminfo"
    path.write_text(MEMINFO)
    assert MachineMemory(path).read() == MemorySample(
        available_bytes=2097152 * 1024, total_bytes=16384000 * 1024
    )


def test_a_missing_file_gives_none_and_one_warning(tmp_path, caplog):
    memory = MachineMemory(tmp_path / "missing")
    with caplog.at_level(logging.WARNING, logger="worker.memory"):
        assert [memory.read() for _ in range(3)] == [None, None, None]
    assert len([r for r in caplog.records if r.levelno == logging.WARNING]) == 1


def test_a_missing_line_or_bad_number_gives_none(tmp_path):
    path = tmp_path / "meminfo"
    path.write_text("MemTotal: 100 kB\n")
    assert MachineMemory(path).read() is None
    path.write_text("MemTotal: 100 kB\nMemAvailable: lots kB\n")
    assert MachineMemory(path).read() is None


def test_it_reads_the_file_again_each_time(tmp_path):
    path = tmp_path / "meminfo"
    path.write_text(MEMINFO)
    memory = MachineMemory(path)
    assert memory.read().available_bytes == 2097152 * 1024  # type: ignore[union-attr]
    path.write_text(MEMINFO.replace("2097152", "4194304"))
    assert memory.read().available_bytes == 4194304 * 1024  # type: ignore[union-attr]
