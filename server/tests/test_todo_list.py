"""The filters and the join of a todo list (pkm.todo_list)."""
from pkm.contracts.responses import TodoGroup, TodoItem, TodosPayload
from pkm.test_data.ids import canonical_title_of, page_id_of, uid_of
from pkm.todo_list import join_todos

_PAGES = {"Allotment": 7, "Shed": 2, "Zoo Trips": 1}


def _read(pages: dict[str, dict[str, str]]) -> TodosPayload:
    """One read's answer: by page title, each todo's text by its uid tag."""
    groups = [TodoGroup(
        page_id=page_id_of(_PAGES[page]), page_title=canonical_title_of(page),
        items=[TodoItem(uid=uid_of(tag), text=text, created_at=None,
                        updated_at=None) for tag, text in todos.items()])
        for page, todos in pages.items()]
    return TodosPayload(groups=groups, total=sum(map(len, pages.values())))


def _texts(payload: TodosPayload) -> list[tuple[str, list[str]]]:
    return [(g.page_title, [i.text for i in g.items]) for g in payload.groups]


def test_two_reads_join_by_page_title_with_one_group_to_a_page():
    joined = join_todos([
        _read({"Shed": {"tuid-a": "a", "tuid-b": "b"},
               "Zoo Trips": {"tuid-c": "c"}}),
        _read({"Allotment": {"tuid-d": "d"}, "Shed": {"tuid-e": "e"}})])
    assert _texts(joined) == [
        ("Allotment", ["d"]), ("Shed", ["a", "b", "e"]), ("Zoo Trips", ["c"])]
    assert [g.page_id for g in joined.groups] == [7, 2, 1]
    assert joined.total == 5


def test_a_todo_in_both_reads_is_as_the_later_one_has_it():
    joined = join_todos([
        _read({"Shed": {"tuid-a": "{{TODO}} a"}}),
        _read({"Allotment": {"tuid-a": "{{DONE}} a"}})])
    assert _texts(joined) == [("Allotment", ["{{DONE}} a"])]
    assert joined.total == 1
