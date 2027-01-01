# pattern: Imperative Shell
"""`python -m proptest.one_test <fd> <seed> <test id>`: one property test, in
a process of its own that the gate started (`server_side.py`)."""
from __future__ import annotations

import os
import signal
import sys
import threading

import pytest

from proptest.server_core import NOT_RUN, PASSED


def _die_with_the_gate(fd: int) -> None:
    """The gate holds the other end of the pipe and never writes, so this
    read ends when the gate does, by SIGKILL too."""
    os.read(fd, 1)
    os.killpg(0, signal.SIGKILL)


class _Passes:
    def __init__(self) -> None:
        self.ids: list[str] = []

    def pytest_runtest_logreport(self, report: pytest.TestReport) -> None:
        if report.when == "call" and report.passed:
            self.ids.append(report.nodeid)


def main(argv: list[str]) -> int:
    fd, seed, test_id = argv
    threading.Thread(target=_die_with_the_gate, args=(int(fd),),
                     daemon=True).start()
    passes = _Passes()
    code = pytest.main(["-m", "proptest", "--no-cov", "-q",
                        f"--hypothesis-seed={seed}", test_id], plugins=[passes])
    if code != 0:
        return int(code)
    return PASSED if passes.ids == [test_id] else NOT_RUN


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
