# pattern: Functional Core
"""Decisions for the server side of the property gate: which tests there
are, how each one ended, and how to repeat it."""
from __future__ import annotations

import shlex
import signal
from itertools import takewhile

# A test's process ends with PASSED only after pytest has reported that test
# passed. 0 would not do: a process that stops early can end with it too.
PASSED = 64
NOT_RUN = 65
# pytest's own codes for an id it cannot find and for no test selected
_NO_SUCH_TEST, _NO_TESTS = 4, 5


def collected_ids(output: str) -> list[str]:
    """The ids in `pytest --collect-only -q` output, in its order: one on
    each line, up to a blank line."""
    return list(takewhile(str.strip, output.splitlines()))


def verdict(code: int) -> str:
    """How a test's process ended, from its exit code."""
    if code == PASSED:
        return "passed"
    if code == 1:
        return "FAILED"
    if code in (0, NOT_RUN, _NO_SUCH_TEST, _NO_TESTS):
        return "DID NOT RUN"
    if code < 0:
        try:
            return f"KILLED by {signal.Signals(-code).name}"
        except ValueError:
            return f"KILLED by signal {-code}"
    return f"ENDED with exit code {code}"


def repeat_command(test_id: str, seed: int) -> str:
    return (f"proptest/check.sh server --seed {seed} "
            f"--test {shlex.quote(test_id)}")
