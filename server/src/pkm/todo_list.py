# pattern: Functional Core
"""The due filter of a todo list, applied where the list is shown: whether
a todo is overdue depends on that machine's day, not the server's."""
from __future__ import annotations

from pkm.contracts.responses import TodoGroup, TodosPayload
from pkm.todo import DueFilter, due_date


def filter_todos(payload: TodosPayload, when: DueFilter) -> TodosPayload:
    """The todos whose date `when` matches, without the groups left empty;
    `total` counts what is kept."""
    groups = [
        TodoGroup(page_id=g.page_id, page_title=g.page_title, items=items)
        for g in payload.groups
        if (items := [i for i in g.items if when.matches(due_date(i.text))])]
    return TodosPayload(groups=groups, total=sum(len(g.items) for g in groups))
