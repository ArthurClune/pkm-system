import ast
import re
import secrets
from pathlib import Path
from datetime import datetime
from typing import get_args

import pytest
from pkm.refs import normalize_title

from rawread import read, trace
from replay_cases import (classify, deleted, renamed, step_row,
                          store_rewrites)
from pkm.contracts.daily import title_for_date
from pkm.contracts.ops import (MAX_OUTLINE_DEPTH, BlockUid, CreateOp, CreatePageOp, DeleteOp, MoveOp, OpBatch,
                               SetCollapsedOp, SetHeadingOp, SetViewTypeOp, subtree_hash,
                               SyncSeq, text_hash, UpdateTextOp)
from pkm.server import ops_apply, ops_core, replay_core
from pkm.server.db import open_db
from pkm.server.ops_apply import (_subtree_deepest_first, parent_chain,
                                  subtree_rows, apply_batch)
from pkm.server.page_events import PageEvents
from pkm.server.ops_core import DeleteBlocks, OpError, SubtreeRow, judge_batch
from pkm.server.sync_meta import title_reader
from pkm.test_data.ids import batch_id_of, client_id_of, order_idx_of, raw_title_of, seq_of, sha_of, uid_of

NOW = 1_800_000_000_000
NOW_DAY = title_for_date(datetime.fromtimestamp(NOW / 1000).date())


def _replay():
    return ops_apply.BatchReplay(replay_core.MAX_BATCH_REPLAY_WORK)


@pytest.fixture()
def db(seeded_config):
    con = open_db(seeded_config.db_path)
    yield con
    con.close()


_batch_counter = 0

def _batch(*ops) -> OpBatch:
    global _batch_counter
    _batch_counter += 1
    return OpBatch(client_id=client_id_of("t"), batch_id=batch_id_of(f"test_batch_{_batch_counter:08d}"),
                   ops=list(ops))


def _linear_chain(page: str, depth: int, prefix: str = "level"):
    """CreateOps for a straight-line hierarchy of `depth` blocks, each
    nested one under the previous: prefix0 (top-level) .. prefix{depth-1}
    (deepest leaf)."""
    ops = []
    parent = None
    for i in range(depth):
        uid = f"{prefix}{i}"
        ops.append({"op": "create", "uid": uid, "page_title": raw_title_of(page),
                    "parent_uid": parent, "order_idx": 0, "text": f"n{i}"})
        parent = uid
    return ops


def _seed_chain(db, page: str, depth: int) -> None:
    """_linear_chain's blocks written straight to the database: a chain
    past MAX_OUTLINE_DEPTH can only be one built before the cap, and the
    rows of one must still be found whole by every traversal."""
    db.executemany(
        "INSERT INTO blocks(uid, page_id, parent_uid, order_idx, text)"
        " VALUES (?, (SELECT id FROM pages WHERE title = ?), ?, 0, ?)",
        [(op["uid"], page, op["parent_uid"], op["text"])
         for op in _linear_chain(page, depth)])
    db.commit()


def test_create_inserts_shifts_and_derives_refs(db):
    apply_batch(db, judge_batch(_batch(
        {"op": "create", "uid": "newuid1", "page_title": "Machine Learning",
         "parent_uid": None, "order_idx": 0, "text": "see [[Brand New]] #AI",
         "view_type": "numbered"},
    )), NOW)
    db.commit()
    rows = db.select("SELECT uid, order_idx FROM blocks WHERE page_id = 1"
        "  AND parent_uid IS NULL ORDER BY order_idx")
    assert [(r["uid"], r["order_idx"]) for r in rows] == \
        [("newuid1", 0), ("uid_b1", 1), ("uid_b2", 2)]
    assert db.select_one("SELECT view_type FROM blocks WHERE uid = 'newuid1'")["view_type"] == "numbered"
    # implicit page creation + refs
    new_page = db.select_one("SELECT id AS page_id FROM pages WHERE title = 'Brand New'")
    assert new_page is not None
    kinds = {(r["target_page_id"], r["ref_kind"]) for r in db.select(
        "SELECT target_page_id, kind AS ref_kind FROM refs"
        " WHERE src_block_uid='newuid1'")}
    assert kinds == {(new_page["page_id"], "link"), (2, "tag")}
    # FTS row exists (triggers)
    hit = read(db, "SELECT rowid FROM blocks_fts WHERE blocks_fts"
                     " MATCH '\"Brand\"'").fetchall()
    assert len(hit) == 1
    # page touched
    assert db.select_one("SELECT updated_at FROM pages WHERE id=1")["updated_at"] == NOW


def test_update_text_rederives_refs_and_fts(db):
    apply_batch(db, judge_batch(_batch(
        {"op": "update_text", "uid": "uid_b4", "text": "now [[Paper]] only"},
    )), NOW)
    db.commit()
    refs = db.select("SELECT target_page_id, kind AS ref_kind FROM refs"
                      " WHERE src_block_uid='uid_b4'")
    assert [(r["target_page_id"], r["ref_kind"]) for r in refs] == [(4, "link")]  # ML link gone
    assert read(db, "SELECT count(*) FROM blocks_fts WHERE blocks_fts"
                      " MATCH '\"Studying\"'").fetchone()[0] == 0


def test_delete_removes_subtree_and_fts(db):
    apply_batch(db, judge_batch(_batch({"op": "delete", "uid": "uid_b2"})), NOW)
    db.commit()
    left = {r["uid"] for r in db.select("SELECT uid FROM blocks WHERE page_id = 1")}
    assert left == {"uid_b1"}          # uid_b2 and child uid_b3 gone
    assert read(db, "SELECT count(*) FROM refs WHERE src_block_uid='uid_b3'"
                      ).fetchone()[0] == 0
    assert read(db, "SELECT count(*) FROM blocks_fts WHERE blocks_fts"
                      " MATCH '\"Papers\"'").fetchone()[0] == 0


def test_move_reparents_and_shifts(db):
    apply_batch(db, judge_batch(_batch(
        {"op": "move", "uid": "uid_b3", "parent_uid": None, "order_idx": 0},
    )), NOW)
    db.commit()
    row = db.select_one("SELECT parent_uid, order_idx FROM blocks"
                     " WHERE uid='uid_b3'")
    assert row["parent_uid"] is None and row["order_idx"] == 0
    # uid_b1/uid_b2 shifted to make room
    assert db.select_one("SELECT order_idx FROM blocks WHERE uid='uid_b1'")["order_idx"] == 1


def test_set_collapsed_does_not_bump_block_or_page_updated_at(db):
    # Give the block and page a known "before" so unchanged-ness is
    # provable, not just "still NULL".
    db.execute("UPDATE blocks SET updated_at = ? WHERE uid = 'uid_b2'", (1_000,))
    db.execute("UPDATE pages SET updated_at = ? WHERE id = 1", (1_000,))
    db.commit()

    apply_batch(db, judge_batch(_batch(
        {"op": "set_collapsed", "uid": "uid_b2", "collapsed": True},
    )), NOW)
    db.commit()

    row = db.select_one("SELECT collapsed, updated_at FROM blocks"
                        " WHERE uid='uid_b2'")
    assert row is not None
    assert row["collapsed"] == 1                # the toggle did apply...
    assert row["updated_at"] == 1_000            # ...but not a "real" change
    assert db.select_one("SELECT updated_at FROM pages WHERE id=1")["updated_at"] == 1_000

    # contrast: a real edit on the same block/page DOES bump both.
    apply_batch(db, judge_batch(_batch(
        {"op": "update_text", "uid": "uid_b2", "text": "Papers (renamed)"},
    )), NOW)
    db.commit()
    assert db.select_one("SELECT updated_at FROM blocks WHERE uid='uid_b2'")["updated_at"] == NOW
    assert db.select_one("SELECT updated_at FROM pages WHERE id=1")["updated_at"] == NOW


def test_set_collapsed_still_journals_a_change_but_no_page_touch(db):
    # The AFTER UPDATE trigger fires on every column change regardless of
    # whether updated_at moved, so collapse-only batches still sync -- but
    # unlike update_text (test above), no page row is touched either.
    before = read(db, "SELECT COALESCE(MAX(seq), 0) FROM changes").fetchone()[0]
    apply_batch(db, judge_batch(_batch(
        {"op": "set_collapsed", "uid": "uid_b2", "collapsed": True},
    )), NOW)
    db.commit()
    rows = db.select("SELECT kind AS change_kind, entity_id FROM changes"
                     " WHERE seq > ?", (before,))
    assert ("block", "uid_b2") in {(r["change_kind"], r["entity_id"]) for r in rows}
    assert not any(r["change_kind"] == "page" for r in rows)


def test_create_broadcast_uses_the_stored_page_title(db):
    title = "Paper/Levels of AGI:\nthe Path to AGI"
    broadcast = apply_batch(db, judge_batch(_batch(
        {"op": "create", "uid": "titlecast1", "page_title": title,
         "parent_uid": None, "order_idx": 0, "text": "body text"},
    )), NOW).broadcast_ops

    assert broadcast == [{
        "op": "create",
        "uid": "titlecast1",
        "page_title": "Paper/Levels of AGI: the Path to AGI",
        "parent_uid": None,
        "order_idx": 0,
        "text": "body text",
        "heading": None,
        "view_type": None,
    }]


def test_create_page_broadcast_uses_the_stored_page_title(db):
    broadcast = apply_batch(db, judge_batch(_batch(
        {"op": "create_page", "page_title": "Paper/Levels of AGI:\nthe Path to AGI"},
    )), NOW).broadcast_ops

    assert broadcast == [{
        "op": "create_page",
        "page_title": "Paper/Levels of AGI: the Path to AGI",
    }]


def test_move_broadcast_uses_the_destination_page_title_after_apply(db):
    broadcast = apply_batch(db, judge_batch(_batch(
        {"op": "move", "uid": "uid_b4", "parent_uid": None,
         "order_idx": 0, "page_title": "Paper/Levels of AGI:\nthe Path to AGI"},
    )), NOW).broadcast_ops

    assert broadcast == [{
        "op": "move",
        "uid": "uid_b4",
        "parent_uid": None,
        "order_idx": 0,
        "page_title": "Paper/Levels of AGI: the Path to AGI",
    }]


@pytest.mark.parametrize(
    "op",
    [
        {
            "op": "create",
            "uid": "missingtitle1",
            "page_title": "Caller Create Spelling",
            "parent_uid": None,
            "order_idx": 0,
            "text": "body",
        },
        {"op": "create_page", "page_title": "Caller Page Spelling"},
        {
            "op": "move",
            "uid": "uid_b4",
            "parent_uid": None,
            "order_idx": 0,
            "page_title": "Caller Move Spelling",
        },
    ],
    ids=["create", "create_page", "resolved_move"],
)
def test_applied_page_broadcast_fails_closed_when_authoritative_title_is_missing(
        db, monkeypatch, op):
    """Mutation caught: fall back to op.model_dump() caller spelling."""
    broadcast = ops_apply._broadcast_op

    def with_no_page_row(db, op, ctx):
        db.execute("PRAGMA defer_foreign_keys = ON")
        db.execute("UPDATE pages SET id = id + 1000000")
        return broadcast(db, op, ctx)

    monkeypatch.setattr(ops_apply, "_broadcast_op", with_no_page_row)

    with pytest.raises(AssertionError, match="authoritative page title"):
        apply_batch(db, judge_batch(_batch(op)), NOW)


def test_same_page_move_broadcast_keeps_page_title_null(db):
    broadcast = apply_batch(db, judge_batch(_batch(
        {"op": "move", "uid": "uid_b3", "parent_uid": None, "order_idx": 0},
    )), NOW).broadcast_ops

    assert broadcast == [{
        "op": "move",
        "uid": "uid_b3",
        "parent_uid": None,
        "order_idx": 0,
        "page_title": None,
    }]


def test_move_cycle_against_db_chain(db):
    # child of uid_b2 is uid_b3; moving uid_b2 under uid_b3 is skipped
    result = apply_batch(db, judge_batch(_batch(
        {"op": "move", "uid": "uid_b2", "parent_uid": "uid_b3",
         "order_idx": 0})), NOW)
    assert [s.reason for s in result.skipped] == ["cycle"]
    assert result.broadcast_ops == []
    row = db.select_one("SELECT parent_uid, order_idx FROM blocks"
                     " WHERE uid = 'uid_b2'")
    assert (row["parent_uid"], row["order_idx"]) == (None, 1)


@pytest.mark.parametrize("depth", [100, 101, 102, 150])
def test_move_root_under_own_descendant_is_always_a_cycle(db, depth):
    # A move that would nest a hierarchy under its own descendant must be
    # caught at every depth, not just within the old 100-level cap: ancestry
    # traversal has to see the full chain to notice op.uid reappearing in it.
    # A skipped move is never judged against the depth cap.
    _seed_chain(db, "Machine Learning", depth)
    deepest = f"level{depth - 1}"
    result = apply_batch(db, judge_batch(_batch(
        {"op": "move", "uid": "level0", "parent_uid": deepest,
         "order_idx": 0})), NOW)
    assert [s.reason for s in result.skipped] == ["cycle"]
    assert db.select_one("SELECT parent_uid FROM blocks WHERE uid = 'level0'")["parent_uid"] is None


@pytest.mark.parametrize("depth", [100, 101, 102, 150])
def test_cross_page_move_updates_every_descendant(db, depth):
    # SetPageId must cover the whole subtree: a descendant left behind on the
    # source page after a cross-page move is silent corruption (its parent is
    # now on a different page than it is). The moved subtree is the tallest
    # a move may carry, MAX_OUTLINE_DEPTH levels, from a chain that deep or
    # deeper.
    _seed_chain(db, "Machine Learning", depth)
    top = depth - MAX_OUTLINE_DEPTH
    apply_batch(db, judge_batch(_batch(
        {"op": "move", "uid": f"level{top}", "parent_uid": None,
         "order_idx": 0, "page_title": "AI"})), NOW)
    db.commit()
    ai_page_id = db.select_one("SELECT id AS page_id FROM pages WHERE title='AI'")["page_id"]
    uids = [f"level{i}" for i in range(top, depth)]
    placeholders = ",".join("?" * len(uids))
    rows = db.select(f"SELECT uid, page_id FROM blocks WHERE uid IN ({placeholders})", uids)
    assert len(rows) == MAX_OUTLINE_DEPTH
    stranded = [r["uid"] for r in rows if r["page_id"] != ai_page_id]
    assert stranded == []


@pytest.mark.parametrize("depth", [100, 101, 102, 150])
@pytest.mark.parametrize("hashed", [False, True])
def test_delete_removes_entire_deep_subtree(db, depth, hashed, monkeypatch):
    # The cascade on blocks.parent_uid removes whatever the walk misses, and
    # the changes trigger fires for those rows too, so only the effect's uid
    # list shows whether the walk reached full depth.
    _seed_chain(db, "Machine Learning", depth)
    deletes = []
    execute = ops_apply._execute

    def recording_execute(db, eff, now_ms, **kwargs):
        if isinstance(eff, DeleteBlocks):
            deletes.append(eff.uids)
        return execute(db, eff, now_ms, **kwargs)

    monkeypatch.setattr(ops_apply, "_execute", recording_execute)
    op = {"op": "delete", "uid": "level0"}
    if hashed:
        op["base_subtree_hash"] = subtree_hash(
            (o["uid"], o["text"]) for o in _linear_chain("Machine Learning", depth))
    result = apply_batch(db, judge_batch(_batch(op)), NOW)
    db.commit()
    assert len(deletes) == 1
    assert sorted(deletes[0]) == sorted(f"level{i}" for i in range(depth))
    assert result.skipped == []
    remaining = read(db,
        "SELECT count(*) FROM blocks WHERE uid LIKE 'level%'").fetchone()[0]
    assert remaining == 0


def test_parent_chain_lists_the_block_then_its_ancestors_nearest_first(db):
    # The assistant card walks a block's ancestors up from its parent and
    # stops at the first it knows, so the order is part of the contract.
    apply_batch(db, judge_batch(_batch(*_linear_chain("Machine Learning", 5,
                                                      prefix="chain"))), NOW)
    db.commit()
    assert parent_chain(db, uid_of("chain4")) == tuple(
        uid_of(f"chain{i}") for i in range(4, -1, -1))


def test_parent_chain_and_subtree_terminate_on_preexisting_cycle(db):
    # ops skips any move that would CREATE a cycle, but a corrupted DB
    # could already contain one (e.g. from before this fix, or manual
    # tampering). The traversal guard must be what stops recursion in that
    # case, not the depth cap this bug removed -- an unguarded recursive CTE
    # over a real cycle never terminates on its own. Exercised directly on
    # the two traversal functions so a regressed guard fails this test
    # (finite-but-wrong, or a hang) rather than being masked by any caller.
    apply_batch(db, judge_batch(_batch(*_linear_chain("Machine Learning", 5, prefix="cycle"))),
               NOW)
    db.commit()
    # Close the chain into a cycle by hand: ops_core's plan_op would skip
    # this as a MoveOp, so go straight to SQL to manufacture the corruption.
    db.execute("UPDATE blocks SET parent_uid = 'cycle4' WHERE uid = 'cycle0'")
    db.commit()
    expected = {"cycle0", "cycle1", "cycle2", "cycle3", "cycle4"}

    chain = parent_chain(db, uid_of("cycle4"))
    assert set(chain) == expected
    assert len(chain) == len(expected)          # no duplicate re-walks

    subtree = _subtree_deepest_first(db, uid_of("cycle0"))
    assert set(subtree) == expected
    assert len(subtree) == len(expected)


def test_subtree_rows_is_deepest_first_with_columns(db):
    # One query reads what both the hash and the conflict copies need:
    # every block of the subtree with its parent, position and text,
    # children before parents like _subtree_deepest_first.
    apply_batch(db, judge_batch(_batch(
        {"op": "create", "uid": "rows_c1", "page_title": "Machine Learning",
         "parent_uid": "uid_b2", "order_idx": 1, "text": "second child"},
        {"op": "create", "uid": "rows_g1", "page_title": "Machine Learning",
         "parent_uid": "uid_b3", "order_idx": 0, "text": "grandchild"},
    )), NOW)
    db.commit()
    rows = subtree_rows(db, uid_of("uid_b2"))
    assert rows[0] == SubtreeRow(uid_of("rows_g1"), uid_of("uid_b3"), order_idx_of(0),
                                 "grandchild")
    assert set(rows[1:3]) == {
        SubtreeRow(uid_of("uid_b3"), uid_of("uid_b2"), order_idx_of(0),
                   "[[Attention Is All You Need]] is a [[Paper]]"),
        SubtreeRow(uid_of("rows_c1"), uid_of("uid_b2"), order_idx_of(1),
                   "second child")}
    assert rows[3] == SubtreeRow(uid_of("uid_b2"), None, order_idx_of(1), "Papers")
    assert (sorted(r.uid for r in rows)
            == sorted(_subtree_deepest_first(db, uid_of("uid_b2"))))
    assert subtree_rows(db, uid_of("no_such_uid")) == ()


def test_subtree_rows_terminates_on_preexisting_cycle(db):
    apply_batch(db, judge_batch(_batch(*_linear_chain("Machine Learning", 5, prefix="cycrow"))),
                NOW)
    db.commit()
    db.execute("UPDATE blocks SET parent_uid = 'cycrow4' WHERE uid = 'cycrow0'")
    db.commit()
    rows = subtree_rows(db, uid_of("cycrow0"))
    assert sorted(r.uid for r in rows) == [f"cycrow{i}" for i in range(5)]


def test_diverged_delete_of_a_preexisting_cycle_copies_each_block_once(db):
    # corrupted data must not turn a guarded delete into a crash or a
    # runaway walk: the root is the walk's start, never its own descendant
    apply_batch(db, judge_batch(_batch(*_linear_chain("Machine Learning", 3, prefix="cycdel"))),
                NOW)
    db.commit()
    db.execute("UPDATE blocks SET parent_uid = 'cycdel2' WHERE uid = 'cycdel0'")
    db.commit()
    apply_batch(db, judge_batch(_batch({"op": "delete", "uid": "cycdel0",
                            "base_subtree_hash": sha_of("0" * 64)})), NOW)
    db.commit()
    assert read(db, "SELECT count(*) FROM blocks WHERE uid IN"
                    " ('cycdel0', 'cycdel1', 'cycdel2')").fetchone()[0] == 0
    copies = db.select(
        "SELECT b.text FROM blocks b JOIN pages p ON p.id = b.page_id"
        " WHERE p.title = ? AND b.text IN ('n0', 'n1', 'n2')",
        (NOW_DAY,))
    assert sorted(r["text"] for r in copies) == ["n0", "n1", "n2"]


def test_diverged_delete_mints_header_then_root_then_descendants(
        db, monkeypatch):
    # header and root entry come from _conflict_landing (header first, as
    # every conflict path mints them); one uid per descendant follows, in
    # the deepest-first order of the subtree's rows
    apply_batch(db, judge_batch(_batch(
        {"op": "create", "uid": "mint_c2", "page_title": "Machine Learning",
         "parent_uid": "uid_b2", "order_idx": 1, "text": "second child"},
    )), NOW)
    db.commit()
    minted = iter(["hdrmint00001", "rootmint0001", "descmint0001",
                   "descmint0002"])
    monkeypatch.setattr(secrets, "token_urlsafe",
                        lambda n: next(minted))
    op = DeleteOp(op="delete", uid=uid_of("uid_b2"),
                  base_subtree_hash=sha_of("0" * 64))
    ctx = ops_apply._context_for(db, op, NOW, client_id=client_id_of("c1"), replay=_replay(),
                                 canonical=title_reader(db))
    assert isinstance(ctx, ops_core.DeleteConflictContext)
    assert isinstance(ctx.landing.header, ops_core.FreshHeader)
    assert ctx.landing.header.uid == "hdrmint00001"
    assert ctx.landing.entry_uid == "rootmint0001"
    non_root = [r.uid for r in ctx.rows if r.uid != "uid_b2"]
    assert dict(ctx.copy_uids) == dict(zip(
        non_root, ["descmint0001", "descmint0002"], strict=True))


def test_set_heading_updates_and_clears(db):
    apply_batch(db, judge_batch(_batch(
        {"op": "set_heading", "uid": "uid_b2", "heading": 1},
    )), NOW)
    db.commit()
    assert db.select_one("SELECT heading FROM blocks WHERE uid='uid_b2'")["heading"] == 1
    apply_batch(db, judge_batch(_batch(
        {"op": "set_heading", "uid": "uid_b2", "heading": None},
    )), NOW)
    db.commit()
    assert db.select_one("SELECT heading FROM blocks WHERE uid='uid_b2'")["heading"] is None


def test_set_view_type_updates_metadata_without_changing_block_state(db):
    before = db.select_one("SELECT text, parent_uid, order_idx, collapsed FROM blocks"
        " WHERE uid='uid_b2'")
    apply_batch(db, judge_batch(_batch(
        {"op": "set_view_type", "uid": "uid_b2", "view_type": "numbered"},
    )), NOW)
    db.commit()
    row = db.select_one("SELECT text, parent_uid, order_idx, collapsed, view_type FROM blocks"
        " WHERE uid='uid_b2'")
    assert {key: row[key] for key in before} == before
    assert row["view_type"] == "numbered"


def test_conflict_uids_retry_until_alphanumeric_first_char(db, monkeypatch):
    # The server mints fresh uids for the conflict header and its child the
    # same way the CLI mints uids for new blocks; a leading '-' or '_' would
    # make either unaddressable via a bare CLI argument.
    candidates = iter(["-leadingdash1", "goodheader12",
                       "_underscore12", "goodchild123"])
    monkeypatch.setattr(secrets, "token_urlsafe",
                        lambda n: next(candidates))
    apply_batch(db, judge_batch(_batch(
        {"op": "update_text", "uid": "uid_b1", "text": "offline edit",
         "base_text_hash": text_hash("some stale base")},
    )), NOW)
    db.commit()
    child = db.select_one("SELECT b.uid, b.parent_uid FROM blocks b JOIN pages p"
        " ON p.id = b.page_id WHERE b.text = 'Tags:: #AI' AND p.title = ?", (NOW_DAY,))
    assert (child["uid"], child["parent_uid"]) == ("goodchild123",
                                                   "goodheader12")


@pytest.mark.parametrize(
    ("op", "source", "title_text"),
    [
        (
            {"op": "create_page", "page_title": "New #Old"},
            "page_title",
            "New #Old",
        ),
        (
            {"op": "create", "uid": "syntax01", "page_title": "New #Old",
             "parent_uid": None, "order_idx": 0, "text": "plain"},
            "page_title",
            "New #Old",
        ),
        (
            {"op": "move", "uid": "uid_b4", "parent_uid": None,
             "order_idx": 0, "page_title": "New #Old"},
            "page_title",
            "New #Old",
        ),
        (
            {"op": "create", "uid": "syntax02", "page_title": "AI",
             "parent_uid": None, "order_idx": 0,
             "text": "[[Safe Ref]] then [[New #Old]]"},
            "reference",
            "New #Old",
        ),
        (
            {"op": "update_text", "uid": "uid_b4",
             "text": "[[Safe Ref]] then [[New #Old]]"},
            "reference",
            "New #Old",
        ),
    ],
    ids=["create_page", "create", "move", "create_ref", "update_ref"],
)
def test_find_op_title_violation_covers_every_title_source(
        op, source, title_text):
    violation = ops_core.find_op_title_violation(_batch(op).ops)

    assert violation is not None
    assert (
        violation.op_index,
        violation.source,
        violation.title,
        violation.reason,
    ) == (0, source, title_text, "forbidden_syntax")


def test_find_op_title_violation_checks_explicit_title_before_text_refs():
    violation = ops_core.find_op_title_violation(_batch(
        {"op": "create", "uid": "syntax03", "page_title": "Bad #Page",
         "parent_uid": None, "order_idx": 0, "text": "[[Bad #Ref]]"},
    ).ops)

    assert violation is not None
    assert (violation.source, violation.title) == ("page_title", "Bad #Page")


def test_find_op_title_violation_rejects_outer_nested_ref_first():
    violation = ops_core.find_op_title_violation(_batch(
        {"op": "create", "uid": "syntax04", "page_title": "AI",
         "parent_uid": None, "order_idx": 0,
         "text": "[[Outer [[New #Old]]]]"},
    ).ops)

    assert violation is not None
    assert (violation.source, violation.title) == (
        "reference",
        "Outer [[New #Old]]",
    )


def test_apply_batch_preflights_every_op_before_context_or_mutation(db):
    before = {
        "pages": db.select("SELECT id AS page_id, title, created_at, updated_at FROM pages ORDER BY id"),
        "blocks": db.select("SELECT * FROM blocks ORDER BY uid"),
        "refs": db.select("SELECT src_block_uid, target_page_id, kind AS ref_kind FROM refs ORDER BY 1, 2, 3"),
        "changes": db.select(
            "SELECT seq, kind AS change_kind, entity_id, deleted,"
            " page_id AS change_page_id FROM changes ORDER BY seq"),
    }

    with pytest.raises(OpError) as exc:
        apply_batch(db, judge_batch(_batch(
            {"op": "create", "uid": "atomicgood1",
             "page_title": "Atomic First Page", "parent_uid": None,
             "order_idx": 0, "text": "[[Atomic Safe Ref]]"},
            {"op": "update_text", "uid": "uid_b4",
             "text": "[[New #Old]]"},
        )), NOW)

    assert (exc.value.index, exc.value.reason) == (
        1,
        "unsupported reference title syntax: 'New #Old'",
    )
    after = {
        "pages": db.select("SELECT id AS page_id, title, created_at, updated_at FROM pages ORDER BY id"),
        "blocks": db.select("SELECT * FROM blocks ORDER BY uid"),
        "refs": db.select("SELECT src_block_uid, target_page_id, kind AS ref_kind FROM refs ORDER BY 1, 2, 3"),
        "changes": db.select(
            "SELECT seq, kind AS change_kind, entity_id, deleted,"
            " page_id AS change_page_id FROM changes ORDER BY seq"),
    }
    assert after == before


def test_op_error_index_reports_failing_op(db):
    with pytest.raises(OpError) as e:
        apply_batch(db, judge_batch(_batch(
            {"op": "set_collapsed", "uid": "uid_b2", "collapsed": True},
            {"op": "create", "uid": "uid_b1", "page_title": "AI",
             "order_idx": 0, "text": "dup"},  # uid exists
        )), NOW)
    assert e.value.index == 1
    db.rollback()
    assert db.select_one("SELECT collapsed FROM blocks WHERE uid='uid_b2'")["collapsed"] == 0  # rollback undid op 0


# --- replaying recorded rename/merge rewrites ------------------------------


def _rewrite_chain(steps: int) -> tuple[replay_core.BlockRewrite, ...]:
    """Records for `steps` successive renames of one block's only ref:
    "[[T0]]" -> "[[T1]]" -> ... Newest first, as the shell orders them."""
    records = []
    text = "[[T0]]"
    for i in range(steps):
        after = f"[[T{i + 1}]]"
        records.append(replay_core.BlockRewrite(
            base_hash=text_hash(text), after_hash=text_hash(after),
            old_text=f"T{i}", new_text=f"T{i + 1}"))
        text = after
    return tuple(reversed(records))


def test_replay_follows_a_chain_of_records_up_to_the_cap():
    cap = replay_core.MAX_REPLAYED_REWRITES
    for steps, kind in ((cap, "clean"), (cap + 2, "conflict")):
        outcome = classify("[[T0]] edited", text_hash("[[T0]]"),
                           f"[[T{steps}]]", _rewrite_chain(steps),
                           normalize_title)
        assert (outcome.kind, outcome.text) == (kind, f"[[T{cap}]] edited")


def test_replay_rewrites_a_padded_spelling_that_canonicalises_to_the_old_title():
    rewrites = (replay_core.BlockRewrite(
        base_hash=text_hash("[[Old]]"), after_hash=text_hash("[[New]]"),
        old_text="Old", new_text="New"),)

    outcome = classify(
        "[[ Old ]] edited", text_hash("[[Old]]"), "[[New]]", rewrites,
        lambda raw: normalize_title(raw).strip(" "))

    assert (outcome.kind, outcome.text) == ("clean", "[[New]] edited")


def test_replay_leaves_an_unrecorded_base_hash_untouched():
    stale = text_hash("never rewritten")

    for rows in (_rewrite_chain(3), ()):
        outcome = classify("[[T0]] edited", stale, "[[T3]]", rows,
                           normalize_title)
        assert (outcome.kind, outcome.text) == ("conflict", "[[T0]] edited")


def test_replay_ignores_an_inline_record_whose_key_is_no_uid():
    before, after = "[[Gone]] ((abc123def))", "Gone copy"
    record = replay_core.BlockRewrite(
        base_hash=text_hash(before), after_hash=text_hash(after),
        old_text="not a uid", new_text="copy", kind="inline")

    outcome = classify(before, text_hash(before), after, (record,),
                       normalize_title)
    assert (outcome.kind, outcome.text) == ("clean", before)


def test_clean_edit_with_block_rewrites_does_not_create_daily_page(
        db, seeded_config):
    # A block with recorded rename rewrites still applies cleanly when the
    # replayed edit matches the live text's hash -- having block_rewrites at
    # all must not force paying for today's daily page.
    t0, t1 = "see [[Old]] page", "see [[New]] page"
    db.execute(
        "INSERT INTO blocks(uid, page_id, parent_uid, order_idx, text,"
        " heading, collapsed, created_at, updated_at)"
        " VALUES (?,?,?,?,?,?,0,?,?)",
        ("rew_uid1", 1, None, 99, t1, None, NOW, NOW))
    db.commit()
    store_rewrites(seeded_config, [(uid_of("rew_uid1"), step_row(
        text_hash(t0), text_hash(t1), 0, 1, "Old", "New"))],
        [renamed(1, "Old", "New")])

    apply_batch(db, judge_batch(_batch(
        {"op": "update_text", "uid": "rew_uid1",
         "text": "see [[Old]] page plus extra",
         "base_text_hash": text_hash(t0)},
    )), NOW)
    db.commit()

    assert db.select_one("SELECT text FROM blocks WHERE uid='rew_uid1'")["text"] == "see [[New]] page plus extra"
    day = NOW_DAY
    assert db.select_one("SELECT id AS page_id FROM pages WHERE title = ?", (day,)) is None


def _flag_reads(db, op) -> int:
    seen: list[str] = []
    trace(db, seen.append)
    apply_batch(db, judge_batch(_batch(op)), NOW)
    trace(db, None)
    return sum("sync_meta" in sql and "SELECT" in sql for sql in seen)


def _title_flag_reads(db, *ops) -> int:
    seen: list[str] = []
    trace(db, seen.append)
    apply_batch(db, judge_batch(_batch(*ops)), NOW)
    trace(db, None)
    return sum("plain_space_title_canonicalization" in sql
               and "SELECT" in sql for sql in seen)


def test_a_batch_reads_the_title_flag_once(db):
    # A new page, two links to index, a conflict landing on today's daily
    # page with its header's links, and an orphan edit's page hint: every
    # title the batch resolves goes through the one reader it took first.
    reads = _title_flag_reads(
        db,
        {"op": "create", "uid": "flag_c1", "page_title": "Flag Once Page",
         "order_idx": 0, "text": "[[Flag A]] and [[Flag B]]"},
        {"op": "update_text", "uid": "uid_b6", "text": "mine",
         "base_text_hash": text_hash("stale")},
        {"op": "update_text", "uid": "flag_gone1", "text": "lost",
         "page_title": "Machine Learning"})
    db.commit()
    assert db.select_one(
        "SELECT count(*) AS n FROM pages WHERE title = ?", (NOW_DAY,)
    )["n"] == 1
    assert reads == 1


def test_a_batch_that_resolves_no_title_reads_the_flag_once(db):
    # The reader is taken before the first op, so a batch that resolves no
    # title pays one indexed read for it too.
    assert _title_flag_reads(db, {"op": "set_collapsed", "uid": "uid_b1",
                                  "collapsed": True}) == 1


def _rewritten_block(db, config, uid: BlockUid, t0, t1, event):
    db.execute(
        "INSERT INTO blocks(uid, page_id, parent_uid, order_idx, text,"
        " heading, collapsed, created_at, updated_at)"
        " VALUES (?,?,?,?,?,?,0,?,?)", (uid, 1, None, 99, t1, None, NOW, NOW))
    db.commit()
    store_rewrites(config, [(uid, step_row(
        text_hash(t0), text_hash(t1), event.seq - 1, event.seq))], [event])


def test_replay_reads_the_title_flag_no_more_often_for_a_delete_than_a_rename(
        db, seeded_config):
    # the unlink replay's one flag read serves both the classification and
    # the rewrite rows, so it costs no more than the rename path's reads
    _rewritten_block(db, seeded_config, uid_of("rew_ren1"), "see [[Old]]",
                     "see [[New]]", renamed(1, "Old", "New"))
    _rewritten_block(db, seeded_config, uid_of("rew_del1"), "see [[Off]]",
                     "see Off", deleted(2, "Off"))
    rename = _flag_reads(db, {
        "op": "update_text", "uid": "rew_ren1", "text": "see [[Old]] x",
        "base_text_hash": text_hash("see [[Old]]")})
    delete = _flag_reads(db, {
        "op": "update_text", "uid": "rew_del1", "text": "see [[Off]] x",
        "base_text_hash": text_hash("see [[Off]]")})

    assert [r["text"] for r in db.select(
        "SELECT text FROM blocks WHERE uid LIKE 'rew_%' ORDER BY uid")] == [
        "see Off x", "see [[New]] x"]
    assert delete <= rename


def test_stale_hash_identical_text_does_not_create_daily_page(db):
    # Device 2 pushes text device 1 already synced, under a stale base
    # hash -- identical, never a conflict, so no daily page gets
    # created for it.
    apply_batch(db, judge_batch(_batch(
        {"op": "update_text", "uid": "uid_b1", "text": "Tags:: #AI",
         "base_text_hash": text_hash("something else entirely")},
    )), NOW)
    db.commit()

    assert db.select_one("SELECT text FROM blocks WHERE uid='uid_b1'")["text"] == "Tags:: #AI"
    day = NOW_DAY
    assert db.select_one("SELECT id AS page_id FROM pages WHERE title = ?", (day,)) is None


def test_second_conflict_same_day_reuses_header_and_mints_no_stray_conflict_uid(
        db, monkeypatch):
    # A real conflict still lands exactly as before (header + child under
    # today's daily page); a second conflict on the same block the same day
    # must append under the *existing* header rather than minting another
    # one, and must not mint a conflict_uid it never uses.
    uids = iter(["headerabc123", "childabc1234", "childdef5678",
                "unusedghij12"])
    monkeypatch.setattr(secrets, "token_urlsafe",
                        lambda n: next(uids))

    apply_batch(db, judge_batch(_batch(
        {"op": "update_text", "uid": "uid_b1", "text": "offline edit 1",
         "base_text_hash": text_hash("stale base 1")},
    )), NOW)
    db.commit()
    apply_batch(db, judge_batch(_batch(
        {"op": "update_text", "uid": "uid_b1", "text": "offline edit 2",
         "base_text_hash": text_hash("stale base 2")},
    )), NOW)
    db.commit()

    # exactly 3 uids consumed: a header + child for the first conflict, a
    # child only for the second -- the 4th candidate is never drawn.
    assert next(uids) == "unusedghij12"

    header_uid = db.select_one("SELECT header_uid FROM conflict_headers WHERE target_uid='uid_b1'")["header_uid"]
    assert header_uid == "headerabc123"
    children = db.select(
        "SELECT text FROM blocks WHERE parent_uid = ? ORDER BY order_idx",
        (header_uid,))
    assert [r["text"] for r in children] == ["Tags:: #AI", "offline edit 1"]
    assert db.select_one("SELECT text FROM blocks WHERE uid='uid_b1'")["text"] == "offline edit 2"


def test_replay_applies_one_multi_title_rewrite_as_a_single_step():
    """The title migration rewrites several titles in one block at once, so
    its records share before/after hashes and must be replayed as one map --
    applied one at a time, the second would no longer match."""
    before, after = "[[A]] and [[B]]", "[[A2]] and [[B2]]"
    records = tuple(
        replay_core.BlockRewrite(text_hash(before), text_hash(after), old, new)
        for old, new in (("A", "A2"), ("B", "B2")))

    outcome = classify("[[A]] and [[B]] edited", text_hash(before), after,
                       records, normalize_title)
    assert (outcome.kind, outcome.text) == ("clean",
                                            "[[A2]] and [[B2]] edited")


# --- ops on missing blocks ---------------------------------------------------


def _journal_rows_since(db, seq: SyncSeq):
    return [(r["entity_id"], r["deleted"]) for r in db.select(
        "SELECT entity_id, deleted FROM changes WHERE seq > ? AND kind = 'block'"
        " ORDER BY seq", (seq,))]


def _max_seq(db):
    return read(db, "SELECT COALESCE(MAX(seq), 0) FROM changes").fetchone()[0]


def test_skipped_ops_are_not_broadcast_as_applied(db):
    result = apply_batch(db, judge_batch(_batch(
        {"op": "set_collapsed", "uid": "ghost_bc1", "collapsed": True},
        {"op": "move", "uid": "ghost_bc1", "parent_uid": None,
         "order_idx": 0},
        {"op": "update_text", "uid": "ghost_bc1", "text": "lost"},
        {"op": "create", "uid": "ghost_bc2", "page_title": "AI",
         "parent_uid": "ghost_bc1", "order_idx": 0, "text": "child"},
        {"op": "move", "uid": "uid_b3", "parent_uid": "ghost_bc1",
         "order_idx": 0},
        {"op": "set_collapsed", "uid": "uid_b2", "collapsed": True},
    )), NOW)
    # only the op that actually applied reaches other tabs; they pick up
    # the daily-note entries through the changes feed
    assert result.broadcast_ops == [{"op": "set_collapsed", "uid": "uid_b2",
                                     "collapsed": True}]
    assert [(s.index, s.op, s.uid, s.reason)
            for s in result.skipped] == [
        (0, "set_collapsed", "ghost_bc1", "block_not_found"),
        (1, "move", "ghost_bc1", "block_not_found"),
        (2, "update_text", "ghost_bc1", "block_not_found"),
        (3, "create", "ghost_bc2", "parent_not_found"),
        (4, "move", "uid_b3", "parent_not_found")]


def test_noop_batch_journals_the_ghost_without_a_daily_page(db):
    before = _max_seq(db)
    apply_batch(db, judge_batch(_batch(
        {"op": "set_collapsed", "uid": "ghost_nb1", "collapsed": True},
        {"op": "delete", "uid": "ghost_nb2"},
    )), NOW)
    db.commit()
    assert _journal_rows_since(db, before) == [("ghost_nb1", 1)]
    day = NOW_DAY
    assert db.select_one("SELECT id AS page_id FROM pages WHERE title = ?", (day,)) is None


def test_move_to_missing_parent_journals_the_live_block_and_the_parent(db):
    before = _max_seq(db)
    apply_batch(db, judge_batch(_batch(
        {"op": "move", "uid": "uid_b3", "parent_uid": "ghost_mp1",
         "order_idx": 0},
    )), NOW)
    db.commit()
    rows = _journal_rows_since(db, before)
    assert rows[0] == ("ghost_mp1", 1)   # the tombstone leads
    assert rows[-1] == ("uid_b3", 0)
    row = db.select_one("SELECT parent_uid, order_idx FROM blocks"
                     " WHERE uid = 'uid_b3'")
    assert (row["parent_uid"], row["order_idx"]) == ("uid_b2", 0)


# --- concurrent structure edits ---------------------------------------------
#
# Another device reshaped the tree after these ops were queued. A create or
# move under a live parent follows the parent to its current page; a move
# that would nest a block under its own descendant is skipped with a note.

def _page_id(db, title_text: str):
    row = db.select_one("SELECT id AS page_id FROM pages WHERE title = ?", (title_text,))
    return row["page_id"] if row is not None else None


def test_create_under_a_parent_on_another_page_follows_the_parent(db):
    before = _max_seq(db)
    result = apply_batch(db, judge_batch(_batch(
        # uid_b6 lives on AI (page 2); the create was queued for a page the
        # parent has since left, which does not exist here any more
        {"op": "create", "uid": "follow_c1", "page_title": "Stale Page",
         "parent_uid": "uid_b6", "order_idx": 0, "text": "typed child"},
    )), NOW)
    db.commit()
    row = db.select_one("SELECT page_id, parent_uid FROM blocks"
                     " WHERE uid = 'follow_c1'")
    assert (row["page_id"], row["parent_uid"]) == (2, "uid_b6")
    assert result.skipped == []
    # other tabs place it by the page it really landed on
    assert result.broadcast_ops[0]["page_title"] == "AI"
    # the stale title resolves nothing: no page is created for it
    assert _page_id(db, "Stale Page") is None
    # the insert trigger journals the block, so the feed ships its real row
    assert ("follow_c1", 0) in _journal_rows_since(db, before)


def test_move_with_a_stale_page_title_follows_the_parent(db):
    result = apply_batch(db, judge_batch(_batch(
        # uid_b4 is on page 3; uid_b6 is on AI (page 2), not "Stale Page"
        {"op": "move", "uid": "uid_b4", "parent_uid": "uid_b6",
         "order_idx": 0, "page_title": "Stale Page"},
    )), NOW)
    db.commit()
    row = db.select_one("SELECT page_id, parent_uid FROM blocks"
                     " WHERE uid = 'uid_b4'")
    assert (row["page_id"], row["parent_uid"]) == (2, "uid_b6")
    assert result.skipped == []
    assert result.broadcast_ops[0]["page_title"] == "AI"
    assert _page_id(db, "Stale Page") is None


def test_cycle_move_journals_the_moved_subtree_and_creates_no_page(db):
    before = _max_seq(db)
    result = apply_batch(db, judge_batch(_batch(
        {"op": "move", "uid": "uid_b2", "parent_uid": "uid_b3",
         "order_idx": 0, "page_title": "Stale Page"},
        {"op": "set_collapsed", "uid": "uid_b1", "collapsed": True},
    )), NOW)
    db.commit()
    # the rest of the batch applies and is the only op broadcast
    assert result.broadcast_ops == [{"op": "set_collapsed", "uid": "uid_b1",
                                     "collapsed": True}]
    assert [s.model_dump() for s in result.skipped] == [{
        "index": 0, "op": "move", "uid": "uid_b2", "reason": "cycle",
        "note_page": NOW_DAY}]
    rows = _journal_rows_since(db, before)
    # every row of the moved subtree ships live, root first; nothing is
    # tombstoned, since nothing is gone
    assert rows.index(("uid_b2", 0)) < rows.index(("uid_b3", 0))
    assert all(deleted == 0 for _, deleted in rows)
    assert _page_id(db, "Stale Page") is None


_B6_TEXT = "AI overview mentions Machine Learning in plain text"
_B2_SUBTREE_HASH = subtree_hash([
    ("uid_b2", "Papers"),
    ("uid_b3", "[[Attention Is All You Need]] is a [[Paper]]")])
_GHOST = uid_of("ghost99")
_GHOST_PARENT = uid_of("ghost_p1")


def _edit(uid: BlockUid, text: str, base: str | None = None) -> UpdateTextOp:
    return UpdateTextOp(op="update_text", uid=uid, text=text,
                        base_text_hash=None if base is None else text_hash(base))


def _create(uid_text: str, text: str = "t", parent: BlockUid | None = None) -> CreateOp:
    return CreateOp(op="create", uid=uid_of(uid_text), page_title=raw_title_of("AI"),
                    parent_uid=parent, order_idx=order_idx_of(0), text=text)


def _move(uid: BlockUid, parent: BlockUid | None) -> MoveOp:
    return MoveOp(op="move", uid=uid, parent_uid=parent, order_idx=order_idx_of(0))


@pytest.mark.parametrize("op, context, detail", [
    (CreatePageOp(op="create_page", page_title=raw_title_of("Fresh")),
     "PageContext", None),
    (_create("new_u1"), "CreateContext", False),
    (_create("new_u1", parent=uid_of("uid_b2")), "CreateContext", False),
    (_create("uid_b1", parent=_GHOST_PARENT), "CreateContext", True),
    (_create("new_u1", parent=_GHOST_PARENT), "LandedSkipContext", "diverted_create"),
    (_create("new_u1", text=" ", parent=_GHOST_PARENT), "SkipContext", "diverted_create"),
    (_move(uid_of("uid_b3"), None), "MoveContext", None),
    (_move(uid_of("uid_b3"), uid_of("uid_b6")), "MoveContext", None),
    (_move(uid_of("uid_b2"), uid_of("uid_b3")), "StuckMoveContext", "move_cycle"),
    (_move(uid_of("uid_b2"), _GHOST_PARENT), "StuckMoveContext", "move_parent_missing"),
    (_move(_GHOST, None), "LandedSkipContext", "orphan_structural"),
    (DeleteOp(op="delete", uid=uid_of("uid_b2")), "DeleteContext", None),
    (DeleteOp(op="delete", uid=uid_of("uid_b2"), base_subtree_hash=_B2_SUBTREE_HASH),
     "DeleteContext", None),
    (DeleteOp(op="delete", uid=uid_of("uid_b2"), base_subtree_hash=sha_of("0" * 64)),
     "DeleteConflictContext", None),
    (DeleteOp(op="delete", uid=uid_of("uid_b2"), copy_unless="made_here"),
     "DeleteConflictContext", None),
    (DeleteOp(op="delete", uid=_GHOST), "SkipContext", "noop"),
    (SetCollapsedOp(op="set_collapsed", uid=uid_of("uid_b2"), collapsed=True),
     "BlockContext", None),
    (SetCollapsedOp(op="set_collapsed", uid=_GHOST, collapsed=True),
     "SkipContext", "noop"),
    (SetHeadingOp(op="set_heading", uid=uid_of("uid_b2"), heading=1),
     "BlockContext", None),
    (SetHeadingOp(op="set_heading", uid=_GHOST, heading=1),
     "LandedSkipContext", "orphan_structural"),
    (SetViewTypeOp(op="set_view_type", uid=_GHOST, view_type="numbered"),
     "LandedSkipContext", "orphan_structural"),
    (_edit(uid_of("uid_b6"), "plain"), "PlainEditContext", None),
    (_edit(uid_of("uid_b6"), "clean", base=_B6_TEXT), "TextEditContext", "clean"),
    (_edit(uid_of("uid_b6"), _B6_TEXT, base="stale"), "TextEditContext", "identical"),
    (_edit(uid_of("uid_b6"), "mine", base="stale"), "TextConflictContext",
     "conflict"),
    (_edit(_GHOST, "lost"), "LandedSkipContext", "orphan_edit"),
    (_edit(_GHOST, " "), "SkipContext", "orphan_edit"),
])
def test_context_for_picks_the_context_its_classification_calls_for(
        db, op, context, detail):
    # The planner trusts the context type; this pins the shell's choice of
    # it for every way an op can plan. `detail` is the skip kind, the text
    # edit outcome, or whether a create's uid is taken.
    parsed = _batch(op).ops[0]
    ctx = ops_apply._context_for(db, parsed, NOW, client_id=client_id_of("c1"), replay=_replay(),
                                 canonical=title_reader(db))
    assert type(ctx).__name__ == context
    if isinstance(ctx, ops_core.SKIPPED_CONTEXTS):
        assert ctx.skip.kind == detail
    elif isinstance(ctx, ops_core.HASHED_EDIT_CONTEXTS):
        assert ctx.outcome.kind == detail
    elif isinstance(ctx, ops_core.CreateContext):
        assert ctx.uid_taken is detail


def test_skipped_contexts_are_exactly_the_skipped_context_union():
    # apply_batch reports an op as skipped by isinstance against this tuple;
    # a Union member missing from it would be broadcast as applied instead
    assert set(ops_core.SKIPPED_CONTEXTS) == set(get_args(ops_core.SkippedContext))


def test_hashed_edit_contexts_are_exactly_the_hashed_edit_union():
    # apply_batch charges an op's replay by isinstance against this tuple;
    # a Union member missing from it would replay for free
    assert set(ops_core.HASHED_EDIT_CONTEXTS) == set(
        get_args(ops_core.HashedEditContext))


def test_the_older_events_load_for_what_the_batchs_own_leave_out(
        db, seeded_config):
    # A batch holds the events past its `seen_seq`. A text as old as that
    # needs no more, but a copy of that position needs the delete at it.
    store_rewrites(seeded_config, [], [deleted(5, "Gone"),
                                       renamed(7, "Old", "New")])

    def replay():
        return ops_apply.BatchReplay(
            100, PageEvents([renamed(7, "Old", "New")]), seq_of(5), seq_of(9))

    for low, copied, loads in ((5, None, False), (6, 6, False),
                               (5, 5, True), (4, None, True), (6, 4, True)):
        events = replay().events_from(
            db, seq_of(low), None if copied is None else seq_of(copied))
        assert events.deleted_at(seq_of(5)) == ("Gone" if loads else None), (
            low, copied)
        assert events.any_after(seq_of(6))


def test_a_read_that_stops_at_the_budget_spends_the_rest(db, seeded_config):
    # or each later edit of a batch would measure as many rows again
    uid, base = uid_of("rew_many1"), text_hash("a")
    store_rewrites(seeded_config, [
        (uid, step_row(base, text_hash(f"b{i}"), 0, 1)) for i in range(9)])
    replay = ops_apply.BatchReplay(5 * replay_core.ROW_CHARS)
    walk = replay.walk(db, uid, base, text_hash("current"))
    assert walk.blind
    assert replay.allowance == 0


def test_the_replay_allowance_falls_in_one_place():
    # Every debit of a batch's replay budget goes through
    # `BatchReplay.charge`, so what a batch is charged is read in one place.
    tree = ast.parse(Path(ops_apply.__file__).read_text())
    owners: dict[int, str] = {}
    for cls in ast.walk(tree):
        if isinstance(cls, ast.ClassDef):
            for fn in cls.body:
                if isinstance(fn, ast.FunctionDef):
                    for node in ast.walk(fn):
                        owners[id(node)] = f"{cls.name}.{fn.name}"
    for fn in ast.walk(tree):
        if isinstance(fn, ast.FunctionDef):
            for node in ast.walk(fn):
                owners.setdefault(id(node), fn.name)
    debits = []
    for node in ast.walk(tree):
        if isinstance(node, ast.Assign):
            targets = node.targets
        elif isinstance(node, (ast.AugAssign, ast.AnnAssign)):
            targets = [node.target]
        else:
            continue
        for target in targets:
            for part in ast.walk(target):
                if isinstance(part, ast.Attribute) and part.attr == "allowance":
                    debits.append(
                        f"{owners.get(id(node), '<module>')}:{node.lineno}")
    assert debits and all(d.startswith("BatchReplay.charge:")
                          for d in debits), debits


def test_conflict_landing_uses_the_batch_clock(db):
    # The batch waited on the write lock across midnight: its now_ms is the
    # evening before, the wall clock already the next morning. The conflict
    # entry lands on the day of now_ms, the day the batch is stamped with.
    import time_machine
    evening = datetime(2026, 3, 10, 23, 59, 59).astimezone()
    morning = datetime(2026, 3, 11, 0, 0, 5).astimezone()
    now_ms = int(evening.timestamp() * 1000)
    with time_machine.travel(morning, tick=False):
        apply_batch(db, judge_batch(_batch(
            {"op": "update_text", "uid": "uid_b1", "text": "offline edit",
             "base_text_hash": text_hash("stale base")},
        )), now_ms)
        db.commit()

    landed = db.select_one(
        "SELECT id AS page_id, created_at FROM pages WHERE title = ?",
        (title_for_date(evening.date()),))
    assert landed is not None
    assert landed["created_at"] == now_ms
    assert read(db, "SELECT 1 FROM blocks WHERE page_id = ?",
                      (landed["page_id"],)).fetchone() is not None
    assert db.select_one("SELECT id AS page_id FROM pages WHERE title = ?", (
        title_for_date(morning.date()),)) is None


def test_block_rewrites_has_one_writer():
    from pathlib import Path
    src = Path(ops_apply.__file__).parents[2]
    writers = sorted(
        str(p.relative_to(src)) for p in src.rglob("*.py")
        for _ in range(p.read_text().count("INTO block_rewrites")))
    assert writers == ["pkm/server/rewrite_log.py"]


def test_the_visited_path_guard_is_written_once() -> None:
    src = Path(__file__).resolve().parents[1] / "src" / "pkm"
    guard = re.compile(r"instr\(\{?\w*\.?path")
    hits = [f"{path.relative_to(src)}:{n}"
            for sub in ("server", "assistant")
            for path in sorted((src / sub).glob("*.py"))
            for n, line in enumerate(path.read_text().splitlines(), 1)
            if guard.search(line)]
    assert len(hits) == 1 and hits[0].startswith("server/ops_apply.py"), hits
