"""How the worker starts child processes.

The worker is multi-threaded (heartbeat, health server, watchdog), and `fork` from a threaded
process can deadlock a child on a lock another thread held at that moment. Libraries that start
helper processes (nnU-Net's multiprocessing) must therefore go through a fork server, which is a
small single-threaded process started before any thread or model exists.
"""

from __future__ import annotations

import multiprocessing


def configure_processes() -> None:
    """Select the `forkserver` start method; call once, first thing in `main()`.

    The empty preload keeps the fork server small: no torch or numpy is imported into it.
    Platforms without `forkserver` (Windows, local tests) keep their default.
    """
    if "forkserver" not in multiprocessing.get_all_start_methods():
        return
    multiprocessing.set_start_method("forkserver", force=True)
    multiprocessing.set_forkserver_preload([])
