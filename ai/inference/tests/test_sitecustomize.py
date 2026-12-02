from __future__ import annotations

import os
import re
import subprocess
import sys
import time
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parent.parent

CHILD = """
import os, signal, time
os.kill(os.getpid(), signal.SIGUSR1)
time.sleep(0.2)
print("alive", flush=True)
"""


@pytest.mark.skipif(sys.platform != "linux", reason="POSIX signals")
def test_a_plain_interpreter_with_sitecustomize_dumps_stacks_and_survives_sigusr1():
    env = {**os.environ, "PYTHONPATH": str(ROOT)}
    proc = subprocess.run(
        [sys.executable, "-c", CHILD], env=env, capture_output=True, text=True, timeout=30
    )
    assert proc.returncode == 0
    assert "alive" in proc.stdout
    assert "Current thread" in proc.stderr or "Thread 0x" in proc.stderr


@pytest.mark.skipif(sys.platform != "linux", reason="POSIX signals")
def test_dump_stacks_signals_handlers_and_spares_the_rest():
    env = {**os.environ, "PYTHONPATH": str(ROOT)}
    sleeper = "import time; time.sleep(30)"
    with_handler = subprocess.Popen(
        [sys.executable, "-c", sleeper], env=env, stderr=subprocess.PIPE, text=True
    )
    # -S skips site, so sitecustomize never runs: this process has no SIGUSR1 handler.
    without = subprocess.Popen([sys.executable, "-S", "-c", sleeper], env=env)
    try:
        time.sleep(1.0)
        subprocess.run([sys.executable, "-m", "worker.dump_stacks"], cwd=ROOT, env=env, timeout=30)
        time.sleep(0.5)
        assert with_handler.poll() is None
        assert without.poll() is None  # not signalled: SIGUSR1 would have ended it
    finally:
        with_handler.kill()
        without.kill()
        if with_handler.stderr:
            assert re.search(r"(Current thread|Thread) 0x", with_handler.stderr.read())
