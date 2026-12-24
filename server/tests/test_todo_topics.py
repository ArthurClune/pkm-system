"""Which topic each todo has: pkm.todo_topics. The web reads the same rules
from web/src/todos/topics.ts, held to these by the fixture that
pkm.test_data.todo_topics_dump writes."""
import json
from pathlib import Path

import pytest

from pkm.contracts.responses import (TodoGroup, TodoItem, TodoSection,
                                     TodosPayload)
from pkm.test_data.ids import canonical_title_of, page_id_of, uid_of
from pkm.test_data.todo_topics_dump import fixture
from pkm.todo_topics import filter_topic, line_topic, topic_key, topics_of

FIXTURE = (Path(__file__).resolve().parents[2]
           / "shared" / "fixtures" / "todo_topics.json")


@pytest.mark.parametrize("line, topic", [
    ("Work", "Work"),
    ("  Work\t", "Work"),
    ("> Work", "Work"),
    ("> > Work", "> Work"),
    ("Work\nmore about it", "Work"),
    ("[[Some Project]]", "Some Project"),
    ("[[Area/[[Nested]]]]", "Area/Nested"),
    ("#Home", "Home"),
    ("#[[Some Project]]", "Some Project"),
    ("Chores #home (#garden)", "Chores home (garden)"),
    ("Learn C# and F#", "Learn C# and F#"),
    ("# not a tag", "# not a tag"),
    ("##Work", "##Work"),
    ("**Work**", "Work"),
    ("__Work__ ~~old~~ ^^now^^", "Work old now"),
    ("**#Work:**", "Work"),
    ("Work:", "Work"),
    ("Work::", "Work"),
    ("Work :", "Work"),
    ("Stage 1: build", "Stage 1: build"),
    ("[the plan](https://example.com/a_(b))", "the plan"),
    ("See [the [[Plan]]](https://example.com) now", "See the Plan now"),
    ("[a](x) and [b](y)", "a and b"),
    ("Work ![logo](/assets/x.png)", "Work"),
    ("[![logo](/assets/x.png)](https://example.com)", None),
    ("[](https://example.com)", None),
    ("R&D [core] | ops", "R&D core ops"),
    ("about ((abcdef01))", "about"),
    ("Work((abcdef01))now", "Work now"),
    ("Work: ((abcdef01))", "Work"),
    ("see ((ab__cd__ef)) there", "see there"),
    ("((**abcdef01**)) Work", "Work"),
    ("((abcdef01)) ((abcdef02))", None),
    ("**((abcdef01))**:", None),
    ("about ((abc))", "about ((abc))"),
    ("((abcdef01))", None),
    ("> ((abcdef01))", None),
    ("![logo](/assets/x.png)", None),
    ("> ![logo](/assets/x.png)", None),
    ("{{query: {and: [[A]] [[B]]}}}", None),
    ("{{[[table]]}}", None),
    ("```python\nx = 1\n```", None),
    ("", None),
    (" \n ", None),
    ("[[]]", None),
    ("**", None),
    (":", None),
    # stripped as str.strip() does: U+0085 goes and U+FEFF stays
    ("\x85Work\x85", "Work"),
    ("\ufeffWork", "\ufeffWork"),
    ("a\x85#b", "a b"),
    ("a\ufeff#b", "a\ufeff#b"),
])
def test_a_line_names_a_topic(line, topic):
    assert line_topic(line) == topic


@pytest.mark.parametrize("a, b, same", [
    ("Work", "wORK", True),
    ("Work", "Works", False),
    ("ÉTÉ", "été", True),
    # a sigma is one letter wherever it stands in a word
    ("ΟΔΟΣ", "οδος", True),
    ("ʕΣ", "ʕσ", True),
    ("STRASSE", "straße", True),
])
def test_names_are_compared_without_case(a, b, same):
    assert (topic_key(a) == topic_key(b)) is same


def _todo(tag: str, text: str = "{{TODO}} x", *, section: str | None = None,
          parent: str | None = None) -> TodoItem:
    return TodoItem(
        uid=uid_of(tag), text=text, created_at=None, updated_at=None,
        section=None if section is None
        else TodoSection(uid=uid_of("tuid-line"), text=section),
        parent=None if parent is None else uid_of(parent))


def _payload(**pages: list[TodoItem]) -> TodosPayload:
    return _titled(pages)


def _titled(pages: dict[str, list[TodoItem]]) -> TodosPayload:
    groups = [TodoGroup(page_id=page_id_of(n), items=items,
                        page_title=canonical_title_of(title))
              for n, (title, items) in enumerate(pages.items(), 1)]
    return TodosPayload(groups=groups, total=sum(map(len, pages.values())))


def _topics(payload: TodosPayload) -> list[str | None]:
    topics = topics_of(payload)
    return [topics[i.uid] for g in payload.groups for i in g.items]


def test_a_todos_own_topic_wins():
    assert _topics(_payload(TODO=[
        _todo("tuid-a", "{{TODO | topic: Home}} x", section="Work"),
        _todo("tuid-b", "{{DOING | due: 2026-12-25 | topic: a|b}} x"),
    ])) == ["Home", "a b"]


@pytest.mark.parametrize("option", ["topic:", "topic: ", "topic: |", "topic"])
def test_a_topic_with_nothing_after_it_is_none(option):
    assert _topics(_payload(TODO=[
        _todo("tuid-a", f"{{{{TODO | {option}}}}} x", section="Work"),
    ])) == ["Work"]


def test_a_nested_todo_has_the_topic_of_the_todo_above_it():
    assert _topics(_payload(TODO=[
        _todo("tuid-a", "{{TODO | topic: Home}} x", section="Work"),
        _todo("tuid-b", section="Work", parent="tuid-a"),
        _todo("tuid-c", "{{TODO | topic: Garden}} x", section="Work",
              parent="tuid-b"),
        _todo("tuid-d", section="Work", parent="tuid-c"),
        _todo("tuid-e", section="Work", parent="tuid-b"),
    ])) == ["Home", "Home", "Garden", "Garden", "Home"]


def test_a_parent_not_listed_gives_way_to_the_section():
    assert _topics(_payload(TODO=[
        _todo("tuid-a", section="Work", parent="tuid-gone"),
        _todo("tuid-b", parent="tuid-gone"),
    ])) == ["Work", None]


def test_a_line_with_no_text_of_its_own_gives_way_to_the_page():
    assert _topics(_titled({"Shed Jobs": [
        _todo("tuid-a", section="![logo](/assets/x.png)"),
        _todo("tuid-b"), _todo("tuid-c", section="Roof"),
        _todo("tuid-d", parent="tuid-a"),
    ]})) == ["Shed Jobs", "Shed Jobs", "Roof", "Shed Jobs"]


@pytest.mark.parametrize("page, topic", [
    ("Shed Jobs", "Shed Jobs"), ("TODO", None), ("December 24th, 2026", None),
    # read as daily notes are named, so neither of these is one
    ("February 31st, 2026", "February 31st, 2026"),
    ("December 04th, 2026", "December 04th, 2026"),
    ("Todo", "Todo"),
    # the same topic as a line that links to the page
    ("**Shed** | roof", "Shed roof"),
])
def test_a_page_names_a_topic_unless_it_is_todo_or_a_daily_note(page, topic):
    assert _topics(_titled({page: [_todo("tuid-a")]})) == [topic]
    assert topic is None or line_topic(f"[[{page}]]") == topic


def test_spellings_that_differ_in_case_are_one_topic_named_as_the_first():
    payload = _titled({
        "Errands": [_todo("tuid-a", section="[[wORK]]"),
                    _todo("tuid-b", "{{TODO | topic: WORK}} x")],
        "TODO": [_todo("tuid-c", section="Work"),
                 _todo("tuid-d", "{{TODO | topic: errands}} x")]})
    assert _topics(payload) == ["wORK", "wORK", "wORK", "errands"]


def test_a_loop_of_parents_ends():
    assert _topics(_payload(TODO=[
        _todo("tuid-a", section="Work", parent="tuid-b"),
        _todo("tuid-b", section="Work", parent="tuid-a"),
        _todo("tuid-c", section="Work", parent="tuid-c"),
    ])) == ["Work", "Work", "Work"]


def test_a_long_chain_is_worked_out_without_recursion():
    items = [_todo("tuid-c0", "{{TODO | topic: Home}} x")]
    items += [_todo(f"tuid-c{n}", parent=f"tuid-c{n - 1}")
              for n in range(1, 5000)]
    assert set(_topics(_payload(TODO=list(reversed(items))))) == {"Home"}


def _uids(payload: TodosPayload) -> list[tuple[str, list[str]]]:
    return [(g.page_title, [i.uid for i in g.items]) for g in payload.groups]


def test_filter_topic_keeps_one_topic_and_recounts():
    payload = _titled({
        "Errands": [_todo("tuid-a", "{{TODO | topic: work}} x"),
                    _todo("tuid-b")],
        "TODO": [_todo("tuid-c", section="Work"),
                 _todo("tuid-d", parent="tuid-c", section="Work"),
                 _todo("tuid-e")]})
    kept = filter_topic(payload, "WORK")
    assert _uids(kept) == [("Errands", ["tuid-a"]),
                           ("TODO", ["tuid-c", "tuid-d"])]
    assert kept.total == 3
    none = filter_topic(payload, None)
    assert (_uids(none), none.total) == ([("TODO", ["tuid-e"])], 1)
    empty = filter_topic(payload, "Garden")
    assert (empty.groups, empty.total) == ([], 0)
    assert payload.total == 5


def test_committed_topics_fixture_is_current():
    assert FIXTURE.exists(), f"missing fixture: {FIXTURE}"
    assert json.loads(FIXTURE.read_text()) == fixture(), (
        "stale fixture: run `uv run python -m pkm.regen`")


def test_the_fixture_pins_where_python_and_javascript_could_differ():
    written = json.loads(FIXTURE.read_text())
    lines = {c["text"]: c["topic"] for c in written["lines"]}
    assert lines["\x85Work\x85"] == "Work"
    assert lines["\ufeffWork\ufeff"] == "\ufeffWork\ufeff"
    keys = {c["name"]: c["key"] for c in written["keys"]}
    # str.lower() and toLowerCase() disagree on this whole word
    assert keys["ʕΣ"] == "ʕσ"
    titles = {e["page_title"]: topic for c in written["lists"]
              for e, topic in zip(c["entries"], c["topics"])}
    assert titles["February 31st, 2026"] == "February 31st, 2026"
