# pattern: Functional Core
"""Where a page title went, by the renames, merges and deletes that count for
an edit. The shell (`rewrite_log.load_events`) reads the events. Titles are
compared as given: every one must be canonical already."""
from __future__ import annotations

from bisect import bisect_left, bisect_right
from collections import defaultdict
from collections.abc import Sequence
from dataclasses import dataclass
from itertools import pairwise
from typing import Final, Literal

from pkm.contracts.ops import NO_SEQ, SyncSeq
from pkm.refs import CanonicalTitle

# SQLite's largest integer, so no journal position is past it.
END_OF_JOURNAL: Final = SyncSeq(2**63 - 1)


@dataclass(frozen=True)
class PageEvent:
    """A rename or merge of `old` to `new`, or its delete when `new` is
    None. `merged`: a page had the title `new` already."""
    seq: SyncSeq
    old: CanonicalTitle
    new: CanonicalTitle | None
    merged: bool = False


@dataclass(frozen=True)
class Window:
    """The journal positions whose events count: low < seq <= high, for any
    span. Spans ascend and never overlap, but may touch. One out of order is
    a caller's bug, and fails here rather than as a link moved wrongly."""
    spans: tuple[tuple[SyncSeq, SyncSeq], ...]

    def __post_init__(self) -> None:
        assert (all(low <= high for low, high in self.spans)
                and all(before[1] <= after[0]
                        for before, after in pairwise(self.spans))
                ), f"spans out of order: {self.spans}"

    def holds(self, seq: SyncSeq) -> bool:
        return any(low < seq <= high for low, high in self.spans)

    def meet(self, other: Window) -> Window:
        """The positions both hold."""
        both = ((max(low, other_low), min(high, other_high))
                for low, high in self.spans
                for other_low, other_high in other.spans)
        return Window(tuple((low, high) for low, high in both if low < high))


@dataclass(frozen=True)
class Fate:
    """What became of a title. `unnamed`: no page had it before the events
    that count, so whoever wrote it did not mean the page renamed to it
    since."""
    kind: Literal["same", "moved", "gone", "unnamed"]
    # Where it is now, or the last name it had.
    title: CanonicalTitle
    # Each name it took, in order.
    names: tuple[CanonicalTitle, ...]
    # The events that moved or removed it.
    seqs: tuple[SyncSeq, ...]


class PageEvents:
    """The events a batch's edits are read against, found by title."""

    def __init__(self, events: Sequence[PageEvent]) -> None:
        self._events = tuple(sorted(events, key=lambda event: event.seq))
        # Each title's renames, merges and deletes away from it, and the
        # plain renames to it.
        self._away: defaultdict[CanonicalTitle, list[PageEvent]] = (
            defaultdict(list))
        self._taken: defaultdict[CanonicalTitle, list[SyncSeq]] = (
            defaultdict(list))
        for event in self._events:
            self._away[event.old].append(event)
            if event.new is not None and not event.merged:
                self._taken[event.new].append(event.seq)
        self._fates: dict[tuple[CanonicalTitle, Window], Fate] = {}

    def any_after(self, seq: SyncSeq) -> bool:
        return bool(self._events) and self._events[-1].seq > seq

    def next_after(self, seq: SyncSeq) -> SyncSeq | None:
        """The position of the first event past `seq`."""
        at = bisect_right(self._events, seq, key=lambda event: event.seq)
        return self._events[at].seq if at < len(self._events) else None

    def deleted_at(self, seq: SyncSeq) -> CanonicalTitle | None:
        """The page whose delete is at `seq`, if one is."""
        at = bisect_left(self._events, seq, key=lambda event: event.seq)
        event = self._events[at] if at < len(self._events) else None
        return (event.old if event is not None and event.seq == seq
                and event.new is None else None)

    def with_older(self, events: Sequence[PageEvent]) -> PageEvents:
        return PageEvents((*events, *self._events))

    def follow(self, title: CanonicalTitle, window: Window) -> Fate:
        """Where `title` went by the events `window` holds. The window must
        not start below the position these events were loaded from: one that
        was never loaded is missed, and the answer is wrong with no sign of
        it. A caller that looks further back adds the older ones first
        (`with_older`).

        Costs the events that name it, and those away from each name it
        takes, however many others there are; asked again with an equal
        window, one lookup."""
        key = (title, window)
        fate = self._fates.get(key)
        if fate is None:
            fate = self._fates[key] = self._walk(title, window)
        return fate

    def _walk(self, title: CanonicalTitle, window: Window) -> Fate:
        step = self._next_away(title, NO_SEQ, window)
        taken = next((seq for seq in self._taken.get(title, ())
                      if window.holds(seq)), None)
        if taken is not None and (step is None or taken < step.seq):
            return Fate("unnamed", title, (), ())
        at = title
        names: list[CanonicalTitle] = []
        seqs: list[SyncSeq] = []
        while step is not None:
            seqs.append(step.seq)
            if step.new is None:
                return Fate("gone", at, tuple(names), tuple(seqs))
            at = step.new
            names.append(at)
            step = self._next_away(at, step.seq, window)
        return Fate("moved" if seqs else "same", at, tuple(names),
                    tuple(seqs))

    def _next_away(self, title: CanonicalTitle, after: SyncSeq,
                   window: Window) -> PageEvent | None:
        """The first event past `after` that counts and moves or removes
        `title`. A walk only goes forward, so it looks at each event once."""
        events = self._away.get(title, [])
        start = bisect_right(events, after, key=lambda event: event.seq)
        for index in range(start, len(events)):
            if window.holds(events[index].seq):
                return events[index]
        return None
