"""What the input check costs one X-ray job: time and memory (real model, CI only).

Run in the container the worker runs in, e.g.
`docker run --rm --cpus 3 --memory 6g <test image> python -m pytest -q -s -m input_check
tests/test_input_check_cost.py`.

One process, one loaded model, 3 threads. The same pipeline runs jobs with the check switched off
(no statistics, no check call; the hooks stay registered but disabled and `run()` still takes
the pipeline lock) and on. Limits: at most +1 s per
job (median of 5) and at most +300 MB of resident memory (anonymous and file-backed together).
"""

from __future__ import annotations

import os
import statistics
import time

import pytest

from scripts import synthetic_inputs as si

xrv = pytest.importorskip("torchxrayvision")
torch = pytest.importorskip("torch")

pytestmark = [pytest.mark.slow, pytest.mark.input_check]

MAX_SECONDS = 1.0
MAX_MEGABYTES = 300
JOBS = 5
THREADS = 3
MB = 1024 * 1024


def _weights_cached() -> bool:
    url = xrv.models.model_urls["densenet121-res224-all"]["weights_url"]
    return os.path.exists(os.path.join(xrv.utils.get_cache_dir(), os.path.basename(url)))


if not _weights_cached():
    pytest.skip("xrv weights not cached (build the Docker image)", allow_module_level=True)


def rss_megabytes() -> tuple[float, float]:
    """(anonymous, file-backed) resident memory of this process, in MB."""
    values: dict[str, int] = {}
    with open("/proc/self/status", encoding="ascii") as handle:
        for line in handle:
            key, _, rest = line.partition(":")
            if key in ("RssAnon", "RssFile"):
                values[key] = int(rest.split()[0]) * 1024
    return values["RssAnon"] / MB, values["RssFile"] / MB


def timed_job(pipeline, data: bytes) -> float:
    """Seconds for one job. A checked job must carry a real outcome, so the "with" timing never
    measures a check that fell back to UNAVAILABLE; an unchecked job carries none."""
    start = time.perf_counter()
    output = pipeline.run(data, {"threshold": 0.5}, lambda _percent: None)
    seconds = time.perf_counter() - start
    if pipeline._checker is None:
        assert output.input_check is None
    else:
        assert output.input_check is not None
        assert output.input_check.status in ("OK", "WARNING"), output.input_check.to_payload()
    return seconds


def test_the_check_costs_at_most_one_second_and_300_mb_per_job():
    from worker.pipelines.cxr_multilabel import CxrMultilabelPipeline
    from worker.pipelines.input_check import default_checker

    torch.set_num_threads(THREADS)
    # the pipeline with the check off (the hooks are registered but disabled, `run()` takes the
    # lock); the memory baseline is taken after real jobs, before the statistics are loaded
    # and before any checked job has run
    pipeline = CxrMultilabelPipeline("cpu", check_input=False)
    pipeline.warmup()
    data = si.synthetic_cxr(1024, 1024)
    for _ in range(3):
        timed_job(pipeline, data)
    base_anon, base_file = rss_megabytes()

    checker = default_checker(CxrMultilabelPipeline.weights)
    checker.warmup()  # the statistics are read here

    def switch(on: bool) -> None:
        pipeline._checker = checker if on else None

    for on in (True, False, True, False):  # warm both paths
        switch(on)
        timed_job(pipeline, data)

    without: list[float] = []
    with_check: list[float] = []
    for _ in range(JOBS):  # alternate, so a slow minute hits both the same way
        switch(False)
        without.append(timed_job(pipeline, data))
        switch(True)
        with_check.append(timed_job(pipeline, data))
    anon, file = rss_megabytes()

    delta = statistics.median(with_check) - statistics.median(without)
    anon_delta, file_delta = anon - base_anon, file - base_file
    print(
        f"[input-check-cost] time {delta:+.2f} s "
        f"(without {statistics.median(without):.2f} s, with {statistics.median(with_check):.2f} s,"
        f" median of {JOBS}), anon {anon_delta:+.0f} MB, file {file_delta:+.0f} MB "
        f"(baseline anon {base_anon:.0f} MB, file {base_file:.0f} MB, {THREADS} threads)"
    )
    assert delta <= MAX_SECONDS, f"the check adds {delta:.2f} s per job (limit {MAX_SECONDS} s)"
    assert anon_delta + file_delta <= MAX_MEGABYTES, (
        f"the check adds {anon_delta + file_delta:.0f} MB (limit {MAX_MEGABYTES} MB)"
    )
