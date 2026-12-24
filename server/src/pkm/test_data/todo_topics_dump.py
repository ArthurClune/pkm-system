# pattern: Imperative Shell
"""Dump the topic fixture for the web's topic rules:
uv run python -m pkm.test_data.todo_topics_dump \
    > ../shared/fixtures/todo_topics.json
web/src/todos/topics.ts must give each line and each list of todos the
topics that pkm.todo_topics does. Guarded by tests/test_todo_topics.py."""
from __future__ import annotations

import json
from itertools import groupby
from typing import Any, NamedTuple

from pkm.contracts.responses import (TodoGroup, TodoItem, TodoSection,
                                     TodosPayload)
from pkm.test_data.ids import canonical_title_of, page_id_of, uid_of
from pkm.todo_topics import line_topic, topic_key, topics_of

LINES = (
    "Work",
    "  Work\t",
    "> Work",
    ">  Work",
    "> > Work",
    "Work\nmore about it",
    "Work\rmore",
    "Work\u2028more",
    "\n\n Work\r\nmore",
    "[[Work]]",
    "[[Area/[[Nested]]]]",
    "[[Unclosed",
    "#Home",
    "#[[Some Project]]",
    "#[[ Some Project ]]",
    "Chores #home (#garden) [#shed]",
    "Learn C# and F#",
    "# not a tag",
    "##Work",
    "#",
    "a#b",
    "a\u00a0#b",
    "**Work**",
    "*Work*",
    "__Work__ ~~old~~ ^^now^^",
    "**#Work:**",
    "#**Work**",
    "Work:",
    "Work::",
    "Work :",
    "Work: :",
    "{Work:}",
    "Stage 1: build",
    "[the plan](https://example.com/a_(b))",
    "[the plan](((abcdef01)))",
    "See [the [[Plan]]](https://example.com) now",
    "[one [two] three](x)",
    "[a](x) and [b](y)",
    "[a](x",
    "[a] (x)",
    "[[a]](x)",
    "[](https://example.com)",
    "Work ![logo](/assets/x.png)",
    "[![logo](/assets/x.png)](https://example.com)",
    "![logo](/assets/x.png)",
    "> ![logo](/assets/x.png) Work",
    "R&D [core] | ops",
    "`code` and {braces}",
    "see {{[[TODO]]}} there",
    "((abcdef01))",
    "> ((abcdef01)) ",
    "about ((abcdef01))",
    "Work((abcdef01))now",
    "Work: ((abcdef01))",
    "see ((ab__cd__ef)) there",
    "((**abcdef01**)) Work",
    "((abcdef01)) ((abcdef02))",
    "**((abcdef01))**:",
    "about ((abc))",
    "((abc))",
    "{{query: {and: [[A]] [[B]]}}}",
    "{{[[table]]}}",
    "```python\nx = 1\n```",
    "``Work``",
    "",
    " \n ",
    "> ",
    "[[]]",
    "**",
    ":",
    "ÉTÉ 🌞 été",
    # where str.strip() and `\s` differ from trim() and JavaScript's `\s`
    "\x85Work\x85",
    "\x1cWork\x1f:\x1c",
    "\ufeffWork\ufeff",
    "a\x85#b",
    "a\x1c#b",
    "a#\x85b",
    "a\ufeff#b",
    "a #\ufeffb",
    "a \u2028#b\u2029",
)

NAMES = (
    "Work", "wORK", "ÉTÉ", "ΟΔΟΣ", "οδος", "ʕΣ", "aΣ\u0301", "Straße",
    "STRASSE", "İstanbul", "ISTANBUL", "ılık", "ǅ", "ŉ", "ﬁn", "\U00010400",
)


class Todo(NamedTuple):
    tag: str
    text: str = "{{TODO}} x"
    page: str = "TODO"
    section: str | None = None
    parent: str | None = None


LISTS: dict[str, tuple[Todo, ...]] = {
    "its own topic comes first": (
        Todo("tuid-a", "{{TODO | topic: Home}} x", "Shed Jobs", "Work"),
        Todo("tuid-b", "> {{[[TODO]] | due: 2026-12-25 | topic: a|b}} x"),
    ),
    "its own topic loses a tag mark, as a line does": (
        Todo("tuid-a", "{{TODO | topic: #Work}} x"),
        Todo("tuid-b", section="#Work"),
        Todo("tuid-c", "{{TODO | topic: Learn C#}} x"),
    ),
    "a line separator typed in a marker reads as a space": (
        Todo("tuid-a", "{{TODO | topic: Home\u2028Garden}} x"),
        Todo("tuid-b", section="Home Garden"),
    ),
    "an empty topic is none": (
        Todo("tuid-a", "{{TODO | topic: }} x", section="Work"),
        Todo("tuid-b", "{{TODO | topic: |}} x", section="Work"),
        Todo("tuid-c", "{{TODO | topic: \x85}} x", section="Work"),
        Todo("tuid-d", "{{TODO | topic: \ufeff}} x", section="Work"),
    ),
    "a block reference in a topic is no part of its name": (
        Todo("tuid-a", "{{TODO | topic: ((abcdef01))}} x", section="Work"),
        Todo("tuid-b", "{{TODO | topic: Home ((abcdef01))}} x"),
        Todo("tuid-c", page="Shed Jobs", section="Home ((abcdef02))"),
        Todo("tuid-d", page="Shed ((abcdef01))"),
    ),
    "a parent's topic reaches the todos nested under it": (
        Todo("tuid-a", "{{TODO | topic: Home}} x", section="Work"),
        Todo("tuid-b", section="Work", parent="tuid-a"),
        Todo("tuid-c", section="Work", parent="tuid-b"),
    ),
    "a nested todo's own topic comes before its parent's": (
        Todo("tuid-a", "{{TODO | topic: Home}} x"),
        Todo("tuid-b", "{{DOING | topic: Garden}} x", parent="tuid-a"),
        Todo("tuid-c", parent="tuid-b"),
        Todo("tuid-d", parent="tuid-a"),
    ),
    "a parent listed after its child still gives it a topic": (
        Todo("tuid-b", section="Work", parent="tuid-a"),
        Todo("tuid-a", "{{DONE | topic: Home}} x", section="Work"),
    ),
    "a parent not listed gives way to the section": (
        Todo("tuid-a", section="Work", parent="tuid-gone"),
        Todo("tuid-b", parent="tuid-gone"),
    ),
    "the line it is under": (
        Todo("tuid-a", page="Shed Jobs", section="**Roof**:"),
        Todo("tuid-b", page="Shed Jobs", section="[[Some Project]]"),
    ),
    "a line with no text gives way to the page": (
        Todo("tuid-a", page="Shed Jobs", section="![logo](/assets/x.png)"),
        Todo("tuid-b", page="Shed Jobs", section="{{query: [[A]]}}"),
        Todo("tuid-c", page="TODO", section="((abcdef01))"),
    ),
    "an ordinary page's title": (
        Todo("tuid-a", page="Shed Jobs"),
        Todo("tuid-b", page="Todo"),
        Todo("tuid-c", page="**Shed** | roof:"),
        Todo("tuid-d", page="(#1)"),
        Todo("tuid-e", page="{{x}}"),
    ),
    "TODO and a daily note give none": (
        Todo("tuid-a"),
        Todo("tuid-b", page="December 24th, 2026"),
        Todo("tuid-c", page="February 29th, 2028"),
    ),
    "a title that only looks like a daily note": (
        Todo("tuid-a", page="February 31st, 2026"),
        Todo("tuid-b", page="February 29th, 2027"),
        Todo("tuid-c", page="December 04th, 2026"),
        Todo("tuid-d", page="December 24st, 2026"),
        Todo("tuid-e", page="December 24th, 0026"),
        Todo("tuid-f", page="December 24th, 0000"),
        Todo("tuid-g", page="december 24th, 2026"),
    ),
    "spellings that differ in case are one topic, named as the first": (
        Todo("tuid-a", page="Errands", section="[[wORK]]"),
        Todo("tuid-b", "{{TODO | topic: Work}} x", "Errands"),
        Todo("tuid-c", page="Garden", section="work"),
        Todo("tuid-d", page="Garden", section="#GARDEN"),
        Todo("tuid-e", page="Garden"),
        Todo("tuid-f", section="ΟΔΟΣ"),
        Todo("tuid-g", section="οδος"),
    ),
    "the first spelling is by page title, whatever order the pages come in": (
        Todo("tuid-a", page="\U0001f33b Garden", section="WORK"),
        Todo("tuid-b", page="\uff21 Garden", section="work"),
        Todo("tuid-c", page="Shed", section="Work"),
        Todo("tuid-d", "{{DONE}} x", "Shed", "wORK"),
    ),
    "a loop of parents ends": (
        Todo("tuid-a", section="Work", parent="tuid-b"),
        Todo("tuid-b", section="Home", parent="tuid-a"),
        Todo("tuid-c", section="Work", parent="tuid-c"),
    ),
}


def _item(todo: Todo) -> TodoItem:
    return TodoItem(
        uid=uid_of(todo.tag), text=todo.text, created_at=None, updated_at=None,
        section=None if todo.section is None
        else TodoSection(uid=uid_of("tuid-line"), text=todo.section),
        parent=None if todo.parent is None else uid_of(todo.parent))


def _list(rule: str, todos: tuple[Todo, ...]) -> dict[str, Any]:
    groups = [TodoGroup(page_id=page_id_of(n), items=[_item(t) for t in items],
                        page_title=canonical_title_of(page))
              for n, (page, items) in enumerate(
                  groupby(todos, key=lambda t: t.page), 1)]
    topics = topics_of(TodosPayload(groups=groups, total=len(todos)))
    listed = [(item, g.page_title) for g in groups for item in g.items]
    return {
        "rule": rule,
        "entries": [{**item.model_dump(exclude={"created_at", "updated_at"}),
                     "page_title": page} for item, page in listed],
        "topics": [topics[item.uid] for item, _ in listed],
    }


def fixture() -> dict[str, list[dict[str, Any]]]:
    return {
        "lines": [{"text": t, "topic": line_topic(t)} for t in LINES],
        "keys": [{"name": n, "key": topic_key(n)} for n in NAMES],
        "lists": [_list(rule, todos) for rule, todos in LISTS.items()],
    }


def main() -> int:
    print(json.dumps(fixture(), indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
