"""Imported by every Python interpreter of the worker image (`PYTHONPATH=/app`): the worker, the
fork server, nnU-Net's helper processes and the health check.

SIGUSR1 dumps the stacks of all threads to stderr. Without a handler its default action ends the
process, so a helper that was asked for its stacks would die instead of showing where it hangs.
"""

import contextlib
import faulthandler
import signal
import sys

if hasattr(signal, "SIGUSR1") and sys.__stderr__ is not None:
    with contextlib.suppress(OSError, RuntimeError, ValueError):  # no usable stderr: no dump
        faulthandler.register(signal.SIGUSR1, file=sys.__stderr__, all_threads=True, chain=False)
