"""Where a page title went, by the renames and deletes that count
(`page_events`), and the loads of those events (`rewrite_log`)."""
from __future__ import annotations

from collections.abc import Callable, Iterator
from dataclasses import replace
from itertools import product

import pytest

from pkm.contracts.ops import SyncSeq
from pkm.database import Db, connect
from pkm.refs import CanonicalTitle
from pkm.schema import DDL
from pkm.server.page_events import (END_OF_JOURNAL, Fate, PageEvent,
                                    PageEvents, Window, deleted_titles)
from pkm.server.rewrite_log import (SeenEvents, load_events,
                                    load_older_events)
from pkm.test_data.ids import canonical_title_of, seq_of
from rawread import query_plan, trace

A, B, C, X = (canonical_title_of(t) for t in "ABCX")


def _rename(at: int, old: CanonicalTitle, new: CanonicalTitle,
            merged: bool = False) -> PageEvent:
    return PageEvent(seq_of(at), old, new, merged)


def _delete(at: int, title: CanonicalTitle) -> PageEvent:
    return PageEvent(seq_of(at), title, None)


def _window(*spans: tuple[int, int]) -> Window:
    return Window(tuple((seq_of(low), seq_of(high)) for low, high in spans))


def _after(position: int) -> Window:
    return Window(((seq_of(position), END_OF_JOURNAL),))


ALL = _after(0)


def _follow(*events: PageEvent, title: CanonicalTitle = A,
            window: Window = ALL) -> Fate:
    return PageEvents(events).follow(title, window)


def test_a_title_no_event_names_is_the_same():
    assert _follow(_rename(1, B, C)) == Fate("same", A, (), ())


def test_a_rename_away_moves_the_title():
    assert _follow(_rename(1, A, B)) == Fate("moved", B, (B,), (seq_of(1),))


def test_a_merge_away_moves_the_title():
    assert _follow(_rename(1, A, B, merged=True)) == Fate(
        "moved", B, (B,), (seq_of(1),))


def test_a_deleted_title_is_gone():
    assert _follow(_delete(1, A)) == Fate("gone", A, (), (seq_of(1),))


def test_renames_are_followed_on():
    assert _follow(_rename(1, A, B), _rename(2, B, C)) == Fate(
        "moved", C, (B, C), (seq_of(1), seq_of(2)))


def test_away_and_back_has_moved():
    assert _follow(_rename(1, A, B), _rename(2, B, A)) == Fate(
        "moved", A, (B, A), (seq_of(1), seq_of(2)))


def test_renamed_then_deleted_is_gone_under_its_last_name():
    assert _follow(_rename(1, A, B), _delete(2, B)) == Fate(
        "gone", B, (B,), (seq_of(1), seq_of(2)))


def test_gone_is_final_whatever_takes_the_name_later():
    assert _follow(_delete(1, A), _rename(2, X, A), _rename(3, A, B)) == Fate(
        "gone", A, (), (seq_of(1),))


def test_a_rename_to_the_title_first_means_it_named_no_page():
    assert _follow(_rename(1, X, A), _delete(2, A)) == Fate(
        "unnamed", A, (), ())


def test_a_merge_into_the_title_changes_nothing():
    assert _follow(_rename(1, X, A, merged=True), _rename(2, A, B)) == Fate(
        "moved", B, (B,), (seq_of(2),))


def test_a_rename_to_a_title_it_already_left_is_not_its_own():
    assert _follow(_rename(1, A, B), _rename(2, X, A), _delete(3, A)) == Fate(
        "moved", B, (B,), (seq_of(1),))


def test_a_rename_to_a_name_it_took_on_the_way_is_followed_past():
    # The rename to B at 2 needs the delete of B that the gap hides.
    assert _follow(_rename(1, A, B), _rename(3, X, B), _rename(4, B, C),
                   window=_window((0, 1), (2, 9))) == Fate(
        "moved", C, (B, C), (seq_of(1), seq_of(4)))


def test_two_pages_that_swapped_names_each_end_at_the_other():
    events = PageEvents([_rename(1, A, X), _rename(2, B, A),
                         _rename(3, X, B)])
    assert events.follow(A, ALL).title == B
    assert events.follow(B, ALL).title == A


def test_an_event_at_the_low_end_does_not_count():
    renamed = _rename(5, A, B)
    assert _follow(renamed, window=_after(5)).kind == "same"
    assert _follow(renamed, window=_after(4)).kind == "moved"


def test_an_event_at_the_high_end_counts():
    renamed = _rename(5, A, B)
    assert _follow(renamed, window=_window((0, 5))).kind == "moved"
    assert _follow(renamed, window=_window((0, 4))).kind == "same"


def test_a_window_with_a_gap_skips_the_events_in_it():
    events = [_rename(1, A, B), _rename(5, B, C), _rename(9, B, X)]
    assert _follow(*events, window=_window((0, 3), (7, 9))) == Fate(
        "moved", X, (B, X), (seq_of(1), seq_of(9)))


def test_a_rename_to_the_title_in_a_gap_did_not_happen():
    events = [_rename(2, X, A), _rename(5, A, B)]
    assert _follow(*events, window=_window((0, 1), (3, 9))).title == B


def test_no_event_counts_in_a_window_with_no_span():
    assert _follow(_rename(1, A, B), window=_window()).kind == "same"


def test_spans_that_touch_are_one_run():
    window = _window((5, 10), (10, 20))
    assert [window.holds(seq_of(n)) for n in (5, 6, 10, 11, 20, 21)] == [
        False, True, True, True, True, False]


def test_two_windows_meet_where_both_hold():
    one, other = _window((0, 5), (5, 10), (15, 20)), _window((3, 7), (9, 17))
    met = one.meet(other)
    assert met == other.meet(one) == _window((3, 5), (5, 7), (9, 10), (15, 17))
    assert one.meet(_window()) == _window()


@pytest.mark.parametrize("spans", [
    ((10, 20), (0, 5)),
    ((0, 10), (5, 20)),
    ((5, 4),),
])
def test_a_window_out_of_order_is_refused(spans):
    with pytest.raises(AssertionError):
        _window(*spans)


def test_older_events_go_before_those_held():
    seen = PageEvents([_rename(5, B, C)])
    assert seen.follow(A, ALL).kind == "same"
    both = seen.with_older([_rename(1, A, B)])
    assert both.follow(A, ALL) == Fate(
        "moved", C, (B, C), (seq_of(1), seq_of(5)))
    assert seen.follow(A, ALL).kind == "same"


def test_events_are_followed_by_position_in_whatever_order_they_come():
    assert _follow(_rename(3, A, C), _rename(2, B, A), _rename(1, A, B)) == Fate(
        "moved", C, (B, A, C), (seq_of(1), seq_of(2), seq_of(3)))


def _by_the_table(events: tuple[PageEvent, ...], title: CanonicalTitle,
                  window: Window) -> Fate:
    """The rule read one event at a time, over every event."""
    fate = Fate("same", title, (), ())
    for event in events:
        if not window.holds(event.seq):
            continue
        if event.old == fate.title:
            seqs = (*fate.seqs, event.seq)
            if event.new is None:
                return replace(fate, kind="gone", seqs=seqs)
            fate = Fate("moved", event.new, (*fate.names, event.new), seqs)
        elif (event.new == title and not event.merged
              and fate.kind == "same"):
            return Fate("unnamed", title, (), ())
    return fate


def test_every_short_history_follows_the_table():
    titles = (A, B, C)
    kinds = [(old, new, merged) for old in titles for new in titles
             if old != new for merged in (False, True)]
    kinds += [(old, None, False) for old in titles]
    windows = [ALL, _after(1), _window((0, 1), (2, 3))]
    reached = set()
    for history in product(kinds, repeat=3):
        events = tuple(PageEvent(seq_of(n), *kind)
                       for n, kind in enumerate(history, start=1))
        held = PageEvents(events)
        for window in windows:
            fate = held.follow(A, window)
            assert fate == _by_the_table(events, A, window), (events, window)
            reached.add(fate.kind)
    assert reached == {"same", "moved", "gone", "unnamed"}


class _CountingWindow(Window):
    """Counts the events a walk looks at."""
    looked: list[SyncSeq] = []

    def holds(self, seq: SyncSeq) -> bool:
        self.looked.append(seq)
        return super().holds(seq)


def _looks(events: list[PageEvent], follows: int = 1) -> int:
    window = _CountingWindow(ALL.spans)
    window.looked.clear()
    held = PageEvents(events)
    for _ in range(follows):
        held.follow(A, window)
    return len(window.looked)


def test_following_costs_the_titles_own_events():
    own = [_rename(20_001, X, A, merged=True), _rename(20_002, A, B),
           _rename(20_003, B, C)]
    others = [_rename(n, canonical_title_of(f"P{n}"),
                      canonical_title_of(f"Q{n}")) for n in range(1, 10_001)]
    assert 0 < _looks(own) == _looks([*others, *own])


def test_a_title_renamed_back_and_forth_is_walked_once():
    count = 2_000
    events = [_rename(n, *((A, B) if n % 2 else (B, A)))
              for n in range(1, count + 1)]
    once = _looks(events)
    assert once <= 2 * count
    assert _looks(events, follows=50) == once


@pytest.fixture()
def db() -> Iterator[Db]:
    con = connect(":memory:")
    con.executescript(DDL)
    yield con
    con.close()


def _journal(db: Db, head: int) -> None:
    db.execute("INSERT INTO changes(seq, kind, entity_id, deleted)"
               " VALUES (?, 'page', '1', 0)", (head,))


def _record(db: Db, *events: PageEvent) -> None:
    for event in events:
        if event.new is None:
            db.execute("INSERT INTO page_deletions(title, seq, deleted_at)"
                       " VALUES (?,?,1)", (event.old, event.seq))
        else:
            db.execute(
                "INSERT INTO page_renames(old_title, new_title, merged, seq,"
                " renamed_at) VALUES (?,?,?,?,1)",
                (event.old, event.new, int(event.merged), event.seq))


HISTORY = (_rename(2, A, B), _delete(4, X), _rename(6, C, B, merged=True),
           _delete(8, B))


@pytest.fixture()
def recorded(db) -> Db:
    _journal(db, 9)
    # Written newest first, so that only `seq` can give the order.
    _record(db, *reversed(HISTORY))
    return db


def test_load_events_reads_renames_and_deletes_in_order(recorded):
    assert load_events(recorded, seq_of(0)) == SeenEvents(
        seq_of(0), seq_of(9), HISTORY)


@pytest.mark.parametrize("seen", range(10))
def test_the_two_loads_split_the_record_at_the_position(recorded, seen):
    older = tuple(e for e in HISTORY if e.seq <= seen)
    assert load_older_events(recorded, seq_of(seen)) == older
    assert load_events(recorded, seq_of(seen)) == SeenEvents(
        seq_of(seen), seq_of(9), HISTORY[len(older):])


def test_load_events_on_an_empty_journal(db):
    assert load_events(db, seq_of(0)) == SeenEvents(seq_of(0), seq_of(0), ())


def test_a_seen_seq_beyond_the_head_counts_every_event(recorded):
    assert load_events(recorded, seq_of(10)) == SeenEvents(
        seq_of(0), seq_of(9), HISTORY)


def _statements(db: Db, load: Callable[[], object]) -> list[str]:
    seen: list[str] = []
    trace(db, seen.append)
    try:
        load()
    finally:
        trace(db, None)
    return seen


def test_load_events_is_one_statement(recorded):
    assert len(_statements(
        recorded, lambda: load_events(recorded, seq_of(4)))) == 1


@pytest.mark.parametrize("load", [load_events, load_older_events])
def test_the_loads_seek_by_seq(recorded, load):
    (sql,) = _statements(recorded, lambda: load(recorded, seq_of(4)))
    plan = query_plan(recorded, sql)
    for table in ("page_renames", "page_deletions"):
        reads = [step for step in plan if f" {table} " in f"{step} "]
        assert len(reads) == 1, plan
        assert reads[0].startswith(
            f"SEARCH {table} USING INDEX idx_{table}_seq (seq"), plan


def test_the_deleted_titles_leave_out_renames_and_merges():
    assert deleted_titles((*HISTORY, _delete(9, B))) == {X, B}
    assert deleted_titles((_rename(2, A, B), _rename(6, C, B, True))) == set()
