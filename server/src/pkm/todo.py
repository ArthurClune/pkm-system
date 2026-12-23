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
from typing import Literal

TodoState = Literal["TODO", "DOING", "WAITING", "DONE"]
# what the CLI and MCP tools accept
TaskMark = Literal["TODO", "DONE"]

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


def _due_value(segment: str) -> datetime.date | None:
    """The date of a `due` segment, or None when it names no real day."""
    value = segment.partition(":")[2].strip()
    if not _ISO_DATE_RE.fullmatch(value):
        return None
    try:
        return datetime.date.fromisoformat(value)
    except ValueError:
        return None


def parse_marker(text: str) -> TodoMarker | None:
    m = _MARKER_RE.match(text)
    if m is None:
        return None
    _, segments = _split_options(m.group("options") or "")
    dates = [d for s in segments if _is_due(s) and (d := _due_value(s))]
    return TodoMarker(_STATES[m.group("state")], dates[-1] if dates else None)


def is_open(text: str) -> bool:
    marker = parse_marker(text)
    return marker is not None and marker.state != "DONE"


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


__all__ = ["TaskMark", "TodoMarker", "TodoState", "is_open", "parse_marker",
           "with_due", "with_state"]
