"""CT isolation proofs with the real models (run in their own container, see the CI step).

Both tests only use `CtTotalSegPipeline(runner).run_file(...)` and `CxrMultilabelPipeline.run(...)`,
so the same file runs before and after a change to how the CT segmentation is executed.

- X-ray work, then a CT, eight times in ONE process, with a busy background thread (like the
  heartbeat). A stuck round must not block CI: a watchdog dumps the stacks of this process and
  a /proc snapshot of every process, asks the other Python processes for their stacks (SIGUSR1)
  and then ends the run with a failure.
- The largest accepted field of view, measured against the container's cgroup memory peak.

Run each test in its own container so `memory.peak` belongs to one test:
    pytest -s -m ct_isolation -k <test name>
"""

from __future__ import annotations

import contextlib
import faulthandler
import io
import json
import os
import signal
import sys
import threading
import time
from pathlib import Path

import numpy as np
import pytest
from PIL import Image

pytest.importorskip("totalsegmentator")
pytest.importorskip("torchxrayvision")

from tests.volumes import synthetic_torso, torso_grid_voxels, torso_scale_for_grid
from worker import diagnostics
from worker.pipelines.ct_totalseg import CtTotalSegPipeline
from worker.pipelines.cxr_multilabel import CxrMultilabelPipeline
from worker.pipelines.totalseg_runner import MAX_GRID_VOXELS, TotalSegmentatorRunner
from worker.processes import configure_processes

pytestmark = [pytest.mark.slow, pytest.mark.ct_isolation]

if not TotalSegmentatorRunner.weights_folder().is_dir():
    pytest.skip("TotalSegmentator weights not downloaded", allow_module_level=True)

ROUNDS = 8
XRAYS_PER_ROUND = 3
ROUND_BUDGET_S = 240  # one CT round must finish within this, or the watchdog ends the run
FOV_BUDGET_S = 900
CGROUP_LIMIT_GIB = 6.0
HEADROOM_GIB = 0.5
GIB = 1024**3
HANG_EXIT_CODE = 86
CGROUP_PEAK = Path("/sys/fs/cgroup/memory.peak")


def _log(message: str) -> None:
    print(f"[ct-isolation] {message}", flush=True)


def process_snapshot() -> list[str]:
    """One line per process from /proc: pid, ppid, state, wchan, RSS, swap, short command line."""
    lines: list[str] = []
    for entry in sorted(Path("/proc").glob("[0-9]*"), key=lambda p: int(p.name)):
        try:
            status = dict(
                line.split(":", 1)
                for line in (entry / "status").read_text().splitlines()
                if ":" in line
            )
            cmdline = (entry / "cmdline").read_bytes().replace(b"\0", b" ").decode(errors="replace")
            try:
                wchan = (entry / "wchan").read_text().strip() or "-"
            except OSError:
                wchan = "?"
        except OSError:
            continue
        lines.append(
            f"pid={entry.name} ppid={status.get('PPid', '?').strip()} "
            f"state={status.get('State', '?').strip()} wchan={wchan} "
            f"rss={status.get('VmRSS', '?').strip()} swap={status.get('VmSwap', '?').strip()} "
            f"threads={status.get('Threads', '?').strip()} cmd={cmdline[:200].strip()}"
        )
    return lines


def _python_children() -> list[int]:
    """The other processes that handle SIGUSR1 (SIGUSR1 would end the rest)."""
    return [pid for pid in diagnostics.stack_dump_pids() if pid != os.getpid()]


class Watchdog:
    """Fires once if `arm()` is not followed by `disarm()` within the budget.

    The Python timer thread asks the other processes that handle SIGUSR1 for their stacks (every
    Python process of the image registers the handler through sitecustomize.py), prints a /proc
    snapshot and ends the run with exit code 86. `faulthandler.dump_traceback_later` is the
    backstop when the timer thread itself cannot run (GIL held): it dumps this process's threads
    from a C thread and exits."""

    def __init__(self) -> None:
        self._timer: threading.Timer | None = None
        self.stream = sys.__stderr__
        faulthandler.enable(file=self.stream, all_threads=True)
        faulthandler.register(signal.SIGUSR1, file=self.stream, all_threads=True, chain=False)

    def arm(self, seconds: int, what: str) -> None:
        self.disarm()
        self._what = what
        self._timer = threading.Timer(seconds, self._fire, args=(seconds,))
        self._timer.daemon = True
        self._timer.start()
        faulthandler.dump_traceback_later(seconds + 20, exit=True, file=self.stream)

    def disarm(self) -> None:
        if self._timer is not None:
            self._timer.cancel()
            self._timer = None
        faulthandler.cancel_dump_traceback_later()

    def _fire(self, seconds: int) -> None:
        _log(f"HANG: {self._what} did not finish within {seconds} s; stacks follow")
        faulthandler.dump_traceback(file=self.stream, all_threads=True)
        _log("processes (pid, ppid, state, wchan, memory, command line):")
        for line in process_snapshot():
            _log(f"  {line}")
        for pid in _python_children():
            _log(f"asking pid {pid} for its stacks (SIGUSR1)")
            with contextlib.suppress(OSError):
                os.kill(pid, signal.SIGUSR1)
        time.sleep(3)
        sys.__stderr__.flush()
        os._exit(HANG_EXIT_CODE)


class BackgroundLoad:
    """Heartbeat-like work every 10 ms, to widen any race with the main thread."""

    def __init__(self) -> None:
        self._stop = threading.Event()
        self._thread = threading.Thread(target=self._run, name="load", daemon=True)

    def _run(self) -> None:
        status = {"workerId": "w", "state": "busy", "jobs": list(range(20))}
        while not self._stop.is_set():
            json.dumps(status)
            time.sleep(0.01)

    def __enter__(self) -> BackgroundLoad:
        self._thread.start()
        return self

    def __exit__(self, *exc: object) -> None:
        self._stop.set()
        self._thread.join(timeout=2)


def cxr_png(seed: int, width: int = 600, height: int = 480) -> bytes:
    """A rough chest-X-ray-like picture; the seed varies the noise between rounds."""
    yy, xx = np.mgrid[0:height, 0:width].astype(np.float32)
    img = np.full((height, width), 40.0, dtype=np.float32)
    img[
        ((xx - width / 2) / (width * 0.45)) ** 2 + ((yy - height * 0.55) / (height * 0.5)) ** 2 < 1
    ] = 190
    for cx in (0.33, 0.67):
        img[
            ((xx - width * cx) / (width * 0.14)) ** 2 + ((yy - height * 0.5) / (height * 0.3)) ** 2
            < 1
        ] = 70
    img += np.random.default_rng(seed).normal(0, 6, img.shape)
    buf = io.BytesIO()
    Image.fromarray(np.clip(img, 0, 255).astype(np.uint8)).save(buf, format="PNG")
    return buf.getvalue()


def _run_ct(pipeline: CtTotalSegPipeline, volume: Path, workdir: Path) -> tuple[float, list[int]]:
    workdir.mkdir(parents=True)
    progress: list[int] = []
    t0 = time.perf_counter()
    pipeline.run_file(volume, {}, progress.append, workdir)
    return time.perf_counter() - t0, progress


@pytest.fixture(scope="module")
def watchdog() -> Watchdog:
    return Watchdog()


def test_xray_then_ct_rounds_in_one_process(tmp_path, watchdog):
    configure_processes()  # the start method production uses (forkserver on Linux)
    runner = TotalSegmentatorRunner("cpu")
    ct = CtTotalSegPipeline(runner)
    xray = CxrMultilabelPipeline("cpu")
    watchdog.arm(ROUND_BUDGET_S * 2, "warm-up (models, first CT)")
    ct.warmup()
    xray.warmup()
    volume = tmp_path / "torso.nii.gz"
    synthetic_torso(volume)
    seconds, _ = _run_ct(ct, volume, tmp_path / "warm")
    _log(f"warm ct: {seconds:.1f} s")

    times: list[float] = []
    with BackgroundLoad():
        for i in range(1, ROUNDS + 1):
            watchdog.arm(ROUND_BUDGET_S, f"round {i}")
            for k in range(XRAYS_PER_ROUND):
                xray.run(cxr_png(i * 10 + k), {"threshold": 0.0}, lambda _: None)  # heatmaps on
            seconds, progress = _run_ct(ct, volume, tmp_path / f"round{i}")
            assert progress == [20, 70, 90]
            times.append(seconds)
            _log(f"round {i}: ct {seconds:.1f} s")
    watchdog.disarm()
    _log(f"{len(times)}/{ROUNDS} rounds done, ct min {min(times):.1f} s, max {max(times):.1f} s")
    assert len(times) == ROUNDS


def test_largest_accepted_field_of_view_memory(tmp_path, watchdog):
    configure_processes()  # the start method production uses (forkserver on Linux)
    if not CGROUP_PEAK.is_file():
        pytest.skip(f"{CGROUP_PEAK} not available (cgroup v2 memory.peak needed)")
    runner = TotalSegmentatorRunner("cpu")
    ct = CtTotalSegPipeline(runner)
    xray = CxrMultilabelPipeline("cpu")
    watchdog.arm(FOV_BUDGET_S, "warm-up")
    ct.warmup()
    xray.warmup()  # the real worker's baseline: the X-ray model stays loaded

    scale = torso_scale_for_grid(MAX_GRID_VOXELS)
    grid = torso_grid_voxels(scale)
    assert 0.97 * MAX_GRID_VOXELS <= grid <= MAX_GRID_VOXELS
    volume = tmp_path / "large.nii.gz"
    synthetic_torso(volume, scale)

    watchdog.arm(FOV_BUDGET_S, "largest field of view")
    seconds, progress = _run_ct(ct, volume, tmp_path / "fov")
    watchdog.disarm()
    peak_gib = int(CGROUP_PEAK.read_text()) / GIB
    _log(
        f"fov grid {grid} voxels ({grid / MAX_GRID_VOXELS:.3f} of the cap), "
        f"peak {peak_gib:.2f} GiB, {seconds:.1f} s"
    )

    assert progress == [20, 70, 90]
    assert peak_gib <= CGROUP_LIMIT_GIB - HEADROOM_GIB, f"peak {peak_gib:.2f} GiB leaves < 0.5 GiB"
    assert 3 * seconds <= 900, f"{seconds:.0f} s is more than a third of the 900 s deadline"
