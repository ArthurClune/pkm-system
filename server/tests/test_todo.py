from datetime import date

import pytest
from hypothesis import given
from hypothesis import strategies as st

from pkm.todo import (
    TodoMarker, TodoState, is_open, parse_marker, with_due, with_state)

XMAS = date(2026, 12, 25)


@pytest.mark.parametrize("text,state", [
    ("{{TODO}} buy milk", "TODO"),
    ("{{[[TODO]]}} buy milk", "TODO"),
    ("{{DONE}} bought milk", "DONE"),
    ("{{[[DONE]]}} bought milk", "DONE"),
    ("> {{TODO}} quoted task", "TODO"),
    ("{{[[TODO}} lenient brackets", "TODO"),   # each side independent
    ("{{TODO]]}} lenient brackets", "TODO"),
    ("buy milk", None),
    (" {{TODO}} not at block start", None),
    ("see {{TODO}} mid-text", None),
    ("", None),
])
def test_parse_marker_reads_the_state(text, state):
    marker = parse_marker(text)
    assert (marker.state if marker else None) == state


@pytest.mark.parametrize("text,marker", [
    ("{{TODO}} x", TodoMarker("TODO", None)),
    ("{{DOING}} x", TodoMarker("DOING", None)),
    ("{{TODO | due: 2026-12-25}} x", TodoMarker("TODO", XMAS)),
    ("> {{WAITING | due: 2026-12-25}} x", TodoMarker("WAITING", XMAS)),
    ("{{[[TODO]] | due: 2026-12-25}} x", TodoMarker("TODO", XMAS)),
    ("{{TODO   |   DUE:   2026-12-25  }} x", TodoMarker("TODO", XMAS)),
    ("{{TODO | due: 2026-02-30}} x", TodoMarker("TODO", None)),
    ("{{TODO | due: 25 Dec}} x", TodoMarker("TODO", None)),
    ("{{TODO | colour: red}} x", TodoMarker("TODO", None)),
    ("{{TODO | }} x", TodoMarker("TODO", None)),
    ("{{TODO | due: 2026-12-25 | due: nope}} x", TodoMarker("TODO", XMAS)),
    ("{{TODO|due: 2026-12-25}} x", None),
    ("{{TODO | due: [[A]]}} x", None),
    ("{{TODO | due: 2026-12-25", None),
])
def test_parse_marker(text, marker):
    assert parse_marker(text) == marker


def test_the_last_valid_due_wins():
    marker = parse_marker("{{TODO | due: 2026-01-01 | due: 2026-12-25}} x")
    assert marker == TodoMarker("TODO", XMAS)


def test_with_due_replaces_the_date_where_it_stands():
    assert (with_due("{{TODO | a: b | due: 2026-01-01 | c: d}} x", XMAS)
            == "{{TODO | a: b | due: 2026-12-25 | c: d}} x")


@pytest.mark.parametrize("state", ["TODO", "DOING", "WAITING"])
def test_is_open_for_every_state_but_done(state):
    assert is_open(f"{{{{{state}}}}} x")


def test_is_open_rejects_done_and_plain_text():
    assert not is_open("{{DONE}} x")
    assert not is_open("x")


def test_with_state_toggles_preserving_bracket_variant_and_quote():
    assert with_state("{{TODO}} x", "DONE") == "{{DONE}} x"
    assert with_state("{{[[TODO]]}} x", "DONE") == "{{[[DONE]]}} x"
    assert with_state("> {{TODO}} x", "DONE") == "> {{DONE}} x"
    assert with_state("{{DONE}} x", "TODO") == "{{TODO}} x"


def test_with_state_adds_marker_to_plain_text():
    assert with_state("buy milk", "TODO") == "{{TODO}} buy milk"
    assert with_state("> quoted", "TODO") == "> {{TODO}} quoted"


def test_with_state_none_strips_marker_and_one_space():
    assert with_state("{{DONE}} x", None) == "x"
    assert with_state("> {{TODO}} x", None) == "> x"
    assert with_state("plain", None) == "plain"


def test_with_state_keeps_options_and_brackets_only_todo_and_done():
    assert (with_state("{{TODO | due: 2026-12-25}} x", "DONE")
            == "{{DONE | due: 2026-12-25}} x")
    assert with_state("{{[[TODO]] | a: b}} x", "DOING") == "{{DOING | a: b}} x"
    assert with_state("{{[[TODO]]}} x", "DONE") == "{{[[DONE]]}} x"
    assert with_state("{{DOING}} x", "TODO") == "{{TODO}} x"
    assert with_state("> {{TODO | due: 2026-12-25}} x", None) == "> x"


def test_with_due():
    assert with_due("{{TODO}} x", XMAS) == "{{TODO | due: 2026-12-25}} x"
    assert (with_due("{{TODO | due: 2026-01-01 | a: b}} x", XMAS)
            == "{{TODO | due: 2026-12-25 | a: b}} x")
    assert (with_due("{{TODO | due: nope | a: b | due: x}} x", None)
            == "{{TODO | a: b}} x")
    assert (with_due("> {{[[DONE]] | due: 2026-12-25}} x", None)
            == "> {{[[DONE]]}} x")
    assert with_due("plain", XMAS) == "plain"


@pytest.mark.parametrize("text,dated", [
    ("{{TODO | x |}} y", "{{TODO | due: 2026-12-25 | x |}} y"),
    ("{{TODO | a: b}} x", "{{TODO | due: 2026-12-25 | a: b}} x"),
])
def test_with_due_puts_a_new_date_before_the_other_options(text, dated):
    assert with_due(text, XMAS) == dated
    assert parse_marker(dated) == TodoMarker("TODO", XMAS)
    assert with_due(dated, None) == text


def test_with_due_never_writes_brackets_on_doing_or_waiting():
    assert (with_due("{{[[DOING]]}} x", XMAS)
            == "{{DOING | due: 2026-12-25}} x")


# (marker prefix up to the options, tail): texts where the state and due
# rules are independent of how the marker was spelled.
_QUOTES = st.sampled_from(["", "> "])
_BRACKETS = st.sampled_from([("", ""), ("[[", "]]"), ("[[", ""), ("", "]]")])
_STATES: st.SearchStrategy[TodoState] = st.sampled_from(
    ["TODO", "DOING", "WAITING", "DONE"])
# the pipes at a segment's edge sit against the " | " that separates segments
_NOT_DUE = ["a: b", "colour: red", "note", "", "due", "x |", "| y", "|"]
_DUE = ["due: 2026-12-25", "DUE:2026-01-31  ", "due: 2026-02-30",
        "due: nope", "due:"]
_TAILS = st.sampled_from(["", " x", "x", "  two  spaces", " {{TODO}} later",
                          " a | b }}", "\nsecond line"])
_DATES = st.dates(min_value=date(1000, 1, 1))


def _texts(segments: list[str]) -> st.SearchStrategy[tuple[str, str]]:
    """(text, tail) pairs; an empty segment list draws a bare marker."""
    options = st.lists(st.sampled_from(segments), max_size=3).flatmap(
        lambda chosen: st.sampled_from([" | ", "   |   "]).map(
            lambda lead: lead + " | ".join(chosen) if chosen else ""))

    def build(quote: str, brackets: tuple[str, str], state: TodoState,
              opts: str, tail: str) -> tuple[str, str]:
        opening, closing = brackets
        return (f"{quote}{{{{{opening}{state}{closing}{opts}}}}}{tail}", tail)

    return st.builds(build, _QUOTES, _BRACKETS, _STATES, options, _TAILS)


@given(_texts(_NOT_DUE + _DUE), _STATES)
def test_with_state_changes_only_the_state(drawn, state):
    text, tail = drawn
    before = parse_marker(text)
    assert before is not None
    after = with_state(text, state)
    assert parse_marker(after) == TodoMarker(state, before.due)
    assert after.startswith("> ") == text.startswith("> ")
    assert after.endswith("}}" + tail)


@given(_texts(_NOT_DUE + _DUE), st.none() | _DATES)
def test_with_due_changes_only_the_date(drawn, due):
    text, tail = drawn
    before = parse_marker(text)
    assert before is not None
    after = with_due(text, due)
    assert parse_marker(after) == TodoMarker(before.state, due)
    assert after.startswith("> ") == text.startswith("> ")
    assert after.endswith("}}" + tail)


@given(_texts(_NOT_DUE), _DATES)
def test_setting_then_clearing_a_date_gives_the_text_back(drawn, due):
    text, _ = drawn
    marker = parse_marker(text)
    assert marker is not None
    back = with_due(with_due(text, due), None)
    if marker.state in ("DOING", "WAITING"):
        # the one exception: these are rewritten without inner brackets
        assert back == text.replace("[[", "", 1).replace("]]", "", 1)
    else:
        assert back == text
