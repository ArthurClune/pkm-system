# pattern: Imperative Shell
"""Dump the todo-marker parity fixture for the web's todo grammar:
uv run python -m pkm.todo_parity_dump \
    > ../shared/fixtures/todo_parity.json
web/src/grammar/todo.ts and todoTopic.ts must read, and rewrite, exactly as
pkm.todo does.
Guarded by tests/test_todo_parity_fixture.py."""
from __future__ import annotations

import datetime
import json
from typing import Any

from pkm.todo import (
    TodoState, parse_marker, topic_value, with_due, with_state, with_topic)

DUE = datetime.date(2026, 12, 25)
TOPIC = "Work"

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
    "{{TODO | topic: Work}} x",
    "{{TODO | due: 2026-12-25 | topic: Home}} x",
    "> {{[[TODO]] | topic: A | x: 1}} y",
    "{{TODO | topic: }} x",
    "{{TODO | topic: | topic: A}} x",
    "{{TODO | a: b | topic: | c | topic: A}} x",
    "{{TODO | topic}} x",
    "{{TODO | TOPIC :  Two words  }} x",
    "{{TODO | topic: a: b}} x",
    "{{TODO | topic: A | a: b | topic: B}} x",
    "{{TODO | topic: A | topic: }} x",
    "{{TODO | due: 2026-12-25 |}} y",
    "{{TODO | a: b | due: 2026-12-25 | c}} x",
    "{{TODO | topic: x\x85}} x",
    "{{TODO | topic: \ufeff}} x",
    "{{TODO | topic\x85: A}} x",
    "{{TODO | topic\ufeff: A}} x",
    "{{TODO | topic: #Work}} x",
    "{{TODO | topic: Home\u2028Garden}} x",
    "{{TODO | topic: Home\rGarden}} x",
    "{{TODO | topic: ((abcdef01))}} x",
)

# names a caller asks for, where the two sides could clean them differently
NAMES = (
    "Work",
    "  Two   words ",
    "R&D [core] | ops",
    "a{b}c`d`e\nf|g",
    "",
    " [|] ",
    "\ta\t\tb\t",
    "\x85a\xa0",
    "\ufeffa\ufeff",
    "a\r\nb",
    "a\rb",
    "a\x0bb",
    "a\x0cb",
    "a\x1cb",
    "a\x1db",
    "a\x1eb",
    "a\x85b",
    "a\u2028b",
    "a\u2029b",
    # these two break no line
    "a\x1fb",
    "a\u200bb",
    "#Work",
    "#[[Some Project]]",
    "Chores #home (#garden) [#shed] a|#b",
    "Learn C# and F#",
    "# x",
    "##Work",
    "#",
    "#[#a",
    "a\x85#b",
    "a\ufeff#b",
    "a #\ufeffb",
    "#\u2028b",
    "((abcdef01))",
    "about ((abcdef01)) and ((abcdef02))",
    "a((abcdef01))b",
    "((abcdef01))#b",
    "((#abcdef01)) (#(abcdef01)) (#(#abcdef01))",
    "((abc)) ((ab cdef01)) (abcdef01)",
    "(([abcdef01]))",
)


def _case(text: str) -> dict[str, Any]:
    marker = parse_marker(text)
    due = marker.due if marker else None
    return {
        "text": text,
        "state": marker.state if marker else None,
        "due": due.isoformat() if due else None,
        "topic": marker.topic if marker else None,
        "with_state": {
            **{state: with_state(text, state) for state in STATES},
            "plain": with_state(text, None),
        },
        "with_due": with_due(text, DUE),
        "without_due": with_due(text, None),
        "with_topic": with_topic(text, TOPIC),
        "without_topic": with_topic(text, None),
    }


def fixture() -> dict[str, list[dict[str, Any]]]:
    return {
        "cases": [_case(t) for t in TEXTS],
        "topic_values": [{"name": n, "value": topic_value(n)} for n in NAMES],
    }


def main() -> int:
    print(json.dumps(fixture(), indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
