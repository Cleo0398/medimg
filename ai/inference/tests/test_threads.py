from __future__ import annotations

import os

from worker.threads import JobThreads, ThreadPolicy, available_cpus


def policy(seg: int | None = None, cores: int = 4, torch_default: int | None = 3) -> ThreadPolicy:
    return ThreadPolicy(seg, cores=lambda: cores, torch_default=torch_default)


def test_ct_admin_setting_wins_over_seg_threads_and_cores():
    assert policy(seg=3).for_ct(2) == JobThreads(2, "admin", 2, 4, False)


def test_ct_without_admin_uses_seg_threads_then_cores():
    assert policy(seg=3).for_ct(None) == JobThreads(3, "SEG_THREADS", 3, 4, False)
    assert policy(seg=None).for_ct(None) == JobThreads(4, "cores", 4, 4, False)


def test_xray_uses_admin_or_torch_default_never_seg_threads():
    p = policy(seg=3, torch_default=2)
    assert p.for_xray(None) == JobThreads(2, "torchDefault", 2, 4, False)
    assert p.for_xray(1) == JobThreads(1, "admin", 1, 4, False)


def test_admin_value_above_the_cores_is_capped_and_flagged():
    got = policy(cores=3).for_ct(64)
    assert (got.count, got.source, got.requested, got.capped) == (3, "admin", 64, True)
    assert policy(cores=3).for_xray(64).count == 3


def test_seg_threads_and_torch_default_are_capped_too():
    assert policy(seg=8, cores=3).for_ct(None) == JobThreads(3, "SEG_THREADS", 8, 3, True)
    assert policy(cores=3, torch_default=16).for_xray(None) == JobThreads(
        3, "torchDefault", 16, 3, True
    )


def test_cores_are_read_on_every_call():
    cores = [4]
    p = ThreadPolicy(None, cores=lambda: cores[0], torch_default=2)
    assert p.for_ct(8).count == 4
    cores[0] = 2
    assert p.for_ct(8).count == 2


def test_next_job_is_the_ct_count():
    assert policy(seg=3).next_job(None) == 3
    assert policy(cores=3).next_job(64) == 3
    assert policy().next_job(1) == 1


def test_available_cpus_rounds_the_cgroup_quota_up(tmp_path):
    cpu_max = tmp_path / "cpu.max"
    cpu_max.write_text("300000 100000")
    assert available_cpus(cpu_max) == 3
    cpu_max.write_text("250000 100000")
    assert available_cpus(cpu_max) == 3


def test_available_cpus_without_a_quota_falls_back_to_the_cores(tmp_path):
    expected = (
        len(os.sched_getaffinity(0)) if hasattr(os, "sched_getaffinity") else (os.cpu_count() or 1)
    )
    cpu_max = tmp_path / "cpu.max"
    cpu_max.write_text("max 100000")
    assert available_cpus(cpu_max) == max(1, expected)
    assert available_cpus(tmp_path / "missing") == max(1, expected)
