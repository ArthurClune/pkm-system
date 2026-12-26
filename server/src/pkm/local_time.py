# pattern: Imperative Shell
"""This machine's calendar. Each conversion follows the zone's rules on the
date converted: today's UTC offset is an hour out across a clock change."""
from __future__ import annotations

from datetime import date, datetime, timezone

# No zone's offset can be worked out at the very ends of `datetime`'s range,
# and no block was edited there, so both conversions stop a little short.
_FIRST = datetime(1, 1, 3)
_LAST = datetime(9999, 12, 29)
_FIRST_MS = int(_FIRST.replace(tzinfo=timezone.utc).timestamp() * 1000)
_LAST_MS = int(_LAST.replace(tzinfo=timezone.utc).timestamp() * 1000)


def local_time(ms: int) -> datetime:
    """The local wall clock, naive, at an epoch-ms time."""
    return datetime.fromtimestamp(min(max(ms, _FIRST_MS), _LAST_MS) / 1000)


def local_day(ms: int) -> date:
    """The local day of an epoch-ms time."""
    return local_time(ms).date()


def local_instant(wall: datetime) -> datetime:
    """The instant a naive local wall-clock time names."""
    return min(max(wall, _FIRST), _LAST).astimezone()
