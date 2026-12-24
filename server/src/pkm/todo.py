# pattern: Functional Core
"""Block-start todo marker `{{STATE | due: YYYY-MM-DD}}`: the Python mirror
of web/src/grammar/todo.ts, held to it by shared/fixtures/todo_parity.json.
The web's scanner accepts each bracket side independently (documented
leniency), so the regex does too. Only a marker at block start (after an
exact '> ' quote prefix) counts."""
from __future__ import annotations

import datetime
import re
from dataclasses import dataclass
from enum import Enum
from typing import Final, Literal

from pkm.echo import echo

TodoState = Literal["TODO", "DOING", "WAITING", "DONE"]

# the read filter's status: "open" is every state but DONE
StatusFilter = Literal["open", "todo", "doing", "waiting", "done"]


class NoDate(Enum):
    """A date asked to be cleared; None stands for a date not given."""
    NO_DATE = "none"


NO_DATE: Final = NoDate.NO_DATE
Due = datetime.date | NoDate


class TodoWordError(ValueError):
    """A date or date filter word that names nothing."""


_WEEKDAYS = ("monday", "tuesday", "wednesday", "thursday", "friday",
             "saturday", "sunday")
_WEEKDAY_NUMBERS = {word: number for number, name in enumerate(_WEEKDAYS)
                    for word in (name, name[:3])}
_STATUS_STATES: dict[StatusFilter, tuple[TodoState, ...]] = {
    "open": ("TODO", "DOING", "WAITING"), "todo": ("TODO",),
    "doing": ("DOING",), "waiting": ("WAITING",), "done": ("DONE",)}

_STATES: dict[str, TodoState] = {
    "TODO": "TODO", "DOING": "DOING", "WAITING": "WAITING", "DONE": "DONE"}

_MARKER_RE = re.compile(
    r"^(?P<quote>> )?\{\{(?P<open>\[\[)?(?P<state>TODO|DOING|WAITING|DONE)"
    r"(?P<close>\]\])?(?P<options> +\| [^{}\[\]`\n]*)?\}\}")
_ISO_DATE_RE = re.compile(r"[1-9][0-9]{3}-[0-9]{2}-[0-9]{2}")


@dataclass(frozen=True)
class TodoMarker:
    state: TodoState
    due: datetime.date | None


def _split_options(options: str) -> tuple[str, list[str]]:
    """(padding and first separator, raw segments) of a matched `options`."""
    if not options:
        return " | ", []
    start = options.index("| ") + 2
    return options[:start], options[start:].split(" | ")


def _is_due(segment: str) -> bool:
    name, colon, _ = segment.partition(":")
    return bool(colon) and name.strip().lower() == "due"


def _iso_day(value: str) -> datetime.date | None:
    """The day `value` spells as YYYY-MM-DD, or None."""
    if not _ISO_DATE_RE.fullmatch(value):
        return None
    try:
        return datetime.date.fromisoformat(value)
    except ValueError:
        return None


def _due_value(segment: str) -> datetime.date | None:
    """The date of a `due` segment, or None when it names no real day."""
    return _iso_day(segment.partition(":")[2].strip())


def parse_marker(text: str) -> TodoMarker | None:
    m = _MARKER_RE.match(text)
    if m is None:
        return None
    _, segments = _split_options(m.group("options") or "")
    dates = [d for s in segments if _is_due(s) and (d := _due_value(s))]
    return TodoMarker(_STATES[m.group("state")], dates[-1] if dates else None)


def marker_sql(column: str) -> str:
    """SQL that holds for every text `parse_marker` takes, and for few
    others: a state starts at the third character, or up to four later behind
    `> ` and `[[`. SQLite uses the index over it (schema.py) only for a query
    that repeats it exactly. The braces come first because every write to a
    block runs this, and most texts have none."""
    states = " OR ".join(f"instr({column}, '{state}') BETWEEN 3 AND 7"
                         for state in _STATES)
    return f"(instr({column}, '{{{{') BETWEEN 1 AND 3 AND ({states}))"


def due_date(text: str) -> datetime.date | None:
    """The date of the todo `text` starts with, if it has one."""
    marker = parse_marker(text)
    return marker.due if marker is not None else None


def _render(m: re.Match[str], state: str, options: str) -> str:
    """The matched text with its marker rewritten. DOING and WAITING never
    keep inner brackets: `[[DOING]]` is a link and would create a page."""
    bracketed = state in ("TODO", "DONE")
    opening = (m.group("open") or "") if bracketed else ""
    closing = (m.group("close") or "") if bracketed else ""
    quote = m.group("quote") or ""
    return (f"{quote}{{{{{opening}{state}{closing}{options}}}}}"
            f"{m.string[m.end():]}")


def with_state(text: str, state: TodoState | None) -> str:
    """Return `text` with its marker set to `state`, or stripped when state
    is None. Keeps the options and quote prefix; adding a marker to plain
    text uses the bare {{TODO}} form the web app emits."""
    m = _MARKER_RE.match(text)
    if m is None:
        if state is None:
            return text
        quote = "> " if text.startswith("> ") else ""
        return f"{quote}{{{{{state}}}}} {text[len(quote):]}"
    if state is None:
        return (m.group("quote") or "") + text[m.end():].removeprefix(" ")
    return _render(m, state, m.group("options") or "")


def with_due(text: str, due: datetime.date | None) -> str:
    """Return `text` with its marker's date set, or cleared when due is None;
    text with no marker comes back unchanged. Other options keep their
    bytes. A new `due` goes first: after a segment ending in " |" the
    separator would be read one character early and the date lost."""
    m = _MARKER_RE.match(text)
    if m is None:
        return text
    lead, segments = _split_options(m.group("options") or "")
    kept = [s for s in segments if not _is_due(s)]
    if due is not None:
        first = next((i for i, s in enumerate(segments) if _is_due(s)), 0)
        kept.insert(first, f"due: {due.isoformat()}")
    return _render(m, m.group("state"),
                   lead + " | ".join(kept) if kept else "")


def parse_due(word: str, today: datetime.date) -> Due:
    """The date a write is asked for. A weekday is the next one, never
    today."""
    wanted = word.lower()
    if wanted == "none":
        return NO_DATE
    if wanted == "today":
        return today
    if wanted == "tomorrow":
        return today + datetime.timedelta(days=1)
    if wanted in _WEEKDAY_NUMBERS:
        ahead = (_WEEKDAY_NUMBERS[wanted] - today.weekday()) % 7 or 7
        return today + datetime.timedelta(days=ahead)
    day = _iso_day(wanted)
    if day is None:
        raise TodoWordError(
            f"{echo(word)} is not a date: use YYYY-MM-DD, today, tomorrow, "
            "a weekday name or none")
    return day


def given_due(word: str | None, today: datetime.date) -> Due | None:
    """`parse_due` for an optional argument: None stays "not given"."""
    return None if word is None else parse_due(word, today)


@dataclass(frozen=True)
class DueFilter:
    # first and last day matched; None matches the undated instead
    days: tuple[datetime.date, datetime.date] | None

    def matches(self, due: datetime.date | None) -> bool:
        if self.days is None or due is None:
            return self.days is None and due is None
        first, last = self.days
        return first <= due <= last


def parse_when(word: str, today: datetime.date) -> DueFilter:
    """The days a read is asked for; "week" is today and the next six."""
    wanted = word.lower()
    if wanted == "none":
        return DueFilter(None)
    if wanted == "overdue":
        yesterday = today - datetime.timedelta(days=1)
        return DueFilter((datetime.date.min, yesterday))
    if wanted == "today":
        return DueFilter((today, today))
    if wanted == "week":
        return DueFilter((today, today + datetime.timedelta(days=6)))
    day = _iso_day(wanted)
    if day is None:
        raise TodoWordError(
            f"{echo(word)} is not a date filter: use overdue, today, week, "
            "none or YYYY-MM-DD")
    return DueFilter((day, day))


def status_matches(text: str, status: StatusFilter) -> bool:
    marker = parse_marker(text)
    return marker is not None and marker.state in _STATUS_STATES[status]


def settled_due(text: str, state: TodoState | None, due: Due | None,
                today: datetime.date) -> Due | None:
    """The date `change_todo` sets: the one given, else today for text with
    no marker, unless it is made DONE, else None, which keeps what the text
    has. Given back as `due`, it leaves the same text on any later day."""
    if due is None and state != "DONE" and parse_marker(text) is None:
        return today
    return due


def change_todo(text: str, state: TodoState | None, due: Due | None,
                today: datetime.date) -> str:
    """Return `text` as a todo with the asked state and date; None leaves
    either as it is. Text with no marker becomes a todo, dated today when no
    date is given unless it is made DONE. Every status or date a tool sets,
    and every todo it makes, goes through here; a text write stores a marker
    as typed."""
    if state is None and due is None:
        raise ValueError("change_todo needs a state or a due date")
    before = parse_marker(text)
    wanted: TodoState = state or (before.state if before else "TODO")
    due = settled_due(text, state, due, today)
    after = with_state(text, wanted)
    if due is None:
        return after
    return with_due(after, None if isinstance(due, NoDate) else due)


__all__ = ["NO_DATE", "Due", "DueFilter", "NoDate", "StatusFilter",
           "TodoMarker", "TodoState", "TodoWordError", "change_todo",
           "due_date", "given_due", "marker_sql", "parse_due", "parse_marker",
           "parse_when", "settled_due", "status_matches", "with_due",
           "with_state"]
