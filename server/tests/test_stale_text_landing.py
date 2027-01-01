"""How the text of an old edit lands (`stale_text.land_text`): by its age,
the events since, and the copies its block's steps hold. The steps and the
events are written by hand."""
from __future__ import annotations

import inspect
from collections.abc import Mapping, Sequence
from dataclasses import replace

import pytest
from stale_text_cases import NO_BOUND
from scaling import loop_steps

from pkm.contracts.ops import (MAX_BLOCK_TEXT_CHARS, MAX_LINK_NESTING,
                               BlockUid, ClientId, SyncSeq, text_hash)
from pkm.contracts.titles import CanonicalTitle
from pkm.refs import canonicalize_title
from pkm.server import page_events, stale_text
from pkm.server.link_moves import move_links
from pkm.server.page_events import (END_OF_JOURNAL, PageEvent, PageEvents,
                                    Window)
from pkm.server.stale_text import (ROW_CHARS, BlockRewrite, Landed,
                                   RewriteHistory, RewriteStep, StepCopy,
                                   TextAge, Walk,
                                   classify_text_edit, drops_typed_link,
                                   land_text, op_step, text_age)
from pkm.server.rewrite_log import rewrites_within
from pkm.test_data.ids import (canonical_title_of, client_id_of, seq_of,
                               uid_of)

A, B, C, D, X, Y, Z = (canonical_title_of(t) for t in "ABCDXYZ")
TWO = canonical_title_of("Two words")
ME, OTHER = client_id_of("me_client"), client_id_of("other_client")
U, V, W = uid_of("landing_u"), uid_of("landing_v"), uid_of("landing_w")
FULL = MAX_BLOCK_TEXT_CHARS


def canonical(raw: str) -> CanonicalTitle:
    return canonical_title_of(canonicalize_title(raw, plain_space=True))


def _rename(at: int, old: CanonicalTitle, new: CanonicalTitle,
            merged: bool = False) -> PageEvent:
    return PageEvent(seq_of(at), old, new, merged)


def _delete(at: int, title: CanonicalTitle) -> PageEvent:
    return PageEvent(seq_of(at), title, None)


def _step(low: int, high: int,
          copies: Mapping[BlockUid, tuple[str, int]] | None = None,
          sent_by: ClientId | None = None) -> RewriteStep:
    """A step over (low, high]. Nothing here reads its hashes: finding a
    walk's steps is not this code's work."""
    return RewriteStep(
        text_hash(f"at {low}"), text_hash(f"at {high}"), seq_of(low),
        seq_of(high), sent_by,
        {uid: StepCopy(text, seq_of(at))
         for uid, (text, at) in (copies or {}).items()})


def _age(seen: int | None, steps: Sequence[RewriteStep]) -> TextAge | None:
    return text_age(None if seen is None else seq_of(seen), steps,
                    RewriteHistory(), ME)


def _land(text: str, *events: PageEvent, steps: Sequence[RewriteStep] = (),
          seen: int | None = 0, allowance: int = NO_BOUND) -> Landed:
    return land_text(text, steps, _age(seen, steps), PageEvents(events),
                     canonical, allowance)


def _drops(sent: str, current: str, *events: PageEvent,
           steps: Sequence[RewriteStep] = (), seen: int | None = 0,
           landed: str | None = None) -> bool:
    lands = _land(sent, *events, steps=steps, seen=seen)
    if landed is not None:
        lands = lands._replace(text=landed)
    return drops_typed_link(sent, lands, current, steps, _age(seen, steps),
                            PageEvents(events), canonical, ME)


def _padded(head: str, length: int = FULL) -> str:
    return head + "." * (length - len(head))


# -- how old a text is ----------------------------------------------------

def test_with_neither_a_position_nor_a_step_a_text_has_no_age():
    assert _age(None, []) is None
    assert _land("[[A]]", _rename(1, A, B), seen=None) == Landed(
        "[[A]]", frozenset(), 0)


def test_a_seen_seq_alone_counts_every_event_after_it():
    assert _age(7, []) == TextAge(seq_of(7), seq_of(7), END_OF_JOURNAL)


@pytest.mark.parametrize("sent_by", [None, ME])
def test_an_older_first_step_ages_the_text(
        sent_by: ClientId | None):
    age = _age(7, [_step(3, 5, sent_by=sent_by), _step(6, 9)])
    assert age == TextAge(seq_of(3), seq_of(7), END_OF_JOURNAL)


def test_a_later_first_step_does_not_make_the_text_younger():
    assert _age(7, [_step(8, 9)]) == TextAge(
        seq_of(7), seq_of(7), END_OF_JOURNAL)


def test_another_clients_step_does_not_age_the_text():
    steps = [_step(3, 5, sent_by=OTHER), _step(6, 9)]
    assert _age(7, steps) == TextAge(seq_of(7), seq_of(7), END_OF_JOURNAL)
    # this device saw A renamed at 5, so its [[A]] is a new page
    assert _land("[[A]]", _rename(5, A, B), steps=steps, seen=7
                 ).text == "[[A]]"
    assert _land("[[A]]", _rename(5, A, B), steps=[_step(3, 5)], seen=7
                 ).text == "[[B]]"


@pytest.mark.parametrize("sent_by", [None, ME, OTHER])
def test_no_seen_seq_counts_the_walks_own_range(
        sent_by: ClientId | None):
    steps = [_step(3, 5, sent_by=sent_by), _step(8, 9)]
    assert _age(None, steps) == TextAge(seq_of(3), None, seq_of(9))
    events = [_rename(3, X, D), _rename(5, A, B), _rename(9, B, C),
              _rename(10, C, D)]
    # neither the event the first step starts at nor one after the last
    assert _land("[[A]] [[X]]", *events, steps=steps, seen=None
                 ).text == "[[C]] [[X]]"


def test_a_window_past_the_end_of_the_age_holds_nothing():
    age = TextAge(seq_of(3), None, seq_of(9))
    assert age.window(seq_of(4)) == Window(((seq_of(4), seq_of(9)),))
    assert age.window(seq_of(9)) == Window(())
    assert age.window(seq_of(10)) == Window(())


def test_a_copy_newer_than_the_age_lands_as_it_is():
    steps = [_step(3, 5, {U: ("[[A]]", 7)})]
    assert _land(f"(({U}))", _rename(8, A, B), steps=steps, seen=None
                 ).text == "[[A]]"


def test_steps_that_go_back_in_time_refuse_nothing():
    # The walk takes no such chain. If one came, the push must still land.
    steps = [_step(6, 9, {U: ("[[A]]", 9)}), _step(2, 4), _step(8, 7),
             _step(3, 7)]
    text = f"[[A]] (({U}))"
    for seen, landed in ((None, "[[A]] [[A]]"), (0, "[[B]] [[A]]"),
                         (5, "[[A]] [[A]]"), (20, "[[A]] [[A]]")):
        assert _land(text, _rename(3, A, B), steps=steps, seen=seen
                     ).text == landed
        # the event is inside a step, wherever that step comes
        assert not _drops(text, "[[A]]", _rename(3, A, B), steps=steps,
                          seen=seen)
    assert _drops(text, "[[A]]", _rename(10, A, B), steps=steps)


# -- where the links of the text go ---------------------------------------

def test_a_title_unnamed_at_since_is_followed_again_from_seen():
    steps = [_step(2, 4)]
    events = [_rename(5, X, A), _rename(9, A, B)]
    # added to the old text after the device saw X become A
    assert _land("[[A]]", *events, steps=steps, seen=7).text == "[[B]]"
    # had it not seen that, it meant a page of its own
    assert _land("[[A]]", *events, steps=steps, seen=4).text == "[[A]]"
    assert _land("[[A]]", *events, seen=4).text == "[[A]]"


def test_a_named_title_is_not_followed_again_from_seen():
    events = [_rename(3, A, B), _rename(5, X, A), _rename(9, A, C)]
    assert _land("[[A]]", *events, steps=[_step(2, 4)], seen=7
                 ).text == "[[B]]"


USER_CHANGES = {
    "a new line": (
        "[[A]]", [_rename(5, A, B)], [], "[[B]]"),
    "typed over, then renamed": (
        "[[A]] x", [_rename(5, A, B)], [], "[[B]] x"),
    "renamed, typed over, then deleted": (
        "[[A]] x", [_rename(5, A, C), _delete(8, C)], [_step(4, 5)], "C x"),
    "a link put back in a second edit": (
        "[[A]] x", [_rename(5, A, C)], [], "[[C]] x"),
    "deleted, typed back, the new page renamed": (
        "[[A]] x", [_delete(5, A), _rename(8, A, B)], [_step(4, 5)], "A x"),
    "renamed, the old link typed back": (
        "[[A]] x", [_rename(5, A, B)], [], "[[B]] x"),
    "renamed, then deleted": (
        "A:: #A [[ A ]]", [_rename(5, A, B), _delete(6, B)],
        [_step(4, 5), _step(5, 6)], "`B`:: B B"),
    "renamed twice, typed over between": (
        "[[A]] x", [_rename(5, A, B), _rename(8, B, C)], [_step(4, 5)],
        "[[C]] x"),
    "made offline, another page had the name and went": (
        "[[A]] x", [_rename(5, X, A), _delete(7, A)], [], "[[A]] x"),
    "a daily note deleted, which is no event": (
        "[[December 30th, 2026]] x", [], [_step(4, 5)],
        "[[December 30th, 2026]] x"),
    "two pages that swapped names": (
        "[[A]] [[B]]", [_rename(5, A, X), _rename(6, B, A),
                        _rename(7, X, B)], [], "[[B]] [[A]]"),
    "renamed away and back": (
        "[[A]] x", [_rename(5, A, B), _rename(6, B, A)], [], "[[A]] x"),
}


@pytest.mark.parametrize("case", USER_CHANGES)
def test_what_changes_for_the_user(case):
    text, events, steps, landed = USER_CHANGES[case]
    assert _land(text, *events, steps=steps, seen=3).text == landed


def test_the_lost_titles_are_the_sent_texts_own():
    events = [_rename(5, A, B), _delete(6, C), _rename(7, X, D),
              _rename(8, TWO, X), _rename(9, X, TWO)]
    landed = _land(f"[[A]] [[C]] [[D]] [[Two words]] (({U}))", *events,
                   steps=[_step(3, 4, {U: ("[[X]]", 4)})], seen=3)
    assert landed.text == "[[B]] C [[D]] [[Two words]] [[D]]"
    assert landed.lost == {A, C}


# -- copies for refs to deleted blocks ------------------------------------

def test_a_copy_stands_in_for_each_ref_and_embed():
    steps = [_step(3, 5, {U: ("one", 5)}), _step(6, 8, {V: ("two", 8)})]
    assert _land(f"(({V})) (({U})) {{{{embed: (({U}))}}}} (({W})) `(({U}))`",
                 steps=steps).text == f"two one one (({W})) `(({U}))`"


def test_a_copy_holding_a_ref_a_later_copy_fills():
    first = _step(3, 5, {U: (f"see (({V}))", 5)})
    last = _step(6, 8, {V: ("end", 8)})
    assert _land(f"(({U}))", steps=[first, last]).text == "see end"
    # an op's step holds both, in either order
    for copies in ({U: (f"see (({V}))", 5), V: ("end", 8)},
                   {V: ("end", 8), U: (f"see (({V}))", 5)}):
        assert _land(f"(({U}))", steps=[_step(3, 9, copies)]
                     ).text == "see end"


def test_a_ref_in_a_copy_to_a_block_gone_before_it_stays():
    steps = [_step(3, 9, {U: (f"see (({V}))", 8), V: ("end", 5)})]
    assert _land(f"(({U}))", steps=steps).text == f"see (({V}))"
    assert _land(f"(({U})) (({V}))", steps=steps
                 ).text == f"see (({V})) end"


def test_copies_of_one_position_that_hold_each_other_go_in_once():
    steps = [_step(3, 5, {U: (f"u (({V}))", 5), V: (f"v (({U}))", 5)})]
    # the allowance ends a loop that would go round for ever
    landed = _land(f"(({U})) (({V}))", steps=steps, allowance=10_000)
    assert landed.text == f"u (({V})) v (({U}))"


def test_a_copys_link_moves_from_its_own_position():
    # at 5 the copy's B is the page that was A
    events = [_rename(4, A, B), _rename(7, B, C)]
    steps = [_step(3, 5, {U: ("[[B]]", 5)})]
    assert _land(f"(({U}))", *events, steps=steps).text == "[[C]]"
    assert _land(f"[[B]] (({U}))", *events, steps=steps
                 ).text == "[[B]] [[C]]"
    # and its A is another page, made since the rename
    steps = [_step(3, 5, {U: ("[[A]]", 5)})]
    assert _land(f"[[A]] (({U}))", *events, steps=steps
                 ).text == "[[C]] [[A]]"


def test_each_copy_moves_from_its_own_position():
    events = [_rename(4, A, B), _rename(6, A, C)]
    steps = [_step(1, 9, {U: ("[[A]]", 3), V: ("[[A]]", 5),
                          W: ("[[A]]", 7)})]
    assert _land(f"(({U})) (({V})) (({W}))", *events, steps=steps
                 ).text == "[[B]] [[C]] [[A]]"


def test_a_copys_links_are_not_moved_twice():
    events = [_rename(6, A, X), _rename(7, B, A), _rename(8, X, B)]
    steps = [_step(3, 5, {U: ("[[A]] [[B]]", 5)})]
    assert _land(f"(({U}))", *events, steps=steps).text == "[[B]] [[A]]"


def test_the_first_copy_the_walk_meets_goes_in():
    steps = [_step(3, 5, {U: ("one", 5)}), _step(6, 8, {U: ("two", 8)})]
    assert _land(f"(({U}))", steps=steps).text == "one"


def test_a_copy_does_not_look_a_title_up_again_from_seen():
    events = [_rename(5, X, A), _rename(9, A, B)]
    steps = [_step(2, 4, {U: ("[[A]]", 4)})]
    # the server wrote the copy at 4, when no page was called A
    assert _land(f"(({U})) [[A]]", *events, steps=steps, seen=7
                 ).text == "[[A]] [[B]]"


def test_a_link_formed_across_a_copys_edge():
    steps = [_step(3, 5, {U: ("A", 5)})]
    for text, landed in ((f"[[(({U}))]]", "[[B]]"), (f"#(({U}))", "#B"),
                         (f"(({U})):: v", "B:: v")):
        assert _land(text, _rename(7, A, B), steps=steps).text == landed
        # by the copy's position, not the text's
        assert _land(text, _rename(4, A, B), steps=steps).text == \
            text.replace(f"(({U}))", "A")
    assert _land(f"(({U})):: v", _delete(7, A), steps=steps
                 ).text == "`A`:: v"


def test_a_link_a_copy_forms_to_the_page_its_own_delete_took_is_plain():
    # the delete put the copy in the block first and unlinked it after
    steps = [_step(3, 5, {U: ("A", 5)})]
    for text in (f"[[(({U}))]]", f"#(({U}))"):
        assert _land(text, _delete(5, A), steps=steps).text == "A"
        # a page of that name made since, and renamed, is another
        assert _land(text, _delete(5, A), _rename(7, A, B), steps=steps
                     ).text == "A"
        assert _land(text, _delete(5, B), _rename(7, A, B), steps=steps
                     ).text == text.replace(f"(({U}))", "B")


def test_a_formed_link_is_moved_and_the_links_beside_it_are_not_again():
    # The text's own A goes to B, which is not the page a copy at 7 calls B.
    events = [_rename(5, A, B), _rename(6, B, C), _rename(8, B, D),
              _rename(9, A, X)]
    steps = [_step(3, 7, {U: ("A", 7), V: ("[[B]]", 7)})]
    assert _land(f"[[A]] [[(({U}))]] (({V}))", *events, steps=steps
                 ).text == "[[C]] [[X]] [[D]]"


def test_a_link_formed_of_two_copies_moves_from_the_later():
    events = [_rename(6, canonical_title_of(f"A (({V}))"), D),
              _rename(7, canonical_title_of("A b"), B),
              _rename(9, canonical_title_of("A b"), C)]
    steps = [_step(3, 5, {U: ("A", 5)}), _step(7, 8, {V: ("b", 8)})]
    assert _land(f"[[(({U})) (({V}))]]", events[1], events[2], steps=steps
                 ).text == "[[C]]"


def test_a_link_formed_round_a_copys_gone_link_is_plain_too():
    # `[[[[A]]]]`, had the text been there: the delete takes both links. At
    # 5 no page was called B, so the B left must not be looked up from there.
    steps = [_step(3, 5, {U: ("[[A]]", 5)})]
    for text in (f"[[(({U}))]]", f"#(({U}))"):
        assert _land(text, _rename(7, A, B), _delete(8, B), steps=steps
                     ).text == "B"


def test_a_copys_leading_name_is_an_attribute_only_at_the_start():
    steps = [_step(3, 5, {U: ("A:: v", 5)})]
    renamed, gone = _rename(7, A, B), _delete(7, A)
    assert _land(f"see (({U}))", renamed, steps=steps).text == "see A:: v"
    assert _land(f"see (({U}))", gone, steps=steps).text == "see A:: v"
    assert _land(f"(({U}))", renamed, steps=steps).text == "B:: v"
    assert _land(f"(({U}))", gone, steps=steps).text == "`A`:: v"


def test_a_copy_that_starts_with_a_tag_or_is_empty():
    steps = [_step(3, 5, {U: ("#A", 5), V: ("", 5)})]
    assert _land(f"(({U}))(({V})) x (({U}))", _rename(7, A, B), steps=steps
                 ).text == "#B x #B"


# -- a link typed back ----------------------------------------------------

def test_a_link_typed_back_after_its_page_was_deleted():
    # The block was typed back to the text sent from, so no step is walked.
    assert _drops("[[A]] x", "[[A]]", _delete(5, A))
    # Or the walk's step is an earlier one.
    assert _drops("[[A]] x", "[[A]] y", _delete(5, A), steps=[_step(1, 2)])
    assert not _drops("[[A]] x", "A", _delete(5, A))


def test_a_link_typed_back_after_its_page_was_renamed():
    assert _drops("[[A]] x", "[[A]]", _rename(5, A, B))
    # nothing is lost where the two agree
    assert not _drops("[[A]] x", "[[B]]", _rename(5, A, B))
    assert not _drops("[[A]] x", "[[A]]", _rename(5, A, B),
                      _rename(6, B, A))


def test_an_event_inside_the_walk_is_no_sign():
    steps = [_step(4, 5)]
    assert not _drops("[[A]] x", "A", _delete(5, A), steps=steps)
    # that A came with the step's own text, or was typed and is in the hash
    assert not _drops("[[A]] x", "[[A]]", _delete(5, A), steps=steps)
    assert not _drops("[[A]] x", "[[B]]", _rename(5, A, B), steps=steps)


def test_a_loss_with_every_event_inside_the_walk_is_no_sign():
    # A is looked up from 7, and the walk's A, from 2, is another page.
    events = [_rename(4, X, A), _rename(6, A, D), _rename(8, A, B)]
    steps = [_step(2, 3), _step(5, 6), _step(7, 8)]
    assert _land("[[A]]", *events, steps=steps, seen=7).text == "[[B]]"
    assert not _drops("[[A]]", "[[D]]", *events, steps=steps, seen=7)


def test_the_title_is_followed_through_the_walks_own_events():
    events = [_rename(5, A, B), _rename(8, B, C)]
    steps = [_step(4, 5)]
    # the walk left the block with B, which moved on outside it
    assert _drops("[[A]] x", "[[B]]", *events, steps=steps)
    assert not _drops("[[A]] x", "[[A]]", *events, steps=steps)
    assert not _drops("[[A]] x", "[[C]]", *events, steps=steps)
    # deleted in the walk: it leads nowhere
    assert not _drops("[[A]] x", "[[A]]", _rename(4, A, B), _delete(7, A),
                      steps=[_step(6, 7)])


def test_a_title_looked_up_again_from_seen_is_followed_from_there():
    events = [_rename(5, X, A), _rename(9, A, B)]
    # Added after seeing X become A. The rename at 9 would have rewritten
    # the block's A, so someone typed it since, in the walk or not.
    for step in (_step(4, 5), _step(2, 3)):
        assert _land("[[A]]", *events, steps=[step], seen=7).text == "[[B]]"
        assert _drops("[[A]]", "[[A]]", *events, steps=[step], seen=7)
        assert not _drops("[[A]]", "[[B]]", *events, steps=[step], seen=7)


def test_a_title_that_named_no_page_in_the_walk_is_passed_over():
    # The sender meant the A that became B. The block's A was its X.
    events = [_rename(3, A, B), _rename(5, X, A)]
    steps = [_step(4, 5)]
    assert _land("[[A]]", *events, steps=steps, seen=2).text == "[[B]]"
    assert not _drops("[[A]]", "[[A]]", *events, steps=steps, seen=2)


def test_an_event_in_the_gap_between_two_steps_is_a_sign():
    events = [_rename(2, X, Y), _delete(4, A), _rename(7, Y, Z)]
    steps = [_step(1, 2), _step(6, 7)]
    assert _land("[[A]] [[X]] more", *events, steps=steps, seen=1
                 ).text == "A [[Z]] more"
    assert _drops("[[A]] [[X]] more", "[[A]] [[Z]]", *events, steps=steps,
                  seen=1)


def test_the_walk_counts_only_from_the_age():
    # Another client's step starts before this device's position, which had
    # seen the first rename.
    events = [_rename(3, A, B), _rename(6, A, C), _rename(9, A, D)]
    steps = [_step(1, 5, sent_by=OTHER)]
    assert _drops("[[A]]", "[[A]]", *events, steps=steps, seen=4)
    # Counted from the walk's start, B would be a link typed back.
    assert not _drops("[[A]]", "[[B]]", *events, steps=steps, seen=4,
                      landed="[[C]] [[B]]")
    # The other client's A went to B, so an edit that takes B out is kept.
    assert _drops("[[A]]", "[[B]]", *events, steps=steps, seen=4)


# The device's text is from after A became B, the other's from before: its
# step brought the block a link to B, though A is gone inside that step.
MIXED = [_rename(3, A, B), _delete(6, A), _rename(8, X, Y)]
OTHERS_STEPS = [
    [_step(1, 8, sent_by=OTHER)],
    # one that took a route's age is its sender's all the same
    [_step(4, 5), replace(_step(5, 8, sent_by=OTHER), own_base_seq=seq_of(1))],
    [replace(_step(1, 8, sent_by=OTHER), own_base_seq=seq_of(1))],
]


@pytest.mark.parametrize("steps", OTHERS_STEPS)
@pytest.mark.parametrize("current,landed,kept", [
    ("[[B]]", "A x", True),
    ("[[B]]", "A x [[B]]", False),
    ("[[B]] [[B]]", "A x [[B]]", True),
    ("[[B]] #B", "A [[B]] [[B]]", False),
    ("[[B]] #C", "A x [[B]]", True),
    ("no link", "A x", False),
])
def test_past_another_clients_step_any_link_that_goes_is_kept(
        steps, current, landed, kept):
    assert _drops("[[A]] x", current, *MIXED, steps=steps, seen=4,
                  landed=landed) == kept


def test_a_page_that_took_the_title_inside_anothers_step_is_no_excuse():
    events = [_delete(3, A), _rename(6, X, A)]
    walk = [_step(4, 8, sent_by=OTHER)]
    assert _drops("[[A]] x", "[[A]]", *events, steps=walk, seen=1,
                  landed="A x")
    assert not _drops("[[A]] x", "[[A]]", *events, steps=[_step(4, 6)],
                      seen=1, landed="A x")


@pytest.mark.parametrize("steps,sent", [
    # the block's own rewrite, or the device's own edit
    ([_step(5, 6)], "[[A]] x"),
    ([_step(4, 8, sent_by=ME)], "[[A]] x"),
    # the edit's text has its age from the step
    ([_step(5, 8)], "[[A]] x"),
])
def test_a_link_the_sender_took_out_is_no_sign_in_any_other_case(steps, sent):
    assert not _drops(sent, "[[B]]", *MIXED, steps=steps, seen=4,
                      landed="A x")


def test_an_own_step_is_no_excuse_for_a_title_looked_up_again():
    # The device sent the text before it saw X become A, and again after.
    events = [_rename(3, X, A), _delete(6, A)]
    walk = [_step(1, 8, sent_by=ME)]
    assert _land("[[A]]", *events, steps=walk, seen=4).text == "A"
    assert _drops("[[A]]", "[[A]]", *events, steps=walk, seen=4)
    # as old as the step, the title stays as sent; as new, no step says it
    assert not _drops("[[A]]", "[[A]]", *events, steps=walk, seen=1)


def test_a_step_that_took_a_routes_age_is_still_its_senders():
    # The sender's own: the walk is not in doubt, however much it covers.
    steps = [replace(_step(1, 8, sent_by=ME), own_base_seq=seq_of(1))]
    assert not _drops("[[A]] x", "[[B]] #C", *MIXED, steps=steps, seen=1,
                      landed="A x [[B]]")


def test_past_another_clients_step_a_link_that_stays_as_sent_is_a_sign_too():
    # A took its name after the device synced, and moved on. To the other's
    # text, from in between, it was the page that B is now, and the edit
    # turns that link to another page.
    events = [_rename(3, X, A), _rename(6, A, B)]
    steps = [_step(4, 8, sent_by=OTHER)]
    assert _land("[[A]] x", *events, steps=steps, seen=2).text == "[[A]] x"
    assert _drops("[[A]] x", "[[B]]", *events, steps=steps, seen=2)
    assert not _drops("[[A]] x", "[[C]]", *events, steps=steps, seen=2,
                      landed="[[A]] [[C]] x")


@pytest.mark.parametrize("sent,copy", [
    ("((ref_0001))", "see [[A]]"),
    # a link that the copy has only the name of
    ("[[((ref_0001))]]", "A"),
])
@pytest.mark.parametrize("event,outside,inside", [
    (_rename(6, A, B), "[[A]]", "[[B]]"), (_delete(6, A), "[[A]]", "A")])
def test_a_copys_link_is_asked_about_from_the_copy_on(
        sent, copy, event, outside, inside):
    ref = uid_of("ref_0001")
    # A is another page before the copy than after it
    events = [_rename(2, A, C), _rename(3, X, A), event]
    step = _step(1, 4, {ref: (copy, 4)})
    # `landed` takes no link out, so only the copy's own tells
    assert _drops(sent, outside, *events, steps=[step], seen=1,
                  landed=outside)
    assert not _drops(sent, "[[C]]", *events, steps=[step], seen=1)
    # the event is in the walk: the block's own link moved with it
    assert not _drops(sent, inside, *events, steps=[step, _step(4, 6)],
                      seen=1)
    # nothing is typed back where the copy does not go in
    assert not _drops("no ref", outside, *events, steps=[step], seen=1,
                      landed=outside)


def test_a_step_covers_its_copies_from_where_they_are_as_of():
    # The delete is before the op's step begins, and after the copy it holds.
    ref = "((ref_0001))"
    events = [_delete(6, A), _delete(12, A)]
    step = _step(8, 10, {uid_of("ref_0001"): ("see [[A]]", 4)}, sent_by=ME)
    bare = _step(8, 10, sent_by=ME)
    held = _step(3, 4, {uid_of("ref_0001"): ("see [[A]]", 4)})
    block = "see A [[A]]"
    assert not _drops(ref, block, *events, steps=[step], seen=8, landed=block)
    # a step that does not hold the copy says nothing of the delete at 6
    assert _drops(ref, block, *events, steps=[held, bare], seen=8,
                  landed=block)


@pytest.mark.parametrize("had,events,steps,typed", [
    # no step: the block is in the words the edit was made from
    ("[[A]]", [_delete(5, A)], [], True),
    ("[[A]]", [_rename(5, A, B)], [], True),
    ("[[A]]", [_rename(5, A, B), _rename(6, B, A)], [], False),
    ("[[A]]", [_rename(5, C, B)], [], False),
    # a page that took the title since is one the block never linked
    ("[[A]]", [_rename(5, C, A)], [], False),
    # the walk's own event is how the block came to the title
    ("[[B]]", [_rename(5, A, B)], [_step(4, 5)], False),
    ("[[B]]", [_rename(3, B, C), _rename(5, A, B)], [_step(4, 5)], False),
    ("[[B]]", [_rename(5, A, B), _rename(6, B, C)], [_step(4, 5)], True),
    ("[[B]]", [_rename(5, A, B), _delete(6, B)], [_step(4, 5)], True),
    ("[[C]]", [_rename(5, A, B), _delete(6, A), _rename(7, B, C)],
     [_step(4, 5), _step(6, 7)], False),
])
def test_a_link_typed_in_place_of_one_taken_out(had, events, steps, typed):
    assert _drops("x", had, *events, steps=steps) == typed
    # nothing is asked where the edit leaves the block as many
    assert not _drops("x", had, *events, steps=steps, landed=had)


def test_without_an_age_no_link_was_typed_back():
    assert not _drops("[[A]]", "[[A]]", _delete(5, A), seen=None)


# -- limits ---------------------------------------------------------------

def _nested(depth: int, inner: str) -> str:
    return "[[x " * depth + inner + "]]" * depth


def test_a_copy_that_nests_the_text_too_deep_is_refused():
    half = MAX_LINK_NESTING // 2
    fits = [_step(3, 5, {U: (_nested(half, "y"), 5)})]
    deeper = [_step(3, 5, {U: (_nested(half + 1, "y"), 5)})]
    text = _nested(half, f"(({U}))")
    assert _land(text, steps=fits).text == _nested(2 * half, "y")
    refused = _land(f"[[A]] {text}", _rename(7, A, B), steps=deeper)
    assert (refused.text, refused.lost) == (None, {A})
    assert refused.reads > 0


def test_a_copy_that_makes_the_unlink_too_much_work_is_refused():
    steps = [_step(3, 5, {U: ("c" * 90_000, 5)})]
    shallow, deep = _nested(20, f"(({U}))"), _nested(30, f"(({U}))")
    assert _land(shallow, steps=steps).text is not None
    assert _land(deep, steps=steps).text is None


def test_a_rename_that_nests_the_text_too_deep_is_refused():
    text = _nested(MAX_LINK_NESTING, "#A")
    assert _land(text, _rename(5, A, B)).text == _nested(
        MAX_LINK_NESTING, "#B")
    refused = _land(text, _rename(5, A, TWO))
    assert (refused.text, refused.lost) == (None, {A})
    # shorter than the tag was, and deeper
    long_tag = canonical_title_of("Abcdefghijklm")
    assert _land(_nested(MAX_LINK_NESTING, f"#{long_tag}"),
                 _rename(5, long_tag, TWO)).text is None
    # a link formed on a copy's edge
    formed = _nested(MAX_LINK_NESTING, f"#(({U}))")
    steps = [_step(3, 5, {U: ("A", 5)})]
    assert _land(formed, _rename(7, A, B), steps=steps).text == _nested(
        MAX_LINK_NESTING, "#B")
    assert _land(formed, _rename(7, A, TWO), steps=steps).text is None


def test_a_text_past_a_limit_that_nothing_made_longer_lands():
    deep = _nested(MAX_LINK_NESTING + 1, "[[A]]")
    assert _land(deep, _rename(5, A, B)).text == deep.replace("A", "B")
    long = _padded("[[A]]", FULL + 9)
    assert _land(long, _rename(5, A, B)).text == long.replace("A", "B")


def test_a_copy_is_held_to_the_length_cap():
    ref = f"(({U}))"
    text = _padded(ref)
    fits = [_step(3, 5, {U: ("c" * len(ref), 5)})]
    over = [_step(3, 5, {U: ("c" * (len(ref) + 1), 5)})]
    assert _land(text, steps=fits).text is not None
    refused = _land(text, steps=over)
    assert refused.text is None and refused.reads > 0
    # one already past it may not grow, and lands if it does not
    text = _padded(ref, FULL + 9)
    assert _land(text, steps=fits).text is not None
    assert _land(text, steps=over).text is None


def test_a_fences_backticks_are_allowed_past_the_cap():
    longer = canonical_title_of("Cc")
    text = _padded("A:: #C ", FULL - 1)
    landed = _land(text, _delete(5, A), _rename(6, C, longer))
    assert landed.text is not None and len(landed.text) == FULL + 2
    # and beside a copy
    ref = f"(({U}))"
    text = _padded(f"A:: {ref} ", FULL - 1)
    for grown, length in ((1, FULL + 2), (2, None)):
        steps = [_step(3, 5, {U: ("c" * (len(ref) + grown), 5)})]
        landed = _land(text, _delete(5, A), steps=steps)
        assert (landed.text and len(landed.text)) == length


def test_a_copy_used_many_times_is_judged_before_it_is_spliced(monkeypatch):
    built: list[int] = []
    splice = stale_text.splice

    def noting(text, spans):
        made = splice(text, spans)
        built.append(len(made))
        return made

    monkeypatch.setattr(stale_text, "splice", noting)
    steps = [_step(3, 5, {U: ("c" * 100_000, 5)})]
    text = f"(({U})) " * 1000
    for allowance in (NO_BOUND, 16 * FULL):
        assert _land(text, steps=steps, allowance=allowance).text is None
    small = [_step(3, 5, {U: ("c" * 500, 5)})]
    assert _land(text, steps=small, allowance=FULL).text is None
    assert built == []
    assert _land(text, steps=small).text is not None
    assert len(built) == 1


# -- charges --------------------------------------------------------------

def _exact(text: str, *events: PageEvent, steps: Sequence[RewriteStep] = (),
           ) -> Landed:
    """Lands on exactly what it is charged, and on no less."""
    free = _land(text, *events, steps=steps)
    assert free.text is not None
    assert _land(text, *events, steps=steps, allowance=free.reads) == free
    if free.reads:
        for less in (free.reads - 1, free.reads // 2, 0):
            assert _land(text, *events, steps=steps, allowance=less
                         ) == Landed(None, free.lost, less)
    return free


def test_exact_charges_with_a_copy_and_a_rename():
    copy, text = "[[C]] c", f"[[A]] (({U}))"
    steps = [_step(3, 5, {U: (copy, 5), V: ("not used", 5)})]
    landed = _exact(text, _rename(7, A, TWO), _rename(8, C, D), steps=steps)
    assert landed.text == "[[Two words]] [[D]] c"
    renamed, inside = f"[[Two words]] (({U}))", len(": " + copy)
    rows = 3 * ROW_CHARS + len(U) + len(copy) + len(V) + len("not used")
    assert landed.reads == sum((
        len(text) + len(renamed),  # the text's own link
        3 * len(renamed) + 2 * inside,  # read before the splice
        inside + inside,  # the copy's link
        3 * len(landed.text), rows))


def test_exact_charges_of_a_text_with_no_copy():
    assert _exact("[[A]] x", _rename(7, B, C)).reads == 0
    assert _exact("[[A]] x", _rename(7, A, B)).reads == 7 + 7 + ROW_CHARS
    # away and back reads the text, and changes nothing to record
    assert _exact("[[A]] x", _rename(7, A, B), _rename(8, B, A)
                  ).reads == 7 + 7
    # copies the text has no ref to are recorded all the same
    steps = [_step(3, 5, {U: ("copy", 5)})]
    assert _exact("x", steps=steps).reads == 0
    assert _exact("[[A]] x", _rename(7, A, B), steps=steps
                  ).reads == 7 + 7 + 2 * ROW_CHARS + len(U) + len("copy")


def test_exact_charges_of_a_formed_link_and_of_two_positions():
    steps = [_step(3, 5, {U: (f"A (({V}))", 5)}),
             _step(6, 8, {V: ("b", 8)})]
    assert _exact(f"[[(({U}))]]", _rename(9, canonical_title_of("A b"), B),
                  steps=steps).text == "[[B]]"


def test_the_rows_charged_are_those_op_step_writes():
    # the second step's copy for U gives way, and is not charged
    steps = [_step(3, 5, {U: ("one", 5)}),
             _step(6, 8, {U: ("longer than one", 8), V: ("two", 8)})]
    landed = _land("[[A]] x", _rename(9, A, B), steps=steps)
    assert landed.text is not None
    rows = op_step("[[A]] x", landed.text, seq_of(3), seq_of(9), steps, ME)
    assert landed.reads == 7 + 7 + sum(
        ROW_CHARS + len(row.old_text) + len(row.new_text) for row in rows)


@pytest.mark.parametrize("bounded", [
    classify_text_edit, land_text, move_links, rewrites_within])
def test_no_text_is_brought_up_to_date_without_a_bound(bounded):
    # Each runs under the write lock, and a step's copies can come from
    # thousands of positions. A call that leaves the allowance out, or says
    # None, must not run.
    allowance = inspect.signature(
        bounded, eval_str=True).parameters["allowance"]
    assert allowance.annotation is int
    assert allowance.default is inspect.Parameter.empty


def test_each_move_gets_what_is_left_of_the_allowance(monkeypatch):
    given: list[int] = []
    real = stale_text.move_links

    def noting(text, fate_of, canonical, allowance, only=None):
        given.append(allowance)
        return real(text, fate_of, canonical, allowance, only)

    monkeypatch.setattr(stale_text, "move_links", noting)
    steps = [_step(3, 5, {U: ("[[A]]", 5), V: ("A", 5)})]
    text = f"[[A]] (({U})) [[(({V}))]]"
    landed = _land(text, _rename(7, A, B), steps=steps, allowance=10_000)
    assert landed.text == "[[B]] [[B]] [[B]]"
    before = 10_000 - 2 * len(text) - 3 * len(text) - 2 * (7 + 3)
    # the text, each copy, and the link formed
    assert given == [10_000, before, before - 2 * 7,
                     before - 2 * 7 - 3 * len("[[B]] [[B]] [[A]]")]


def test_copies_too_costly_to_read_are_not_read(monkeypatch):
    read: list[int] = []
    real = stale_text.move_links

    def noting(text, *rest, **named):
        read.append(len(text))
        return real(text, *rest, **named)

    monkeypatch.setattr(stale_text, "move_links", noting)
    text = f"(({U})) (({V}))"
    steps = [_step(3, 5, {U: ("c" * 1000, 5), V: ("d" * 1000, 5)})]
    cost = 3 * len(text) + 2 * 2 * 1002
    stopped = _land(text, steps=steps, allowance=cost - 1)
    assert stopped == Landed(None, frozenset(), cost - 1)
    assert read == [len(text)]


def test_a_step_of_many_copies_costs_the_refs_a_text_has():
    def work(held: int) -> int:
        steps = [_step(3, 5, {
            U: ("one", 5), **{uid_of(f"held_{n:06d}"): ("c", 5)
                              for n in range(held)}})]
        return loop_steps(stale_text, lambda: _land(
            f"x (({W}))", _rename(7, A, B), steps=steps))

    assert work(5_000) == work(5)


def _classified(steps: Sequence[RewriteStep], sent: str,
                *events: PageEvent) -> tuple[int, int]:
    """The loop steps an edit takes, and what it is charged."""
    outcome: list[stale_text.TextEditOutcome] = []
    current = text_hash("current")
    walk = Walk(tuple(steps), current, current, False)
    age, known = _age(1, steps), PageEvents(events)
    work = loop_steps([stale_text, page_events], lambda: outcome.append(
        stale_text.classify_text_edit(
            sent, walk, age, known, "current", canonical, ME, NO_BOUND)))
    return work, outcome[0].reads


def test_the_work_of_an_edit_with_many_copies_grows_as_its_charge():
    def edit(titles: int, held: int) -> tuple[int, int]:
        """One copy goes in, with a link to each of `titles` renamed since.
        The step before it holds `held` that no ref asks for."""
        names = [canonical_title_of(f"T{n}") for n in range(titles)]
        steps = [_step(1, 10, {uid_of(f"held_{n:06d}"): ("c", 10)
                               for n in range(held)}),
                 _step(11, 20, {U: (" ".join(f"[[{t}]]" for t in names), 20)})]
        return _classified(steps, f"(({U})) x", *(
            _rename(30 + n, t, canonical_title_of(f"N{n}"))
            for n, t in enumerate(names)))

    (work, charge), (more, charged) = edit(50, 2_000), edit(100, 4_000)
    assert 1.8 < charged / charge < 2.2
    assert more / work < 2.2


@pytest.mark.parametrize("steps,charge", [
    ([], 0),                                # nothing to look for
    ([_step(3, 5)], len("current")),        # a step, though nothing moved
])
def test_reading_the_blocks_text_for_a_typed_link_is_charged(steps, charge):
    assert _classified(steps, "[[A]] x")[1] == charge


def test_copies_no_ref_asks_for_are_gone_through_once():
    def edit(held: int) -> int:
        """Twenty copies go in, each from a position of its own."""
        refs = {uid_of(f"used_{n:06d}"): (f"[[A]] {n}", 2 + n)
                for n in range(20)}
        spare = {uid_of(f"held_{n:06d}"): ("c", 30) for n in range(held)}
        return _classified([_step(1, 40, {**spare, **refs}, sent_by=ME)],
                           " ".join(f"(({u}))" for u in refs),
                           _rename(50, A, B))[0]

    assert edit(4_000) - edit(2_000) < 2_000 * 10


# -- the step an op records -----------------------------------------------

def test_a_text_stored_as_sent_records_no_step():
    steps = [_step(3, 5, {U: ("copy", 5)})]
    assert op_step("x", "x", seq_of(3), seq_of(9), steps, ME) == ()


def test_an_op_step_holds_every_copy_of_its_steps():
    steps = [_step(3, 5, {U: ("[[A]]", 4)}),
             _step(6, 8, {U: ("later", 8), V: ("two", 8)})]
    base, after = text_hash("sent"), text_hash("stored")
    low, high = seq_of(3), seq_of(9)
    assert op_step("sent", "stored", low, high, steps, ME) == (
        BlockRewrite(base, after, "", "", "retitle", low, high, None, ME),
        BlockRewrite(base, after, U, "[[A]]", "inline", low, high,
                     seq_of(4), ME),
        BlockRewrite(base, after, V, "two", "inline", low, high,
                     seq_of(8), ME))


def _read_back(rows: Sequence[BlockRewrite]) -> RewriteStep:
    """The one step `rows` are, as they are stored."""
    first = rows[0]
    assert first.base_seq is not None and first.after_seq is not None
    copies = {uid_of(row.old_text): StepCopy(row.new_text, row.copy_seq)
              for row in rows
              if row.kind == "inline" and row.copy_seq is not None}
    return RewriteStep(first.base_hash, first.after_hash, first.base_seq,
                     first.after_seq, first.sent_by, copies)


def test_an_op_steps_rows_land_again_as_the_text_stored():
    events = PageEvents([_rename(5, A, B), _rename(7, B, C), _delete(9, D)])
    steps = [_step(4, 5, {U: (f"[[B]] (({V}))", 5)}),
             _step(5, 9, {V: ("[[D]] end", 8)})]
    sent = f"[[A]] [[D]] (({U}))"
    for seen in (None, 0, 6):
        age = _age(seen, steps)
        assert age is not None
        stored = land_text(sent, steps, age, events, canonical,
                           NO_BOUND).text
        assert stored == "[[C]] D [[C]] D end"
        rows = op_step(sent, stored, age.since, seq_of(9), steps, ME)
        again = [_read_back(rows)]
        for later in (None, 9):
            assert _age(later, again) is not None
            assert land_text(sent, again, _age(later, again), events,
                             canonical, NO_BOUND).text == stored
        # a line added to the text sent, with a ref to the deleted block
        assert land_text(f"(({V})) [[A]]", again, _age(9, again), events,
                         canonical, NO_BOUND).text == "D end [[C]]"


def test_an_op_step_ends_where_its_text_was_brought_to():
    events = PageEvents([_rename(5, A, B), _rename(8, B, C)])
    route, head = [_step(3, 5)], seq_of(9)

    def next_edit_drops(seen: int | None, after_seq: SyncSeq | None) -> bool:
        """Whether a second edit, on the first's text, takes out the link
        that the first one stored."""
        age = _age(seen, route)
        assert age is not None
        stored = land_text("[[A]] one", route, age, events, canonical,
                           NO_BOUND).text
        assert stored == ("[[B]] one" if seen is None else "[[C]] one")
        first = [_read_back(op_step("[[A]] one", stored, age.since,
                                    after_seq or age.until, route, ME))]
        age = _age(4, first)
        landed = land_text("[[A]] two", first, age, events, canonical,
                           NO_BOUND)
        assert landed.text == "[[C]] two"
        return drops_typed_link("[[A]] two", landed, stored, first, age,
                                events, canonical, ME)

    assert next_edit_drops(None, None)
    # the head would say that the text had been through the rename at 8
    assert not next_edit_drops(None, head)
    # as it has been with a `seen_seq`
    assert not next_edit_drops(4, head)
