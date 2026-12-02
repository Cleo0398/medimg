from __future__ import annotations

import multiprocessing
import sys

import pytest

from worker.processes import configure_processes


@pytest.fixture
def restore_start_method():
    previous = multiprocessing.get_start_method(allow_none=True)
    yield
    if previous is not None:
        multiprocessing.set_start_method(previous, force=True)


@pytest.mark.skipif(sys.platform != "linux", reason="forkserver is POSIX only")
def test_forkserver_is_selected_with_an_empty_preload(restore_start_method, monkeypatch):
    import multiprocessing.forkserver as forkserver

    preloads: list[list[str]] = []
    monkeypatch.setattr(forkserver, "set_forkserver_preload", preloads.append)

    configure_processes()
    configure_processes()  # twice is fine

    assert multiprocessing.get_start_method() == "forkserver"
    assert preloads == [[], []]


def test_configure_processes_is_harmless_where_forkserver_is_missing(restore_start_method):
    configure_processes()  # must not raise on any platform
