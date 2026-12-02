"""`python -m worker.dump_stacks`: ask every process that handles SIGUSR1 for its stacks.

For CI and for a person on a stuck container (`docker exec <c> python -m worker.dump_stacks`);
processes without a handler (a shell, a fresh interpreter) are left alone, since SIGUSR1 would
end them.
"""

from __future__ import annotations

import os
import signal

from worker import diagnostics


def main() -> int:
    sigusr1 = getattr(signal, "SIGUSR1", None)
    if sigusr1 is None:
        return 0
    for pid in diagnostics.stack_dump_pids():
        if pid == os.getpid():
            continue
        try:
            os.kill(pid, sigusr1)
        except OSError:
            continue
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
