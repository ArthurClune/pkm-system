import json
import tracemalloc
from collections.abc import Callable
from collections.abc import Set as AbstractSet
from pathlib import Path

import pytest
from pydantic import TypeAdapter, ValidationError
from scaling import loop_steps

from rawread import read
from replay_cases import classify, replay_rows
from pkm import refs, spans, unlink
from pkm.server import ops_core, replay_core
from pkm.contracts.ops import (MAX_BLOCK_TEXT_CHARS, MAX_LINK_NESTING,
                               MAX_OUTLINE_DEPTH, BlockOp, BlockUid, CreateOp, CreatePageOp,
                               DeleteOp, MoveOp, OpBatch, PageId, SetCollapsedOp,
                               SetHeadingOp,
                               SetViewTypeOp, Sha256Hex, UpdateTextOp,
                               subtree_hash, text_hash)
from pkm.contracts.titles import CanonicalTitle, RawTitle
from pkm.refs import normalize_title
from pkm.server.block_authors import NOBODY, Held
from pkm.server.conflict_notes import (deleted_header_text,
                                       live_block_header_text,
                                       orphan_header_text,
                                       stale_page_move_note)
from pkm.server.db import init_db, open_db
from pkm.server.ops_apply import apply_batch
from pkm.server.ops_core import judge_batch
from pkm.server.replay_core import (BlockRewrite, MAX_REPLAYED_REWRITES,
                                    Ownership, RewriteHistory, SentText,
                                    TextEditKind, TextEditOutcome,
                                    classify_text_edit, sent_text,
                                    unlink_stale_text)
from pkm.server.ops_core import (BlockContext, BlockInfo, ConflictLanding,
                                 CreateContext, DeleteBlocks,
                                 DeleteConflictContext, DeleteContext,
                                 ExistingHeader, FreshHeader, InsertBlock,
                                 JournalBlock, LandedSkipContext, MoveContext,
                                 OpError, PageContext, PlainEditContext,
                                 RecordConflictHeader,
                                 RecordRewrite, ReindexRefs, SetCollapsed,
                                 SetHeading, SetPageId, SetParent, SetViewType,
                                 ShiftSiblings, Skip, SkipContext,
                                 ReplayOverLimitContext, SkippedContext,
                                 StuckMoveContext, SubtreeRow,
                                 TextConflictContext, TextEditContext,
                                 TouchPage, UpdateText, classify_skip,
                                 conflict_entry_effects,
                                 descendant_copy_effects, delete_diverged,
                                 plan_op, skip_report, rewrite_effects)
from pkm.text_limits import text_limit_violation
from pkm.unlink import names_one_of
from pkm.test_data.ids import (
    batch_id_of, canonical_title_of, client_id_of, malformed_uid, order_idx_of, page_id_of,
    raw_title_of, sha_of, uid_of)

B = BlockInfo(uid=uid_of("uid_b3"), page_id=page_id_of(1),
             parent_uid=uid_of("uid_b2"))
_DAY = canonical_title_of("September 28th, 2026")
# today's header for the target already exists: entries append under it
_EXISTING = ExistingHeader(uid_of("uid_old"), order_idx_of(3), 1)


def _landing(header: ExistingHeader | FreshHeader | None = None
             ) -> ConflictLanding:
    """Today's daily page 9; a fresh header uid_hd1 at slot 4 unless one
    exists already; the entry is uid_ch1."""
    return ConflictLanding(page_id_of(9), _DAY, uid_of("uid_ch1"),
                           header if header is not None
                           else FreshHeader(uid_of("uid_hd1"), order_idx_of(4)))


def _skip_ctx(op: BlockOp, *, block_exists: bool = False,
              parent_exists: bool = False, chain: tuple[str, ...] = (),
              header: ExistingHeader | None = None,
              hint_page: str | None = None,
              page_title: CanonicalTitle = canonical_title_of(
                  "Machine Learning"),
              subtree: tuple[BlockUid, ...] = (uid_of("uid_b3"),),
              page_stale: bool = False
              ) -> SkippedContext:
    """The context ops_apply._context_for builds for an op classify_skip
    flags, with the given reads."""
    skip = classify_skip(op, block_exists, parent_exists, chain,
                         page_stale=page_stale)
    assert skip is not None
    if skip.landing_uid is None:
        return SkipContext(skip, None)
    if skip.kind in ("move_parent_missing", "move_cycle", "stale_move"):
        return StuckMoveContext(skip, _landing(header), page_title, subtree)
    return LandedSkipContext(
        skip, _landing(header),
        None if hint_page is None else canonical_title_of(hint_page), (),
        None)


def _held(text: str) -> Held:
    return Held(text, NOBODY)


def _outcome(kind: TextEditKind, text: str) -> TextEditOutcome:
    """An outcome of `kind` landing `text`, after no replay."""
    return TextEditOutcome(kind, text, (), {}, 0, frozenset())


def test_batch_parses_discriminated_ops():
    batch = OpBatch.model_validate_json(
        '{"client_id": "c1", "batch_id": "test_batch1", "ops": ['
        '{"op": "create", "uid": "newuid1", "page_title": "P",'
        ' "order_idx": 0, "text": "hi"},'
        '{"op": "delete", "uid": "uid_b3"}]}')
    assert isinstance(batch.ops[0], CreateOp)
    assert isinstance(batch.ops[1], DeleteOp)


def test_batch_rejects_unknown_op_and_empty():
    with pytest.raises(ValidationError):
        OpBatch.model_validate_json(
            '{"client_id": "c1", "batch_id": "test_batch2",'
            ' "ops": [{"op": "explode", "uid": "uid_b3"}]}')
    with pytest.raises(ValidationError):
        OpBatch(client_id=client_id_of("c1"), batch_id=batch_id_of("test_batch3"), ops=[])


def test_plan_create():
    op = CreateOp(op="create", uid=uid_of("newuid1"), page_title=raw_title_of("P"),
                  parent_uid=uid_of("uid_b2"), order_idx=order_idx_of(1), text="t [[X]]",
                  view_type="numbered")
    effects = plan_op(0, op, CreateContext(uid_taken=False,
                                           page_id=page_id_of(1),
                                           depth=2, authors=None))
    assert effects == (
        ShiftSiblings(page_id_of(1), uid_of("uid_b2"), order_idx_of(1)),
        InsertBlock(uid=uid_of("newuid1"), page_id=page_id_of(1),
                   parent_uid=uid_of("uid_b2"), order_idx=order_idx_of(1),
                   text="t [[X]]", heading=None, view_type="numbered"),
        ReindexRefs(uid_of("newuid1"), "t [[X]]"),
        TouchPage(page_id_of(1)),
    )


def test_plan_create_rejects_bad_uid_and_dup():
    with pytest.raises(OpError, match="invalid uid"):
        plan_op(0, CreateOp(op="create", uid=malformed_uid("a!"), page_title=raw_title_of("P"),
                            order_idx=order_idx_of(0), text=""),
                CreateContext(uid_taken=False, page_id=page_id_of(1), depth=1, authors=None))
    with pytest.raises(OpError, match="already exists"):
        plan_op(0, CreateOp(op="create", uid=uid_of("uid_b3"), page_title=raw_title_of("P"),
                            order_idx=order_idx_of(0), text=""),
                CreateContext(uid_taken=True, page_id=page_id_of(1), depth=1, authors=None))


def test_plan_create_refuses_a_level_past_the_depth_cap():
    op = CreateOp(op="create", uid=uid_of("deep01"), page_title=raw_title_of("P"),
                  order_idx=order_idx_of(0), text="")
    assert plan_op(0, op, CreateContext(uid_taken=False, page_id=page_id_of(1),
                                        depth=MAX_OUTLINE_DEPTH, authors=None))
    with pytest.raises(OpError) as e:
        plan_op(3, op, CreateContext(uid_taken=False, page_id=page_id_of(1),
                                     depth=MAX_OUTLINE_DEPTH + 1, authors=None))
    assert (e.value.index, e.value.reason) == (
        3, "block deep01 would sit 101 levels deep; the limit is 100")
    # a taken uid outranks depth
    with pytest.raises(OpError, match="already exists"):
        plan_op(0, op, CreateContext(uid_taken=True, page_id=page_id_of(1),
                                     depth=MAX_OUTLINE_DEPTH + 1, authors=None))


def test_plan_move_refuses_a_subtree_landing_past_the_depth_cap():
    op = MoveOp(op="move", uid=uid_of("uid_b3"), parent_uid=uid_of("uid_b1"),
                order_idx=order_idx_of(0))
    parent = BlockInfo(uid_of("uid_b1"), page_id_of(1), None)
    subtree = (uid_of("uid_b3"),)
    assert plan_op(0, op, MoveContext(B, parent, None, subtree,
                                      deepest=MAX_OUTLINE_DEPTH))
    with pytest.raises(OpError) as e:
        plan_op(0, op, MoveContext(B, parent, None, subtree,
                                   deepest=MAX_OUTLINE_DEPTH + 1))
    assert e.value.reason == (
        "block uid_b3 would sit 101 levels deep; the limit is 100")


def test_plan_create_rejects_a_uid_with_a_trailing_newline():
    # UID_RE's $ matches just before a trailing "\n" under re.match, so
    # "abcdef\n" used to pass here -- a block no ((ref)) can ever name and
    # every uid-addressed route 422s.
    with pytest.raises(OpError, match="invalid uid"):
        plan_op(0, CreateOp(op="create", uid=malformed_uid("abcdef\n"), page_title=raw_title_of("P"),
                            order_idx=order_idx_of(0), text=""),
                CreateContext(uid_taken=False, page_id=page_id_of(1), depth=1, authors=None))


def test_plan_create_page_executes_nothing():
    # context assembly already resolved (and created) the page
    assert plan_op(0, CreatePageOp(op="create_page", page_title=raw_title_of("AI")),
                   PageContext(page_id_of(2))) == ()


def test_plan_update_text():
    effects = plan_op(0, UpdateTextOp(op="update_text", uid=uid_of("uid_b3"),
                                      text="new"), PlainEditContext(B, _held("old")))
    assert effects == (UpdateText(uid_of("uid_b3"), "new"),
                       ReindexRefs(uid_of("uid_b3"), "new"),
                       TouchPage(page_id_of(1)))


def test_plan_move():
    ctx = MoveContext(B, BlockInfo(uid_of("uid_b1"), page_id_of(1), None),
                      None, (uid_of("uid_b3"),), deepest=2)
    assert plan_op(0, MoveOp(op="move", uid=uid_of("uid_b3"), parent_uid=uid_of("uid_b1"),
                             order_idx=order_idx_of(0)), ctx) == (
        ShiftSiblings(page_id_of(1), uid_of("uid_b1"), order_idx_of(0)),
        SetParent(uid_of("uid_b3"), uid_of("uid_b1"), order_idx_of(0)),
        TouchPage(page_id_of(1)))
    # to top level
    assert plan_op(0, MoveOp(op="move", uid=uid_of("uid_b3"), parent_uid=None,
                             order_idx=order_idx_of(2)),
                   MoveContext(B, None, None, (uid_of("uid_b3"),),
                               deepest=1)) == (
        ShiftSiblings(page_id_of(1), None, order_idx_of(2)),
        SetParent(uid_of("uid_b3"), None, order_idx_of(2)), TouchPage(page_id_of(1)))


def test_plan_delete_and_collapse():
    assert plan_op(0, DeleteOp(op="delete", uid=uid_of("uid_b2")),
                   DeleteContext(
                       BlockInfo(uid_of("uid_b2"), page_id_of(1), None),
                       (uid_of("uid_b3"), uid_of("uid_b2")))) == (
        DeleteBlocks((uid_of("uid_b3"), uid_of("uid_b2"))),
        TouchPage(page_id_of(1)))
    # collapse/expand is not a real change -- no TouchPage, unlike every
    # other op planned here.
    assert plan_op(0, SetCollapsedOp(op="set_collapsed", uid=uid_of("uid_b2"),
                                     collapsed=True),
                   BlockContext(
                       BlockInfo(uid_of("uid_b2"), page_id_of(1), None))
                   ) == (SetCollapsed(uid_of("uid_b2"), True),)


# --- diverged delete: the subtree changed since the deleting device last
# saw it, so the delete still wins but the server's texts land first -------

# root tuid-r has children tuid-c2 (order_idx 5) and tuid-c1 (order_idx 2);
# tuid-c1 has child tuid-g
# (order_idx 0). Deepest first: g, then c1/c2, then r.
_ROOT = SubtreeRow(uid_of("tuid-r"), None, order_idx_of(0), "root text")
_C1 = SubtreeRow(uid_of("tuid-c1"), uid_of("tuid-r"), order_idx_of(2), "c1 text")
_C2 = SubtreeRow(uid_of("tuid-c2"), uid_of("tuid-r"), order_idx_of(5), "c2 text")
_G = SubtreeRow(uid_of("tuid-g"), uid_of("tuid-c1"), order_idx_of(0), "g text")
_SUBTREE_ROWS = (_G, _C1, _C2, _ROOT)


def test_delete_diverged_compares_the_subtree_hash():
    base = subtree_hash((row.uid, row.text) for row in _SUBTREE_ROWS)
    assert delete_diverged(base, _SUBTREE_ROWS) is False
    changed = (_G, _C1, _C2,
              SubtreeRow(uid_of("tuid-r"), None, order_idx_of(0), "edited elsewhere"))
    assert delete_diverged(base, changed) is True


def _copy_landing(header: ExistingHeader | FreshHeader | None = None
                  ) -> ConflictLanding:
    """Daily page 9; the root's copy is copy_r, under a fresh header unless
    one is given."""
    return ConflictLanding(page_id_of(9), _DAY, uid_of("copy_r"),
                           header if header is not None
                           else FreshHeader(uid_of("uid_hd1"), order_idx_of(4)))


def test_descendant_copies_nest_and_renumber():
    copy_uids = {uid_of("tuid-c1"): uid_of("copy_c1"),
                uid_of("tuid-c2"): uid_of("copy_c2"),
                uid_of("tuid-g"): uid_of("copy_g")}
    effects = descendant_copy_effects(_SUBTREE_ROWS, uid_of("tuid-r"),
                                      copy_uids, _copy_landing())
    assert effects == (
        InsertBlock(uid=uid_of("copy_c1"), page_id=page_id_of(9),
                   parent_uid=uid_of("copy_r"), order_idx=order_idx_of(0),
                   text="c1 text", heading=None),
        ReindexRefs(uid_of("copy_c1"), "c1 text"),
        InsertBlock(uid=uid_of("copy_g"), page_id=page_id_of(9),
                   parent_uid=uid_of("copy_c1"), order_idx=order_idx_of(0),
                   text="g text", heading=None),
        ReindexRefs(uid_of("copy_g"), "g text"),
        InsertBlock(uid=uid_of("copy_c2"), page_id=page_id_of(9),
                   parent_uid=uid_of("copy_r"), order_idx=order_idx_of(1),
                   text="c2 text", heading=None),
        ReindexRefs(uid_of("copy_c2"), "c2 text"),
    )


def _copy(copy: str, parent: str, idx: int, text: str) -> tuple:
    return (InsertBlock(uid=uid_of(copy), page_id=page_id_of(9),
                        parent_uid=uid_of(parent), order_idx=order_idx_of(idx),
                        text=text, heading=None),
            ReindexRefs(uid_of(copy), text))


_COPY_UIDS = {uid_of("tuid-c1"): uid_of("copy_c1"),
              uid_of("tuid-c2"): uid_of("copy_c2"),
              uid_of("tuid-g"): uid_of("copy_g")}


def test_descendant_copies_below_the_cap_land_flat_at_it():
    # the entry sits at 99, so its children land at the cap and the
    # grandchild, which would sit at 101, follows its parent there
    header = ExistingHeader(uid_of("uid_old"), order_idx_of(3),
                            MAX_OUTLINE_DEPTH - 2)
    effects = descendant_copy_effects(_SUBTREE_ROWS, uid_of("tuid-r"),
                                      _COPY_UIDS, _copy_landing(header))
    assert effects == (*_copy("copy_c1", "copy_r", 0, "c1 text"),
                       *_copy("copy_g", "copy_r", 1, "g text"),
                       *_copy("copy_c2", "copy_r", 2, "c2 text"))


def test_descendant_copies_of_an_entry_at_the_cap_follow_it_under_the_header():
    # a header reused at 99 puts the entry at the cap (order_idx 3); the
    # rest of the subtree follows it under the header, in document order
    header = ExistingHeader(uid_of("uid_old"), order_idx_of(3),
                            MAX_OUTLINE_DEPTH - 1)
    effects = descendant_copy_effects(_SUBTREE_ROWS, uid_of("tuid-r"),
                                      _COPY_UIDS, _copy_landing(header))
    assert effects == (*_copy("copy_c1", "uid_old", 4, "c1 text"),
                       *_copy("copy_g", "uid_old", 5, "g text"),
                       *_copy("copy_c2", "uid_old", 6, "c2 text"))


def test_the_entry_level_follows_the_header():
    assert _copy_landing().entry_level == 2
    assert _copy_landing(ExistingHeader(uid_of("uid_old"), order_idx_of(0),
                                        7)).entry_level == 8


def test_descendant_copies_keep_blank_texts():
    rows = (SubtreeRow(uid_of("tuid-c1"), uid_of("tuid-r"), order_idx_of(0), ""),
            SubtreeRow(uid_of("tuid-r"), None, order_idx_of(0), "root"))
    effects = descendant_copy_effects(
        rows, uid_of("tuid-r"),
        {uid_of("tuid-c1"): uid_of("copy_c1")}, _copy_landing())
    assert effects == (
        InsertBlock(uid=uid_of("copy_c1"), page_id=page_id_of(9),
                   parent_uid=uid_of("copy_r"), order_idx=order_idx_of(0),
                   text="", heading=None),
        ReindexRefs(uid_of("copy_c1"), ""),
    )


def test_descendant_copies_never_walk_back_into_the_root():
    # a corrupted tree can give the root a parent inside its own subtree;
    # the root is where the walk starts, never one of its descendants
    rows = (SubtreeRow(uid_of("tuid-c1"), uid_of("tuid-r"), order_idx_of(0), "c1 text"),
            SubtreeRow(uid_of("tuid-r"), uid_of("tuid-c1"), order_idx_of(0), "root"))
    effects = descendant_copy_effects(
        rows, uid_of("tuid-r"),
        {uid_of("tuid-c1"): uid_of("copy_c1")}, _copy_landing())
    assert effects == (
        InsertBlock(uid=uid_of("copy_c1"), page_id=page_id_of(9),
                   parent_uid=uid_of("copy_r"), order_idx=order_idx_of(0),
                   text="c1 text", heading=None),
        ReindexRefs(uid_of("copy_c1"), "c1 text"),
    )


def test_plan_diverged_delete_lands_copies_then_deletes():
    copy_uids = {uid_of("tuid-c1"): uid_of("copy_c1"),
                uid_of("tuid-c2"): uid_of("copy_c2"),
                uid_of("tuid-g"): uid_of("copy_g")}
    landing = _landing()  # FreshHeader, entry_uid "uid_ch1"
    ctx = DeleteConflictContext(
        BlockInfo(uid_of("tuid-r"), page_id_of(1), None), _SUBTREE_ROWS,
        canonical_title_of("Project X"), landing, copy_uids)
    op = DeleteOp(op="delete", uid=uid_of("tuid-r"),
                 base_subtree_hash=sha_of("a" * 64))
    assert plan_op(0, op, ctx) == (
        *conflict_entry_effects(uid_of("tuid-r"), _ROOT.text,
                                deleted_header_text(canonical_title_of("Project X")), landing),
        *descendant_copy_effects(_SUBTREE_ROWS, uid_of("tuid-r"),
                                 copy_uids, landing),
        DeleteBlocks(tuple(row.uid for row in _SUBTREE_ROWS)),
        TouchPage(page_id_of(1)),
    )


def test_plan_set_heading():
    assert plan_op(0, SetHeadingOp(op="set_heading", uid=uid_of("uid_b2"), heading=2),
                   BlockContext(
                       BlockInfo(uid_of("uid_b2"), page_id_of(1), None))
                   ) == (SetHeading(uid_of("uid_b2"), 2),
                         TouchPage(page_id_of(1)))
    # clearing back to plain text
    assert plan_op(0, SetHeadingOp(op="set_heading", uid=uid_of("uid_b2"), heading=None),
                   BlockContext(
                       BlockInfo(uid_of("uid_b2"), page_id_of(1), None))
                   ) == (SetHeading(uid_of("uid_b2"), None),
                         TouchPage(page_id_of(1)))


def test_set_heading_op_rejects_out_of_range():
    # out of range on purpose: asserting ValidationError
    with pytest.raises(ValidationError):
        SetHeadingOp(op="set_heading", uid=uid_of("uid_b2"), heading=5)  # pyrefly: ignore[bad-argument-type]
    with pytest.raises(ValidationError):
        SetHeadingOp(op="set_heading", uid=uid_of("uid_b2"), heading=0)  # pyrefly: ignore[bad-argument-type]


def test_plan_set_view_type_and_reject_unknown_value():
    assert plan_op(
        0, SetViewTypeOp(op="set_view_type", uid=uid_of("uid_b2"),
                         view_type="numbered"),
        BlockContext(BlockInfo(uid_of("uid_b2"), page_id_of(1), None)),
    ) == (SetViewType(uid_of("uid_b2"), "numbered"), TouchPage(page_id_of(1)))
    assert plan_op(
        0, SetViewTypeOp(op="set_view_type", uid=uid_of("uid_b2"),
                         view_type="document"),
        BlockContext(BlockInfo(uid_of("uid_b2"), page_id_of(1), None)),
    ) == (SetViewType(uid_of("uid_b2"), "document"), TouchPage(page_id_of(1)))
    # invalid on purpose: asserting ValidationError
    with pytest.raises(ValidationError):
        SetViewTypeOp(op="set_view_type", uid=uid_of("uid_b2"), view_type="table")  # pyrefly: ignore[bad-argument-type]


def test_op_error_carries_index():
    with pytest.raises(OpError) as e:
        plan_op(7, CreateOp(op="create", uid=malformed_uid("a!"), page_title=raw_title_of("P"),
                            order_idx=order_idx_of(0), text=""),
                CreateContext(uid_taken=False, page_id=page_id_of(1), depth=1, authors=None))
    assert e.value.index == 7 and "invalid uid" in e.value.reason


def test_a_context_that_does_not_fit_the_op_is_a_programmer_error_not_a_400():
    # A 400 would poison the client's queue over a shell bug the client did
    # not cause; an AssertionError is a 500, which clients retry.
    move = MoveOp(op="move", uid=uid_of("uid_b3"), parent_uid=None, order_idx=order_idx_of(0))
    with pytest.raises(AssertionError):
        plan_op(0, move, DeleteContext(B, (uid_of("uid_b3"),)))
    edit = UpdateTextOp(op="update_text", uid=uid_of("uid_b3"), text="x",
                        base_text_hash=text_hash("y"))
    with pytest.raises(AssertionError):
        plan_op(0, edit, TextEditContext(B, _held("y"),
                                         _outcome("conflict", "x")))
    # each hashed-edit context holds only the outcome kinds it plans
    with pytest.raises(AssertionError):
        plan_op(0, edit, TextConflictContext(
            B, _held("y"), canonical_title_of("Machine Learning"), _landing(),
            _outcome("clean", "x")))
    with pytest.raises(AssertionError):
        plan_op(0, edit, ReplayOverLimitContext(
            B, canonical_title_of("Machine Learning"), _landing(),
            _outcome("conflict", "x")))


def test_a_skip_context_that_does_not_fit_its_skip_kind_is_a_programmer_error():
    # Planned silently, these would drop a skip's note, or tombstone a live
    # block and cascade its subtree away on a replica.
    heading = SetHeadingOp(op="set_heading", uid=uid_of("ghost1"), heading=1)
    with pytest.raises(AssertionError):
        plan_op(0, heading, SkipContext(
            Skip("orphan_structural", uid_of("ghost1")), None))
    move = MoveOp(op="move", uid=uid_of("uid_b3"), parent_uid=uid_of("ghost_p1"), order_idx=order_idx_of(0))
    with pytest.raises(AssertionError):
        plan_op(0, move, LandedSkipContext(
            Skip("move_parent_missing", uid_of("uid_b3")), _landing(),
            None, (), None))
    with pytest.raises(AssertionError):
        plan_op(0, heading, StuckMoveContext(
            Skip("orphan_structural", uid_of("ghost1")), _landing(),
            canonical_title_of("Machine Learning"), (uid_of("ghost1"),)))


def _move_ctx(block_page: int = 1, parent_page: int = 1,
             page_id: PageId | None = None):
    return MoveContext(
        BlockInfo(uid_of("u_child"), page_id_of(block_page), None),
        BlockInfo(uid_of("u_parent"), page_id_of(parent_page), None),
        page_id,
        (uid_of("tuid-u_gc"), uid_of("u_child")), deepest=3)


def test_move_cross_page_under_parent_reassigns_subtree():
    op = MoveOp(op="move", uid=uid_of("u_child"), parent_uid=uid_of("u_parent"), order_idx=order_idx_of(0))
    effects = plan_op(0, op, _move_ctx(block_page=1, parent_page=2))
    assert effects == (
        ShiftSiblings(page_id_of(2), uid_of("u_parent"), order_idx_of(0)),
        SetParent(uid_of("u_child"), uid_of("u_parent"), order_idx_of(0)),
        SetPageId((uid_of("tuid-u_gc"), uid_of("u_child")), page_id_of(2)),
        TouchPage(page_id_of(1)),
        TouchPage(page_id_of(2)))


def test_move_top_level_to_named_page():
    op = MoveOp(op="move", uid=uid_of("u_child"), parent_uid=None, order_idx=order_idx_of(0),
                page_title=raw_title_of("July 1st, 2026"))
    ctx = MoveContext(
        BlockInfo(uid_of("u_child"), page_id_of(1), uid_of("tuid-u_old")),
        None, page_id_of(7), (uid_of("u_child"),), deepest=1)
    effects = plan_op(0, op, ctx)
    assert effects == (
        ShiftSiblings(page_id_of(7), None, order_idx_of(0)),
        SetParent(uid_of("u_child"), None, order_idx_of(0)),
        SetPageId((uid_of("u_child"),), page_id_of(7)),
        TouchPage(page_id_of(1)),
        TouchPage(page_id_of(7)))


def test_move_same_page_unchanged_shape():
    # no page_title, same page: exactly the pre-existing three effects
    op = MoveOp(op="move", uid=uid_of("u_child"), parent_uid=uid_of("u_parent"), order_idx=order_idx_of(3))
    effects = plan_op(0, op, _move_ctx(block_page=1, parent_page=1))
    assert effects == (
        ShiftSiblings(page_id_of(1), uid_of("u_parent"), order_idx_of(3)),
        SetParent(uid_of("u_child"), uid_of("u_parent"), order_idx_of(3)),
        TouchPage(page_id_of(1)))


@pytest.mark.parametrize("page_id", [page_id_of(3), None])
def test_move_follows_its_parent_whatever_page_title_says(
        page_id: PageId | None):
    # page_title named the parent's page when the move was queued; another
    # device has since moved the parent to page 2. The block follows the
    # parent, and the shell no longer resolves the stale title.
    op = MoveOp(op="move", uid=uid_of("u_child"), parent_uid=uid_of("u_parent"), order_idx=order_idx_of(0),
                page_title=raw_title_of("Somewhere Else"))
    assert plan_op(0, op, _move_ctx(parent_page=2, page_id=page_id)) == (
        ShiftSiblings(page_id_of(2), uid_of("u_parent"), order_idx_of(0)),
        SetParent(uid_of("u_child"), uid_of("u_parent"), order_idx_of(0)),
        SetPageId((uid_of("tuid-u_gc"), uid_of("u_child")), page_id_of(2)),
        TouchPage(page_id_of(1)),
        TouchPage(page_id_of(2)))


_BLK = BlockInfo(uid_of("uid_t1"), page_id=page_id_of(1), parent_uid=None)


def _op(text="new text", base="old text", hint: str | None = None):
    return UpdateTextOp(op="update_text", uid=uid_of("uid_t1"), text=text,
                        base_text_hash=text_hash(base),
                        page_title=None if hint is None else raw_title_of(hint))


def _text_ctx(op: UpdateTextOp, current: str,
              header: ExistingHeader | None = None,
              page_title: CanonicalTitle = canonical_title_of(
                  "Machine Learning"),
              ) -> TextEditContext | TextConflictContext:
    """The context ops_apply._context_for builds for a hashed edit of _BLK
    whose live text is `current`."""
    assert op.base_text_hash is not None
    outcome = classify(op.text, op.base_text_hash, current, (),
                       normalize_title)
    if outcome.kind != "conflict":
        return TextEditContext(_BLK, _held(current), outcome)
    return TextConflictContext(_BLK, _held(current), page_title,
                               _landing(header), outcome)


def test_missing_block_creates_daily_header_naming_the_hint():
    op = _op(hint="AI Agent Security")
    effs = plan_op(0, op, _skip_ctx(op, hint_page="AI Agent Security"))
    header = next(e for e in effs if isinstance(e, InsertBlock)
                  and e.uid == "uid_hd1")
    assert (header.page_id, header.parent_uid, header.order_idx) == (9, None, 4)
    assert header.text == ("[[conflict]] [[AI Agent Security]] — edit to a "
                           "block the server no longer has")
    child = next(e for e in effs if isinstance(e, InsertBlock)
                and e.uid == "uid_ch1")
    assert (child.page_id, child.parent_uid, child.order_idx) == (9, "uid_hd1", 0)
    assert child.text == "new text"
    record = next(e for e in effs if isinstance(e, RecordConflictHeader))
    assert record == RecordConflictHeader(uid_of("uid_t1"), _DAY,
                                          uid_of("uid_hd1"))


def test_missing_block_header_links_the_stored_title_not_the_hints_spelling():
    # Any spelling of the hint that names the page writes the same header.
    op = _op(hint="AI Agent\nSecurity ")
    effs = plan_op(0, op, _skip_ctx(op, hint_page="AI Agent Security"))
    header = next(e for e in effs if isinstance(e, InsertBlock)
                  and e.uid == "uid_hd1")
    assert header.text == ("[[conflict]] [[AI Agent Security]] — edit to a "
                           "block the server no longer has")


@pytest.mark.parametrize("hint", [None, "  ", "a[[b"])
def test_missing_block_without_usable_hint_says_page_unknown(hint):
    # the page it names is irrelevant here -- an unusable hint always falls
    # back to the generic label regardless.
    op = _op(hint=hint)
    effs = plan_op(0, op, _skip_ctx(op, hint_page="Some Page"))
    header = next(e for e in effs if isinstance(e, InsertBlock)
                  and e.uid == "uid_hd1")
    assert header.text == ("[[conflict]] (page unknown) — edit to a block "
                           "the server no longer has")


def test_missing_block_hint_names_a_renamed_away_page_says_not_found():
    # usable hint, but it names no page: the page it names is gone
    # -- renamed or deleted since the client last saw it -- so the header
    # must not link it (that would recreate the page).
    op = _op(hint="Old Title")
    effs = plan_op(0, op, _skip_ctx(op))
    header = next(e for e in effs if isinstance(e, InsertBlock)
                  and e.uid == "uid_hd1")
    assert header.text == ("[[conflict]] `Old Title` (page not found) — "
                           "edit to a block the server no longer has")


def test_missing_block_hint_with_backtick_and_no_page_says_page_unknown():
    # usable hint, no such page, but the title itself holds a backtick: an
    # inline-code span can't safely wrap it, so this also falls back to the
    # generic label rather than emitting a broken/misleading code span.
    op = _op(hint="a`b")
    effs = plan_op(0, op, _skip_ctx(op))
    header = next(e for e in effs if isinstance(e, InsertBlock)
                  and e.uid == "uid_hd1")
    assert header.text == ("[[conflict]] (page unknown) — edit to a block "
                           "the server no longer has")


def test_missing_block_appends_under_todays_header():
    op = _op(hint="AI Agent Security")
    effs = plan_op(0, op, _skip_ctx(op, header=_EXISTING))
    inserts = [e for e in effs if isinstance(e, InsertBlock)]
    assert inserts == [InsertBlock(
        uid=uid_of("uid_ch1"), page_id=page_id_of(9),
        parent_uid=uid_of("uid_old"), order_idx=order_idx_of(3), text="new text",
        heading=None)]
    assert not any(isinstance(e, RecordConflictHeader) for e in effs)


def test_identical_text_is_noop_even_with_stale_hash():
    # device 2 pushes the same text device 1 already synced: base hash is stale
    # but the content matches -- never a conflict (docs/architecture/
    # contracts/write-path.md § Conflicts)
    op = _op(text="same", base="anything else")
    assert plan_op(0, op, _text_ctx(op, "same")) == ()


def test_hashless_edit_applies_as_sent():
    op = UpdateTextOp(op="update_text", uid=uid_of("uid_t1"), text="new")
    effs = plan_op(0, op, PlainEditContext(_BLK, _held("old")))
    assert any(isinstance(e, UpdateText) for e in effs)
    assert not any(isinstance(e, InsertBlock) for e in effs)


def test_clean_edit_applies_without_conflict():
    op = _op()
    assert plan_op(0, op, _text_ctx(op, "old text")) == (
        UpdateText(uid_of("uid_t1"), "new text"),
        ReindexRefs(uid_of("uid_t1"), "new text"), TouchPage(page_id_of(1)))


def test_conflict_incoming_wins_and_loser_goes_to_daily_header():
    op = _op(base="what I saw before going offline")
    effs = plan_op(0, op, _text_ctx(op, "server text meanwhile"))
    upd = next(e for e in effs if isinstance(e, UpdateText))
    assert upd == UpdateText(uid_of("uid_t1"), "new text")  # incoming wins (LWW)
    assert not any(isinstance(e, ShiftSiblings) for e in effs)
    header = next(e for e in effs if isinstance(e, InsertBlock)
                  and e.uid == "uid_hd1")
    assert header.text == ("[[conflict]] [[Machine Learning]] — overwritten "
                           "by ((uid_t1))")
    child = next(e for e in effs if isinstance(e, InsertBlock)
                and e.uid == "uid_ch1")
    assert child.text == "server text meanwhile"
    assert not any(isinstance(e, InsertBlock) and e.page_id == _BLK.page_id
                  for e in effs)


def test_conflict_appends_under_todays_header():
    op = _op(base="what I saw before going offline")
    effs = plan_op(0, op, _text_ctx(op, "server text meanwhile",
                                    header=_EXISTING))
    inserts = [e for e in effs if isinstance(e, InsertBlock)]
    assert inserts == [InsertBlock(
        uid=uid_of("uid_ch1"), page_id=page_id_of(9),
        parent_uid=uid_of("uid_old"), order_idx=order_idx_of(3),
        text="server text meanwhile", heading=None)]
    assert any(isinstance(e, UpdateText) for e in effs)


def test_conflict_applies_the_replayed_edit_not_the_callers_text():
    t0, t1 = "note about [[Old]]", "note about [[New]] and more"
    op = UpdateTextOp(op="update_text", uid=uid_of("uid_t1"),
                      text="note about [[Old]] plus comment",
                      base_text_hash=text_hash(t0))
    ctx = TextConflictContext(
        _BLK, _held(t1), canonical_title_of("Machine Learning"), _landing(),
        _outcome("conflict", "note about [[New]] plus comment"))
    effs = plan_op(0, op, ctx)
    assert effs[-3:] == (
        UpdateText(uid_of("uid_t1"), "note about [[New]] plus comment"),
        ReindexRefs(uid_of("uid_t1"), "note about [[New]] plus comment"),
        TouchPage(page_id_of(1)))


# --- classify_text_edit: the shared identical/clean/conflict predicate ----


def test_classify_text_edit_identical_without_rewrites():
    outcome = classify("same", text_hash("anything else"),
                       "same", (), normalize_title)
    assert (outcome.kind, outcome.text) == ("identical", "same")


def test_classify_text_edit_clean_without_rewrites():
    outcome = classify("new text", text_hash("old text"),
                       "old text", (), normalize_title)
    assert (outcome.kind, outcome.text) == ("clean", "new text")


def test_classify_text_edit_conflict_without_rewrites():
    outcome = classify(
        "new text", text_hash("what I saw before going offline"),
        "server text meanwhile", (), normalize_title)
    assert (outcome.kind, outcome.text) == ("conflict", "new text")


def test_classify_text_edit_identical_with_rewrite_replay():
    # The rename replay is the only difference between the stale edit and
    # the live text: replaying it makes the edit identical, not a conflict.
    t0, t1 = "note about [[Old]]", "note about [[New]]"
    rewrites = (BlockRewrite(text_hash(t0), text_hash(t1), "Old", "New"),)
    outcome = classify(t0, text_hash(t0), t1, rewrites,
                       normalize_title)
    assert (outcome.kind, outcome.text) == ("identical", t1)


def test_classify_text_edit_clean_with_rewrite_replay():
    # A stale hash that would look like a conflict without replay (base
    # hashes the pre-rename text, live is what the rename produced) becomes
    # a clean apply once the same rename is replayed onto the offline edit:
    # a rewritten block whose replayed edit is clean.
    t0, t1 = "note about [[Old]]", "note about [[New]]"
    edit = "note about [[Old]] plus comment"
    rewrites = (BlockRewrite(text_hash(t0), text_hash(t1), "Old", "New"),)
    outcome = classify(edit, text_hash(t0), t1, rewrites,
                       normalize_title)
    assert (outcome.kind, outcome.text) == (
        "clean", "note about [[New]] plus comment")


def test_classify_text_edit_conflict_with_rewrite_replay():
    # Something else changed the block after the rename too: the replayed
    # edit neither matches the live text nor its post-rename hash, so it's
    # still a genuine conflict.
    t0, t1 = "note about [[Old]]", "note about [[New]]"
    live = "note about [[New]] and more edits"
    edit = "note about [[Old]] plus comment"
    rewrites = (BlockRewrite(text_hash(t0), text_hash(t1), "Old", "New"),)
    outcome = classify(edit, text_hash(t0), live, rewrites,
                       normalize_title)
    assert (outcome.kind, outcome.text) == (
        "conflict", "note about [[New]] plus comment")


def test_classify_text_edit_of_the_current_text_replays_nothing():
    # The block reads as it did before the rename again, so the rename's
    # row starts from its current text.
    t0, t1 = "note about [[Old]]", "note about [[New]]"
    rewrites = (BlockRewrite(text_hash(t0), text_hash(t1), "Old", "New"),)
    for edit, kind in ((t0 + " plus comment", "clean"), (t0, "identical")):
        outcome = classify(edit, text_hash(t0), t0, rewrites,
                           normalize_title)
        assert (outcome.kind, outcome.text, outcome.replayed) == (
            kind, edit, ())


def test_classify_text_edit_replays_only_as_far_as_the_current_text():
    # A > B > C > B: the walk from A meets the current text after one step,
    # and the older rows that lead on from there are not taken.
    a, b, c = "[[A]]", "[[B]]", "[[C]]"
    rewrites = tuple(
        BlockRewrite(text_hash(x), text_hash(y), x[2:-2], y[2:-2])
        for x, y in ((c, b), (b, c), (a, b)))
    outcome = classify("[[A]] x", text_hash(a), b, rewrites,
                       normalize_title)
    assert (outcome.kind, outcome.text) == ("clean", "[[B]] x")
    assert [s.after_hash for s in outcome.replayed] == [text_hash(b)]
    # an edit of any other text replays the chain to its end
    whole = classify("[[A]] [[C]]", text_hash(a), "other", rewrites,
                     normalize_title)
    assert (whole.kind, whole.text) == ("conflict", "[[B]] [[B]]")
    assert len(whole.replayed) == 3


# --- a replay that would carry an edit past a text limit ------------------
#
# The edit itself was judged at the batch's entry; what a recorded rename or
# page delete makes of it never was. A replay the plain judge would refuse is
# never stored: the outcome is over_limit, and the sent text lands as a
# conflict entry instead. The growth is projected before any splice, so the
# oversized text is never built.


def _retitle(old: str, new: str) -> tuple[str, str, tuple[BlockRewrite, ...]]:
    t0, t1 = f"[[{old}]]", f"[[{new}]]"
    return t0, t1, (BlockRewrite(text_hash(t0), text_hash(t1), old, new),)


def test_classify_text_edit_over_limit_when_a_rename_replay_passes_the_cap():
    # the review's repro: 2,000 links of a title grown by 998 characters
    t0, t1, rewrites = _retitle("a", "Z" * 1000)
    edit = "[[a]] " * 2000
    outcome = classify(edit, text_hash(t0), t1, rewrites,
                       normalize_title)
    # the title renamed away lands plain
    assert (outcome.kind, outcome.text) == ("over_limit", "a " * 2000)


def test_classify_text_edit_applies_a_replay_landing_exactly_at_the_cap():
    t0, t1, rewrites = _retitle("a", "Z" * 1000)
    links = "[[a]] " * 900
    grown = 900 * len("[[" + "Z" * 1000 + "]] ")
    edit = links + "x" * (MAX_BLOCK_TEXT_CHARS - grown)
    outcome = classify(edit, text_hash(t0), t1, rewrites,
                       normalize_title)
    assert outcome.kind == "clean"
    assert len(outcome.text) == MAX_BLOCK_TEXT_CHARS
    over = classify(edit + "x", text_hash(t0), t1, rewrites,
                    normalize_title)
    assert over.kind == "over_limit"


def test_classify_text_edit_over_limit_when_a_rename_replay_nests_past_the_cap():
    # `#Old` inside 32 runs is 32 deep; renamed to a title with a space it
    # reads `#[[New title]]`, a 33rd run. The text barely grows.
    t0, t1 = "#Old", "#[[New title]]"
    rewrites = (BlockRewrite(text_hash(t0), text_hash(t1), "Old", "New title"),)
    edit = "[[a//" * MAX_LINK_NESTING + " #Old" + "]]" * MAX_LINK_NESTING
    assert text_limit_violation(edit) is None
    landed = edit.replace("#Old", "Old")
    outcome = classify(edit, text_hash(t0), t1, rewrites,
                       normalize_title)
    assert (outcome.kind, outcome.text) == ("over_limit", landed)


def test_classify_text_edit_over_limit_when_a_delete_inlines_past_the_cap():
    copy = "c" * 1000
    t0, t1 = "see ((uid_p1))", f"see {copy}"
    rewrites = (BlockRewrite(text_hash(t0), text_hash(t1), "uid_p1", copy,
                             "inline"),)
    edit = "((uid_p1)) " * 1000
    outcome = classify(edit, text_hash(t0), t1, rewrites,
                       normalize_title)
    assert (outcome.kind, outcome.text) == ("over_limit", edit)


def _peak_bytes(run: Callable[[], object]) -> int:
    tracemalloc.start()
    try:
        run()
        return tracemalloc.get_traced_memory()[1]
    finally:
        tracemalloc.stop()


def test_replay_past_the_cap_is_refused_without_building_the_text():
    # Three links of a title grown by 400,000 characters would make 1.2
    # million. An ASCII str of more than the cap's characters takes more
    # than the cap in bytes, so a peak under it shows none was built.
    t0, t1, rewrites = _retitle("a", "Z" * 400_000)
    edit = "[[a]] " * 3
    outcome: list[TextEditOutcome] = []
    peak = _peak_bytes(lambda: outcome.append(
        classify(edit, text_hash(t0), t1, rewrites,
                 normalize_title)))
    assert peak < MAX_BLOCK_TEXT_CHARS
    assert outcome[0].kind == "over_limit"


@pytest.mark.parametrize("kind", ["retitle", "inline"])
def test_replay_refuses_the_worst_amplification_without_building_it(kind):
    # A 1M-character edit of ~100k links, over a title (or a copy) of a
    # million characters: ~10^11 characters had it been spliced.
    big = "Z" * MAX_BLOCK_TEXT_CHARS
    if kind == "retitle":
        t0, t1, rewrites = _retitle("a", big)
        link = "[[a]] "
    else:
        t0, t1 = "((uid_p1))", big
        rewrites = (BlockRewrite(text_hash(t0), text_hash(t1), "uid_p1", big,
                                 "inline"),)
        link = "((uid_p1)) "
    edit = link * (MAX_BLOCK_TEXT_CHARS // len(link))
    outcome: list[TextEditOutcome] = []
    peak = _peak_bytes(lambda: outcome.append(
        classify(edit, text_hash(t0), t1, rewrites,
                 normalize_title)))
    assert outcome[0].kind == "over_limit"
    # linear in the edit (the scan and its span list, one tuple per link
    # sharing one title), where the spliced text would be ~10^11
    assert peak < 200 * len(edit)


def test_replay_judges_the_nesting_copies_join_before_unlinking():
    # A delete's copies, each within the nesting cap: one opens 32 runs,
    # the other closes them. A stale edit with m refs to each a side
    # replays into `[[` x 32m around `[[T]]`, which the unlink would peel
    # one layer per pass over the whole text. The depth is judged first.
    opens, closes = uid_of("rr_open_01"), uid_of("rr_close_1")

    def run(m: int) -> tuple[int, TextEditOutcome]:
        before = f"(({opens}))" * m + "[[T]]" + f"(({closes}))" * m
        base, after = text_hash(before), text_hash("T")
        rows = (BlockRewrite(base, after, "T", "", "unlink"),
                BlockRewrite(base, after, opens, "[[" * MAX_LINK_NESTING,
                             "inline"),
                BlockRewrite(base, after, closes, "]]" * MAX_LINK_NESTING,
                             "inline"))
        edit = before + " offline"
        outcome: list[TextEditOutcome] = []
        work = loop_steps((ops_core, replay_core, unlink, refs, spans), lambda: outcome.append(
            classify(edit, base, "T", rows, normalize_title)))
        return work, outcome[0]

    (small, _), (large, outcome) = run(5), run(20)
    # four times the text: linear work grows about 4x
    assert large < 6 * small, (small, large)
    assert outcome.kind == "over_limit"


def test_plan_replay_over_limit_lands_the_edit_and_keeps_the_block():
    op = UpdateTextOp(op="update_text", uid=uid_of("uid_b3"),
                      text="[[a]] " * 2000, base_text_hash=text_hash("[[a]]"))
    ctx = ReplayOverLimitContext(B, canonical_title_of("Machine Learning"),
                                 _landing(), _outcome("over_limit", op.text))
    assert plan_op(0, op, ctx) == (
        *conflict_entry_effects(
            uid_of("uid_b3"), op.text,
            live_block_header_text(canonical_title_of("Machine Learning"),
                                   uid_of("uid_b3")),
            ctx.landing),
        JournalBlock(uid_of("uid_b3"), False))
    assert skip_report(4, op, ctx).model_dump() == {
        "index": 4, "op": "update_text", "uid": "uid_b3",
        "reason": "text_limit", "note_page": _DAY}


# --- ops on missing blocks -------------------------------------------------
#
# An op whose target block (or create/move parent) the server doesn't have
# never 400s: it is a no-op, lands a note/lost text in today's daily note,
# and journals the uids a client may hold a ghost of.

_MOVE = MoveOp(op="move", uid=uid_of("ghost99"), parent_uid=None, order_idx=order_idx_of(0))
_HEADING = SetHeadingOp(op="set_heading", uid=uid_of("ghost99"), heading=1)
_VIEW = SetViewTypeOp(op="set_view_type", uid=uid_of("ghost99"), view_type="numbered")
_COLLAPSE = SetCollapsedOp(op="set_collapsed", uid=uid_of("ghost99"), collapsed=True)
_DELETE = DeleteOp(op="delete", uid=uid_of("ghost99"))
_ORPHAN_HEADER = ("[[conflict]] (page unknown) — edit to a block the server"
                  " no longer has")


def _create_under(parent_uid: BlockUid | None = uid_of("ghost_p1"), text="lost child",
                  page_title: RawTitle = raw_title_of("AI")):
    return CreateOp(op="create", uid=uid_of("newuid1"), page_title=page_title,
                    parent_uid=parent_uid, order_idx=order_idx_of(0), text=text)


@pytest.mark.parametrize("op, block_exists, parent_exists, expected", [
    # targets present: ordinary planning
    (_MOVE, True, False, None),
    (_HEADING, True, False, None),
    (_COLLAPSE, True, False, None),
    (_DELETE, True, False, None),
    (UpdateTextOp(op="update_text", uid=uid_of("ghost99"), text="x"), True, False,
     None),
    (_create_under(parent_uid=None), False, False, None),
    (_create_under(), False, True, None),
    # a create whose uid exists is left to plan_op's "uid already exists"
    (_create_under(), True, False, None),
    (CreatePageOp(op="create_page", page_title=raw_title_of("AI")), False, False, None),
    (MoveOp(op="move", uid=uid_of("ghost99"), parent_uid=uid_of("uid_p0000001"), order_idx=order_idx_of(0)),
     True, True, None),
    # plain no-ops, nothing lands
    (_COLLAPSE, False, False, Skip("noop", None)),
    (_DELETE, False, False, Skip("noop", None)),
    # skipped with a note under the missing block's own uid
    (_MOVE, False, False, Skip("orphan_structural", uid_of("ghost99"))),
    (MoveOp(op="move", uid=uid_of("ghost99"), parent_uid=uid_of("ghost_p1"), order_idx=order_idx_of(0)),
     False, False, Skip("orphan_structural", uid_of("ghost99"))),
    (_HEADING, False, False, Skip("orphan_structural", uid_of("ghost99"))),
    (_VIEW, False, False, Skip("orphan_structural", uid_of("ghost99"))),
    # text edits, hashed or not, land their text under the block's uid
    (UpdateTextOp(op="update_text", uid=uid_of("ghost99"), text="x"), False, False,
     Skip("orphan_edit", uid_of("ghost99"))),
    (UpdateTextOp(op="update_text", uid=uid_of("ghost99"), text="x",
                  base_text_hash=text_hash("y")), False, False,
     Skip("orphan_edit", uid_of("ghost99"))),
    # ... unless blank: nothing lost, nothing lands (same as a blank create)
    (UpdateTextOp(op="update_text", uid=uid_of("ghost99"), text=" "), False, False,
     Skip("orphan_edit", None)),
    # a create under a missing parent lands under the PARENT's uid ...
    (_create_under(), False, False,
     Skip("diverted_create", uid_of("ghost_p1"))),
    # ... unless it carries no text, which leaves nothing to land
    (_create_under(text="  "), False, False,
     Skip("diverted_create", None)),
    # the block exists but its move target doesn't
    (MoveOp(op="move", uid=uid_of("uid_b3"), parent_uid=uid_of("ghost_p1"), order_idx=order_idx_of(0)),
     True, False, Skip("move_parent_missing", uid_of("uid_b3"))),
])
def test_classify_skip(op, block_exists, parent_exists, expected):
    assert classify_skip(op, block_exists, parent_exists) == expected


MISSING_TARGETS_FIXTURE = (
    Path(__file__).parents[2] / "shared" / "fixtures" / "missing_targets.json"
)
MISSING_TARGETS_CASES = json.loads(MISSING_TARGETS_FIXTURE.read_text())["cases"]
_BLOCK_OP_ADAPTER = TypeAdapter(BlockOp)


@pytest.mark.parametrize("case", MISSING_TARGETS_CASES,
                        ids=[c["name"] for c in MISSING_TARGETS_CASES])
def test_classify_skip_matches_shared_fixture(case):
    # Pins classify_skip against the same skip/no-skip table the
    # replica's TS mirror (web/src/replica/missingTarget.ts) is tested
    # against, so the two languages cannot drift apart.
    op = _BLOCK_OP_ADAPTER.validate_python(case["op"])
    skipped = classify_skip(
        op, case["block_exists"], case["parent_exists"],
        tuple(case.get("parent_chain", ()))) is not None
    assert skipped == case["skip"]


MISSING_TARGETS = json.loads(MISSING_TARGETS_FIXTURE.read_text())
PLACEMENT_STATE = MISSING_TARGETS["placement_state"]
PLACEMENT_CASES = MISSING_TARGETS["placement_cases"]
STAMP_CASES = MISSING_TARGETS["stamp_cases"]


def _seed_placement_state(db):
    page_ids = {p["title"]: p["id"] for p in PLACEMENT_STATE["pages"]}
    db.executemany("INSERT INTO pages(id, title) VALUES (?, ?)",
                   [(i, t) for t, i in page_ids.items()])
    db.executemany(
        "INSERT INTO blocks(uid, page_id, parent_uid, order_idx, text)"
        " VALUES (?,?,?,?,?)",
        [(b["uid"], page_ids[b["page"]], b["parent_uid"], b["order_idx"],
          b["uid"]) for b in PLACEMENT_STATE["blocks"]])
    db.commit()


@pytest.mark.parametrize("case", PLACEMENT_CASES,
                        ids=[c["name"] for c in PLACEMENT_CASES])
def test_placement_matches_shared_fixture(case, tmp_path):
    # Where a create or move lands, applied through the real write path.
    # The replica's local apply (web/src/replica/localOps.ts) is pinned to
    # the same table, so an optimistic placement is what the feed confirms.
    db_path = tmp_path / "placement.sqlite3"
    init_db(db_path)
    db = open_db(db_path)
    try:
        _seed_placement_state(db)
        # The shared fixture is decoded JSON: each op is validated as wire
        # input, then the batch is built from the checked ops.
        ops = [_BLOCK_OP_ADAPTER.validate_python(op) for op in case["ops"]]
        batch = OpBatch(client_id=client_id_of("fixture"),
                        batch_id=batch_id_of(f"placement_{case['name']}"[:64]),
                        ops=ops)
        apply_batch(db, judge_batch(batch), 1_800_000_000_000)
        db.commit()
        placed = {r["uid"]: {"uid": r["uid"], "page": r["title"],
                             "parent_uid": r["parent_uid"],
                             "order_idx": r["order_idx"]}
                  for r in db.select(
                      "SELECT b.uid, p.title, b.parent_uid, b.order_idx"
                      " FROM blocks b JOIN pages p ON p.id = b.page_id")}
        assert [placed.get(e["uid"]) for e in case["expect"]] == case["expect"]
        for title in case["pages_absent"]:
            assert read(db, "SELECT 1 FROM pages WHERE title = ?",
                              (title,)).fetchone() is None
    finally:
        db.close()


@pytest.mark.parametrize("case", STAMP_CASES,
                        ids=[c["name"] for c in STAMP_CASES])
def test_stamps_match_shared_fixture(case, tmp_path):
    # Nothing in the seed has an updated_at, so whatever has one was stamped.
    db_path = tmp_path / "stamps.sqlite3"
    init_db(db_path)
    db = open_db(db_path)
    try:
        _seed_placement_state(db)
        op = _BLOCK_OP_ADAPTER.validate_python(case["op"])
        batch = OpBatch(client_id=client_id_of("fixture"),
                        batch_id=batch_id_of("stamps_case"), ops=[op])
        apply_batch(db, judge_batch(batch), 1_800_000_000_000)
        db.commit()
        blocks = [r["uid"] for r in db.select(
            "SELECT uid FROM blocks WHERE updated_at IS NOT NULL"
            " ORDER BY uid")]
        pages = [r["title"] for r in db.select(
            "SELECT title FROM pages WHERE updated_at IS NOT NULL"
            " ORDER BY title")]
        assert (blocks, pages) == (case["blocks"], case["pages"])
    finally:
        db.close()


def test_collapse_on_missing_block_only_journals_the_ghost():
    # the client just toggled a row the server doesn't have: the tombstone
    # this journal row ships drops it from the replica
    assert plan_op(0, _COLLAPSE, _skip_ctx(_COLLAPSE)) == (
        JournalBlock(uid_of("ghost99"), deleted=True),)


def test_delete_of_missing_block_is_empty():
    # the client's own optimistic delete already removed its copy
    assert plan_op(0, _DELETE, _skip_ctx(_DELETE)) == ()


@pytest.mark.parametrize("op, note", [
    (_MOVE, "move skipped: block ghost99 not found"),
    (_HEADING, "heading change skipped: block ghost99 not found"),
    (_VIEW, "view type change skipped: block ghost99 not found"),
])
def test_skipped_op_on_missing_block_lands_a_note_under_the_orphan_header(
        op, note):
    effs = plan_op(0, op, _skip_ctx(op))
    # the tombstone leads: journal rows reach replicas in seq order, and a
    # window boundary must never put a ghost's tombstone after live rows
    assert effs == (
        JournalBlock(uid_of("ghost99"), deleted=True),
        InsertBlock(uid=uid_of("uid_hd1"), page_id=page_id_of(9),
                   parent_uid=None, order_idx=order_idx_of(4), text=_ORPHAN_HEADER,
                   heading=None),
        ReindexRefs(uid_of("uid_hd1"), _ORPHAN_HEADER),
        InsertBlock(uid=uid_of("uid_ch1"), page_id=page_id_of(9),
                   parent_uid=uid_of("uid_hd1"), order_idx=order_idx_of(0), text=note,
                   heading=None),
        ReindexRefs(uid_of("uid_ch1"), note),
        RecordConflictHeader(uid_of("ghost99"), _DAY, uid_of("uid_hd1")),
        TouchPage(page_id_of(9)),
    )


def test_skipped_op_appends_under_an_existing_header_for_the_block():
    effs = plan_op(0, _MOVE, _skip_ctx(
        _MOVE, header=ExistingHeader(uid_of("uid_old"), order_idx_of(2), 1)))
    assert [e for e in effs if isinstance(e, InsertBlock)] == [
        InsertBlock(uid=uid_of("uid_ch1"), page_id=page_id_of(9),
                   parent_uid=uid_of("uid_old"), order_idx=order_idx_of(2),
                   text="move skipped: block ghost99 not found",
                   heading=None)]


@pytest.mark.parametrize("op, reason", [
    (DeleteOp(op="delete", uid=malformed_uid("bad uid!")), "block not found: bad uid!"),
    (SetCollapsedOp(op="set_collapsed", uid=malformed_uid("x" * 40), collapsed=True),
     "block not found: " + "x" * 40),
    (UpdateTextOp(op="update_text", uid=malformed_uid("a!"), text="t"),
     "block not found: a!"),
    (MoveOp(op="move", uid=uid_of("uid_b3"), parent_uid=malformed_uid("bad parent"), order_idx=order_idx_of(0)),
     "parent not found: bad parent"),
    (CreateOp(op="create", uid=uid_of("newuid1"), page_title=raw_title_of("P"),
              parent_uid=malformed_uid("bad parent"), order_idx=order_idx_of(0), text="t"),
     "parent not found: bad parent"),
])
def test_skipped_op_with_an_impossible_uid_still_400s(op, reason):
    # clients only mint UID_RE uids, so this never wedges a real queue; it
    # keeps unvalidated strings out of the journal and conflict_headers
    ctx = _skip_ctx(op, block_exists=isinstance(op, MoveOp))
    with pytest.raises(OpError) as e:
        plan_op(0, op, ctx)
    assert e.value.reason == reason


def test_blank_orphan_edit_only_journals():
    op = UpdateTextOp(op="update_text", uid=uid_of("ghost99"), text="")
    assert plan_op(0, op, _skip_ctx(op)) == (
        JournalBlock(uid_of("ghost99"), True),)


def test_unhashed_edit_of_missing_block_lands_like_a_hashed_one():
    op = UpdateTextOp(op="update_text", uid=uid_of("uid_t1"), text="new text",
                      page_title=raw_title_of("AI Agent Security"))
    hashed_op = _op(hint="AI Agent Security")
    effs = plan_op(0, op, _skip_ctx(op, hint_page="AI Agent Security"))
    hashed = plan_op(0, hashed_op, _skip_ctx(hashed_op, hint_page="AI Agent Security"))
    assert effs == hashed
    assert effs[0] == JournalBlock(uid_of("uid_t1"), deleted=True)
    assert [e.text for e in effs if isinstance(e, InsertBlock)] == [
        "[[conflict]] [[AI Agent Security]] — edit to a block the server"
        " no longer has", "new text"]


def test_create_under_missing_parent_lands_its_text_under_the_parent():
    op = _create_under()
    effs = plan_op(0, op, _skip_ctx(op, hint_page="AI"))
    header = ("[[conflict]] [[AI]] — edit to a block the server no longer"
              " has")
    assert effs == (
        JournalBlock(uid_of("newuid1"), deleted=True),
        JournalBlock(uid_of("ghost_p1"), deleted=True),
        InsertBlock(uid=uid_of("uid_hd1"), page_id=page_id_of(9),
                   parent_uid=None, order_idx=order_idx_of(4), text=header, heading=None),
        ReindexRefs(uid_of("uid_hd1"), header),
        InsertBlock(uid=uid_of("uid_ch1"), page_id=page_id_of(9),
                   parent_uid=uid_of("uid_hd1"), order_idx=order_idx_of(0),
                   text="lost child", heading=None),
        ReindexRefs(uid_of("uid_ch1"), "lost child"),
        RecordConflictHeader(uid_of("ghost_p1"), _DAY, uid_of("uid_hd1")),
        TouchPage(page_id_of(9)),
    )


def test_create_under_missing_parent_names_a_missing_page_without_linking():
    op = _create_under(page_title=raw_title_of("Gone Page"))
    effs = plan_op(0, op, _skip_ctx(op))
    header = next(e for e in effs if isinstance(e, InsertBlock)
                  and e.uid == "uid_hd1")
    assert header.text == ("[[conflict]] `Gone Page` (page not found) —"
                           " edit to a block the server no longer has")


def test_blank_create_under_missing_parent_only_journals():
    op = _create_under(text="")
    assert plan_op(0, op, _skip_ctx(op)) == (
        JournalBlock(uid_of("newuid1"), deleted=True),
        JournalBlock(uid_of("ghost_p1"), deleted=True))


def test_create_under_missing_parent_still_checks_its_uid():
    op = CreateOp(op="create", uid=malformed_uid("a!"), page_title=raw_title_of("P"),
                  parent_uid=uid_of("ghost_p1"), order_idx=order_idx_of(0), text="t")
    with pytest.raises(OpError, match="invalid uid"):
        plan_op(0, op, _skip_ctx(op))


def test_create_under_missing_parent_rejects_a_parent_uid_with_a_trailing_newline():
    # impossible_uid_reason's parent_uid check (diverted_create skip kind)
    # has the same $-vs-trailing-newline hole as the uid check above.
    op = CreateOp(op="create", uid=uid_of("newuid1"), page_title=raw_title_of("P"),
                  parent_uid=malformed_uid("ghost_p1\n"), order_idx=order_idx_of(0), text="t")
    with pytest.raises(OpError, match="parent not found"):
        plan_op(0, op, _skip_ctx(op))


def test_orphan_edit_rejects_a_uid_with_a_trailing_newline():
    # impossible_uid_reason's non-create uid check (orphan_edit skip kind):
    # a malformed uid must 400 rather than land a ghost journal/conflict
    # entry under an uid no surface can ever reference back.
    op = UpdateTextOp(op="update_text", uid=malformed_uid("abcdef\n"), text="t")
    with pytest.raises(OpError, match="block not found"):
        plan_op(0, op, _skip_ctx(op))


def test_move_to_missing_parent_leaves_the_block_and_notes_why():
    op = MoveOp(op="move", uid=uid_of("uid_b3"), parent_uid=uid_of("ghost_p1"), order_idx=order_idx_of(0))
    effs = plan_op(0, op, _skip_ctx(
        op, block_exists=True,
        subtree=(uid_of("uid_gc"), uid_of("uid_c1"), uid_of("uid_b3"))))
    header = "[[conflict]] [[Machine Learning]] — ((uid_b3))"
    note = "move skipped: target parent ghost_p1 not found"
    # A replica that applied the move holds the whole subtree under a ghost
    # of the parent; the parent's tombstone cascades all of it away there,
    # so it leads and every row of the subtree (root first) is re-shipped.
    assert effs == (
        JournalBlock(uid_of("ghost_p1"), deleted=True),
        InsertBlock(uid=uid_of("uid_hd1"), page_id=page_id_of(9),
                   parent_uid=None, order_idx=order_idx_of(4), text=header, heading=None),
        ReindexRefs(uid_of("uid_hd1"), header),
        InsertBlock(uid=uid_of("uid_ch1"), page_id=page_id_of(9),
                   parent_uid=uid_of("uid_hd1"), order_idx=order_idx_of(0), text=note,
                   heading=None),
        ReindexRefs(uid_of("uid_ch1"), note),
        RecordConflictHeader(uid_of("uid_b3"), _DAY, uid_of("uid_hd1")),
        TouchPage(page_id_of(9)),
        JournalBlock(uid_of("uid_b3"), deleted=False),
        JournalBlock(uid_of("uid_c1"), deleted=False),
        JournalBlock(uid_of("uid_gc"), deleted=False),
    )


# --- a move that would make a cycle -----------------------------------------
#
# Two devices moved blocks under each other concurrently: the server applied
# the first, so the second would nest a block under its own descendant.

_CYCLE_MOVE = MoveOp(op="move", uid=uid_of("uid_b2"), parent_uid=uid_of("uid_b3"),
                     order_idx=order_idx_of(0), page_title=raw_title_of("Machine Learning"))
_B2 = BlockInfo(uid_of("uid_b2"), page_id_of(1), None)


@pytest.mark.parametrize("op, block_exists, parent_exists, chain, expected", [
    # the target parent's chain holds the moved block: a cycle
    (_CYCLE_MOVE, True, True, ("uid_b3", "uid_b2"),
     Skip("move_cycle", uid_of("uid_b2"))),
    # a block moved under itself is the shortest cycle
    (MoveOp(op="move", uid=uid_of("uid_b2"), parent_uid=uid_of("uid_b2"), order_idx=order_idx_of(0)),
     True, True, ("uid_b2",), Skip("move_cycle", uid_of("uid_b2"))),
    # a chain without the block plans normally
    (_CYCLE_MOVE, True, True, ("uid_b3", "uid_b1"), None),
    # a missing block or parent is the missing-target case, chain or not
    (_CYCLE_MOVE, False, True, ("uid_b3", "uid_b2"),
     Skip("orphan_structural", uid_of("uid_b2"))),
    (_CYCLE_MOVE, True, False, ("uid_b3", "uid_b2"),
     Skip("move_parent_missing", uid_of("uid_b2"))),
    # only a move's chain means anything
    (_create_under(parent_uid=uid_of("uid_b3")), False, True, ("uid_b3", "newuid1"),
     None),
])
def test_classify_move_cycle(op, block_exists, parent_exists, chain,
                             expected):
    assert classify_skip(op, block_exists, parent_exists,
                                   chain) == expected


def _cycle_ctx(op: MoveOp = _CYCLE_MOVE,
               chain: tuple[str, ...] = ("uid_b3", "uid_b2"),
               header: ExistingHeader | None = None) -> SkippedContext:
    return _skip_ctx(op, block_exists=True, parent_exists=True, chain=chain,
                     header=header,
                     subtree=(uid_of("uid_b3"), uid_of("uid_b2")))


def test_move_that_would_make_a_cycle_leaves_the_block_and_notes_why():
    effs = plan_op(0, _CYCLE_MOVE, _cycle_ctx())
    header = "[[conflict]] [[Machine Learning]] — ((uid_b2))"
    note = "move skipped: would create a cycle"
    # A replica that applied the move holds uid_b2 under its own
    # descendant, a loop no page root reaches: every row of the moved
    # block's server subtree (root first) is re-shipped as it really is.
    # Nothing is gone, so nothing is tombstoned.
    assert effs == (
        InsertBlock(uid=uid_of("uid_hd1"), page_id=page_id_of(9),
                   parent_uid=None, order_idx=order_idx_of(4), text=header, heading=None),
        ReindexRefs(uid_of("uid_hd1"), header),
        InsertBlock(uid=uid_of("uid_ch1"), page_id=page_id_of(9),
                   parent_uid=uid_of("uid_hd1"), order_idx=order_idx_of(0), text=note,
                   heading=None),
        ReindexRefs(uid_of("uid_ch1"), note),
        RecordConflictHeader(uid_of("uid_b2"), _DAY, uid_of("uid_hd1")),
        TouchPage(page_id_of(9)),
        JournalBlock(uid_of("uid_b2"), deleted=False),
        JournalBlock(uid_of("uid_b3"), deleted=False),
    )


def test_move_under_itself_is_skipped_like_any_cycle():
    op = MoveOp(op="move", uid=uid_of("uid_b2"), parent_uid=uid_of("uid_b2"), order_idx=order_idx_of(0))
    effs = plan_op(0, op, _cycle_ctx(op, chain=("uid_b2",)))
    assert [e.text for e in effs if isinstance(e, InsertBlock)] == [
        "[[conflict]] [[Machine Learning]] — ((uid_b2))",
        "move skipped: would create a cycle"]


def test_cycle_note_appends_under_an_existing_header_for_the_block():
    effs = plan_op(0, _CYCLE_MOVE, _cycle_ctx(
        header=ExistingHeader(uid_of("uid_old"), order_idx_of(2), 1)))
    assert [e for e in effs if isinstance(e, InsertBlock)] == [
        InsertBlock(uid=uid_of("uid_ch1"), page_id=page_id_of(9),
                   parent_uid=uid_of("uid_old"), order_idx=order_idx_of(2),
                   text="move skipped: would create a cycle",
                   heading=None)]


@pytest.mark.parametrize("op, ctx, expected", [
    (_MOVE, _skip_ctx(_MOVE),
     {"index": 3, "op": "move", "uid": "ghost99", "reason": "block_not_found",
      "note_page": _DAY}),
    (_DELETE, _skip_ctx(_DELETE),
     {"index": 3, "op": "delete", "uid": "ghost99",
      "reason": "block_not_found", "note_page": None}),
    (_create_under(), _skip_ctx(_create_under()),
     {"index": 3, "op": "create", "uid": "newuid1",
      "reason": "parent_not_found", "note_page": _DAY}),
    (_create_under(text=""), _skip_ctx(_create_under(text="")),
     {"index": 3, "op": "create", "uid": "newuid1",
      "reason": "parent_not_found", "note_page": None}),
    (MoveOp(op="move", uid=uid_of("uid_b3"), parent_uid=uid_of("ghost_p1"), order_idx=order_idx_of(0)),
     _skip_ctx(MoveOp(op="move", uid=uid_of("uid_b3"), parent_uid=uid_of("ghost_p1"),
                      order_idx=order_idx_of(0)), block_exists=True),
     {"index": 3, "op": "move", "uid": "uid_b3",
      "reason": "parent_not_found", "note_page": _DAY}),
    (_CYCLE_MOVE, _cycle_ctx(),
     {"index": 3, "op": "move", "uid": "uid_b2", "reason": "cycle",
      "note_page": _DAY}),
])
def test_skip_report_names_the_op_and_where_its_note_landed(op, ctx,
                                                            expected):
    assert skip_report(3, op, ctx).model_dump() == expected


def test_replay_applies_an_unlink_step():
    t0, t1 = "Tags:: #AI", "Tags:: AI"
    rewrites = (BlockRewrite(text_hash(t0), text_hash(t1), "AI", "", "unlink"),)
    replayed = replay_rows(
        "Tags:: #AI plus", text_hash(t0), rewrites, normalize_title, current=None)
    assert replayed.text == "Tags:: AI plus"
    assert replayed.end == text_hash(t1)


def test_replay_unlink_matches_through_the_given_canonicaliser():
    t0, t1 = "x [[ AI ]] y", "x  AI  y"
    rewrites = (BlockRewrite(text_hash(t0), text_hash(t1), "AI", "", "unlink"),)
    stale = "x [[ AI ]] y offline"
    # plain normalize_title matching leaves the padded link
    assert replay_rows(
        stale, text_hash(t0), rewrites, normalize_title, current=None).text == stale
    replayed = replay_rows(
        stale, text_hash(t0), rewrites,
        canonical=lambda title: title.strip(" "), current=None)
    text, base = replayed.text, replayed.end
    assert text == "x  AI  y offline"
    assert base == text_hash(t1)


def test_replay_unlink_normalizes_the_stored_title():
    t0, t1 = "see [[A I]]", "see A I"
    rewrites = (
        BlockRewrite(text_hash(t0), text_hash(t1), "A\tI", "", "unlink"),)
    text = replay_rows(
        "see [[A I]] more", text_hash(t0), rewrites, normalize_title, current=None).text
    assert text == "see A I more"


def test_replay_skips_a_row_of_unknown_kind():
    t0, t1 = "see [[Old]]", "see [[New]]"
    # an unknown kind on purpose: asserting the replay skips it
    rewrites = (BlockRewrite(text_hash(t0), text_hash(t1), "Old", "New",
                             "bogus"),)  # pyrefly: ignore[bad-argument-type]
    text = replay_rows(
        "see [[Old]] more", text_hash(t0), rewrites, normalize_title, current=None).text
    assert text == "see [[Old]] more"


def test_replay_applies_an_inline_step():
    t0, t1 = "see ((uid_p1))", "see copied"
    rewrites = (BlockRewrite(text_hash(t0), text_hash(t1), "uid_p1", "copied",
                             "inline"),)
    replayed = replay_rows(
        "see ((uid_p1)) more", text_hash(t0), rewrites, normalize_title, current=None)
    assert replayed.text == "see copied more"
    assert replayed.end == text_hash(t1)


def test_replay_chains_unlink_then_retitle():
    t0, t1, t2 = "#AI [[Paper]]", "AI [[Paper]]", "AI [[Papers]]"
    rewrites = (
        BlockRewrite(text_hash(t1), text_hash(t2), "Paper", "Papers"),
        BlockRewrite(text_hash(t0), text_hash(t1), "AI", "", "unlink"),
    )
    replayed = replay_rows(
        "#AI [[Paper]] x", text_hash(t0), rewrites, normalize_title, current=None)
    assert replayed.text == "AI [[Papers]] x"
    assert replayed.end == text_hash(t2)


def _top_create(title_text: str, text: str) -> CreateOp:
    return CreateOp(op="create", uid=uid_of("uid_c0000001"),
                    page_title=raw_title_of(title_text),
                    parent_uid=None, order_idx=order_idx_of(0), text=text)


def _top_move(title_text: str) -> MoveOp:
    return MoveOp(op="move", uid=uid_of("uid_m0000001"),
                  page_title=raw_title_of(title_text),
                  parent_uid=None, order_idx=order_idx_of(0))


def test_unlink_stale_text_rewrites_create_and_update_text_only():
    def is_x(raw: str) -> bool:
        return normalize_title(raw) == "X"
    create = _top_create("P", "see [[X]] and #X")
    unlinked_create = unlink_stale_text(create, is_x)
    assert isinstance(unlinked_create, CreateOp)
    assert unlinked_create.text == "see X and X"
    clean = _top_create("P", "see [[Y]]")
    assert unlink_stale_text(clean, is_x) is clean
    upd = UpdateTextOp(op="update_text", uid=uid_of("uid_u0000001"), text="[[X]]")
    unlinked_upd = unlink_stale_text(upd, is_x)
    assert isinstance(unlinked_upd, UpdateTextOp)
    assert unlinked_upd.text == "X"
    upd_clean = UpdateTextOp(op="update_text", uid=uid_of("uid_u0000001"),
                             text="[[Y]]")
    assert unlink_stale_text(upd_clean, is_x) is upd_clean
    move = _top_move("X")
    assert unlink_stale_text(move, is_x) is move
    delete = DeleteOp(op="delete", uid=uid_of("uid_d0000001"))
    assert unlink_stale_text(delete, is_x) is delete


def test_unlink_stale_text_keeps_every_field_but_the_text():
    def is_x(raw: str) -> bool:
        return normalize_title(raw) == "X"
    create = CreateOp(op="create", uid=uid_of("uid_c0000001"),
                      page_title=raw_title_of("P"),
                      parent_uid=uid_of("uid_p0000001"),
                      order_idx=order_idx_of(3), text="see [[X]]", heading=2,
                      view_type="numbered")
    upd = UpdateTextOp(op="update_text", uid=uid_of("uid_u0000001"),
                       text="see [[X]]", base_text_hash=text_hash("old"),
                       page_title=raw_title_of("P"))
    for op in (create, upd):
        # a new field on the op fails here until this fixture sets it
        assert op.model_fields_set == set(type(op).model_fields)
        out = unlink_stale_text(op, is_x)
        assert type(out) is type(op)
        assert out.text == "see X"
        assert out.model_dump(exclude={"text"}) == op.model_dump(exclude={"text"})


def test_classify_skip_stale_page():
    assert classify_skip(_top_create("X", "t"), False, False,
                         page_stale=True) == Skip("stale_create", uid_of("uid_c0000001"))
    assert classify_skip(_top_create("X", "  "), False, False,
                         page_stale=True) == Skip("stale_create", None)
    assert classify_skip(_top_move("X"), True, False,
                         page_stale=True) == Skip("stale_move", uid_of("uid_m0000001"))
    assert classify_skip(_top_create("X", "t"), False, False) is None
    assert classify_skip(_top_move("X"), True, False) is None
    # a missing block's move stays an orphan, stale or not
    assert classify_skip(_top_move("X"), False, False,
                         page_stale=True) == Skip("orphan_structural",
                                                  uid_of("uid_m0000001"))
    # an existing block's create is not re-created, so never stale
    assert classify_skip(_top_create("X", "t"), True, False,
                         page_stale=True) is None


def test_plan_stale_create_parks_text_under_a_code_span_header():
    op = _top_create("X", "kept text")
    ctx = _skip_ctx(op, page_stale=True)
    assert isinstance(ctx, LandedSkipContext)
    assert plan_op(0, op, ctx) == (
        JournalBlock(uid_of("uid_c0000001"), True),
        *conflict_entry_effects(uid_of("uid_c0000001"), "kept text",
                                orphan_header_text(raw_title_of("X"), None),
                                ctx.landing))


def test_plan_stale_blank_create_lands_nothing():
    op = _top_create("X", " ")
    ctx = _skip_ctx(op, page_stale=True)
    assert isinstance(ctx, SkipContext)
    assert plan_op(0, op, ctx) == (JournalBlock(uid_of("uid_c0000001"),
                                                True),)


def test_plan_stale_move_keeps_block_and_notes_it():
    op = _top_move("X")
    subtree = (uid_of("uid_kid"), uid_of("uid_m0000001"))
    ctx = _skip_ctx(op, block_exists=True, page_stale=True,
                    page_title=canonical_title_of("Home"), subtree=subtree)
    assert isinstance(ctx, StuckMoveContext)
    assert plan_op(0, op, ctx) == (
        *conflict_entry_effects(
            uid_of("uid_m0000001"), stale_page_move_note(raw_title_of("X")),
            live_block_header_text(canonical_title_of("Home"), uid_of("uid_m0000001")), ctx.landing),
        JournalBlock(uid_of("uid_m0000001"), False),
        JournalBlock(uid_of("uid_kid"), False))
    assert not any(isinstance(e, JournalBlock) and e.deleted
                   for e in plan_op(0, op, ctx))


def test_plan_stale_context_must_fit_the_op():
    move = _top_move("X")
    skip = Skip("stale_move", uid_of("uid_m0000001"))
    with pytest.raises(AssertionError):
        plan_op(0, move, LandedSkipContext(skip, _landing(), None, (),
                                           None))
    create = _top_create("X", "t")
    with pytest.raises(AssertionError):
        plan_op(0, create, StuckMoveContext(
            Skip("stale_create", uid_of("uid_c0000001")), _landing(),
            canonical_title_of("Home"), ()))


@pytest.mark.parametrize("op", [_top_create("X", "t"), _top_move("X")],
                         ids=["create", "move"])
def test_skip_report_stale_page_reason(op):
    ctx = _skip_ctx(op, block_exists=isinstance(op, MoveOp), page_stale=True)
    assert skip_report(2, op, ctx).model_dump() == {
        "index": 2, "op": op.op, "uid": op.uid,
        "reason": "page_deleted", "note_page": _DAY}


def _sent(text: str, stale: AbstractSet[CanonicalTitle],
          base: Sha256Hex | None = None) -> SentText:
    """An edit's text as `apply_batch` has it, sent with links to the titles
    of `stale` deleted since."""
    op = UpdateTextOp(op="update_text", uid=_U1, text=text,
                      base_text_hash=base)
    sent = sent_text(op, unlink_stale_text(
        op, names_one_of(stale, normalize_title)), stale, normalize_title)
    assert sent is not None
    return sent


def test_sent_text_names_the_deleted_titles_it_links():
    stale = {canonical_title_of(t) for t in "XZW"}
    text = "[[X]] and [[Z]] and [[Y]]"
    assert _sent(text, stale) == SentText(
        text, "X and Z and [[Y]]", frozenset(
            canonical_title_of(t) for t in "XZ"))
    assert _sent("[[Y]]", stale) == SentText("[[Y]]", "[[Y]]", frozenset())
    move = _top_move("X")
    assert sent_text(move, move, stale, normalize_title) is None


def test_a_deleted_title_inside_a_deleted_titles_link_goes_plain_too():
    # the outer title reads as one only once the inner link is plain, so the
    # sent text does not name it
    sent = _sent("[[x [[In]] y]]", {canonical_title_of("In"),
                                    canonical_title_of("x In y")})
    assert sent.linked == {canonical_title_of("In")}
    outcome = classify_text_edit(
        sent, Ownership(sent.linked),
        RewriteHistory().walk_to(text_hash("old"), text_hash("old")), "old",
        normalize_title)
    assert (outcome.kind, outcome.text) == ("clean", "x In y")


def test_rewrite_effects_record_one_row_per_unlinked_title():
    sent = _sent("[[X]] and [[Z]] and [[Y]]",
                 {canonical_title_of(t) for t in "XZW"})
    [eff] = rewrite_effects(_U1, sent.sent, sent.plain, sent.linked,
                            normalize_title)
    after = text_hash("X and Z and [[Y]]")
    assert eff == RecordRewrite(_U1, tuple(
        BlockRewrite(text_hash(sent.sent), after, t, "", "unlink")
        for t in "XZ"))


def test_rewrite_effects_skip_unchanged_text():
    sent = _sent("[[Y]]", {canonical_title_of("X")})
    assert rewrite_effects(_U1, sent.sent, sent.plain, sent.linked,
                           normalize_title) == ()


_U1 = uid_of("uid_u0000001")


def _replay_effects(sent_as, base_text, rewrites, current,
                    stale=frozenset()):
    sent = _sent(sent_as, stale, text_hash(base_text))
    walk = RewriteHistory(rewrites).walk_to(text_hash(base_text),
                                            text_hash(current))
    outcome = classify_text_edit(sent, Ownership(sent.linked), walk, current,
                                 normalize_title)
    return rewrite_effects(_U1, sent.sent, outcome.text, outcome.unlinked,
                           normalize_title, outcome.replayed, outcome.known)


def test_rewrite_effects_chain_each_replayed_step_from_the_sent_text():
    t0, t1, t2 = "[[A]]", "[[B]]", "[[C d]]"
    rewrites = (BlockRewrite(text_hash(t1), text_hash(t2), "B", "C d"),
                BlockRewrite(text_hash(t0), text_hash(t1), "A", "B"))
    [eff] = _replay_effects("[[A]] x", t0, rewrites, t2)
    assert eff == RecordRewrite(_U1, (
        BlockRewrite(text_hash("[[A]] x"), text_hash("[[B]] x"), "A", "B"),
        BlockRewrite(text_hash("[[B]] x"), text_hash("[[C d]] x"),
                     "B", "C d")))


def test_rewrite_effects_cover_an_identical_replay_and_inlines():
    t0, t1 = "x ((uid_u0000002)) y", "x text y"
    ref = "uid_u0000002"
    rewrites = (BlockRewrite(text_hash(t0), text_hash(t1), ref, "text",
                             "inline"),)
    [eff] = _replay_effects("x ((uid_u0000002)) y!", t0, rewrites,
                            "x text y!")
    assert eff == RecordRewrite(_U1, (BlockRewrite(
        text_hash("x ((uid_u0000002)) y!"), text_hash("x text y!"), ref,
        "text", "inline"),))


def test_rewrite_effects_cover_a_stale_unlink_before_a_replayed_rename():
    t0, t1 = "[[A]]", "[[B]]"
    rewrites = (BlockRewrite(text_hash(t0), text_hash(t1), "A", "B"),)
    stale = {canonical_title_of("Z")}
    [eff] = _replay_effects("[[A]] [[Z]]", t0, rewrites, t1, stale)
    assert eff == RecordRewrite(_U1, (
        BlockRewrite(text_hash("[[A]] [[Z]]"), text_hash("[[A]] Z"), "Z", "",
                     "unlink"),
        BlockRewrite(text_hash("[[A]] Z"), text_hash("[[B]] Z"), "A", "B")))


def test_rewrite_effects_record_nothing_for_plain_clean_or_conflicting_edits():
    t0 = "[[A]]"
    assert _replay_effects("[[A]] x", t0, (), t0) == ()


def test_rewrite_effects_record_a_conflicting_replay_from_its_written_text():
    t0 = "[[A]]"
    rewrites = (BlockRewrite(text_hash(t0), text_hash("[[B]]"), "A", "B"),)
    [eff] = _replay_effects("[[A]] x", t0, rewrites, "[[B]] other")
    assert eff == RecordRewrite(_U1, (BlockRewrite(
        text_hash("[[A]] x"), text_hash("[[B]] x"), "A", "B"),))


def test_rewrite_effects_record_a_stale_unlink_that_is_identical_to_current():
    [eff] = _replay_effects("[[Z]] x", "old", (), "Z x",
                            {canonical_title_of("Z")})
    assert eff == RecordRewrite(_U1, (BlockRewrite(
        text_hash("[[Z]] x"), text_hash("Z x"), "Z", "", "unlink"),))


def test_rewrite_effects_record_nothing_when_the_chain_misses_written():
    t0 = "[[A]]"
    rewrites = (BlockRewrite(text_hash(t0), text_hash("[[B]]"), "A", "B"),)
    outcome = classify("[[A]] x", text_hash(t0), "[[B]] x", rewrites,
                       normalize_title)
    assert rewrite_effects(_U1, "[[A]] x", "[[B]] elsewhere", frozenset(),
                           normalize_title, outcome.replayed) == ()


def test_rewrite_effects_record_nothing_when_the_chain_outruns_the_replay_cap():
    texts = [f"[[A{i}]]" for i in range(MAX_REPLAYED_REWRITES + 1)]
    rewrites = tuple(
        BlockRewrite(text_hash(a), text_hash(b), a[2:-2], b[2:-2])
        for a, b in zip(texts, texts[1:]))[::-1]
    stale = {canonical_title_of("Z")}
    # the stale unlink plus ten replayed renames is an 11-step chain, one more
    # than a later replay of the recorded rows can walk
    assert _replay_effects(f"{texts[0]} [[Z]]", texts[0], rewrites,
                           texts[-1], stale) == ()


def test_replay_of_a_real_delete_unlink_row_fences_a_leading_attribute():
    t0 = "old"
    rewrites = (BlockRewrite(text_hash(t0), text_hash("new"), "X", "",
                             "unlink"),)
    text = replay_rows(
        "X:: v see [[X]]", text_hash(t0), rewrites, normalize_title, current=None).text
    assert text == "`X`:: v see X"
