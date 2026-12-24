import re
from dataclasses import replace
from datetime import date

import pytest
from hypothesis import given, settings
from hypothesis import strategies as st

from hostile import count, event, with_floors
from rawread import read
from pkm.database import connect
from pkm.todo import (
    NO_DATE, NO_TOPIC, StatusFilter, TodoMarker, TodoState, TodoWordError,
    change_todo, given_topic, marker_sql, parse_due, parse_marker, parse_when,
    status_matches, topic_value, with_due, with_state, with_topic)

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


@pytest.mark.parametrize("text, topic", [
    ("{{TODO | topic: Work}} x", "Work"),
    ("> {{[[TODO]] | due: 2026-12-25 | TOPIC :  Two words  }} x",
     "Two words"),
    ("{{TODO | topic: a: b}} x", "a: b"),
    ("{{TODO | topic: A | topic: B}} x", "B"),
    ("{{TODO | topic: A | topic: }} x", "A"),
    ("{{TODO | topic: }} x", None),
    ("{{TODO | topic}} x", None),
    ("{{TODO}} x", None),
])
def test_parse_marker_reads_the_topic(text, topic):
    marker = parse_marker(text)
    assert marker is not None
    assert marker.topic == topic


@pytest.mark.parametrize("name, value", [
    ("Work", "Work"),
    ("  Two   words ", "Two words"),
    ("R&D [core] | ops", "R&D core ops"),
    ("[[Some Project]]", "Some Project"),
    ("a{b}c`d`e\nf|g", "a b c d e f g"),
    ("", None),
    (" [|] ", None),
    ("#Work", "Work"),
    ("#[[Some Project]]", "Some Project"),
    ("Chores #home (#garden) [#shed]", "Chores home (garden) shed"),
    ("Learn C# and F#", "Learn C# and F#"),
    ("# x", "# x"),
    ("##Work", "##Work"),
    ("#", "#"),
])
def test_topic_value(name, value):
    assert topic_value(name) == value
    assert value is None or topic_value(value) == value


def test_a_topic_holds_no_character_a_text_is_split_at():
    breaks = [ch for ch in map(chr, range(0x110000))
              if len(f"a{ch}b".splitlines()) > 1]
    assert len(breaks) > 5
    for ch in breaks:
        assert topic_value(f"a{ch}b") == "a b", repr(ch)
        # a marker typed by hand can hold it (all but the newline)
        marker = parse_marker(f"{{{{TODO | topic: a{ch}b}}}} x")
        assert (marker is None) == (ch == "\n"), repr(ch)


@pytest.mark.parametrize("text, topic, after", [
    ("{{TODO}} x", "Work", "{{TODO | topic: Work}} x"),
    ("{{TODO | due: 2026-12-25}} x", "Work",
     "{{TODO | due: 2026-12-25 | topic: Work}} x"),
    ("> {{[[TODO]] | topic: A | x: 1}} y", "B",
     "> {{[[TODO]] | topic: B | x: 1}} y"),
    ("{{TODO | a: b | due: 2026-12-25 | c}} x", "W",
     "{{TODO | a: b | due: 2026-12-25 | topic: W | c}} x"),
    ("{{TODO | a: b}} x", "W", "{{TODO | a: b | topic: W}} x"),
    ("{{TODO | x |}} y", "W", "{{TODO | topic: W | x |}} y"),
    ("{{TODO | due: 2026-12-25 |}} y", "W",
     "{{TODO | topic: W | due: 2026-12-25 |}} y"),
    ("{{TODO | topic: A | a: b | topic: B}} x", "C",
     "{{TODO | topic: C | a: b}} x"),
    ("{{TODO | topic: }} x", "Work", "{{TODO | topic: Work}} x"),
    ("{{TODO | topic: | topic: A}} x", "B", "{{TODO | topic: B}} x"),
    ("{{TODO | a: b | topic: | c | topic: A}} x", "B",
     "{{TODO | a: b | topic: B | c}} x"),
    ("{{TODO}} x", "R&D [core] | ops", "{{TODO | topic: R&D core ops}} x"),
    ("{{[[DOING]]}} x", "W", "{{DOING | topic: W}} x"),
    ("plain", "W", "plain"),
])
def test_with_topic_sets(text, topic, after):
    assert with_topic(text, topic) == after


@pytest.mark.parametrize("text, after", [
    ("{{TODO | topic: W}} x", "{{TODO}} x"),
    ("{{TODO | due: 2026-12-25 | topic: W}} x",
     "{{TODO | due: 2026-12-25}} x"),
    ("{{TODO | topic: A | a: b | topic: B}} x", "{{TODO | a: b}} x"),
    ("{{TODO | topic: }} x", "{{TODO}} x"),
    ("{{TODO | topic: | topic: A}} x", "{{TODO}} x"),
    ("{{TODO | topic}} x", "{{TODO | topic}} x"),
    ("{{TODO}} x", "{{TODO}} x"),
    ("plain", "plain"),
])
def test_with_topic_clears(text, after):
    assert with_topic(text, None) == after


def test_the_other_writes_keep_a_topic():
    text = "{{TODO | topic: W}} x"
    assert with_due(text, XMAS) == "{{TODO | due: 2026-12-25 | topic: W}} x"
    assert with_due(with_due(text, XMAS), None) == text
    assert with_state(text, "DONE") == "{{DONE | topic: W}} x"
    empty = "{{TODO | topic: }} x"
    assert with_due(empty, XMAS) == "{{TODO | due: 2026-12-25 | topic: }} x"
    assert with_state(empty, "DONE") == "{{DONE | topic: }} x"


@pytest.mark.parametrize("word, topic", [
    (None, None), ("Work", "Work"), (" [[Some Project]] ", "Some Project"),
    ("#Work", "Work"), ("Work ((abcdef01))", "Work"),
    ("none", NO_TOPIC), ("NoNe", NO_TOPIC)])
def test_given_topic(word, topic):
    assert given_topic(word) == topic


@pytest.mark.parametrize("word", ["", "  ", "[]", "|", "((abcdef01))"])
def test_given_topic_refuses_a_word_with_nothing_left(word):
    with pytest.raises(TodoWordError, match="is not a topic"):
        given_topic(word)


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
# these read as no topic, but a write of the topic replaces or drops them
_EMPTY_TOPIC = ["topic:", "topic:  "]
_TOPIC = ["topic: A", "TOPIC : b c  ", "topic: x |"]
# twice, so that runs reach them often enough for a floor
_ANY_TOPIC = [*_TOPIC, *_EMPTY_TOPIC] * 2
# what a caller may ask for; the last has nothing left, which clears
_NAMES = st.sampled_from(["W", "Two words", "R&D [core] | ops", "a |", "[]"])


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


def _reached_topic(text: str, before: TodoMarker) -> None:
    count("case")
    if before.topic is not None:
        event("had a topic")
    elif _topic_apart(text)[0]:
        event("had only an empty topic")


@with_floors({"had a topic": 0.036, "had only an empty topic": 0.027}, per="case")
@given(_texts(_NOT_DUE + _DUE + _ANY_TOPIC), _STATES)
@settings(max_examples=400)
def test_with_state_changes_only_the_state(drawn, state):
    text, tail = drawn
    before = parse_marker(text)
    assert before is not None
    _reached_topic(text, before)
    after = with_state(text, state)
    assert parse_marker(after) == replace(before, state=state)
    assert _topic_apart(after) == _topic_apart(text)
    assert after.startswith("> ") == text.startswith("> ")
    assert after.endswith("}}" + tail)


@with_floors({"had a topic": 0.056, "had only an empty topic": 0.025}, per="case")
@given(_texts(_NOT_DUE + _DUE + _ANY_TOPIC), st.none() | _DATES)
@settings(max_examples=400)
def test_with_due_changes_only_the_date(drawn, due):
    text, tail = drawn
    before = parse_marker(text)
    assert before is not None
    _reached_topic(text, before)
    after = with_due(text, due)
    assert parse_marker(after) == replace(before, due=due)
    assert _topic_apart(after)[0] == _topic_apart(text)[0]
    assert after.startswith("> ") == text.startswith("> ")
    assert after.endswith("}}" + tail)


@with_floors({"had a topic": 0.072, "had only an empty topic": 0.021}, per="case")
@given(_texts(_NOT_DUE + _ANY_TOPIC), _DATES)
@settings(max_examples=400)
def test_setting_then_clearing_a_date_gives_the_text_back(drawn, due):
    text, _ = drawn
    marker = parse_marker(text)
    assert marker is not None
    _reached_topic(text, marker)
    back = with_due(with_due(text, due), None)
    if marker.state in ("DOING", "WAITING"):
        # the one exception: these are rewritten without inner brackets
        assert back == text.replace("[[", "", 1).replace("]]", "", 1)
    else:
        assert back == text


def _outside_marker(text: str) -> tuple[str, str]:
    """The quote prefix, and all that follows the marker."""
    return text[:text.index("{{")], text[text.index("}}"):]


def _topic_apart(text: str) -> tuple[list[str], list[str]]:
    """The `topic` segments of a marked text, and its other segments."""
    head = text[:text.index("}}")]
    segments = (head[head.index("| ") + 2:].split(" | ")
                if "| " in head else [])
    named = [s for s in segments
             if ":" in s and s.partition(":")[0].strip().lower() == "topic"]
    return named, [s for s in segments if s not in named]


@given(_texts(_NOT_DUE + _DUE + _TOPIC + _EMPTY_TOPIC), st.none() | _NAMES)
@settings(max_examples=400)
def test_with_topic_changes_only_the_topic(drawn, name):
    text, _ = drawn
    before = parse_marker(text)
    assert before is not None
    after = with_topic(text, name)
    wanted = None if name is None else topic_value(name)
    assert parse_marker(after) == TodoMarker(before.state, before.due, wanted)
    assert _outside_marker(after) == _outside_marker(text)
    named, others = _topic_apart(after)
    assert named == ([] if wanted is None else [f"topic: {wanted}"])
    assert others == _topic_apart(text)[1]


@given(_texts(_NOT_DUE + _DUE), _NAMES)
@settings(max_examples=400)
def test_setting_then_clearing_a_topic_gives_the_text_back(drawn, name):
    text, _ = drawn
    marker = parse_marker(text)
    assert marker is not None and marker.topic is None
    back = with_topic(with_topic(text, name), None)
    if marker.state in ("DOING", "WAITING"):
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


@pytest.mark.parametrize("text, state, due, topic, after", [
    ("x", None, None, "W", "{{TODO | due: 2026-12-24 | topic: W}} x"),
    ("x", "DONE", None, "W", "{{DONE | topic: W}} x"),
    ("x", None, None, NO_TOPIC, "{{TODO | due: 2026-12-24}} x"),
    ("{{DOING}} x", None, None, "W", "{{DOING | topic: W}} x"),
    ("{{TODO | topic: W}} x", None, None, NO_TOPIC, "{{TODO}} x"),
    ("{{TODO | topic: W}} x", "DONE", _dec(28), None,
     "{{DONE | due: 2026-12-28 | topic: W}} x"),
])
def test_change_todo_with_a_topic(text, state, due, topic, after):
    assert change_todo(text, state, due, THU, topic) == after


def test_change_todo_refuses_to_change_nothing():
    with pytest.raises(ValueError, match="a state, a due date or a topic"):
        change_todo("x", None, None, THU)


def _plain_texts() -> st.SearchStrategy[tuple[str, str]]:
    """(text, tail) pairs with no marker; the tail is all but the quote."""
    bodies = st.sampled_from(["", "x", "  two  spaces", "see {{TODO}} later",
                              "{{TODO|due: 2026-12-25}} x", "a\nsecond line"])
    return st.builds(lambda quote, body: (quote + body, body), _QUOTES, bodies)


@st.composite
def _marked(draw: st.DrawFn, marker: TodoMarker) -> tuple[str, str]:
    """(text, tail) of `marker`; only its spelling and other options are
    drawn."""
    segments = draw(st.lists(st.sampled_from(_NOT_DUE + _BAD_DUE),
                             max_size=3))
    for value, spellings in ((marker.topic, ["topic: {}", "TOPIC:{}  "]),
                             (marker.due, ["due: {}", "DUE:{}  "])):
        if value is None:
            continue
        # after a segment ending in "|" the separator is read one
        # character early and the option lost
        place = draw(st.sampled_from(
            [i for i in range(len(segments) + 1)
             if i == 0 or not segments[i - 1].endswith("|")]))
        spelling = draw(st.sampled_from(spellings))
        segments.insert(place, spelling.format(value))
    lead = draw(st.sampled_from([" | ", "   |   "]))
    options = lead + " | ".join(segments) if segments else ""
    opening, closing = draw(_BRACKETS)
    tail = draw(_TAILS)
    marked = f"{{{{{opening}{marker.state}{closing}{options}}}}}"
    return draw(_QUOTES) + marked + tail, tail


def _other_options(text: str) -> list[str]:
    """The option segments of a marked text that are not `due`."""
    head = text[:text.index("}}")]
    if "| " not in head:
        return []
    return [segment for segment in head[head.index("| ") + 2:].split(" | ")
            if not (":" in segment
                    and segment.partition(":")[0].strip().lower() == "due")]


# what a change can start from: no marker, or each state with and without a
# date and a topic
_STARTS = [None, *((state, dated, topic)
                   for state in ("TODO", "DOING", "WAITING", "DONE")
                   for dated in (False, True)
                   for topic in (None, "Work"))]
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
        before = TodoMarker(start[0], first if start[1] else None, start[2])
        text, tail = data.draw(_marked(before))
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
    assert parse_marker(after) == TodoMarker(
        wanted_state, wanted_due, before.topic if before else None)
    assert after.startswith("> ") == text.startswith("> ")
    assert after.endswith(("}}" if before else "}} ") + tail)
    assert _other_options(after) == (_other_options(text) if before else [])
    assert change_todo(after, state, due, today) == after


_ANY_CHANGE = st.tuples(st.sampled_from(_CHANGES), _DATES).map(
    lambda drawn: (drawn[0][0], _due_of(drawn[0][1], drawn[1])))


# the pieces a block reference is made of, and what can stand between them
_REF_PIECES = st.lists(st.sampled_from(
    ["((abcdef01))", "((#abcdef01))", "(#(abcdef01))", "(", ")", "abcdef01",
     "#", " ", "|", "a"]), max_size=8).map("".join)


@with_floors({"a reference dropped": 0.123,
              "only references with a tag mark in them": 0.133}, per="case")
@given(_REF_PIECES)
@settings(max_examples=400)
def test_a_cleaned_topic_holds_no_block_reference(name):
    count("case")
    cleaned = topic_value(name) or ""
    assert not re.search(r"\(\([a-zA-Z0-9_-]{6,32}\)\)", cleaned)
    assert (topic_value(cleaned) or "") == cleaned
    if "((abcdef01))" in name:
        event("a reference dropped")
    elif "((abcdef01))" in name.replace("#", ""):
        event("only references with a tag mark in them")


@with_floors({"began dated": 0.161,
              "came back without its brackets": 0.041,
              "came back with its brackets": 0.065}, per="case")
@given(_texts(_NOT_DUE), st.none() | _DATES,
       st.lists(st.tuples(_ANY_CHANGE,
                          st.none() | st.just(NO_TOPIC) | _NAMES),
                min_size=1, max_size=4), _DATES)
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
    for (state, due), topic in changes:
        changed = change_todo(changed, state, due, today, topic)
        states.append(state or states[-1])
    back = change_todo(changed, original.state, original.due or NO_DATE, today,
                       NO_TOPIC)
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
