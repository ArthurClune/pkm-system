"""Example tests for the reference op model and its strategies. Unmarked:
these run in the default suite on every commit, guarding the oracle the
property tests trust. One test per doc table row the model encodes."""
import ast
import copy
from contextlib import nullcontext
from datetime import date
from pathlib import Path

import pytest
from hypothesis import given, settings, strategies as st
from pydantic import TypeAdapter

from pkm.batch import validate_batch
from pkm.contracts.ops import (UID_RE, BlockOp, BlockUid, ClientId, OpBatch,
                               SyncSeq, subtree_hash, text_hash)
from props.harness import DAILY_TITLE
from props.limit_texts import (AT_NESTING_LIMIT, COPIES_PAST_CAP, EMOJI_AT_CAP,
                               LONG_WITHIN_CAP, NEST_IN_CODE, PAST_LIMIT_TEXTS,
                               TEXT_CAP)
from props.model import (CLIENT, Copy, Event, MBlock, Model, Outcome, Rewrite,
                         link_counts, plain_links, positions_after)
from props.page_links import COPIED
from props.strategies import (PAGES, batch_for, cli_batch, op_for, seed_tree,
                              texts, uid_pool)
from props.test_ops_state import (Edit, no_link_lost_unseen,
                                  own_edits_never_conflict)
from pkm.test_data.ids import (
    batch_id_of, canonical_title_of, client_id_of, malformed_uid, order_idx_of, raw_title_of, seq_of,
    uid_of,
)

_BLOCK_OP: TypeAdapter[BlockOp] = TypeAdapter(BlockOp)

A, B, C, P, X, Y = (uid_of(u) for u in ("blk_aa", "blk_bb", "blk_cc", "blk_pp", "blk_xx", "blk_yy"))


def blk(uid: BlockUid, page="Alpha", parent=None, idx=0, text="", heading=None,
        collapsed=False, view_type=None):
    return MBlock(uid=uid, page=page, parent=parent, order_idx=order_idx_of(idx), text=text,
                  heading=heading, collapsed=collapsed, view_type=view_type)


def model(*rows):
    return Model.from_rows(PAGES, rows)


def keys(m, parent=None, page="Alpha"):
    return sorted((b.order_idx, b.uid) for b in m.blocks.values()
                  if b.parent == parent and b.page == page)


def create(uid: BlockUid, idx, parent=None, text="t", page="Alpha", **kw):
    return {"op": "create", "uid": uid, "page_title": page,
            "parent_uid": parent, "order_idx": idx, "text": text, **kw}


def move(uid: BlockUid, parent, idx, page=None):
    op = {"op": "move", "uid": uid, "parent_uid": parent, "order_idx": idx}
    if page is not None:
        op["page_title"] = page
    return op


# --- Limits the model writes out --------------------------------------------

def test_written_out_limits_match_the_server():
    """The limits are written out in the model, not imported, so a server
    change disagrees with the model instead of being followed; this file
    imports the server's limits and catches that."""
    from pkm.contracts.ops import MAX_BLOCK_TEXT_CHARS, MAX_LINK_NESTING
    from pkm.contracts.titles import UNTITLED_PAGE_TITLE
    from pkm.server import stale_text
    from props.limit_texts import NESTING_CAP
    from props.model import MAX_WALK_STEPS, UNTITLED
    assert MAX_WALK_STEPS == stale_text.MAX_WALK_STEPS
    assert UNTITLED == UNTITLED_PAGE_TITLE
    assert TEXT_CAP == MAX_BLOCK_TEXT_CHARS
    assert NESTING_CAP == MAX_LINK_NESTING


# --- contracts/write-path.md § Planning, Ordering ---------------------------

def test_create_shifts_siblings_at_and_after_key():
    m = model(blk(A, idx=0), blk(B, idx=1))
    out = m.apply([create(X, 1)])
    assert out == Outcome(200, (), ())
    assert keys(m) == [(0, A), (1, X), (2, B)]


def test_move_leaves_gap_in_old_group():
    m = model(blk(P), blk(A, parent=P, idx=0), blk(B, parent=P, idx=1),
              blk(C, parent=P, idx=2))
    out = m.apply([move(B, None, 5)])
    assert out.status == 200 and out.skipped == ()
    assert keys(m, parent=P) == [(0, A), (2, C)]
    assert keys(m) == [(0, P), (5, B)]


def test_move_onto_own_slot_shifts_later_siblings_only():
    m = model(blk(A, idx=0), blk(B, idx=1), blk(C, idx=2))
    m.apply([move(B, None, 1)])
    assert keys(m) == [(0, A), (1, B), (3, C)]


def test_create_heading_and_view_type_are_kept():
    m = model()
    m.apply([create(X, 0, heading=2, view_type="numbered")])
    assert m.blocks[X] == blk(X, text="t", heading=2, view_type="numbered")


# --- contracts/write-path.md § Concurrent structure edits -------------------

def test_cycle_move_skipped():
    m = model(blk(A), blk(B, parent=A))
    before = m.snapshot()
    out = m.apply([move(A, B, 0)])
    assert out == Outcome(200, ((0, "move", A, "cycle"),), ())
    assert m.snapshot() == before


def test_move_under_itself_is_a_cycle():
    m = model(blk(A))
    out = m.apply([move(A, A, 0)])
    assert out.skipped == ((0, "move", A, "cycle"),)


def test_create_under_parent_on_other_page_follows_parent():
    m = model(blk(P, page="Beta"))
    m.apply([create(X, 0, parent=P, page="Alpha")])
    assert m.blocks[X].page == "Beta"


def test_move_under_parent_on_other_page_follows_parent():
    m = model(blk(P, page="Beta"), blk(A, page="Alpha"),
              blk(C, page="Alpha", parent=A))
    m.apply([move(A, P, 0, page="Gamma")])
    assert (m.blocks[A].page, m.blocks[C].page) == ("Beta", "Beta")


def test_cross_page_move_repages_subtree():
    m = model(blk(P, page="Alpha"), blk(C, page="Alpha", parent=P),
              blk(A, page="Beta", idx=0))
    m.apply([move(P, None, 0, page="Beta")])
    assert m.blocks[P] == blk(P, page="Beta", idx=0)
    assert m.blocks[C] == blk(C, page="Beta", parent=P)
    assert keys(m, page="Beta") == [(0, P), (1, A)]


# --- contracts/write-path.md § Missing targets ------------------------------

def test_move_to_missing_parent_skipped():
    m = model(blk(A))
    before = m.snapshot()
    out = m.apply([move(A, X, 0)])
    assert out.skipped == ((0, "move", A, "parent_not_found"),)
    assert m.snapshot() == before


def test_move_of_missing_block_skipped():
    out = model().apply([move(X, None, 0)])
    assert out == Outcome(200, ((0, "move", X, "block_not_found"),), ())


def test_create_under_missing_parent_diverted():
    m = model()
    out = m.apply([create(X, 0, parent=Y, text="lost words")])
    assert X not in m.blocks
    assert out.kept_texts == ("lost words",)
    assert out.skipped == ((0, "create", X, "parent_not_found"),)


def test_create_under_missing_parent_blank_text_keeps_nothing():
    out = model().apply([create(X, 0, parent=Y, text="  ")])
    assert out.kept_texts == ()
    assert out.skipped == ((0, "create", X, "parent_not_found"),)


def test_edit_to_deleted_block_keeps_incoming_text():
    m = model(blk(A, text="a"))
    out = m.apply([{"op": "delete", "uid": A},
                   {"op": "update_text", "uid": A, "text": "late edit",
                    "base_text_hash": text_hash("a")}])
    assert out.kept_texts == ("late edit",)
    assert out.skipped == ((1, "update_text", A, "block_not_found"),)
    assert A not in m.blocks and A in m.deleted


def test_delete_missing_is_noop():
    m = model(blk(A))
    before = m.snapshot()
    out = m.apply([{"op": "delete", "uid": X}])
    # contracts/write-path.md § Missing targets: every row, a no-op delete
    # included, is listed in the ack's skipped
    assert out == Outcome(200, ((0, "delete", X, "block_not_found"),), ())
    assert m.snapshot() == before


def test_set_collapsed_missing_is_noop():
    m = model(blk(A))
    before = m.snapshot()
    out = m.apply([{"op": "set_collapsed", "uid": X, "collapsed": True}])
    assert out == Outcome(200, ((0, "set_collapsed", X, "block_not_found"),),
                          ())
    assert m.snapshot() == before


def test_set_heading_and_view_type_of_missing_block_skipped():
    out = model().apply([{"op": "set_heading", "uid": X, "heading": 1},
                         {"op": "set_view_type", "uid": X,
                          "view_type": "document"}])
    assert out.skipped == ((0, "set_heading", X, "block_not_found"),
                           (1, "set_view_type", X, "block_not_found"))


def test_follow_on_op_sees_diverted_create_as_missing():
    m = model()
    out = m.apply([create(X, 0, parent=Y, text="first"),
                   {"op": "update_text", "uid": X, "text": "second"}])
    assert out.status == 200
    assert out.kept_texts == ("first", "second")


# --- contracts/write-path.md § Conflicts ------------------------------------

def test_stale_hash_edit_keeps_overwritten_text():
    m = model(blk(A, text="old"))
    out = m.apply([{"op": "update_text", "uid": A, "text": "new",
                    "base_text_hash": text_hash("older")}])
    assert m.blocks[A].text == "new"
    assert out == Outcome(200, (), ("old",))


def test_matching_hash_edit_applies_cleanly():
    m = model(blk(A, text="old"))
    out = m.apply([{"op": "update_text", "uid": A, "text": "new",
                    "base_text_hash": text_hash("old")}])
    assert m.blocks[A].text == "new" and out.kept_texts == ()


def test_identical_text_with_stale_hash_is_noop():
    m = model(blk(A, text="same"))
    out = m.apply([{"op": "update_text", "uid": A, "text": "same",
                    "base_text_hash": text_hash("older")}])
    assert out.kept_texts == ()


def test_hashless_edit_is_lww():
    m = model(blk(A, text="old"))
    out = m.apply([{"op": "update_text", "uid": A, "text": "new"}])
    assert m.blocks[A].text == "new"
    assert out.kept_texts == ()


def test_guarded_delete_with_changed_subtree_keeps_all_texts():
    m = model(blk(P, text="p"), blk(C, parent=P, text="c"))
    out = m.apply([{"op": "delete", "uid": P,
                    "base_subtree_hash": subtree_hash([(P, "p")])}])
    assert m.blocks == {}
    assert {"p", "c"} <= set(out.kept_texts)
    assert m.deleted == {P, C}


def test_guarded_delete_with_matching_subtree_keeps_nothing():
    m = model(blk(P, text="p"), blk(C, parent=P, text="c"))
    out = m.apply([{"op": "delete", "uid": P,
                    "base_subtree_hash": subtree_hash([(P, "p"), (C, "c")])}])
    assert m.blocks == {} and out.kept_texts == ()


@pytest.mark.parametrize("seen, sent_by, kept", [
    (5, None, ()), (None, None, ("[[Beta]] p", "c")),
    (9, None, ("[[Beta]] p", "c")), (9, CLIENT, ()),
    (5, client_id_of("another"), ("[[Beta]] p", "c"))],
    ids=["a rename it missed", "no seen_seq", "a rename it had heard of",
         "its own text", "another client's text"])
def test_a_guarded_delete_takes_each_block_back_to_what_was_shown(
        seen: int | None, sent_by: ClientId | None,
        kept: tuple[str, ...]) -> None:
    m = model(blk(P, text="[[Beta]] p"), blk(C, parent=P, text="c"))
    shown = "[[Alpha]] p"
    m.events = [Event(seq_of(8), "Alpha", "Beta")]
    m.rewrites[P] = [Rewrite(text_hash(shown), text_hash("[[Beta]] p"),
                             seq_of(7), seq_of(8), sent_by, before=shown)]
    out = m.apply([{"op": "delete", "uid": P, "base_subtree_hash":
                    subtree_hash([(P, shown), (C, "c")])}],
                  None if seen is None else seq_of(seen))
    assert set(out.kept_texts) == set(kept)


def test_a_guarded_delete_keeps_a_link_typed_back():
    """The child is in the very words shown, but its page left the title
    since, by an event that no step of the child covers."""
    m = model(blk(P, text="[[Beta]] p"), blk(C, parent=P, text="[[Alpha]] c"))
    shown = "[[Alpha]] p"
    m.events = [Event(seq_of(8), "Alpha", "Beta")]
    m.rewrites[P] = [Rewrite(text_hash(shown), text_hash("[[Beta]] p"),
                             seq_of(7), seq_of(8), before=shown)]
    out = m.apply([{"op": "delete", "uid": P, "base_subtree_hash":
                    subtree_hash([(P, shown), (C, "[[Alpha]] c")])}],
                  seq_of(5))
    assert set(out.kept_texts) == {"[[Beta]] p", "[[Alpha]] c"}


def test_a_guarded_delete_is_not_taken_back_past_a_copy():
    m = model(blk(P, text="p words"))
    shown = f"p (({C}))"
    m.rewrites[P] = [Rewrite(
        text_hash(shown), text_hash("p words"), seq_of(7), seq_of(8),
        copies=(Copy(C, "words", seq_of(8)),), before=shown)]
    out = m.apply([{"op": "delete", "uid": P,
                    "base_subtree_hash": subtree_hash([(P, shown)])}],
                  seq_of(5))
    assert out.kept_texts == ("p words",)


def test_the_authors_of_a_block_follow_its_writes():
    other = client_id_of("another")
    m = model(blk(A, text="old"))
    m.apply([{"op": "update_text", "uid": A, "text": "old"}], None, other)
    assert m.authors[A] == (CLIENT, CLIENT)
    m.apply([{"op": "delete", "uid": A}, create(A, 0)], None, other)
    assert m.authors[A] == (None, other)
    m.apply([{"op": "update_text", "uid": A, "text": "new"}])
    assert m.authors[A] == (None, None)


@pytest.mark.parametrize("unless", ["made_here", "placed_here"])
def test_a_replayed_delete_keeps_all_texts_when_any_is_anothers(unless):
    other = client_id_of("another")
    m = model(blk(P, text="p"), blk(C, parent=P, text="c"))
    delete = {"op": "delete", "uid": P, "copy_unless": unless}
    assert copy.deepcopy(m).apply([delete]).kept_texts == ()
    m.apply([create(X, 0, parent=C, text="x")], None, other)
    assert set(m.apply([delete]).kept_texts) == {"p", "c", "x"}


def test_set_ops_on_live_block():
    m = model(blk(A))
    m.apply([{"op": "set_collapsed", "uid": A, "collapsed": True},
             {"op": "set_heading", "uid": A, "heading": 3},
             {"op": "set_view_type", "uid": A, "view_type": "document"}])
    assert m.blocks[A] == blk(A, heading=3, collapsed=True,
                              view_type="document")


def test_recreate_deleted_uid():
    m = model(blk(A))
    out = m.apply([{"op": "delete", "uid": A}, create(A, 0, text="again")])
    assert out.status == 200 and m.blocks[A].text == "again"
    assert A not in m.deleted


def test_create_page_adds_page():
    m = Model.from_rows((), ())
    m.apply([{"op": "create_page", "page_title": "Gamma"}])
    assert m.pages == {"Gamma"}


# --- contracts/write-path.md § Missing targets: what is still a 400 ---------

def test_create_existing_uid_is_400_and_atomic():
    m = model(blk(A))
    before = m.snapshot()
    out = m.apply([create(X, 0), create(A, 1)])
    assert out == Outcome(400, (), ())
    assert X not in m.blocks and m.snapshot() == before


def test_invalid_uid_is_400():
    m = model(blk(A))
    bad = malformed_uid("bad uid!")
    assert m.apply([create(bad, 0)]).status == 400
    assert m.apply([{"op": "delete", "uid": bad}]).status == 400
    assert m.apply([move(A, bad, 0)]).status == 400
    # a missing block's move never checks its parent uid's shape
    assert m.apply([move(X, bad, 0)]).status == 200


def test_title_syntax_is_400():
    m = model()
    assert m.apply([create(X, 0, page="Bad [[title")]).status == 400
    assert m.apply([create(X, 0, text="[[a#b]]")]).status == 400
    assert X not in m.blocks


# --- contracts/write-path.md § Page mutations and the sidebar ---------------

def test_delete_missing_page_is_404():
    m = model()
    m.pages.discard("Gamma")
    assert m.delete_page(raw_title_of("Gamma"), {}, seq=seq_of(9)).status == 404
    assert m.events == []


def test_delete_page_refused_by_an_attribute_naming_it():
    m = model(blk(A, page="Alpha"), blk(B, page="Beta", text="Alpha:: v"),
              blk(C, page="Beta", text="[[Alpha]]:: v"))
    before = m.snapshot()
    out = m.delete_page(
        raw_title_of("Alpha"), {uid_of("other_1"): "Alpha:: w", uid_of("other_2"): "x"},
        seq_of(9))
    assert out.status == 409
    assert out.blockers == {B: "used_as_attribute", C: "attribute",
                            "other_1": "used_as_attribute"}
    assert m.snapshot() == before and "Alpha" in m.pages
    assert m.events == [] and m.rewrites == {}


def test_delete_page_refused_when_a_copy_would_add_an_attribute():
    # the copy of P keeps `[[Alpha]]:: v` (a link, not an attribute), and
    # unlinking it there makes the referencing block a property block
    m = model(blk(P, page="Alpha", text="[[Alpha]]:: v"),
              blk(B, page="Beta", text=f"(({P}))"))
    assert m.delete_page(raw_title_of("Alpha"), {}, seq_of(9)).blockers == {B: "attribute"}


def test_delete_page_removes_its_blocks_and_rewrites_references():
    m = model(blk(P, page="Alpha", text=f"Beta:: copy [[Alpha]] (({A}))"),
              blk(A, page="Alpha", idx=1, text=f"inner (({P}))"),
              blk(B, page="Beta", text=f"see [[Alpha]] (({P})) #Beta"),
              blk(C, page="Gamma", text="untouched [[Beta]]"))
    out = m.delete_page(
        raw_title_of("Alpha"), {uid_of("conflict_1"): f"[[Alpha]] (({A}))"}, seq_of(9))
    assert out.status == 200
    # a copy drops its attribute, inlines one level, blanks the rest
    assert out.copies == {P: "copy Alpha inner ", A: "inner copy Alpha "}
    assert set(m.blocks) == {B, C} and {P, A} <= m.deleted
    assert m.blocks[B].text == "see Alpha copy Alpha inner  #Beta"
    assert m.blocks[C].text == "untouched [[Beta]]"
    assert out.rewrite("[[Alpha]] x")[0] == "Alpha x"
    assert "Alpha" not in m.pages and m.events == [Event(seq_of(9), "Alpha", None)]
    assert m.rewrites == {B: [Rewrite(
        text_hash(f"see [[Alpha]] (({P})) #Beta"),
        text_hash("see Alpha copy Alpha inner  #Beta"),
        seq_of(0), seq_of(9),
        copies=(Copy(P, "copy Alpha inner ", seq_of(9)),),
        names=(("unlink", "Alpha", ""),))]}


def test_delete_page_folds_a_copy_s_newlines():
    m = model(blk(P, page="Alpha", text=NEST_IN_CODE),
              blk(B, page="Beta", text=f"see (({P}))"))
    out = m.delete_page(raw_title_of("Alpha"), {}, seq_of(9))
    assert out.status == 200
    assert m.blocks[B].text == "see " + NEST_IN_CODE.replace("\n", " ")


def test_delete_page_refused_when_a_copy_carries_a_text_past_the_length_cap():
    m = model(blk(P, page="Alpha", text=EMOJI_AT_CAP),
              blk(A, page="Beta", text=f"(({P}))"),
              blk(B, page="Beta", text=f"x (({P}))"))
    # the lone ref becomes the copy, exactly at the cap; one more code
    # point carries it over
    assert m.delete_page(raw_title_of("Alpha"), {}, seq_of(9)).blockers == {B: "limit"}


def test_delete_page_judges_the_length_before_the_rewrite_s_own_blockers():
    m = model(blk(P, page="Alpha", text=EMOJI_AT_CAP),
              blk(B, page="Beta", text=f"(({P}))y:: v"))
    assert m.delete_page(raw_title_of("Alpha"), {}, seq_of(9)).blockers == {B: "limit"}


# --- contracts/write-path.md § Work bounds under the write lock -------------

@pytest.mark.parametrize("text", PAST_LIMIT_TEXTS)
def test_a_text_past_a_limit_refuses_the_batch(text):
    m = model(blk(A))
    before = m.snapshot()
    # judged though the create is skipped (its parent is missing)
    assert m.apply([create(X, 1), create(Y, 0, parent=C, text=text)]).status == 400
    assert m.apply([{"op": "update_text", "uid": A, "text": text}]).status == 400
    assert m.snapshot() == before


@pytest.mark.parametrize("text", (AT_NESTING_LIMIT, NEST_IN_CODE, EMOJI_AT_CAP))
def test_a_text_at_a_limit_is_stored(text):
    m = model(blk(A))
    assert m.apply([{"op": "update_text", "uid": A, "text": text}]).status == 200
    assert m.blocks[A].text == text


def test_limit_texts_are_what_they_claim():
    """The constants measured without the server's judge: code points
    by `len`, nesting by construction."""
    assert [len(t) for t in PAST_LIMIT_TEXTS[1:]] == [1_000_001, 1_000_001]
    assert len(EMOJI_AT_CAP) == 1_000_000 and len(EMOJI_AT_CAP.encode("utf-16-le")) == 4_000_000
    assert PAST_LIMIT_TEXTS[0].count("[[") == 33 and AT_NESTING_LIMIT.count("[[") == 32
    assert NEST_IN_CODE.startswith("```\n") and NEST_IN_CODE.endswith("\n```")
    assert len(LONG_WITHIN_CAP) * COPIES_PAST_CAP > TEXT_CAP > len(LONG_WITHIN_CAP) + 1000


# --- contracts/write-path.md § Stale batches --------------------------------

def deleted(*rows, title_text="Alpha", seq: SyncSeq = seq_of(9)):
    """A model whose `title_text` page was deleted at journal head `seq`."""
    m = model(*rows)
    assert m.delete_page(raw_title_of(title_text), {}, seq).status == 200
    return m


def test_plain_links_fence_a_leading_attribute():
    assert plain_links("Alpha:: v [[Alpha]]", {"Alpha"}) == "`Alpha`:: v Alpha"
    assert plain_links("[[Alpha]]:: v", {"Alpha"}) == "`Alpha`:: v"
    assert plain_links("Beta:: #Beta [[Alpha]]", {"Alpha"}) == \
        "Beta:: #Beta Alpha"
    assert plain_links("a`b:: v", {"a`b"}) == "a`b:: v"


# The one row an op's step has beside its copies'.
OP = (("retitle", "", ""),)


def test_stale_create_page_is_dropped():
    m = deleted()
    out = m.apply([{"op": "create_page", "page_title": "Alpha"}], seen_seq=seq_of(8))
    assert out == Outcome(200, (), ()) and "Alpha" not in m.pages
    m.apply([{"op": "create_page", "page_title": "Alpha"}], seen_seq=seq_of(9))
    assert "Alpha" in m.pages


def test_stale_top_level_create_on_the_deleted_page_is_parked():
    m = deleted()
    out = m.apply([create(X, 0, text="Alpha:: [[Alpha]]", page="Alpha"),
                   create(Y, 0, text="", page="Alpha")], seen_seq=seq_of(8))
    assert out.skipped == ((0, "create", X, "page_deleted"),
                           (1, "create", Y, "page_deleted"))
    assert out.kept_texts == ("`Alpha`:: Alpha",)
    assert X not in m.blocks and "Alpha" not in m.pages


def test_stale_child_create_follows_its_parent_not_the_title():
    m = deleted(blk(B, page="Beta"))
    out = m.apply([create(X, 0, parent=B, page="Alpha")], seen_seq=seq_of(8))
    assert out.skipped == () and m.blocks[X].page == "Beta"


def test_stale_top_level_move_onto_the_deleted_page_stays_put():
    m = deleted(blk(B, page="Beta"))
    out = m.apply([move(B, None, 3, page="Alpha")], seen_seq=seq_of(8))
    assert out == Outcome(200, ((0, "move", B, "page_deleted"),), ())
    assert m.blocks[B] == blk(B, page="Beta")


def test_stale_text_is_unlinked_and_records_its_rewrite():
    m = deleted(blk(B, page="Beta", text="old"))
    out = m.apply([create(X, 0, text="[[Alpha]]:: v", page="Beta"),
                   {"op": "update_text", "uid": B, "text": "see #Alpha"}],
                  seen_seq=seq_of(8))
    assert out == Outcome(200, (), ())
    assert m.blocks[X].text == "`Alpha`:: v"
    assert m.blocks[B].text == "see Alpha"
    assert "Alpha" not in m.pages
    assert m.rewrites[X] == [Rewrite(text_hash("[[Alpha]]:: v"),
                                     text_hash("`Alpha`:: v"),
                                     seq_of(8), seq_of(9), CLIENT, names=OP)]


def test_unstale_text_recreates_the_page():
    m = deleted(blk(B, page="Beta", text="old"))
    m.apply([{"op": "update_text", "uid": B, "text": "see [[Alpha]]"}],
            seen_seq=seq_of(9))
    assert m.blocks[B].text == "see [[Alpha]]" and "Alpha" in m.pages
    assert B not in m.rewrites


def test_chained_edit_after_a_stale_fence_applies_clean():
    m = deleted(blk(B, page="Beta", text="old"))
    m.apply([{"op": "update_text", "uid": B, "text": "Alpha:: v",
              "base_text_hash": text_hash("old")}], seen_seq=seq_of(8))
    assert m.blocks[B].text == "`Alpha`:: v"
    # the device never saw the fence: its next edit is based on its own text
    out = m.apply([{"op": "update_text", "uid": B, "text": "Alpha:: v2",
                    "base_text_hash": text_hash("Alpha:: v")}])
    assert out == Outcome(200, (), ())
    assert m.blocks[B].text == "`Alpha`:: v2" and "Alpha" not in m.pages
    # and leaves a step as old as its own for the edit after it
    assert m.rewrites[B][0] == Rewrite(text_hash("Alpha:: v2"),
                                       text_hash("`Alpha`:: v2"),
                                       seq_of(8), seq_of(9), CLIENT, names=OP)


def test_edit_based_on_a_page_deletes_rewrite_gets_its_inline():
    m = model(blk(P, page="Alpha", text="copied"),
              blk(B, page="Beta", text=f"x (({P}))"))
    m.delete_page(raw_title_of("Alpha"), {}, seq_of(9))
    assert m.blocks[B].text == "x copied"
    out = m.apply([{"op": "update_text", "uid": B, "text": f"y (({P}))",
                    "base_text_hash": text_hash(f"x (({P}))")}])
    assert out == Outcome(200, (), ()) and m.blocks[B].text == "y copied"


@pytest.mark.parametrize("text", ["y" * 1_000_001, "[[" * 33,
                                  "y" * 999_999 + "[[" * 33],
                         ids=["long", "nested", "both"])
def test_a_drawn_text_outside_the_limit_texts_must_stay_inside_the_limits(
        text):
    # membership decides the verdict only while nothing else reaches a limit
    with pytest.raises(AssertionError, match="outside props/limit_texts.py"):
        model().apply([create(X, 0, text=text)])


def test_edit_whose_inline_passes_the_cap_lands_as_sent():
    # The delete inlined an at-cap copy into a block that held only the
    # ref; a stale edit adding a word to that ref goes past the cap.
    m = model(blk(P, page="Alpha", text=EMOJI_AT_CAP),
              blk(B, page="Beta", text=f"(({P}))"))
    m.delete_page(raw_title_of("Alpha"), {}, seq_of(9))
    assert m.blocks[B].text == EMOJI_AT_CAP
    sent = f"(({P})) more"
    out = m.apply([{"op": "update_text", "uid": B, "text": sent,
                    "base_text_hash": text_hash(f"(({P}))")}])
    assert out.skipped == ((0, "update_text", B, "text_limit"),)
    assert out.kept_texts == (sent,)
    assert out.paths == ("update_text brought up to date: over the length cap",)
    assert m.blocks[B].text == EMOJI_AT_CAP


def test_edit_brought_past_the_cap_lands_with_deleted_titles_plain():
    # Landed as sent, `[[Alpha]]` would re-create the deleted page.
    m = model(blk(P, page="Alpha", text="e" * 600_000),
              blk(B, page="Beta", text=f"[[Alpha]] (({P}))"))
    m.delete_page(raw_title_of("Alpha"), {}, seq_of(9))
    sent = f"[[Alpha]] (({P})) (({P}))"
    out = m.apply([{"op": "update_text", "uid": B, "text": sent,
                    "base_text_hash": text_hash(f"[[Alpha]] (({P}))")}])
    assert out.skipped == ((0, "update_text", B, "text_limit"),)
    assert out.kept_texts == (f"Alpha (({P})) (({P}))",)
    assert out.paths == ("update_text brought up to date: over the length cap,"
                         " gone titles unlinked",)
    assert "Alpha" not in m.pages


def test_an_over_cap_edit_unlinks_the_titles_of_steps_past_it():
    # The Alpha step goes over the cap; Gamma's, after it, must be plain too.
    m = model(blk(P, page="Alpha", text="e" * 600_000),
              blk(B, page="Beta", text=f"[[Alpha]] [[Gamma]] (({P}))"))
    m.delete_page(raw_title_of("Alpha"), {}, seq_of(9))
    m.delete_page(raw_title_of("Gamma"), {}, seq_of(10))
    out = m.apply([{"op": "update_text", "uid": B,
                    "text": f"[[Alpha]] [[Gamma]] (({P})) (({P}))",
                    "base_text_hash": text_hash(f"[[Alpha]] [[Gamma]] (({P}))")}])
    assert out.kept_texts == (f"Alpha Gamma (({P})) (({P}))",)
    assert out.skipped == ((0, "update_text", B, "text_limit"),)
    assert out.paths == ("update_text brought up to date: over the length cap,"
                         " gone titles unlinked",)
    assert "Alpha" not in m.pages and "Gamma" not in m.pages


def test_recorded_rewrites_remember_the_text_they_rewrote():
    m = deleted(blk(B, page="Beta", text="see [[Alpha]]"))
    assert m.rewrites[B][0].before == "see [[Alpha]]"
    m.apply([create(X, 0, text="Alpha:: v", page="Beta")], seen_seq=seq_of(8))
    assert m.rewrites[X][0].before == "Alpha:: v"


def test_outcome_names_the_rewrite_paths_its_edits_took():
    m = deleted(blk(B, page="Beta", text="Alpha w"))
    out = m.apply([{"op": "update_text", "uid": B, "text": "[[Alpha]] w",
                    "base_text_hash": text_hash("[[Alpha]] w")}], seen_seq=seq_of(8))
    assert out.paths == ("update_text: identical, its links moved",)
    assert B in m.rewrites
    m = deleted(blk(B, page="Beta", text="see [[Alpha]]"))
    m.apply([{"op": "update_text", "uid": B, "text": "online"}])
    out = m.apply([{"op": "update_text", "uid": B, "text": "see [[Alpha]] x",
                    "base_text_hash": text_hash("see [[Alpha]]")}])
    assert out.paths == ("update_text brought up to date: conflict, edit rewritten",)
    assert out.kept_texts == ("online",) and m.blocks[B].text == "see Alpha x"


def test_an_edit_of_text_typed_back_to_a_rewrites_base_walks_nowhere():
    m = deleted(blk(B, page="Beta", text="see [[Alpha]]"))
    assert m.blocks[B].text == "see Alpha"
    m.apply([{"op": "update_text", "uid": B, "text": "see [[Alpha]]"}])
    rows = m.rewrite_rows()
    out = m.apply([{"op": "update_text", "uid": B, "text": "see [[Alpha]] x",
                    "base_text_hash": text_hash("see [[Alpha]]")}])
    assert m.blocks[B].text == "see [[Alpha]] x"
    assert out.kept_texts == ()
    assert m.rewrite_rows() == rows
    assert out.paths == ("update_text: current text a rewrite starts from",)


def _edit(text: str, base: str) -> dict:
    return {"op": "update_text", "uid": B, "text": text,
            "base_text_hash": text_hash(base)}


def test_rename_page_retitles_every_form_and_records_it():
    m = model(blk(A), blk(B, page="Beta",
                          text="Alpha:: [[Alpha]] #Alpha Alpha"))
    m.head = seq_of(4)
    assert m.rename_page(raw_title_of("Alpha"), raw_title_of("Delta"),
                         seq=seq_of(7)) == 200
    assert m.blocks[A].page == "Delta"
    text = "Delta:: [[Delta]] #Delta Alpha"
    assert m.blocks[B].text == text
    assert m.pages == {"Delta", "Beta", "Gamma"}
    assert m.rewrite_rows() == [
        (B, text_hash("Alpha:: [[Alpha]] #Alpha Alpha"), text_hash(text),
         "retitle", "Alpha", "Delta", seq_of(4), seq_of(7), None, None,
         None)]


def test_rename_page_refuses_a_missing_page_and_a_taken_title():
    m = model(blk(A), blk(B, page="Beta"))
    assert m.rename_page(raw_title_of("Delta"), raw_title_of("Echo")) == 404
    assert m.rename_page(raw_title_of("Alpha"), raw_title_of("Beta")) == 409
    assert m.events == []


def test_rename_page_records_a_rename_and_a_merge():
    m = model(blk(A), blk(B, page="Beta"))
    alpha, delta, beta = map(raw_title_of, ("Alpha", "Delta", "Beta"))
    assert m.rename_page(alpha, delta, seq=seq_of(3)) == 200
    assert m.rename_page(delta, beta, merge=True, seq=seq_of(7)) == 200
    assert m.events == [Event(seq_of(3), "Alpha", "Delta"),
                        Event(seq_of(7), "Delta", "Beta", merged=True)]


# --- contracts/write-path.md § Stale batches, Where a title went ------------

def history(*events: tuple[str, str | None]) -> Model:
    """Pages Alpha, Beta and Gamma after `events`: a rename or merge as
    `(old, new)`, a delete as `(title, None)`; the first at journal position
    10, each next one 10 on."""
    m = model()
    for i, (old, new) in enumerate(events, start=1):
        seq = seq_of(10 * i)
        if new is None:
            m.pages.add(old)   # a page made again since its last delete
            assert m.delete_page(raw_title_of(old), {}, seq).status == 200
        else:
            assert m.rename_page(raw_title_of(old), raw_title_of(new),
                                 new in m.pages, seq) == 200
    return m


@pytest.mark.parametrize("events, name, expected", [
    ((), "Alpha", ("same", "Alpha")),
    ((("Beta", "Delta"),), "Alpha", ("same", "Alpha")),
    ((("Beta", "Alpha"),), "Alpha", ("same", "Alpha")),         # a merge
    ((("Alpha", "Delta"),), "Alpha", ("moved", "Delta")),
    ((("Alpha", "Beta"),), "Alpha", ("moved", "Beta")),
    ((("Alpha", "Delta"), ("Delta", "Beta")), "Alpha", ("moved", "Beta")),
    ((("Alpha", "Delta"), ("Delta", "Alpha")), "Alpha", ("moved", "Alpha")),
    ((("Alpha", "Delta"), ("Beta", "Alpha")), "Alpha", ("moved", "Delta")),
    ((("Alpha", None),), "Alpha", ("gone", "Alpha")),
    ((("Alpha", "Delta"), ("Delta", None)), "Alpha", ("gone", "Delta")),
    ((("Alpha", None), ("Beta", "Alpha")), "Alpha", ("gone", "Alpha")),
    ((("Alpha", "Delta"),), "Delta", ("unnamed", "Delta")),
    ((("Alpha", "Delta"), ("Delta", None)), "Delta", ("unnamed", "Delta")),
    ((("Alpha", "Delta"), ("Delta", "Beta")), "Delta", ("unnamed", "Delta")),
])
def test_where_a_title_went(events, name, expected):
    assert history(*events).where(name, seq_of(0)) == expected


def test_only_the_events_after_seen_seq_count():
    m = history(("Alpha", "Delta"), ("Delta", None))
    assert m.where("Alpha", None) == ("same", "Alpha")
    assert m.where("Alpha", seq_of(9)) == ("gone", "Delta")
    assert m.where("Alpha", seq_of(10)) == ("same", "Alpha")
    assert m.where("Delta", seq_of(10)) == ("gone", "Delta")
    assert m.where("Delta", seq_of(20)) == ("same", "Delta")


def test_ops_go_to_the_page_a_title_went_to():
    m = model(blk(A), blk(B, page="Beta"))
    assert m.rename_page(raw_title_of("Alpha"), raw_title_of("Delta"),
                         seq=seq_of(5)) == 200
    out = m.apply([create(X, 0, page="Alpha"), move(B, None, 0, page="Alpha"),
                   {"op": "create_page", "page_title": "Alpha"}],
                  seen_seq=seq_of(4))
    assert out.skipped == () and "Alpha" not in m.pages
    assert m.blocks[X].page == m.blocks[B].page == "Delta"
    assert out.paths == ("create: on a page renamed since",
                         "move: onto a page renamed since")


def test_ops_on_a_page_renamed_then_deleted_are_skipped():
    m = model(blk(B, page="Beta"))
    assert m.rename_page(raw_title_of("Alpha"), raw_title_of("Delta"),
                         seq=seq_of(5)) == 200
    assert m.delete_page(raw_title_of("Delta"), {}, seq_of(6)).status == 200
    out = m.apply([create(X, 0, page="Alpha", text="lost"),
                   move(B, None, 0, page="Alpha"),
                   {"op": "create_page", "page_title": "Alpha"}],
                  seen_seq=seq_of(4))
    assert [s[3] for s in out.skipped] == ["page_deleted"] * 2
    assert out.kept_texts == ("lost",) and m.blocks[B].page == "Beta"
    assert m.pages == {"Beta", "Gamma"}


def test_a_walk_ends_part_way_at_the_current_text():
    m = model(blk(A), blk(B, page="Beta", text="[[Alpha]]"))
    for seq, old, new in ((3, "Alpha", "Delta"), (5, "Delta", "Alpha")):
        m.rename_page(raw_title_of(old), raw_title_of(new), seq=seq_of(seq))
    out = m.apply([_edit("[[Delta]] x", "[[Delta]]")])
    assert m.blocks[B].text == "[[Alpha]] x"
    assert out.kept_texts == () and "Delta" not in m.pages
    assert out.paths == (
        "update_text brought up to date: ends part-way, at the current text",
        "update_text brought up to date: clean, edit rewritten")


def test_a_link_typed_back_is_kept_when_the_edits_goes_plain():
    m = deleted(blk(B, page="Beta", text="see [[Alpha]]"))
    m.apply([{"op": "update_text", "uid": B, "text": "see [[Alpha]]"}])
    out = m.apply([_edit("see [[Alpha]] x", "see [[Alpha]]")],
                  seen_seq=seq_of(0))
    assert m.blocks[B].text == "see Alpha x"
    assert out.kept_texts == ("see [[Alpha]]",)
    # nor does one that took the link out take the one typed there since
    m.apply([{"op": "update_text", "uid": B, "text": "see [[Alpha]]"}])
    out = m.apply([_edit("see x", "see [[Alpha]]")], seen_seq=seq_of(0))
    assert (m.blocks[B].text, out.kept_texts) == ("see x", ("see [[Alpha]]",))


def test_a_page_with_a_deleted_ones_name_is_no_link_typed_back():
    before = "see [[Gamma]]"
    m = deleted(blk(B, page="Beta", text=before))
    assert _rename(m, "Gamma", "Alpha", 12) == 200
    out = m.apply([_edit(before + " [[Alpha]]", before)], seen_seq=seq_of(0))
    assert m.blocks[B].text == "see [[Alpha]] Alpha"
    assert out.kept_texts == ()


# --- contracts/write-path.md § Stale batches, How old a text is and Links ---

SEE = "see [[Alpha]] [[Gamma]]"


def _rename(m: Model, old: str, new: str, at: int, merge=False) -> int:
    return m.rename_page(raw_title_of(old), raw_title_of(new), merge,
                         seq_of(at))


def _alpha_deleted_after(*moves, text=SEE):
    """Block B of `text`, each of `moves` a `(old, new)` rename, at positions
    1 and on, then a delete at 9 of whichever page is Alpha by then."""
    m = model(blk(B, page="Beta", text=text))
    for seq, (old, new) in enumerate(moves, start=1):
        assert _rename(m, old, new, seq) == 200
    assert m.delete_page(raw_title_of("Alpha"), {}, seq_of(9)).status == 200
    return m


def test_a_link_follows_its_page_and_not_the_next_of_its_title():
    m = _alpha_deleted_after(("Alpha", "Delta"), ("Gamma", "Alpha"))
    out = m.apply([_edit(SEE + " [[Delta]]", SEE)], seen_seq=seq_of(0))
    # no page was Delta when the text was read, nor at the last sync
    assert m.blocks[B].text == "see [[Delta]] Alpha [[Delta]]"
    assert out.kept_texts == ()
    assert "text: named no page then" in out.paths


def test_a_link_to_a_page_deleted_first_goes_plain_once():
    m = _alpha_deleted_after()
    assert _rename(m, "Gamma", "Alpha", 12) == 200
    out = m.apply([_edit(SEE + " x", SEE)], seen_seq=seq_of(0))
    assert m.blocks[B].text == "see Alpha [[Alpha]] x"
    assert out.kept_texts == ()


def test_a_link_goes_plain_under_its_pages_last_name():
    m = model(blk(B, page="Beta", text="Alpha:: [[Alpha]] #Alpha"))
    assert _rename(m, "Alpha", "Delta", 3) == 200
    m.apply([{"op": "update_text", "uid": B, "text": "typed over"}])
    assert m.delete_page(raw_title_of("Delta"), {}, seq_of(5)).status == 200
    m.apply([{"op": "update_text", "uid": B,
              "text": "Alpha:: [[Alpha]] #Alpha"}], seen_seq=seq_of(0))
    assert m.blocks[B].text == "`Delta`:: Delta Delta"


def test_a_merge_leaves_one_row_and_a_link_typed_back_is_kept():
    m = _alpha_deleted_after()
    m.apply([{"op": "update_text", "uid": B, "text": SEE}])
    assert _rename(m, "Gamma", "Alpha", 12) == 409
    assert _rename(m, "Gamma", "Alpha", 12, merge=True) == 200
    assert m.blocks[B].text == "see [[Alpha]] [[Alpha]]"
    assert m.rewrites[B][0].names == (("retitle", "Gamma", "Alpha"),)
    out = m.apply([_edit(SEE + " [[Gamma]]", SEE)], seen_seq=seq_of(0))
    assert m.blocks[B].text == "see Alpha [[Alpha]] [[Alpha]]"
    assert out.kept_texts == ("see [[Alpha]] [[Alpha]]",)
    assert "text: a link typed back is kept" in out.paths


@pytest.mark.parametrize("other,kept", [
    (client_id_of("another"), ("see [[Delta]] k",)), (CLIENT, ())])
def test_a_link_another_client_sent_is_kept(other, kept):
    """Both sent one text. The first read it before Alpha became Delta, the
    second once there was a new Alpha, deleted since."""
    text = "see [[Alpha]] k"
    m = model(blk(B, page="Beta", text="see [[Alpha]]"))
    assert _rename(m, "Alpha", "Delta", 3) == 200
    m.apply([{"op": "update_text", "uid": B, "text": text}])
    assert m.delete_page(raw_title_of("Alpha"), {}, seq_of(6)).status == 200
    m.apply([_edit(text, "nothing held")], seq_of(0), other)
    assert m.blocks[B].text == "see [[Delta]] k"
    out = m.apply([_edit(text + " x", text)], seen_seq=seq_of(4))
    assert out.kept_texts == kept
    assert ("text: a link that may be typed back is kept" in out.paths
            ) == bool(kept)


@pytest.mark.parametrize("typed_since", [True, False])
@pytest.mark.parametrize("then_renamed", [True, False])
def test_a_link_typed_in_place_of_one_taken_out_is_kept(
        typed_since, then_renamed):
    """The block is in the words the edit was made from, or one rename on."""
    m = model(blk(B, page="Beta", text="see [[Alpha]]"))
    assert _rename(m, "Alpha", "Delta", 3) == 200
    if typed_since:
        m.apply([{"op": "update_text", "uid": B, "text": "see [[Alpha]]"}])
    if then_renamed:
        old = "Alpha" if typed_since else "Delta"
        assert _rename(m, old, "Omega", 4) == 200
    had = m.blocks[B].text
    out = m.apply([_edit("see", "see [[Alpha]]")], seen_seq=seq_of(1))
    assert m.blocks[B].text == "see"
    assert out.kept_texts == ((had,) if typed_since else ())
    assert ("text: a link typed in place of another is kept" in out.paths
            ) == typed_since


@pytest.mark.parametrize("typed_back", [True, False])
def test_a_link_typed_back_where_a_copy_had_one_is_kept(typed_back):
    text = "see [[Alpha]]"
    m = model(blk(B, page="Beta", text=text))
    m.rewrites[B] = [Rewrite(
        text_hash(f"(({C}))"), text_hash(text), seq_of(1), seq_of(2), None,
        (Copy(C, text, seq_of(2)),))]
    m.head = seq_of(2)
    assert _rename(m, "Alpha", "Delta", 3) == 200
    if typed_back:
        m.apply([{"op": "update_text", "uid": B, "text": text}])
    out = m.apply([_edit(f"(({C})) x", f"(({C}))")], seen_seq=seq_of(1))
    assert m.blocks[B].text == "see [[Delta]] x"
    assert out.kept_texts == ((text,) if typed_back else ())
    assert ("text: a link typed back where a copy had one is kept" in out.paths
            ) == typed_back


def test_a_draft_is_as_old_as_the_step_that_takes_it_on():
    text = "see [[Alpha]]"
    m = model(blk(B, page="Beta", text=text))
    assert _rename(m, "Alpha", "Delta", 3) == 200
    # synced since the rename, a link read before it and one added after to
    # a title that named no page when the text was read
    out = m.apply([_edit(text + " x [[Delta]]", text)], seen_seq=seq_of(3))
    assert out == Outcome(200, (), (), out.paths)
    assert m.blocks[B].text == "see [[Delta]] x [[Delta]]"
    assert m.rewrites[B][0].base_seq == seq_of(0)


@pytest.mark.parametrize("by, now", [
    (CLIENT, "[[Delta]] x"), (client_id_of("another"), "[[Alpha]] x")])
def test_an_ops_step_ages_the_text_of_its_own_client_alone(by, now):
    m = model(blk(B, page="Beta", text="old"))
    assert _rename(m, "Alpha", "Delta", 3) == 200
    m.apply([_edit("[[Alpha]]", "old")], seen_seq=seq_of(0))
    assert m.blocks[B].text == "[[Delta]]"
    assert m.rewrites[B] == [Rewrite(
        text_hash("[[Alpha]]"), text_hash("[[Delta]]"), seq_of(0), seq_of(3),
        CLIENT, names=OP)]
    m.apply([_edit("[[Alpha]] x", "[[Alpha]]")], seen_seq=seq_of(3),
            client_id=by)
    assert m.blocks[B].text == now


@pytest.mark.parametrize("sent_again", [True, False])
def test_another_clients_step_hides_no_age_the_block_gave_a_text(sent_again):
    text = "[[Alpha]]"
    m = model(blk(B, page="Beta", text=text))
    assert _rename(m, "Alpha", "Delta", 3) == 200
    assert _rename(m, "Delta", "Echo", 5) == 200
    if sent_again:
        m.apply([_edit(text, text)], seen_seq=seq_of(0),
                client_id=client_id_of("another"))
        assert m.rewrites[B][0].sent_by == "another"
    m.apply([_edit(text + " x", text)], seen_seq=seq_of(5))
    assert m.blocks[B].text == "[[Echo]] x"


def test_a_text_sent_again_stays_as_old_as_the_blocks_was():
    m = model(blk(B, page="Beta", text="[[Alpha]]"))
    assert _rename(m, "Alpha", "Delta", 3) == 200
    m.head = seq_of(8)
    out = m.apply([_edit("[[Alpha]]", "[[Alpha]]")], seen_seq=seq_of(1))
    assert "text: sent again, as old as the route's" in out.paths
    [step] = m.rewrites[B]
    assert (step.base_seq, step.after_seq, step.sent_by, step.own_base_seq
            ) == (0, 8, CLIENT, 0)


@pytest.mark.parametrize("by,lands", [
    (CLIENT, "[[Echo]] x"), (client_id_of("another"), "[[Alpha]] x")])
def test_the_senders_next_edit_is_as_old_as_the_text_it_sent(by, lands):
    """Alpha's page goes to Delta, back, and on to Echo. An undo sends its
    link again, on an edit from before all three."""
    m = model(blk(B, page="Beta", text="[[Alpha]]"))
    assert _rename(m, "Alpha", "Delta", 3) == 200
    assert _rename(m, "Delta", "Alpha", 5) == 200
    assert _rename(m, "Alpha", "Echo", 7) == 200
    m.apply([_edit("[[Alpha]] y", "[[Alpha]]")], seen_seq=seq_of(1))
    m.apply([_edit("[[Alpha]]", "[[Alpha]] y")], seen_seq=seq_of(1))
    newest = m.rewrites[B][0]
    assert (newest.base_seq, newest.own_base_seq) == (5, 1)
    m.apply([_edit("[[Alpha]] x", "[[Alpha]]")], seen_seq=seq_of(3),
            client_id=by)
    assert m.blocks[B].text == lands


def test_the_walk_never_goes_back_in_time():
    """Alpha to Delta, back, then to Delta again, with the block typed over
    in between: the first rename's step ends after the second's began."""
    m = model(blk(B, page="Beta", text="[[Alpha]]"))
    assert _rename(m, "Alpha", "Delta", 3) == 200
    m.apply([{"op": "update_text", "uid": B, "text": "[[Delta]] y"}])
    assert _rename(m, "Delta", "Alpha", 5) == 200
    m.apply([{"op": "update_text", "uid": B, "text": "[[Delta]]"}])
    m.head = seq_of(6)
    assert _rename(m, "Delta", "Echo", 7) == 200
    m.apply([{"op": "update_text", "uid": B, "text": "[[Alpha]] y"}])
    # from `[[Delta]] y`, Delta to Alpha is the way to the block's text
    out = m.apply([_edit("[[Delta]] y z", "[[Delta]] y")], seen_seq=seq_of(3))
    assert m.blocks[B].text == "[[Alpha]] y z" and out.kept_texts == ()
    # from `[[Alpha]]` the way was to `[[Delta]]`, then to `[[Echo]]`
    out = m.apply([_edit("[[Alpha]]", "[[Alpha]]")], seen_seq=seq_of(0))
    assert m.blocks[B].text == "[[Alpha]]"
    assert out.kept_texts == ("[[Alpha]] y z",)


def test_copies_go_in_oldest_first():
    m = model(blk(P, page="Alpha", text=f"one (({A}))"),
              blk(A, page="Gamma", text="two"),
              blk(B, page="Beta", text=f"(({P}))"))
    assert m.delete_page(raw_title_of("Alpha"), {}, seq_of(3)).status == 200
    assert m.delete_page(raw_title_of("Gamma"), {}, seq_of(5)).status == 200
    assert m.blocks[B].text == "one two"
    out = m.apply([_edit(f"(({P})) x", f"(({P}))")], seen_seq=seq_of(0))
    assert m.blocks[B].text == "one two x" and out.kept_texts == ()
    # the edit's own step has both, each with its own position
    assert m.rewrites[B][0].copies == (
        Copy(A, "two", seq_of(5)), Copy(P, f"one (({A}))", seq_of(3)))


def test_a_copys_links_are_as_old_as_the_copy():
    m = model(blk(P, page="Alpha", text="[[Gamma]]"),
              blk(B, page="Beta", text=f"(({P}))"))
    assert m.delete_page(raw_title_of("Alpha"), {}, seq_of(3)).status == 200
    m.apply([{"op": "update_text", "uid": B, "text": "typed"}])
    assert _rename(m, "Gamma", "Delta", 5) == 200
    out = m.apply([_edit(f"(({P})) x", f"(({P}))")], seen_seq=seq_of(3))
    assert m.blocks[B].text == "[[Delta]] x"
    assert out.kept_texts == ("typed",)


def test_a_link_a_splice_forms_to_the_deleted_page_is_plain():
    m = model(blk(P, page="Alpha", text="Alpha"),
              blk(B, page="Beta", text=f"(({P}))"))
    assert m.delete_page(raw_title_of("Alpha"), {}, seq_of(3)).status == 200
    m.apply([_edit(f"#(({P}))", f"(({P}))")], seen_seq=seq_of(0))
    assert m.blocks[B].text == "Alpha" and "Alpha" not in m.pages


def test_a_create_and_a_parked_text_follow_a_rename():
    m = model(blk(B, page="Beta"))
    assert _rename(m, "Alpha", "Delta", 3) == 200
    out = m.apply([create(X, 0, text="[[Alpha]]", page="Beta"),
                   {"op": "update_text", "uid": A, "text": "#Alpha",
                    "base_text_hash": text_hash("gone")}], seen_seq=seq_of(0))
    assert m.blocks[X].text == "[[Delta]]" and "Alpha" not in m.pages
    assert out.kept_texts == ("#Delta",)


def test_an_edit_with_no_seen_seq_goes_by_the_blocks_steps_alone():
    text = "[[Alpha]]"
    m = model(blk(B, page="Beta", text=text))
    assert _rename(m, "Alpha", "Delta", 3) == 200
    m.apply([{"op": "update_text", "uid": B, "text": "typed over"}])
    assert _rename(m, "Delta", "Echo", 5) == 200
    m.apply([_edit(text + " x [[Gamma]]", text)])
    assert m.blocks[B].text == "[[Delta]] x [[Gamma]]"
    assert m.rewrites[B][0].after_seq == seq_of(3)


@pytest.mark.parametrize("added, typed, label", [
    ("[[Alpha]]", None, "text: a link added after a rename"),
    ("", "typed", "text: a rename after a user typed over the block")])
def test_outcome_names_a_rename_no_step_of_the_block_has(added, typed, label):
    text = "see" if added else "see [[Alpha]]"
    m = model(blk(B, page="Beta", text=text))
    if typed:
        m.apply([{"op": "update_text", "uid": B, "text": typed}])
    assert _rename(m, "Alpha", "Delta", 3) == 200
    out = m.apply([_edit(f"{text} {added}", text)], seen_seq=seq_of(0))
    assert "[[Delta]]" in m.blocks[B].text and label in out.paths


def test_a_merge_puts_the_pages_blocks_after_the_targets():
    m = model(blk(A, idx=3), blk(X, parent=A), blk(B, page="Beta", idx=5),
              blk(C, page="Beta", idx=7), blk(Y, page="Beta", parent=B, idx=4))
    assert m.rename_page(raw_title_of("Beta"), raw_title_of("Alpha"),
                         merge=True) == 200
    assert keys(m) == [(3, A), (4, B), (5, C)]
    assert keys(m, parent=B) == [(4, Y)] and "Beta" not in m.pages


def test_link_counts_counts_each_link_and_the_leading_attribute():
    assert link_counts("Alpha:: [[Alpha]] #Alpha [[Alpha]] #Beta Beta") == {
        "Alpha": 4, "Beta": 1}


NEW_COPY = {uid_of("copy_1"): "[[Alpha]]"}


@pytest.mark.parametrize("sent,was,now,misread,passes", [
    ("[[Alpha]]", "[[Beta]]", "Beta", [], False),
    ("[[Alpha]]", "[[Beta]]", "[[Gamma]]", [], False),
    # the sender's own link is at a page not meant: the page judge's to say
    ("[[Alpha]]", "[[Beta]]", "[[Gamma]]", ["Alpha"], True),
    ("[[Alpha]]", "[[Beta]]", "Beta", ["Alpha"], False),
    ("[[Alpha]]", "Beta", "[[Gamma]]", [], True),
    # a copy brought it
    (f"(({COPIED}))", "copied [[Beta]]", "copied Beta", [], False),
    (f"(({COPIED}))", "copied [[Beta]]", "copied [[Gamma]]", [], False),
])
def test_the_check_on_a_link_lost_unseen(sent, was, now, misread, passes):
    edit = Edit(sent, sent, None)
    no_link_lost_unseen(edit, was, now, [was])
    if passes:
        no_link_lost_unseen(edit, was, now, [], misread)
    else:
        with pytest.raises(AssertionError):
            no_link_lost_unseen(edit, was, now, [], misread)


@pytest.mark.parametrize("after,titles,dated,passes", [
    ({COPIED: "[[Beta]] k"}, ["Alpha"], False, True),
    ({}, ["Alpha"], False, False),                      # not kept
    ({COPIED: "[[Beta]] k"}, ["Beta"], False, False),   # another's title
    ({COPIED: "[[Beta]] k"}, ["Alpha"], True, False),
])
def test_an_own_link_goes_plain_only_where_its_title_is_read_two_ways(
        after, titles, dated, passes):
    edit, was = Edit("[[Alpha]] k", "[[Alpha]] k x", None), "[[Beta]] k"
    with nullcontext() if passes else pytest.raises(AssertionError):
        own_edits_never_conflict({}, after, edit, was, "Beta k x",
                                 read_two_ways=titles, dated=dated)


def test_a_needless_copy_is_let_pass_only_where_a_link_goes():
    edit, was = Edit("[[Alpha]] k", "[[Alpha]] k x", None), "[[Alpha]] k"
    for now, passes in (("[[Gamma]] k x", True), ("[[Alpha]] k x", False)):
        for since, two_ways in ((["Alpha"], []), ([], ["Alpha"])):
            with nullcontext() if passes else pytest.raises(AssertionError):
                own_edits_never_conflict(
                    {}, {COPIED: was}, edit, was, now, taken_since=since,
                    read_two_ways=two_ways)


@pytest.mark.parametrize("edit,was,now", [
    (Edit("[[Alpha]] k", "k", 0), "[[Alpha]] k", "k"),
    # its own link to the title stands in for the one that went
    (Edit("[[Alpha]]", "[[Alpha]] [[Beta]]", None), "[[Beta]]",
     "Alpha [[Beta]]"),
], ids=["taken out by its sender", "as many as before"])
def test_the_check_on_a_link_lost_unseen_lets_the_sender_take_it(
        edit, was, now):
    no_link_lost_unseen(edit, was, now, [])


@pytest.mark.parametrize("edit,now", [
    (Edit("[[Gamma]]", "[[Beta]]", 0), "Beta"),
    (Edit("[[Gamma]]", "[[Gamma]] [[Beta]]", None), "[[Beta]] Beta"),
], ids=["in place of the link", "beside it"])
def test_the_check_on_own_edits_allows_a_copy_of_a_block_merged_into_beta(
        edit, now):
    copy = {uid_of("copy_1"): "[[Beta]]"}
    own_edits_never_conflict({}, copy, edit, "[[Beta]]", now,
                             merged_into=["Beta"])
    # the page was not merged into, or the copy is of another text
    for after, merged in ((copy, ()), (NEW_COPY, ["Beta"])):
        with pytest.raises(AssertionError):
            own_edits_never_conflict({}, after, edit, "[[Beta]]", now,
                                     merged_into=merged)


@pytest.mark.parametrize("after", [{}, NEW_COPY])
@pytest.mark.parametrize("edit,was,now", [
    # though the sender took a link out too
    (Edit("[[Beta]] [[Delta]]", "[[Beta]]", 1), "[[Gamma]] Beta", "Beta"),
    # after a copied block, whose words shift what follows
    (Edit(f"(({COPIED})) [[Beta]]", f"(({COPIED})) [[Beta]] x", None),
     "copied words [[Gamma]]", "copied words Beta x"),
    # though the edit adds a link to the same page
    (Edit("[[Beta]]", "[[Beta]] [[Gamma]]", None), "[[Gamma]]",
     "Beta [[Gamma]]"),
])
def test_the_check_on_own_edits_refuses_a_kept_link_gone_plain(
        edit, was, now, after):
    with pytest.raises(AssertionError):
        own_edits_never_conflict({}, after, edit, was, now)


@pytest.mark.parametrize("edit,was,now", [
    # the sender took the link out
    (Edit("[[Beta]] [[Gamma]]", "[[Gamma]]", 0), "[[Beta]] Gamma", "Gamma"),
    (Edit("[[Beta]]", "[[Beta]] x", None), "[[Gamma]]", "[[Gamma]] x"),
])
def test_the_check_on_own_edits_refuses_any_other_copy(edit, was, now):
    own_edits_never_conflict({}, {}, edit, was, now)
    with pytest.raises(AssertionError):
        own_edits_never_conflict({}, {uid_of("copy_1"): was}, edit, was, now)


def test_stale_conflicting_edit_keeps_the_current_text():
    m = deleted(blk(B, page="Beta", text="current"))
    out = m.apply([{"op": "update_text", "uid": B, "text": "[[Alpha]] mine",
                    "base_text_hash": text_hash("other")}], seen_seq=seq_of(8))
    assert out.kept_texts == ("current",)
    assert m.blocks[B].text == "Alpha mine"
    assert len(m.rewrites[B]) == 1


H0, H1, H2 = (text_hash(h) for h in ("h0", "h1", "h2"))


def test_a_rewrite_between_the_same_texts_takes_the_older_ones_place():
    def step(base, after, at: int) -> Rewrite:
        return Rewrite(base, after, seq_of(at), seq_of(at + 1))
    m = model()
    for one in (step(H1, H2, 1), step(H0, H1, 3), step(H1, H2, 5)):
        m._record(A, one)
    assert m.rewrites[A] == [step(H1, H2, 5), step(H0, H1, 3)]


@settings(max_examples=50)
@given(st.data())
def test_text_model_matches_the_unlinker_on_generated_texts(data):
    """The model rewrites texts over the strategies' vocabulary only; on
    that vocabulary it must agree with `pkm.unlink`, so a state machine
    failure points at the ops path, not at the text model."""
    from pkm.refs import normalize_title
    from pkm.unlink import SourceBlock, plan_page_delete, unlink_stale_refs
    pool = uid_pool(6)
    title = data.draw(st.sampled_from(PAGES))
    text = data.draw(texts(pool, (title,)))
    assert plain_links(text, {title}) == unlink_stale_refs(
        text, lambda raw: normalize_title(raw) == title)
    page = {uid_of(u): t for u, t in zip(pool[:3], data.draw(st.lists(
        texts(pool), min_size=3, max_size=3)))}
    sources = dict(zip(pool[3:], data.draw(st.lists(
        texts(pool, (title,)), min_size=3, max_size=3))))
    plan = plan_page_delete(lambda raw: normalize_title(raw) == title, page,
                            [SourceBlock(uid_of(u), canonical_title_of("Other"),
                                        t)
                             for u, t in sources.items()])
    m = Model.from_rows(PAGES, [blk(u, page=title, text=t)
                                for u, t in page.items()])
    out = m.delete_page(raw_title_of(title), sources, seq_of(9))
    assert out.blockers == {b.uid: b.reason for b in plan.blockers}
    if out.status == 200:
        assert {u: out.rewrite(t)[0] for u, t in sources.items()
                if out.rewrite(t)[0] != t} == plan.rewrites


# --- contracts/cli-and-mcp.md § Pure planners: `index` is a position --------

def cr(index=None, parent=None, alias=None, command="create"):
    params = {"page": "Alpha", "text": "t", "parent": parent, "index": index}
    if alias is not None:
        params["as"] = alias
    return {"command": command, "params": params}


def mv(target: str, parent=None, index=None):
    """A move of `target`, a uid or a `{{alias}}` spec."""
    return {"command": "move",
            "params": {"uid": target, "page": "Alpha", "parent": parent,
                       "index": index}}


def dl(uid: BlockUid):
    return {"command": "delete", "params": {"uid": uid}}


def after(groups, commands, new=(X, Y)):
    return positions_after(groups, commands, iter(new))


def test_positions_index_is_a_position_not_a_key():
    # The seed's keys are A@0, B@5, C@6: a position knows nothing of them.
    assert after({None: [A, B, C]}, [cr(index=2)]) == {
        None: [A, B, X, C], X: []}


def test_positions_indexed_then_appended_create():
    assert after({None: [A, B]}, [cr(index=0), cr()])[None] == [X, A, B, Y]


def test_positions_index_zero_twice_composes():
    assert after({None: [A, B]}, [cr(index=0), cr(index=0)])[None] == [
        Y, X, A, B]


def test_positions_delete_then_indexed_create():
    out = after({None: [A, B, C], B: [P]}, [dl(B), cr(index=1)])
    assert out == {None: [A, X, C], X: []}


def test_positions_move_within_parent_forwards():
    assert after({None: [A, B, C]}, [mv(A, index=1)])[None] == [B, A, C]


def test_positions_move_within_parent_backwards():
    assert after({None: [A, B, C]}, [mv(C, index=0)])[None] == [C, A, B]


def test_positions_move_onto_own_slot():
    assert after({None: [A, B, C]}, [mv(B, index=1)])[None] == [A, B, C]


def test_positions_move_counts_destination_without_the_block():
    # Index 2 among [B, C] is the end, not "before C".
    assert after({None: [A, B, C]}, [mv(A, index=2)])[None] == [B, C, A]


def test_positions_index_past_the_end_appends():
    out = after({None: [A, B]}, [cr(index=9), mv(A, index=9)])
    assert out[None] == [B, X, A]


def test_positions_move_across_parents_carries_its_subtree():
    out = after({None: [A, B], A: [C], C: [P]},
                [mv(C, parent=f"(({B}))", index=0)])
    assert out == {None: [A, B], A: [], B: [C], C: [P]}


def test_positions_alias_names_an_earlier_create():
    out = after({None: [A]}, [cr(alias="n"), cr(parent="{{n}}"),
                              mv("{{n}}", index=0)])
    assert out == {None: [X, A], X: [Y], Y: []}


def test_positions_cycle_move_leaves_the_block_in_place():
    groups = {None: [A, B], A: [C]}
    assert after(groups, [mv(A, parent=f"(({C}))", index=0),
                          mv(A, parent=f"(({A}))")]) == groups


def test_positions_missing_targets_are_skipped():
    # The create under a gone parent still mints its uid: X is spent.
    out = after({None: [A]}, [cr(parent=f"(({B}))"), mv(B, index=0),
                              mv(A, parent=f"(({C}))"), dl(C), cr(index=0)])
    assert out == {None: [Y, A], Y: []}


def test_positions_todo_is_a_create_and_input_is_untouched():
    groups = {None: [A]}
    assert after(groups, [cr(index=0, command="todo")])[None] == [X, A]
    assert groups == {None: [A]}


# --- isolation from the code under test --------------------------------------

def test_model_imports_no_server_code():
    tree = ast.parse((Path(__file__).parent / "model.py").read_text())
    names = [a.name for n in ast.walk(tree) if isinstance(n, ast.Import)
             for a in n.names]
    names += [n.module or "" for n in ast.walk(tree)
              if isinstance(n, ast.ImportFrom)]
    assert names, "model.py should import something"
    for name in names:
        assert not name.startswith(
            ("pkm.server", "pkm.planning", "pkm.batch")), name


# --- strategies --------------------------------------------------------------

def test_strategies_never_target_daily_page():
    assert DAILY_TITLE not in PAGES


def test_uid_pool_is_valid_and_disjoint_from_seed():
    pool = uid_pool(40)
    assert len(set(pool)) == 40
    assert all(UID_RE.fullmatch(u) for u in pool)
    assert not any(u.startswith("uid_b") for u in pool)


@settings(max_examples=20)
@given(st.data())
def test_seed_tree_is_gapped_and_shallow(data):
    rows = data.draw(seed_tree(uid_pool(16)))
    assert len(rows) <= 12
    by_uid = {r.uid: r for r in rows}
    seen: set[str] = set()
    for r in rows:   # parents before children, on the parent's page
        assert r.page in PAGES
        if r.parent is not None:
            assert r.parent in seen and by_uid[r.parent].page == r.page
        seen.add(r.uid)
        depth, p = 0, r.parent
        while p is not None:
            depth, p = depth + 1, by_uid[p].parent
        assert depth < 3
    groups: dict = {}
    for r in rows:   # keys ascend in seed order, gaps 1-4
        groups.setdefault((r.page, r.parent), []).append(r.order_idx)
    for ks in groups.values():
        assert all(1 <= b - a <= 4 for a, b in zip(ks, ks[1:]))


def _wire_batch(ops) -> OpBatch:
    """The drawn ops are wire input: each is validated as one, then the
    batch is built from the checked ops."""
    return OpBatch(client_id=client_id_of("c"), batch_id=batch_id_of("b" * 8),
                   ops=[_BLOCK_OP.validate_python(op) for op in ops])


@settings(max_examples=20)
@given(st.data())
def test_batches_are_wire_valid_and_model_applies(data):
    pool = uid_pool(12)
    m = Model.from_rows(PAGES, data.draw(seed_tree(pool)))
    ops = data.draw(batch_for(m, pool))
    assert 1 <= len(ops) <= 20
    _wire_batch(ops)
    before = m.snapshot()
    out = m.apply(ops)
    assert out.status in (200, 400)
    if out.status == 400:
        assert m.snapshot() == before


@settings(max_examples=20)
@given(st.data())
def test_op_for_draws_wire_valid_ops(data):
    pool = uid_pool(8)
    m = Model.from_rows(PAGES, data.draw(seed_tree(pool)))
    op = data.draw(op_for(m, pool))
    _wire_batch([op])
    assert isinstance(data.draw(texts()), str)


@settings(max_examples=10)
@given(st.data())
def test_batch_for_does_not_mutate_the_model(data):
    pool = uid_pool(6)
    m = model(blk(uid_of(pool[0])), blk(uid_of(pool[1]), parent=pool[0]))
    before = copy.deepcopy((m.snapshot(), m.pages, m.deleted))
    data.draw(batch_for(m, pool))
    assert (m.snapshot(), m.pages, m.deleted) == before


@settings(max_examples=20)
@given(st.data())
def test_cli_batches_pass_the_command_schema(data):
    rows = [r for r in data.draw(seed_tree(uid_pool(12)))
            if r.page == PAGES[0]]
    commands = data.draw(cli_batch(rows, PAGES[0]))
    assert commands
    validate_batch(commands, date(2026, 12, 23))
    # Every block a command names is a seeded uid or an alias: never the
    # internal key of an unaliased create.
    seeded = {r.uid for r in rows}
    for c in commands:
        for value in (c["params"].get("uid"), c["params"].get("parent")):
            if value is not None and not value.startswith("{{"):
                assert value.strip("()") in seeded, c
