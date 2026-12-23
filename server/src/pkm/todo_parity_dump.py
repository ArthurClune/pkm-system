# pattern: Imperative Shell
"""Dump the todo-marker parity fixture for the web's todo grammar:
uv run python -m pkm.todo_parity_dump \
    > ../shared/fixtures/todo_parity.json
web/src/grammar/todo.ts must read, and rewrite, exactly as pkm.todo does.
Guarded by tests/test_todo_parity_fixture.py."""
from __future__ import annotations

import datetime
import json
from typing import Any

from pkm.todo import TodoState, parse_marker, with_due, with_state

DUE = datetime.date(2026, 12, 25)

STATES: tuple[TodoState, ...] = ("TODO", "DOING", "WAITING", "DONE")

TEXTS = (
    "{{TODO}} x",
    "{{DOING}} x",
    "{{WAITING}} x",
    "{{DONE}} x",
    "{{TODO | due: 2026-12-25}} x",
    "> {{WAITING | due: 2026-12-25}} x",
    "{{[[TODO]] | due: 2026-12-25}} x",
    "{{TODO   |   DUE:   2026-12-25  }} x",
    "{{TODO | due: 2026-02-30}} x",
    "{{TODO | due: 25 Dec}} x",
    "{{TODO | colour: red}} x",
    "{{TODO | }} x",
    "{{TODO | due: 2026-12-25 | due: nope}} x",
    "{{TODO|due: 2026-12-25}} x",
    "{{TODO | due: [[A]]}} x",
    "{{TODO | due: 2026-12-25",
    "{{[[TODO]] | a: b}} x",
    "{{[[TODO]]}} x",
    "{{[[DONE]]}} x",
    "{{[[DOING]]}} x",
    "> {{TODO | due: 2026-12-25}} x",
    "> {{TODO}} x",
    "{{TODO | due: 2026-01-01 | a: b}} x",
    "{{TODO | due: nope | a: b | due: x}} x",
    "> {{[[DONE]] | due: 2026-12-25}} x",
    "{{TODO   |   a: b}} x",
    "{{TODO | a: b}} x",
    "{{TODO | x |}} y",
    "{{[[TODO}} x",
    "{{TODO]]}} x",
    "{{DONE}}x",
    "{{TODO}}",
    "{{TODO | due: 2026-12-25\x85}} x",
    "{{TODO | due: 2026-12-25\ufeff}} x",
    "{{TODO | due: 2026-01-01 | due: 2026-02-02}} x",
    "{{TODO | a: b | due: 2026-01-01}} x",
    "{{TODO | due: 2026-12-25x}} x",
    "{{TODO | due: 12026-12-25}} x",
    "{{TODO | due: 0999-01-01}} x",
    "{{TODO\t| due: 2026-12-25}} x",
    "{{TODO | a: `b` | due: 2026-12-25}} x",
    "{{TODO | a: b\nc | due: 2026-12-25}} x",
    "{{TODO | a: { | due: 2026-12-25}} x",
    "{{todo}} x",
    ">{{TODO}} x",
    "{{TODO | a|due: 2026-12-25}} x",
    "{{TODO | due\x85: 2026-12-25}} x",
    "{{TODO | due\ufeff: 2026-12-25}} x",
    "> quoted",
    "plain",
    " {{TODO}} x",
    "see {{TODO}} x",
    "",
)


def _case(text: str) -> dict[str, Any]:
    marker = parse_marker(text)
    due = marker.due if marker else None
    return {
        "text": text,
        "state": marker.state if marker else None,
        "due": due.isoformat() if due else None,
        "with_state": {
            **{state: with_state(text, state) for state in STATES},
            "plain": with_state(text, None),
        },
        "with_due": with_due(text, DUE),
        "without_due": with_due(text, None),
    }


def fixture() -> dict[str, list[dict[str, Any]]]:
    return {"cases": [_case(t) for t in TEXTS]}


def main() -> int:
    print(json.dumps(fixture(), indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
