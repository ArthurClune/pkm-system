# pattern: Imperative Shell
"""The server side of the property gate: each test in tests/props in a
process of its own, several at once."""
from __future__ import annotations

import os
import random
import signal
import subprocess
import sys
import tempfile
import time
from collections import deque
from collections.abc import Callable, Sequence
from dataclasses import dataclass
from pathlib import Path

from proptest.server_core import (NOT_RUN, PASSED, collected_ids,
                                  repeat_command, verdict)

# Leaves more than half of a 10-core machine to other sessions. More would
# gain little: a run is never shorter than its longest test.
DEFAULT_JOBS = 4
_POLL_S = 0.1


@dataclass(frozen=True)
class _Running:
    test_id: str
    process: subprocess.Popen[bytes]
    output: Path
    started: float


def _say(text: str) -> None:
    print(text, flush=True)


def _env() -> dict[str, str]:
    return {**os.environ, "HYPOTHESIS_PROFILE": "merge",
            "PYTHONPATH": str(Path(__file__).resolve().parents[1]),
            # a killed process keeps what it printed
            "PYTHONUNBUFFERED": "1"}


def _collect(cwd: Path, target: str) -> list[str] | None:
    """The ids of the property tests in `target`, or None once it has said
    why there are none."""
    found = subprocess.run(
        [sys.executable, "-m", "pytest", "-m", "proptest", "--no-cov", "-q",
         "--collect-only", target],
        cwd=cwd, env=_env(), stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
        text=True, check=False)
    ids = collected_ids(found.stdout)
    if found.returncode == 0 and ids:
        return ids
    _say(f"{found.stdout}\nserver: could not collect the tests in {target}")
    return None


def _run_each(ids: Sequence[str], jobs: int, seed: int, cwd: Path, logs: Path,
              ended: Callable[[_Running, int], None]) -> None:
    """Run every test, `jobs` at once, and call `ended` with each one's exit
    code. However this process ends, no test outlives it. A test in a session
    of its own never sees the terminal's Ctrl-C, so `finally` kills it. After
    a signal that skips `finally`, the closed pipe makes the test kill itself
    (`one_test.py`), once no C call such as a regex match holds its GIL."""
    waiting = deque(enumerate(ids))
    running: list[_Running] = []
    parent = os.getppid()
    read_end, write_end = os.pipe()
    try:
        while waiting or running:
            while waiting and len(running) < jobs:
                n, test_id = waiting.popleft()
                output = logs / f"{n}.log"
                with output.open("wb") as out:
                    process = subprocess.Popen(
                        [sys.executable, "-m", "proptest.one_test",
                         str(read_end), str(seed), test_id],
                        cwd=cwd, env=_env(), stdout=out,
                        stderr=subprocess.STDOUT, pass_fds=(read_end,),
                        start_new_session=True)
                running.append(_Running(test_id, process, output, time.monotonic()))
            time.sleep(_POLL_S)
            if os.getppid() != parent:
                raise SystemExit("server: whoever started this run is gone")
            for test in list(running):
                code = test.process.poll()
                if code is not None:
                    running.remove(test)
                    ended(test, code)
    finally:
        for test in running:
            if test.process.poll() is None:
                os.killpg(test.process.pid, signal.SIGKILL)
                test.process.wait()
        os.close(read_end)
        os.close(write_end)


def run_server(cwd: Path, seed: int | None, jobs: int, target: str) -> int:
    """0 when every property test in `target` ran and passed, else 1."""
    if seed is None:
        # Chosen here, so that a reach floor's failure names its seed too:
        # Hypothesis prints one only for failures inside a property.
        seed = random.getrandbits(32)
    ids = _collect(cwd, target)
    if ids is None:
        return 1
    started = time.monotonic()
    _say(f"server: {len(ids)} test{'s' if len(ids) != 1 else ''}, "
         f"{jobs} at a time, seed {seed}")
    codes = dict.fromkeys(ids, NOT_RUN)

    def ended(test: _Running, code: int) -> None:
        codes[test.test_id] = code
        seconds = time.monotonic() - test.started
        _say(f"{seconds:6.1f} s  {verdict(code)}  {test.test_id}")
        if code != PASSED:
            _say(test.output.read_text(errors="replace"))
            _say(f"repeat it: {repeat_command(test.test_id, seed)}\n")

    with tempfile.TemporaryDirectory(prefix="pkm-proptest-run-") as logs:
        _run_each(ids, jobs, seed, cwd, Path(logs), ended)
    bad = [i for i in ids if codes[i] != PASSED]
    _say(f"server: {len(ids) - len(bad)} of {len(ids)} passed in "
         f"{time.monotonic() - started:.0f} s, seed {seed}")
    for test_id in bad:
        _say(f"  {verdict(codes[test_id])}  {repeat_command(test_id, seed)}")
    return 1 if bad else 0
