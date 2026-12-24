from datetime import date

import pytest
from hypothesis import given, settings
from hypothesis import strategies as st

from hostile import count, event, with_floors
from rawread import read
from pkm.database import connect
from pkm.todo import (
    NO_DATE, StatusFilter, TodoMarker, TodoState, TodoWordError, change_todo,
    marker_sql, parse_due, parse_marker, parse_when, status_matches, with_due,
    with_state)

XMAS = date(2026, 12, 25)
THU = date(2026, 12, 24)  # a Thursday


def _dec(day: int) -> date:
    return date(2026, 12, day)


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
_BAD_DUE = ["due: 2026-02-30", "due: nope", "due:"]
_DUE = ["due: 2026-12-25", "DUE:2026-01-31  ", *_BAD_DUE]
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


@pytest.mark.parametrize("word, day", [
    ("today", THU), ("Tomorrow", XMAS),
    ("friday", XMAS), ("FRI", XMAS),
    ("thursday", _dec(31)), ("thu", _dec(31)),
    ("monday", _dec(28)), ("tue", _dec(29)), ("Wednesday", _dec(30)),
    ("sat", _dec(26)), ("sunday", _dec(27)),
    ("2027-01-02", date(2027, 1, 2)), ("2026-12-01", _dec(1)),
    ("none", NO_DATE), ("NONE", NO_DATE)])
def test_parse_due(word, day):
    assert parse_due(word, THU) == day


def test_a_weekday_can_be_in_the_next_year():
    assert parse_due("friday", _dec(31)) == date(2027, 1, 1)


@pytest.mark.parametrize("word", [
    "", "soon", "2026-02-30", "24/12", "week", "overdue", "thur", "20261224",
    "2026-12-2\u0664"])
def test_parse_due_refuses_other_words(word):
    with pytest.raises(TodoWordError, match="today, tomorrow, a weekday"):
        parse_due(word, THU)


@pytest.mark.parametrize("word, matching, others", [
    ("overdue", [_dec(23), date(2025, 1, 1)], [THU, None]),
    ("Today", [THU], [_dec(23), XMAS, None]),
    ("week", [THU, _dec(30)], [_dec(23), _dec(31), None]),
    ("none", [None], [THU]),
    ("2026-12-28", [_dec(28)], [_dec(27), _dec(29), None])])
def test_parse_when(word, matching, others):
    wanted = parse_when(word, THU)
    assert [due for due in matching if not wanted.matches(due)] == []
    assert [due for due in others if wanted.matches(due)] == []


@pytest.mark.parametrize("word", [
    "", "tomorrow", "friday", "soon", "2026-02-30", "all"])
def test_parse_when_refuses_other_words(word):
    with pytest.raises(TodoWordError, match="overdue, today, week, none"):
        parse_when(word, THU)


@pytest.mark.parametrize("parse", [parse_due, parse_when])
def test_a_refused_word_is_echoed_bounded_on_one_line(parse):
    with pytest.raises(TodoWordError) as refused:
        parse("so\non" + "x" * 500, THU)
    message = str(refused.value)
    assert message.startswith('"so\\non')
    assert "\n" not in message
    assert len(message) < 250


@pytest.mark.parametrize("status, matched", [
    ("open", ["TODO", "DOING", "WAITING"]), ("todo", ["TODO"]),
    ("doing", ["DOING"]), ("waiting", ["WAITING"]), ("done", ["DONE"])])
def test_status_matches(status: StatusFilter, matched):
    states = ["TODO", "DOING", "WAITING", "DONE"]
    assert [s for s in states
            if status_matches(f"{{{{{s}}}}} x", status)] == matched
    assert not status_matches("x", status)


@pytest.mark.parametrize("text, state, due, after", [
    ("x", "TODO", None, "{{TODO | due: 2026-12-24}} x"),
    ("x", "WAITING", None, "{{WAITING | due: 2026-12-24}} x"),
    ("x", "DONE", None, "{{DONE}} x"),
    ("x", None, _dec(28), "{{TODO | due: 2026-12-28}} x"),
    ("x", None, NO_DATE, "{{TODO}} x"),
    ("> x", "TODO", NO_DATE, "> {{TODO}} x"),
    ("{{TODO}} x", "DOING", None, "{{DOING}} x"),
    ("{{DONE}} x", "TODO", None, "{{TODO}} x"),
    ("{{DONE | due: 2026-12-01}} x", "TODO", None,
     "{{TODO | due: 2026-12-01}} x"),
    ("{{WAITING | due: 2026-12-01}} x", None, _dec(28),
     "{{WAITING | due: 2026-12-28}} x"),
    ("{{TODO | due: 2026-12-01}} x", "DONE", NO_DATE, "{{DONE}} x"),
])
def test_change_todo(text, state, due, after):
    assert change_todo(text, state, due, THU) == after


def test_change_todo_refuses_to_change_nothing():
    with pytest.raises(ValueError, match="state or a due"):
        change_todo("x", None, None, THU)


def _plain_texts() -> st.SearchStrategy[tuple[str, str]]:
    """(text, tail) pairs with no marker; the tail is all but the quote."""
    bodies = st.sampled_from(["", "x", "  two  spaces", "see {{TODO}} later",
                              "{{TODO|due: 2026-12-25}} x", "a\nsecond line"])
    return st.builds(lambda quote, body: (quote + body, body), _QUOTES, bodies)


@st.composite
def _marked(draw: st.DrawFn, state: TodoState,
            day: date | None) -> tuple[str, str]:
    """(text, tail) of a marker with `state` and the date `day`; only its
    spelling and other options are drawn."""
    segments = draw(st.lists(st.sampled_from(_NOT_DUE + _BAD_DUE),
                             max_size=3))
    if day is not None:
        # after a segment ending in "|" the separator is read one
        # character early and the date lost
        place = draw(st.sampled_from(
            [i for i in range(len(segments) + 1)
             if i == 0 or not segments[i - 1].endswith("|")]))
        spelling = draw(st.sampled_from(["due: {}", "DUE:{}  "]))
        segments.insert(place, spelling.format(day.isoformat()))
    lead = draw(st.sampled_from([" | ", "   |   "]))
    options = lead + " | ".join(segments) if segments else ""
    opening, closing = draw(_BRACKETS)
    tail = draw(_TAILS)
    marker = f"{{{{{opening}{state}{closing}{options}}}}}"
    return draw(_QUOTES) + marker + tail, tail


def _other_options(text: str) -> list[str]:
    """The option segments of a marked text that are not `due`."""
    head = text[:text.index("}}")]
    if "| " not in head:
        return []
    return [segment for segment in head[head.index("| ") + 2:].split(" | ")
            if not (":" in segment
                    and segment.partition(":")[0].strip().lower() == "due")]


# what a change can start from: no marker, or each state dated and undated
_STARTS = [None, *((state, dated)
                   for state in ("TODO", "DOING", "WAITING", "DONE")
                   for dated in (False, True))]
# every (state, kind of due) change_todo accepts, so each is reached by
# construction
_CHANGES = [(state, kind)
            for state in (None, "TODO", "DOING", "WAITING", "DONE")
            for kind in ("kept", "cleared", "dated")
            if (state, kind) != (None, "kept")]


def _due_of(kind: str, day: date):
    return {"kept": None, "cleared": NO_DATE, "dated": day}[kind]


@pytest.mark.parametrize("start", _STARTS)
@pytest.mark.parametrize("state, kind", _CHANGES)
@given(data=st.data(), first=_DATES, day=_DATES, today=_DATES)
@settings(max_examples=10)
def test_change_todo_writes_only_what_was_asked(start, state, kind, data,
                                                first, day, today):
    if start is None:
        text, tail = data.draw(_plain_texts())
        before = None
    else:
        before = TodoMarker(start[0], first if start[1] else None)
        text, tail = data.draw(_marked(before.state, before.due))
    assert parse_marker(text) == before
    due = _due_of(kind, day)
    after = change_todo(text, state, due, today)

    wanted_state = state or (before.state if before else "TODO")
    if kind == "dated":
        wanted_due = day
    elif kind == "cleared":
        wanted_due = None
    elif before:
        wanted_due = before.due
    else:
        wanted_due = None if wanted_state == "DONE" else today
    assert parse_marker(after) == TodoMarker(wanted_state, wanted_due)
    assert after.startswith("> ") == text.startswith("> ")
    assert after.endswith(("}}" if before else "}} ") + tail)
    assert _other_options(after) == (_other_options(text) if before else [])
    assert change_todo(after, state, due, today) == after


_ANY_CHANGE = st.tuples(st.sampled_from(_CHANGES), _DATES).map(
    lambda drawn: (drawn[0][0], _due_of(drawn[0][1], drawn[1])))


@with_floors({"began dated": 0.161,
              "came back without its brackets": 0.041,
              "came back with its brackets": 0.065}, per="case")
@given(_texts(_NOT_DUE), st.none() | _DATES,
       st.lists(_ANY_CHANGE, min_size=1, max_size=4), _DATES)
@settings(max_examples=400)
def test_change_todo_can_be_changed_back(drawn, first_due, changes, today):
    # The originals have no `due` option but one the app wrote: clearing
    # removes unreadable and duplicate ones too, and a date set again stands
    # first among the options.
    text = with_due(drawn[0], first_due)
    original = parse_marker(text)
    assert original is not None
    states = [original.state]
    changed = text
    for state, due in changes:
        changed = change_todo(changed, state, due, today)
        states.append(state or states[-1])
    back = change_todo(changed, original.state, original.due or NO_DATE, today)
    count("case")
    if first_due is not None:
        event("began dated")
    stripped = text.replace("[[", "", 1).replace("]]", "", 1)
    if {"DOING", "WAITING"} & set(states):
        if stripped != text:
            event("came back without its brackets")
        assert back == stripped
    else:
        if stripped != text:
            event("came back with its brackets")
        assert back == text


def _may_hold_a_marker(text: str) -> bool:
    con = connect(":memory:")
    try:
        [(held,)] = read(con, f"SELECT {marker_sql('t')} FROM (SELECT ? AS t)",
                         [text])
        return bool(held)
    finally:
        con.close()


@given(_texts([*_NOT_DUE, *_DUE]))
def test_marker_sql_takes_every_marker(drawn):
    text, _ = drawn
    assert parse_marker(text) is not None
    assert _may_hold_a_marker(text)


@pytest.mark.parametrize("text", [
    "plain", "", "{{query: [[A]]}}", "a longer line with a TODO in it"])
def test_marker_sql_leaves_most_other_text_out(text):
    assert not _may_hold_a_marker(text)
