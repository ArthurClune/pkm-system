"""The committed shared/fixtures/todo_parity.json must match what pkm.todo
gives each text; the web's todo grammar replays the same file. Regenerate
with `uv run python -m pkm.regen`."""
import json
from pathlib import Path

from pkm.todo_parity_dump import fixture

FIXTURE = (Path(__file__).resolve().parents[2]
           / "shared" / "fixtures" / "todo_parity.json")


def test_committed_todo_fixture_is_current():
    assert FIXTURE.exists(), f"missing fixture: {FIXTURE}"
    assert json.loads(FIXTURE.read_text()) == fixture(), (
        "stale fixture: run `uv run python -m pkm.regen`")


def test_the_fixture_pins_where_python_and_javascript_could_differ():
    cases = json.loads(FIXTURE.read_text())["cases"]
    due = {c["text"]: c["due"] for c in cases}
    # U+0085 is whitespace to str.strip() and not to trim(); U+FEFF is the
    # reverse.
    assert due["{{TODO | due: 2026-12-25\x85}} x"] == "2026-12-25"
    assert due["{{TODO | due: 2026-12-25\ufeff}} x"] is None
    assert set(cases[0]["with_state"]) == {
        "TODO", "DOING", "WAITING", "DONE", "plain"}
