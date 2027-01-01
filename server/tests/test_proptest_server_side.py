"""The server side of proptest/check.sh, run on toy suites: one process for
each test, and a pass only when every collected test passed."""
import os
import re
import signal
import subprocess
import sys
import time
from collections.abc import Generator
from contextlib import contextmanager, suppress
from pathlib import Path

import pytest

from proptest import run
from proptest.server_side import run_server

TOOLING = Path(__file__).resolve().parents[1] / "tooling"
GOOD = "def test_good(): pass\n"


@pytest.fixture()
def suite(tmp_path):
    """Writes a suite of marked tests and returns its directory."""
    (tmp_path / "pytest.ini").write_text("[pytest]\nmarkers = proptest: x\n")

    def write(body: str, name: str = "test_toy.py") -> Path:
        (tmp_path / name).write_text(
            "import os, signal, time\nimport pytest\n"
            "pytestmark = pytest.mark.proptest\n" + body)
        return tmp_path
    return write


def _gone(pid: int) -> bool:
    for _ in range(100):
        try:
            os.kill(pid, 0)
        except ProcessLookupError:
            return True
        time.sleep(0.1)
    return False


def _written(path: Path) -> str:
    for _ in range(200):
        if path.exists() and path.read_text():
            return path.read_text()
        time.sleep(0.1)
    raise AssertionError(f"{path} was never written")


def test_every_test_passes(suite, capfd):
    cwd = suite(GOOD + "def test_also(): pass\n")
    assert run_server(cwd, 5, 2, ".") == 0
    out = capfd.readouterr().out
    assert "2 tests, 2 at a time, seed 5" in out
    assert out.count("passed") >= 2


def test_a_failure_shows_its_whole_output_and_how_to_repeat_it(suite, capfd):
    cwd = suite(GOOD + (
        "from hypothesis import given, strategies as st\n"
        "@given(st.integers())\n"
        "def test_bad(n): assert n < 1000\n"))
    assert run_server(cwd, 5, 2, ".") == 1
    out = capfd.readouterr().out
    assert "Failing test case: test_bad(" in out and "n=1000" in out
    assert ("proptest/check.sh server --seed 5 --test test_toy.py::test_bad"
            in out)


def test_a_run_with_no_seed_draws_one_and_names_it(suite, capfd):
    cwd = suite("def test_bad(): assert False\n")
    seeds = set()
    for _ in range(2):
        assert run_server(cwd, None, 2, ".") == 1
        out = capfd.readouterr().out
        (seed,) = set(re.findall(r"seed (\d+)", out))
        assert f"server --seed {seed} --test" in out
        seeds.add(seed)
    assert len(seeds) == 2


@pytest.mark.parametrize(("body", "said"), [
    ("os.kill(os.getpid(), signal.SIGKILL)", "KILLED by SIGKILL"),
    ("os._exit(0)", "DID NOT RUN"),
    ("pytest.skip('no')", "DID NOT RUN"),
    ("os._exit(3)", "ENDED with exit code 3"),
])
def test_a_test_that_did_not_finish_fails_the_run(suite, capfd, body, said):
    cwd = suite(GOOD + f"def test_odd():\n    {body}\n")
    assert run_server(cwd, 5, 2, ".") == 1
    assert said in capfd.readouterr().out


def test_an_expected_failure_is_no_pass(suite):
    cwd = suite("@pytest.mark.xfail\ndef test_odd(): assert False\n")
    assert run_server(cwd, 5, 2, ".") == 1


def test_a_suite_that_does_not_import_fails_the_run(suite, capfd):
    suite("import no_such_module\n", "test_broken.py")
    assert run_server(suite(GOOD), 5, 2, ".") == 1
    assert "no_such_module" in capfd.readouterr().out


def test_no_test_at_all_fails_the_run(suite):
    cwd = suite("")
    assert run_server(cwd, 5, 2, ".") == 1


def test_an_unmarked_test_is_not_run(suite, capfd):
    cwd = suite(GOOD)
    (cwd / "test_plain.py").write_text("def test_plain(): assert False\n")
    assert run_server(cwd, 5, 2, ".") == 0


def test_one_test_runs_when_named(suite, capfd):
    cwd = suite(GOOD + "def test_bad(): assert False\n")
    assert run_server(cwd, 5, 2, "test_toy.py::test_good") == 0
    assert "1 test," in capfd.readouterr().out


def test_no_more_than_jobs_run_at_once(suite, tmp_path):
    log = tmp_path / "log"
    log.mkdir()
    body = "".join(
        f"def test_{i}():\n"
        f"    open({str(log)!r} + '/{i}', 'w').close()\n"
        f"    seen = len(os.listdir({str(log)!r}))\n"
        f"    time.sleep(0.5)\n"
        f"    os.remove({str(log)!r} + '/{i}')\n"
        f"    assert seen <= 2\n" for i in range(5))
    assert run_server(suite(body), 5, 2, ".") == 0


def test_a_test_draws_the_same_alone_and_beside_others(suite, tmp_path):
    log = tmp_path / "draws"
    cwd = suite(
        "from hypothesis import given, settings, strategies as st\n"
        f"LOG = {str(log)!r}\n" + "".join(
            f"@settings(database=None)\n@given(st.integers(), st.text())\n"
            f"def test_{name}(n, s):\n"
            f"    with open(LOG + '_{name}', 'a') as f: print((n, s), file=f)\n"
            for name in ("a", "b")))

    def draws() -> str:
        path = tmp_path / "draws_b"
        text = path.read_text()
        path.unlink()
        return text

    assert run_server(cwd, 5, 2, ".") == 0
    beside = draws()
    assert run_server(cwd, 5, 1, "test_toy.py::test_b") == 0
    assert draws() == beside
    assert run_server(cwd, 6, 1, "test_toy.py::test_b") == 0
    assert draws() != beside


# A shell starts a background job with SIGINT ignored, and what it starts
# inherits that, so the gate under test asks for Python's own handler.
GATE = ("import signal, sys; from pathlib import Path\n"
        "signal.signal(signal.SIGINT, signal.default_int_handler)\n"
        "from proptest.server_side import run_server\n"
        "run_server(Path(sys.argv[1]), 5, 2, '.')\n")
SLEEPS = "time.sleep(60)"
# A match that takes hours and lets no other thread of its process run.
HOLDS_THE_GIL = "__import__('re').match('(a|a)*b', 'a' * 60)"


@contextmanager
def _gate_on_a_long_test(
        suite, script: str, body: str) -> Generator[tuple[subprocess.Popen, int]]:
    """The gate (or its parent) and the pid of the test it is running."""
    pid_file = suite("").joinpath("pid")
    cwd = suite(f"def test_long():\n    with open({str(pid_file)!r}, 'w') as f:\n"
                f"        f.write(str(os.getpid()))\n    {body}\n")
    gate = subprocess.Popen(
        [sys.executable, "-c", script, str(cwd)],
        env={**os.environ, "PYTHONPATH": str(TOOLING)},
        stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    pid = int(_written(pid_file))
    try:
        yield gate, pid
    finally:
        with suppress(ProcessLookupError):
            os.kill(pid, signal.SIGKILL)


@pytest.mark.parametrize(("sig", "body"), [
    (signal.SIGINT, SLEEPS), (signal.SIGINT, HOLDS_THE_GIL),
    (signal.SIGTERM, SLEEPS), (signal.SIGKILL, SLEEPS)])
def test_no_test_outlives_the_gate(suite, sig, body):
    with _gate_on_a_long_test(suite, GATE, body) as (gate, pid):
        gate.send_signal(sig)
        assert gate.wait(timeout=20) != 0
        assert _gone(pid)


def test_no_test_outlives_the_gates_own_parent(suite):
    """`uv run` stands between check.sh and the gate, and a SIGKILL to it
    reaches nobody else."""
    script = ("import subprocess, sys\n"
              f"subprocess.run([sys.executable, '-c', {GATE!r}, sys.argv[1]])\n")
    with _gate_on_a_long_test(suite, script, SLEEPS) as (parent, pid):
        parent.kill()
        parent.wait(timeout=20)
        assert _gone(pid)


def test_check_sh_passes_the_servers_options_on(monkeypatch):
    seen = []
    monkeypatch.setattr(run, "run_server", lambda *a: seen.append(a[1:]) or 0)
    assert run.main(["server"]) == 0
    assert run.main(["server", "--seed", "3", "--jobs", "2",
                     "--test", "tests/props/test_x.py::test_y"]) == 0
    assert seen == [(None, run.DEFAULT_JOBS, "tests/props"),
                    (3, 2, "tests/props/test_x.py::test_y")]


@pytest.mark.parametrize("argv", [["web", "--test", "x"], ["auto", "--test", "x"]])
def test_test_is_server_only(argv, capsys):
    assert run.main(argv) == 2
    assert "--test is server only" in capsys.readouterr().err


@pytest.mark.parametrize("jobs", ["0", "-1", "x"])
def test_jobs_is_a_count(jobs):
    with pytest.raises(SystemExit):
        run.main(["server", "--jobs", jobs])


def test_a_side_killed_by_a_signal_fails_the_gate(monkeypatch):
    monkeypatch.setattr(run, "_run_web", lambda *a: -9)
    assert run.main(["web"]) == 1
