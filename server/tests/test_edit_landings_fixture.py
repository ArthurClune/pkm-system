"""The committed shared/fixtures/edit_landings.json must match what the server
makes of each edit; the sync property's model of a block replays the same file.
Regenerate with `uv run python -m pkm.regen`."""
import json
from pathlib import Path

from proptest.edit_landings_dump import fixture

FIXTURE = (Path(__file__).resolve().parents[2]
           / "shared" / "fixtures" / "edit_landings.json")


def test_committed_edit_landings_fixture_is_current():
    assert FIXTURE.exists(), f"missing fixture: {FIXTURE}"
    assert json.loads(FIXTURE.read_text()) == fixture(), (
        "stale fixture: run `uv run python -m pkm.regen`")
