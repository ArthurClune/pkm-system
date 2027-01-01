"""One pass that moves or makes plain all of a text's links
(`link_moves`), given what became of each title."""
from __future__ import annotations

import re
import tracemalloc
from collections import Counter
from collections.abc import Callable, Sequence

import pytest
from hostile import count, event, with_floors
from hypothesis import example, given, settings
from hypothesis import strategies as st
from stale_text_cases import NO_BOUND
from scaling import loop_steps

from pkm import refs, rename, spans, unlink
from pkm.contracts.ops import MAX_BLOCK_TEXT_CHARS
from pkm.contracts.titles import CanonicalTitle, RawTitle
from pkm.refs import canonicalize_title
from pkm.rename import rewrite_title_refs_map, spelled_or_canonical
from pkm.server import link_moves
from pkm.server.link_moves import (Moved, move_links, plain_links,
                                   titles_linked)
from pkm.server.page_events import (END_OF_JOURNAL, Fate, PageEvent,
                                    PageEvents, Window)
from pkm.test_data.ids import canonical_title_of, seq_of
from pkm.unlink import unlink_reads, unlink_stale_refs

A, B, C, D, G = (canonical_title_of(t) for t in "ABCDG")
TWO = canonical_title_of("Two words")
WORD = canonical_title_of("Two")
COLON = canonical_title_of("x: y")
LONG = canonical_title_of("L" * 1000)

Change = tuple[CanonicalTitle, CanonicalTitle | None]


def canonical(raw: str) -> CanonicalTitle:
    return canonical_title_of(canonicalize_title(raw, plain_space=True))


def _follow(events: Sequence[PageEvent]
            ) -> Callable[[CanonicalTitle], Fate]:
    held = PageEvents(events)
    window = Window(((seq_of(0), END_OF_JOURNAL),))
    return lambda title: held.follow(title, window)


def _fates(*changes: Change, merged: Sequence[int] = ()
           ) -> Callable[[CanonicalTitle], Fate]:
    """Follows a title through `changes`, in order: a rename, or a delete
    when the new title is None. `merged` are the places of the merges."""
    return _follow([PageEvent(seq_of(at), old, new, at in merged)
                    for at, (old, new) in enumerate(changes, 1)])


def _move(text: str, *changes: Change, merged: Sequence[int] = (),
          allowance: int = NO_BOUND,
          only: frozenset[CanonicalTitle] | None = None) -> Moved:
    return move_links(text, _fates(*changes, merged=merged), canonical,
                      allowance, only)


# -- where each link goes -------------------------------------------------

def test_two_pages_that_swapped_names():
    moved = _move("[[A]] [[B]]", (A, D), (B, A), (D, B))
    assert moved.text == "[[B]] [[A]]"
    assert moved.lost == {A, B}


def test_a_new_name_that_is_also_a_gone_title():
    moved = _move("[[A]] [[B]]", (B, None), (A, B))
    assert moved.text == "[[B]] B"
    assert moved.lost == {A, B}


def test_a_gone_link_reads_as_its_last_name():
    assert _move("[[A]] #A", (A, B), (B, None)).text == "B B"


def test_a_gone_link_never_renamed_keeps_its_spelling():
    assert _move("[[ A ]]", (A, None)).text == " A "


def test_a_padded_link_follows_the_rename():
    assert _move("[[ A ]]", (A, B)).text == "[[B]]"


def test_a_leading_attribute():
    assert _move("A:: v", (A, B)).text == "B:: v"
    assert _move("A:: v", (A, None)).text == "`A`:: v"
    assert _move("A:: v", (A, B), (B, None)).text == "`B`:: v"


def test_a_leading_attribute_keeps_brackets_a_name_needed():
    # What two renames, then a delete, of the block itself leave.
    assert _move("A:: v", (A, COLON), (COLON, C)).text == "[[C]] v"
    assert _move("A:: v", (A, COLON), (COLON, None)).text == "x: y v"
    assert _move("A:: v", (A, COLON), (COLON, C), (C, None)).text == "C v"
    assert _move("[[A]]:: v", (A, B), (B, None)).text == "`B`:: v"


def test_a_tag_keeps_brackets_a_name_needed():
    assert _move("#A", (A, TWO), (TWO, C)).text == "#[[C]]"


def test_a_tag_renamed_away_and_back_over_two_words():
    moved = _move("#A", (A, TWO), (TWO, A))
    assert moved.text == "#[[A]]"
    assert moved.lost == frozenset()


def test_a_tag_over_bare_names_stays_bare():
    assert _move("#A", (A, B), (B, C)).text == "#C"


def test_two_ways_to_one_name_each_keep_their_own_form():
    moved = _move("#A #B #A", (A, TWO), (TWO, C), (B, C), merged=(3,))
    assert moved.text == "#[[C]] #C #[[C]]"


def test_a_link_exposed_by_an_unlink_is_plain():
    assert _move("##[[A]]", (A, None)).text == "A"
    assert _move("##[[A]]", (A, B), (B, None)).text == "B"


def test_a_link_to_the_last_name_that_was_sent_is_looked_up_as_sent():
    # The text links B itself, which moved on before A took the name, so
    # the link the unlink leaves cannot be told from the one sent.
    moved = _move("##[[A]] [[B]]", (B, C), (A, B), (B, None))
    assert moved.text == "#C [[C]]"


def test_an_exposed_link_is_looked_up_as_sent():
    gone = canonical_title_of("A x")
    assert _move("##[[A x]]", (gone, None), (A, B)).text == "#B x"
    assert _move("##[[A x]]", (gone, None), (A, None)).text == "A x"
    # not among the text's own links, so not lost
    assert _move("##[[A x]]", (gone, None), (A, B)).lost == {gone}


def test_an_exposed_link_to_an_unnamed_title_stays():
    # No page was called `Two` when the text was written, so the tag that
    # shows is not the page that took the name later, wherever that went.
    assert _move("##[[Two words]] x", (TWO, None), (B, TWO), (TWO, WORD),
                 (WORD, TWO)).text == "#Two words x"


def test_a_gone_alias_leaves_its_label_whatever_a_tag_in_it_became():
    # Two rewrites in turn would leave `[x #[[Two words]]](G)`: brackets in
    # its label end an alias. One pass takes the link out first.
    assert _move("[x #A]([[G]])", (A, TWO), (G, None)
                 ).text == "x #[[Two words]]"


def test_an_unnamed_title_stays():
    moved = _move("[[A]] [[B]]", (A, B))
    assert moved.text == "[[B]] [[B]]"
    assert moved.lost == {A}
    assert _move("[[B]]", (A, B)) == Moved("[[B]]", frozenset(), False, 0)


def test_a_last_name_with_a_backtick_leaves_the_spelling_sent():
    ticked = canonical_title_of("b`c")
    assert _move("A:: [[ A ]] ##[[A]]", (A, ticked), (ticked, None)
                 ).text == "`A`::  A  A"
    assert _move("##[[A]]", (A, ticked), (ticked, None)).text == "A"


def test_only_the_titles_asked_for_change():
    changes = ((A, B), (C, None))
    moved = _move("[[A]] [[C]]", *changes, only=frozenset({A}))
    assert (moved.text, moved.lost) == ("[[B]] [[C]]", {A})
    moved = _move("[[A]] [[C]]", *changes, only=frozenset({C}))
    assert (moved.text, moved.lost) == ("[[A]] C", {C})
    assert _move("[[A]] [[C]]", *changes, only=frozenset()) == Moved(
        "[[A]] [[C]]", frozenset(), False, 0)


def test_code_is_left_alone():
    assert _move("`[[A]]` [[A]]", (A, B)).text == "`[[A]]` [[B]]"


def test_titles_linked_are_canonical_and_at_every_depth():
    assert titles_linked("C:: [[ A ]] [[x [[B]]]] #D `[[G]]`", canonical) == {
        A, B, C, D, canonical_title_of("x [[B]]")}


# -- limits and charges ---------------------------------------------------

FULL = MAX_BLOCK_TEXT_CHARS


def _padded(head: str, length: int = FULL) -> str:
    return head + "." * (length - len(head))


def test_past_the_length_cap_is_none_and_names_what_is_lost():
    longer = canonical_title_of("A long")
    text = _padded("#A [[G]] ")
    # G's brackets go, which makes room for four more characters
    fits = canonical_title_of("Abcde")
    moved = _move(text, (G, None), (A, fits))
    assert moved.text is not None and len(moved.text) == FULL
    moved = _move(text, (G, None), (A, longer))
    assert moved.text is None
    assert moved.lost == {A, G}
    assert moved.reads == unlink_reads(text) + FULL - 4


def test_a_gone_links_longer_last_name_is_held_to_the_cap():
    text = _padded("#A ")
    fits = canonical_title_of("Ab")
    longer = canonical_title_of("Abc")
    assert _move(text, (A, fits), (fits, None)).text == "Ab" + text[2:]
    moved = _move(text, (A, longer), (longer, None))
    assert (moved.text, moved.lost) == (None, {A})
    assert moved.reads == unlink_reads(text)
    # an attribute is written last, in a fence
    text = _padded("A:: ")
    assert _move(text, (A, B), (B, None)).text == "`B`" + text[1:]
    assert _move(text, (A, fits), (fits, None)).text is None


def test_a_text_already_past_the_cap_may_only_not_grow():
    text = _padded("[[A]] ", FULL + 10)
    assert _move(text, (A, B)).text == _padded("[[B]] ", FULL + 10)
    assert _move(text, (A, None)).text == "A " + text[6:]
    assert _move(text, (A, canonical_title_of("Ab"))).text is None


def test_a_fence_does_not_count_as_growth():
    text = _padded("A:: ")
    moved = _move(text, (A, None))
    assert moved.text is not None and len(moved.text) == FULL + 2
    assert not moved.grew
    # nor does it take from what a rename may add
    text = _padded("A:: #C ")
    moved = _move(text, (A, None), (C, D))
    assert moved.text is not None and len(moved.text) == FULL + 2
    assert not moved.grew
    assert _move(text, (A, None), (C, TWO)).text is None


def test_growth_is_a_longer_title_or_brackets_it_brought():
    assert _move("[[A]]", (A, TWO)).grew
    assert _move("x #A", (A, TWO), (TWO, None)).grew
    assert not _move("[[A]]", (A, B)).grew
    assert not _move("[[Two words]]", (TWO, B)).grew
    # shorter, but the brackets nest a level deeper than the text sent
    long_tag = canonical_title_of("Abcdefghij")
    moved = _move("[[x #Abcdefghij]]", (long_tag, TWO), (TWO, C))
    assert moved.text == "[[x #[[C]]]]"
    assert moved.grew


@pytest.mark.parametrize("text,changes,charge", [
    # no title has an event
    ("[[A]] #C", [(B, D)], 0),
    # an unlink: depth and three passes of the text
    ("[[A]] x", [(A, None)], 4 * 7),
    ("[[x [[A]]]] ", [(A, None)], 5 * 12),
    # a rename: the text, and the text it makes
    ("[[A]] x", [(A, TWO)], 7 + 15),
    # both: the rename reads what the unlink left
    ("[[A]] [[C]]", [(A, None), (C, TWO)], 4 * 11 + 7 + 15),
    # a last name that makes the text longer: every pass reads that
    ("#A x", [(A, TWO), (TWO, None)], 3 * 11),
    ("A:: x", [(A, TWO), (TWO, None)], 3 * 13),
])
def test_exact_charges(text, changes, charge):
    free = _move(text, *changes)
    assert free.text is not None
    assert free.reads == charge
    assert _move(text, *changes, allowance=charge) == free
    if charge:
        # one less stops it, spends all there was, and still names the lost
        assert _move(text, *changes, allowance=charge - 1) == Moved(
            None, free.lost, False, charge - 1)
        assert _move(text, *changes, allowance=0) == Moved(
            None, free.lost, False, 0)


SHAPES: dict[str, Callable[[int], str]] = {
    "links": lambda n: "[[A]] " * n,
    "tags": lambda n: "#A " * n,
    "nested": lambda n: ("[[x " * 30 + "[[A]]" + "]]" * 30 + " ") * (n // 30),
    "peeled": lambda n: ("[[" * 30 + "A" + "]]" * 30 + " ") * (n // 30),
    "aliases": lambda n: "[a #A]([[A]]) " * n,
    "one alias": lambda n: "[" + "#A " * n + "]([[A]])",
    "many titles": lambda n: " ".join(f"[[t{i}]]" for i in range(n)),
}
MODULES = (link_moves, unlink, rename, refs, spans)


@pytest.mark.parametrize("shape", SHAPES)
@pytest.mark.parametrize("names", [(D,), (TWO, D), (D, None), (TWO, D, None)],
                         ids=["moved", "moved twice", "gone", "gone renamed"])
def test_hostile_text_costs_no_more_than_its_charge_grows(shape, names):
    def fate_of(title: CanonicalTitle) -> Fate:
        if title != A and not title.startswith("t"):
            return Fate("same", title, (), ())
        taken = tuple(name for name in names if name is not None)
        if names[-1] is not None:
            return Fate("moved", names[-1], taken, ())
        # deleted under its own name, or under the last it took
        return (Fate("gone", title, (), ()) if len(taken) == 1
                else Fate("gone", taken[-1], taken, ()))

    def run(n: int) -> tuple[int, Moved]:
        out: list[Moved] = []
        work = loop_steps(MODULES, lambda: out.append(move_links(
            SHAPES[shape](n), fate_of, canonical, NO_BOUND)))
        return work, out[0]

    (small, few), (large, many) = run(600), run(2400)
    assert few.text is not None and many.text is not None
    assert not any(fate_of(title).kind != "same"
                   for title in titles_linked(many.text, canonical))
    grown = many.reads / few.reads
    assert large <= 1.1 * grown * small, (small, large, grown)


# Old titles could end in `[`: made plain, each leaves one that forms the
# next link. The passes run out just as the last shows a link to `C`, so
# the fence is what writes that one's last name.
OPEN = canonical_title_of("a[")
UNSETTLED = "[[a[]]" + "[a[]]" * 3 + "[C]]"
WIDE = canonical_title_of("漢" * 1000)


@pytest.mark.parametrize("text,changes", [
    ("[[A]] " * 10_000, [(A, WIDE)]),
    ("[[A]] " * 10_000, [(A, WIDE), (WIDE, None)]),
    ("[" + "#A " * 10_000 + "]([[A]])", [(A, WIDE), (WIDE, None)]),
    ("[#A]([[A]]) " * 10_000, [(A, WIDE), (WIDE, None)]),
    ((UNSETTLED + " ") * 10_000, [(OPEN, None), (C, WIDE), (WIDE, None)]),
], ids=["renamed", "gone", "one alias", "aliases", "fenced"])
@pytest.mark.parametrize("allowance", [NO_BOUND, 16 * MAX_BLOCK_TEXT_CHARS])
def test_a_text_too_long_to_hold_is_never_built(text, changes, allowance):
    # built, each would hold 10,000 names of 2,000 bytes
    fates = _fates(*changes)
    tracemalloc.start()
    moved = move_links(text, fates, canonical, allowance)
    peak = tracemalloc.get_traced_memory()[1]
    tracemalloc.stop()
    assert moved.text is None
    assert peak < 12_000_000, peak


def _late_growth(depth: int) -> str:
    """Tags that grow the text nearly to the cap in the first pass, and
    links that show only after `depth` of them, and take it past."""
    return "#A " * 900 + (
        "##" + "[[" * (depth - 1) + "A x" + "]]" * (depth - 1) + " ") * 200


@pytest.mark.parametrize("text,changes,passes", [
    *((_late_growth(depth),
       [(A, LONG), (LONG, None), (canonical_title_of("A x"), None)],
       depth - 1 + 3) for depth in (2, 4, 12)),
    # the passes grow the text, and the fence stops
    ("#A " * 900 + (UNSETTLED + " ") * 200,
     [(OPEN, None), (C, LONG), (LONG, None), (A, LONG), (LONG, None)], 4),
], ids=["2 deep", "4 deep", "12 deep", "fence"])
def test_a_stop_at_the_cap_pays_for_what_the_passes_read(
        monkeypatch, text, changes, passes):
    read: list[int] = []
    pass_spans = unlink._pass_spans

    def noting(text: str, *rest) -> list[spans.Span]:
        read.append(len(text))
        return pass_spans(text, *rest)

    monkeypatch.setattr(unlink, "_pass_spans", noting)
    ample = 100 * MAX_BLOCK_TEXT_CHARS
    moved = _move(text, *changes, allowance=ample)
    # `titles_linked` makes the first, which is free
    assert moved.text is None
    assert max(read) > 800_000 and sum(read[1:]) <= moved.reads
    assert moved.reads == max(passes * max(read), sum(read[1:]))
    assert _move(text, *changes, allowance=NO_BOUND).reads == moved.reads


def test_the_fence_is_charged_and_held_to_the_cap():
    changes = [(OPEN, None), (C, LONG), (LONG, None)]
    fenced = "aaaa[[`" + LONG + "`]]"
    moved = _move(UNSETTLED, *changes)
    assert moved.text == fenced and moved.grew
    assert moved.reads == 4 * (len(fenced) - 2)
    # with no longer name, the fence's own passes are the difference
    moved = _move(UNSETTLED, (OPEN, None), (C, None))
    assert moved.text == "aaaa[[`C`]]"
    assert moved.reads == 4 * 25
    # The text grows in the first pass, and the fence reads it twice more
    # than the passes charged for.
    text = "#A #A #A " + UNSETTLED
    changes = [(OPEN, None), (A, LONG), (LONG, None), (C, None)]
    moved = _move(text, *changes)
    assert moved.text == (LONG + " ") * 3 + "aaaa[[`C`]]"
    after = 3 * len(LONG + " ")
    assert moved.reads == 9 + 25 + 5 * after + 21 + 17 + 13 + 9 + 11
    assert _move(text, *changes, allowance=moved.reads) == moved
    assert _move(text, *changes, allowance=moved.reads - 1) == Moved(
        None, moved.lost, False, moved.reads - 1)


def test_a_link_an_unlink_shows_cannot_outgrow_the_cap_either():
    # Each first pass shortens the text; the second would multiply it.
    text = "[[B]] " + "[[[[A]]]] " * 20_000
    changes = [(B, LONG), (LONG, None), (A, B), (B, None)]
    moved = _move(text, *changes)
    assert (moved.text, moved.lost) == (None, {A, B})
    assert _move(text, *changes, allowance=6 * len(text)) == Moved(
        None, frozenset({A, B}), False, 6 * len(text))


# -- every link made plain ------------------------------------------------

def test_plain_links_of_some_titles():
    assert plain_links("[[A]] [[ B ]] #C", frozenset({A, B}), canonical) == \
        "A  B  #C"


def test_plain_links_of_every_link():
    text = "A:: [[ B ]] #C [x]([[D]]) #[[Two words]] `[[A]]`"
    assert plain_links(text, None, canonical) == \
        "`A`::  B  C x Two words `[[A]]`"


# -- against one rewrite per event ----------------------------------------

# `##[[Two words]]` made plain shows a link to `Two`.
_TITLES = [A, B, C, TWO, WORD, COLON,
           canonical_title_of("é/1")]
_SPELLINGS = ["[[{}]]", "[[ {} ]]", "#[[{}]]", "#{}", "##[[{}]]", "(#{})",
              "[x]([[{}]])", "[[x [[{}]]]]", "[[[[{}]]]]", "`[[{}]]`",
              "[[{}]]:: ", "[x #{0}]([[{0}]])", "{}"]


@st.composite
def _histories(draw: st.DrawFn, joiners: Sequence[str]
               ) -> tuple[str, list[PageEvent]]:
    """A text linking up to three titles, and what then happened to their
    pages: in one of eight, two swapped names. A page made again
    leaves no event, as in the journal."""
    titles = draw(st.lists(st.sampled_from(_TITLES), min_size=3, max_size=3,
                           unique=True))
    title = st.sampled_from(titles)
    linked = st.sampled_from(titles[:draw(st.integers(1, 3))])
    pieces = draw(st.lists(st.builds(
        str.format, st.sampled_from(_SPELLINGS), linked),
        min_size=1, max_size=5))
    text = draw(st.sampled_from(joiners)).join(pieces)
    if draw(st.integers(0, 2)) == 0:
        text = f"{draw(linked)}:: {text}"
    if draw(st.integers(0, 7)) == 0:
        one, other, spare = titles
        return text, [PageEvent(seq_of(at), old, new) for at, (old, new) in
                      enumerate([(one, spare), (other, one), (spare, other)],
                                1)]
    pages = frozenset(t for t in titles if draw(st.integers(0, 2)))
    events: list[PageEvent] = []
    for at in range(1, draw(st.integers(1, 6)) + 1):
        # half of them go on with the page last renamed
        last = events[-1].new if events else titles[0]
        old = last if last and draw(st.booleans()) else draw(title)
        if old not in pages:
            pages |= {old}
            continue
        new = draw(st.sampled_from(
            [t for t in titles if t != old] * 2 + [None]))
        events.append(PageEvent(seq_of(at), old, new, new in pages))
        pages = (pages - {old}) | ({new} if new is not None else frozenset())
    return text, events


def _names(title: CanonicalTitle) -> Callable[[str], bool]:
    return lambda raw: canonical(raw) == title


def _one_event(text: str, change: PageEvent) -> str:
    if change.new is None:
        return unlink_stale_refs(text, _names(change.old))
    replacements: dict[str, RawTitle] = {change.old: change.new}
    return rewrite_title_refs_map(
        text, replacements,
        normalize=spelled_or_canonical(canonical, replacements))


def _history(text: str, *changes: Change) -> tuple[str, list[PageEvent]]:
    return text, [PageEvent(seq_of(at), old, new)
                  for at, (old, new) in enumerate(changes, 1)]


# The start of an aliased link: its label holds no bracket.
_ALIASED = re.compile(r"\[[^\[\]\n]*\]\(\[\[")


def _link_counts(text: str) -> Counter[CanonicalTitle]:
    return Counter(canonical(raw) for raw in unlink.linked_titles(text))


def _event_by_event(text: str, events: Sequence[PageEvent]
                    ) -> tuple[str, set[str], bool]:
    """The text a block would have had, one rewrite per event; why it may
    differ from one pass over the text as sent, by what the one pass does;
    and whether an unlink showed a link that a later event is about."""
    sent = titles_linked(text, canonical)
    fate_of = _follow(events)
    last_names = {fate.title for title in sent
                  if (fate := fate_of(title)).kind == "gone" and fate.names}
    apart: set[str] = set()
    followed = False
    for at, change in enumerate(events):
        linked = titles_linked(text, canonical)
        after = _one_event(text, change)
        if change.old in linked and change.new in linked:
            apart.add("the new name was linked already")
        if change.new is None:
            # `##[[Two words]]` leaves a link to `Two`, perhaps beside one
            # the text had, so links are counted. `##[[A]]` leaves one to
            # the name just written, looked up as sent if that was sent.
            shown = set(_link_counts(after) - _link_counts(text))
            once = unlink._unlink_pass(text, _names(change.old))
            shown |= titles_linked(once, canonical) & sent & {change.old}
            due = {later.old for later in events[at + 1:]} & shown
            if any(earlier.old in shown for earlier in events[:at]):
                apart.add("a shown link moves by an event before it showed")
            if any(fate_of(title).kind == "unnamed" for title in due):
                apart.add("a shown link to an unnamed title stays")
            if shown & last_names:
                apart.add("a shown link to a gone page's last name is plain")
            followed |= bool(due)
        elif len(_ALIASED.findall(after)) < len(_ALIASED.findall(text)):
            apart.add("brackets in an alias's label")
        text = after
    return text, apart, followed


@with_floors({"compared: same": 0.155,
              "compared: moved": 0.216,
              "compared: moved twice": 0.151,
              "compared: moved to a name the text had": 0.025,
              "compared: swapped": 0.009,
              "compared: gone": 0.039,
              "compared: gone after a rename": 0.009,
              "excluded: unnamed": 0.038,
              "excluded: the new name was linked already": 0.05}, per="case")
@settings(max_examples=1500, deadline=None)
@given(_histories([" ", "\n"]))
@example(_history("##[[Two words]] x",
                  (TWO, None), (B, TWO), (TWO, WORD), (WORD, TWO)))
@example(_history("[[A]] ##[[Two words]]", (A, WORD), (TWO, None), (WORD, A)))
@example(_history("#A ##[[Two]]", (WORD, TWO), (A, WORD), (TWO, None)))
@example(_history("##[[Two words]] #A",
                  (TWO, None), (WORD, TWO), (A, WORD), (WORD, None)))
def test_one_pass_is_one_rewrite_per_event(history):
    text, events = history
    count("case")
    fate_of = _follow(events)
    sent = titles_linked(text, canonical)
    fates = {title: fate_of(title) for title in sent}
    moved = move_links(text, fate_of, canonical, NO_BOUND)
    assert moved.text is not None
    assert moved.lost == {
        title for title, fate in fates.items()
        if fate.kind == "gone"
        or fate.kind == "moved" and fate.title != title}

    stored, apart, followed = _event_by_event(text, events)
    kinds = {fate.kind for fate in fates.values()}
    if "unnamed" in kinds:
        apart.add("unnamed")
    for reason in apart:
        event(f"excluded: {reason}")
    if apart:
        return
    assert moved.text == stored, (text, events)
    for kind in kinds:
        event(f"compared: {kind}")
    if followed:
        event("compared: a link shown before its title's event")
    if any(fate.kind == "gone" and fate.names for fate in fates.values()):
        event("compared: gone after a rename")
    if any(fate.kind == "moved" and len(fate.names) > 1
           for fate in fates.values()):
        event("compared: moved twice")
    if any(fate.kind == "moved" and fate.title in sent
           for fate in fates.values()):
        event("compared: moved to a name the text had")
    if any(fate.kind == "moved" and fate.title != title
           and fates.get(fate.title, fate).title == title
           for title, fate in fates.items()):
        event("compared: swapped")


@with_floors({"changed": 0.331,
              "a link formed as others went": 0.029}, per="case")
@settings(max_examples=1000, deadline=None)
@given(_histories(["", "", "#", "]]", " "]))
def test_no_text_keeps_a_link_to_a_title_that_went(history):
    text, events = history
    count("case")
    fate_of = _follow(events)
    moved = move_links(text, fate_of, canonical, NO_BOUND)
    assert moved.text is not None
    now = {fate_of(title).title for title in _TITLES
           if fate_of(title).kind == "moved"}
    left = titles_linked(moved.text, canonical)
    for title in left - now:
        assert fate_of(title).kind in ("same", "unnamed"), (text, events)
    if moved.reads:
        event("changed")
        assert move_links(text, fate_of, canonical, moved.reads) == moved
        assert move_links(text, fate_of, canonical, moved.reads - 1) == \
            Moved(None, moved.lost, False, moved.reads - 1)
    if not left <= titles_linked(text, canonical) | now:
        event("a link formed as others went")
