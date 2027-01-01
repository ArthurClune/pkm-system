import pytest

from proptest.server_core import (PASSED, collected_ids, repeat_command,
                                  verdict)


def test_collected_ids_are_the_lines_before_the_count():
    out = ("tests/props/test_a.py::test_x\n"
           "tests/props/test_a.py::test_y[a b]\n"
           "\n"
           "2/9 tests collected (7 deselected) in 0.31s\n")
    assert collected_ids(out) == ["tests/props/test_a.py::test_x",
                                  "tests/props/test_a.py::test_y[a b]"]


def test_a_warning_that_names_a_test_is_no_test():
    out = ("tests/props/test_a.py::test_x\n\n"
           "=== warnings summary ===\n"
           "tests/props/test_a.py::test_x\n  a warning\n")
    assert collected_ids(out) == ["tests/props/test_a.py::test_x"]


def test_nothing_collected():
    assert collected_ids("\nno tests collected (9 deselected) in 0.2s\n") == []


def test_only_the_passed_code_reads_as_a_pass():
    assert verdict(PASSED) == "passed"
    assert [c for c in range(-64, 256) if verdict(c) == "passed"] == [PASSED]


@pytest.mark.parametrize(("code", "said"), [
    (1, "FAILED"), (0, "DID NOT RUN"), (4, "DID NOT RUN"), (5, "DID NOT RUN"),
    (-9, "KILLED by SIGKILL"), (-11, "KILLED by SIGSEGV"),
    (-200, "KILLED by signal 200"), (3, "ENDED with exit code 3")])
def test_verdict(code, said):
    assert verdict(code) == said


def test_repeat_command_quotes_the_id_for_a_shell():
    assert repeat_command("tests/props/test_a.py::test_x", 42) == (
        "proptest/check.sh server --seed 42 --test tests/props/test_a.py::test_x")
    assert repeat_command("t.py::test_y[a b]", 0).endswith("--test 't.py::test_y[a b]'")
