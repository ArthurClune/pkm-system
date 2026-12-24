# pattern: Functional Core
"""Which topic each todo has. The first of these that gives one:

1. its own `topic:`, or that of the nearest todo above it that has one
2. the line it is under (`section`)
3. its page's title, unless that is TODO or a daily note

web/src/todos/topics.ts must answer the same, held to it by
shared/fixtures/todo_topics.json. A topic depends on other todos, so it is
worked out before any filter takes some of them away."""
from __future__ import annotations

import re
from collections.abc import Mapping
from typing import ClassVar

from pydantic import Field

from pkm.contracts.daily import date_for_title
from pkm.contracts.ops import BlockUid, PageId
from pkm.contracts.responses import StrictModel, TodoItem, TodosPayload
from pkm.contracts.titles import CanonicalTitle
from pkm.planning import TODO_PAGE
from pkm.todo import parse_marker, topic_value, without_block_refs
from pkm.todo_list import keep_todos

# A markdown link's label and destination, with the brackets and parens that
# a wiki link in the one and a file name in the other can hold.
_LINK = (r"\[(?!\[)([^\[\]]*(?:(?:\[\[[^\[\]]*\]\]|\[[^\[\]]*\])[^\[\]]*)*)\]"
         r"\([^()]*(?:\([^()]*(?:\([^()]*\)[^()]*)*\)[^()]*)*\)")
_IMAGE_RE = re.compile("!" + _LINK)
_LINK_RE = re.compile(_LINK)
_MARKS_RE = re.compile(r"\[\[|\]\]|\*\*|__|~~|\^\^")


def line_topic(text: str) -> str | None:
    """The topic a line of an outline names: its first line of text without
    its links' brackets, tag marks, emphasis and block references, or None
    when it has no text of its own."""
    line = text.strip().split("\n", 1)[0].removeprefix("> ").strip()
    if line.startswith(("{{", "```", "![")):
        return None
    line = _LINK_RE.sub(r"\1", _IMAGE_RE.sub("", line))
    # before the marks: a uid can hold the `__` of emphasis
    line = _MARKS_RE.sub("", without_block_refs(line))
    return (topic_value(line) or "").rstrip(":").strip() or None


def topic_key(name: str) -> str:
    """`name` for comparing without case. Letter by letter: in a whole word
    Python and JavaScript can disagree on which sigma is the last letter."""
    return "".join(ch.upper().lower() for ch in name)


def _own_topic(text: str) -> str | None:
    marker = parse_marker(text)
    return topic_value(marker.topic) if marker and marker.topic else None


def _page_topic(title: CanonicalTitle) -> str | None:
    """A page names the topic that a line linking to it does."""
    if title == TODO_PAGE or date_for_title(title) is not None:
        return None
    return line_topic(f"[[{title}]]")


def topics_of(payload: TodosPayload) -> dict[BlockUid, str | None]:
    """Each todo's topic. Names that differ only in case are one topic,
    spelled as the first todo that has it spells it, by page title and then
    in the order given."""
    listed: dict[BlockUid, tuple[TodoItem, CanonicalTitle]] = {
        item.uid: (item, group.page_title)
        for group in sorted(payload.groups, key=lambda g: g.page_title)
        for item in group.items}
    names: dict[BlockUid, str | None] = {}
    for uid in listed:
        # the todos from this one up to the one that settles the topic
        chain: dict[BlockUid, None] = {}
        above: BlockUid | None = uid
        name: str | None = None
        while above is not None:
            if above in names:
                name = names[above]
                break
            chain[above] = None
            item, title = listed[above]
            name = _own_topic(item.text)
            if name is not None:
                break
            # a parent met before is a corrupt loop
            above = (item.parent if item.parent in listed
                     and item.parent not in chain else None)
            if above is None:
                name = ((line_topic(item.section.text) if item.section
                         else None) or _page_topic(title))
        names.update(dict.fromkeys(chain, name))
    spelled: dict[str, str] = {}
    topics: dict[BlockUid, str | None] = {}
    for uid in listed:
        name = names[uid]
        topics[uid] = (None if name is None
                       else spelled.setdefault(topic_key(name), name))
    return topics


def filter_topic(payload: TodosPayload, name: str | None) -> TodosPayload:
    """The todos whose topic is `name`, or with None those that have none."""
    topics = topics_of(payload)
    wanted = None if name is None else topic_key(name)

    def matches(item: TodoItem) -> bool:
        topic = topics[item.uid]
        return (None if topic is None else topic_key(topic)) == wanted

    return keep_todos(payload, matches)


class NamedTodo(TodoItem):
    """A todo with its topic, left out when it has none."""
    omit_when_empty: ClassVar[tuple[str, ...]] = (
        *TodoItem.omit_when_empty, "topic")
    topic: str | None = Field(default_factory=lambda: None)


class NamedTodoGroup(StrictModel):
    page_id: PageId
    page_title: CanonicalTitle
    items: list[NamedTodo]


class NamedTodos(StrictModel):
    """`TodosPayload` with each todo's topic: what `pkm todos --json`
    prints."""
    groups: list[NamedTodoGroup]
    total: int


def with_topics(payload: TodosPayload,
                topics: Mapping[BlockUid, str | None]) -> NamedTodos:
    """`payload` with the topics `topics_of` gave before any filter."""
    return NamedTodos(total=payload.total, groups=[
        NamedTodoGroup(
            page_id=g.page_id, page_title=g.page_title,
            items=[NamedTodo(**dict(i), topic=topics[i.uid])
                   for i in g.items])
        for g in payload.groups])


__all__ = ["filter_topic", "line_topic", "topic_key", "topics_of",
           "with_topics"]
