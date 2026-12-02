from __future__ import annotations

import json
import logging
import re
import signal
import sys
import time
from dataclasses import dataclass
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

import pytest

from worker import diagnostics
from worker.config import Settings
from worker.diagnostics import JobLimits, LongJobWatch, limits_for, process_snapshot


def write_proc(
    root: Path,
    pid: int,
    *,
    ppid: int = 1,
    state: str = "S",
    rss: int = 1000,
    swap: int = 0,
    cmdline: bytes = b"python\0-m\0worker.main\0",
    wchan: str = "futex_wait_queue",
    syscall: str = "202 0x7f 0x80 0x0 0x0 0x0 0x0 0x7ffd 0x7f12",
    threads: dict[int, str] | None = None,
) -> None:
    d = root / str(pid)
    d.mkdir(parents=True)
    (d / "status").write_text(
        f"Name:\tpython\nState:\t{state} (sleeping)\nPid:\t{pid}\nPPid:\t{ppid}\n"
        f"VmRSS:\t{rss} kB\nVmSwap:\t{swap} kB\n"
    )
    (d / "cmdline").write_bytes(cmdline)
    (d / "wchan").write_text(wchan)
    (d / "syscall").write_text(syscall)
    for tid, name in (threads or {pid: wchan}).items():
        (d / "task" / str(tid)).mkdir(parents=True)
        (d / "task" / str(tid) / "wchan").write_text(name)


def test_process_snapshot_parses_a_fake_proc_tree(tmp_path):
    write_proc(tmp_path, 1, threads={1: "futex_wait_queue", 7: "do_epoll_wait"})
    write_proc(
        tmp_path, 42, ppid=1, state="D", rss=5_000_000, swap=12, cmdline=b"python\0" + b"x" * 400
    )
    (tmp_path / "self").mkdir()  # not a pid
    (tmp_path / "cpuinfo").write_text("x")

    snap = {p["pid"]: p for p in process_snapshot(tmp_path)}

    assert set(snap) == {1, 42}
    assert snap[42]["ppid"] == 1
    assert snap[42]["state"] == "D"
    assert snap[42]["vmRssKb"] == 5_000_000
    assert snap[42]["vmSwapKb"] == 12
    assert snap[42]["wchan"] == "futex_wait_queue"
    assert snap[42]["syscall"] == "nr=202 arg0=0x7f"
    assert len(snap[42]["cmdline"]) == 200
    assert snap[1]["cmdline"] == "python -m worker.main"
    assert {t["tid"]: t["wchan"] for t in snap[1]["threads"]} == {
        1: "futex_wait_queue",
        7: "do_epoll_wait",
    }
    assert "environ" not in json.dumps(snap)


def test_process_snapshot_reports_a_running_process(tmp_path):
    write_proc(tmp_path, 5, syscall="running")
    assert process_snapshot(tmp_path)[0]["syscall"] == "running"


def test_process_snapshot_skips_unreadable_pids(tmp_path):
    write_proc(tmp_path, 1)
    (tmp_path / "2").mkdir()  # exited between listing and reading: no files
    assert [p["pid"] for p in process_snapshot(tmp_path)] == [1]


def test_process_snapshot_without_proc_is_empty(tmp_path):
    assert process_snapshot(tmp_path / "missing") == []


@dataclass
class FakeCurrent:
    id: str
    details: dict[str, Any]
    attempt: int = 1
    started_mono: float = 0.0
    started_at: datetime = datetime(2026, 1, 1, tzinfo=UTC)


class FakeConsumer:
    def __init__(self) -> None:
        self.current: FakeCurrent | None = None


@pytest.fixture
def watch_env(caplog):
    consumer = FakeConsumer()
    dumps: list[int] = []
    watch = LongJobWatch(
        consumer,  # type: ignore[arg-type]
        lambda cur: (
            JobLimits(running_long=60, deadline=300)
            if cur.details["modelCode"] == "cxr-multilabel"
            else JobLimits(running_long=300, deadline=600)
        ),
        snapshot=lambda: [{"pid": 1, "ppid": 0}],
        dump=lambda: dumps.append(1),
    )
    caplog.set_level(logging.INFO)
    return consumer, watch, dumps, caplog


def records(caplog):
    return [r for r in caplog.records if r.getMessage() == "job running long"]


def test_ct_job_logs_once_after_its_running_long_limit(watch_env):
    consumer, watch, dumps, caplog = watch_env
    consumer.current = FakeCurrent("j1", {"modelCode": "ct-totalseg"}, started_mono=1000.0)

    watch.check(1000.0 + 299)
    assert records(caplog) == []

    watch.check(1000.0 + 301)
    (rec,) = records(caplog)
    assert rec.jobId == "j1"
    assert rec.modelCode == "ct-totalseg"
    assert rec.seconds == 301
    assert rec.processes == [{"pid": 1, "ppid": 0}]
    assert dumps == [1]

    watch.check(1000.0 + 330)
    assert len(records(caplog)) == 1
    assert dumps == [1]


def test_a_new_job_can_log_again(watch_env):
    consumer, watch, _, caplog = watch_env
    consumer.current = FakeCurrent("j1", {"modelCode": "ct-totalseg"}, started_mono=0.0)
    watch.check(400)
    consumer.current = FakeCurrent("j2", {"modelCode": "ct-totalseg"}, started_mono=500.0)
    watch.check(600)
    assert len(records(caplog)) == 1
    watch.check(900)
    assert [r.jobId for r in records(caplog)] == ["j1", "j2"]


def test_xray_job_uses_the_shorter_limit(watch_env):
    consumer, watch, _, caplog = watch_env
    consumer.current = FakeCurrent("x1", {"modelCode": "cxr-multilabel"}, started_mono=0.0)
    watch.check(59)
    assert records(caplog) == []
    watch.check(61)
    assert len(records(caplog)) == 1


def test_no_job_logs_nothing(watch_env):
    _, watch, _, caplog = watch_env
    watch.check(10_000)
    assert records(caplog) == []


def test_limits_for_models():
    s = Settings(SEG_TIMEOUT_SECONDS=600, SEG_RUNNING_LONG_SECONDS=300)
    assert limits_for("ct-totalseg", s) == JobLimits(running_long=300, deadline=600)
    assert limits_for("cxr-multilabel", s) == JobLimits(running_long=60, deadline=300)
    assert limits_for(None, s) == JobLimits(running_long=60, deadline=300)


def test_job_log_lines_carry_the_attempt():
    from worker.logging_setup import JsonFormatter, job_context

    rec = logging.LogRecord("w", logging.INFO, "", 0, "hello", None, None)
    with job_context("j9", "jobId", 2):
        line = json.loads(JsonFormatter().format(rec))
    assert (line["jobId"], line["attempt"]) == ("j9", 2)
    line = json.loads(JsonFormatter().format(rec))
    assert "jobId" not in line
    assert "attempt" not in line


@pytest.mark.skipif(sys.platform != "linux", reason="POSIX signals")
def test_sigusr1_dumps_stacks_and_the_process_lives_on(tmp_path):
    import faulthandler
    import os

    out = tmp_path / "stacks.txt"
    with out.open("w") as f:
        diagnostics.install(file=f)
        try:
            os.kill(os.getpid(), signal.SIGUSR1)
            time.sleep(0.2)
        finally:
            faulthandler.unregister(signal.SIGUSR1)
    # One thread prints "Current thread 0x...", several print "Thread 0x...".
    assert re.search(r"(Current thread|Thread) 0x", out.read_text())


def write_sigcgt(root, pid, mask):
    d = root / str(pid)
    d.mkdir(parents=True, exist_ok=True)
    text = f"Name:\tpython\nSigBlk:\t0000000000000000\nSigCgt:\t{mask}\n"
    (d / "status").write_text(text)


def test_only_processes_that_catch_sigusr1_are_listed(tmp_path, monkeypatch):
    monkeypatch.setattr(signal, "SIGUSR1", 10, raising=False)  # Linux value; absent on Windows
    write_sigcgt(tmp_path, 1, "0000000180004a00")  # bit 9 (SIGUSR1) set: the worker
    write_sigcgt(tmp_path, 7, "0000000180004800")  # SIGUSR1 clear: a fresh interpreter
    write_sigcgt(tmp_path, 9, "0000000000000000")  # a shell
    (tmp_path / "12").mkdir()  # no status file (exited)
    (tmp_path / "self").mkdir()

    assert diagnostics.catches_sigusr1(1, tmp_path)
    assert not diagnostics.catches_sigusr1(7, tmp_path)
    assert not diagnostics.catches_sigusr1(12, tmp_path)
    assert diagnostics.stack_dump_pids(tmp_path) == [1]
