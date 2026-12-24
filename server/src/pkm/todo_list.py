# pattern: Functional Core
"""The filters of a todo list that are applied where the list is shown.
Whether a todo is overdue depends on that machine's day, not the server's;
and a todo's topic can come from one that a status or page filter drops
(todo_topics.py), so those two wait until the topics are known."""
from __future__ import annotations

from collections.abc import Callable, Iterable

from pkm.contracts.responses import TodoGroup, TodoItem, TodosPayload
from pkm.contracts.titles import NormalizedTitle
from pkm.todo import DueFilter, StatusFilter, due_date, status_matches


def _payload(groups: list[TodoGroup]) -> TodosPayload:
    return TodosPayload(groups=groups, total=sum(len(g.items) for g in groups))


def keep_todos(payload: TodosPayload,
               keep: Callable[[TodoItem], bool]) -> TodosPayload:
    """The todos `keep` takes, without the groups left empty; `total` counts
    what is kept."""
    return _payload([
        TodoGroup(page_id=g.page_id, page_title=g.page_title, items=items)
        for g in payload.groups if (items := [i for i in g.items if keep(i)])])


def filter_todos(payload: TodosPayload, when: DueFilter) -> TodosPayload:
    """The todos whose date `when` matches."""
    return keep_todos(payload, lambda item: when.matches(due_date(item.text)))


def filter_status(payload: TodosPayload,
                  status: StatusFilter) -> TodosPayload:
    return keep_todos(payload, lambda item: status_matches(item.text, status))


def filter_page(payload: TodosPayload,
                title: NormalizedTitle) -> TodosPayload:
    return _payload([g for g in payload.groups if g.page_title == title])


def join_todos(payloads: Iterable[TodosPayload]) -> TodosPayload:
    """One list of several reads' todos, in order. A todo that changed
    between two reads can be in both, once with each status."""
    return _payload([g for payload in payloads for g in payload.groups])


__all__ = ["filter_page", "filter_status", "filter_todos", "join_todos",
           "keep_todos"]
