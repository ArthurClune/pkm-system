"""What a block's rewrite rows cost an op of an `/api/ops` batch.

A rename of many titles, a migration, or a stale edit after a delete with
copies leaves a step with many rows, and every later hashed edit made before
that step walks it, in any batch, for the rows' retention. Work set by the
server's history, not the request, must not be done per op. So a batch reads
only the base hashes an edit's walk reaches, charged to its budget, keeps
them as it records more, and charges the rows it records. A step replaces the
older one between the same two texts. Past the budget an edit's moved links
are made plain."""
from __future__ import annotations

import sqlite3
from dataclasses import replace
from collections.abc import Callable

import pytest

from hypothesis import event, given, settings
from hypothesis import strategies as st
from replay_cases import (NO_BOUND, deleted, renamed, step_row,
                          store_rewrites)
from scaling import loop_steps
from test_text_limits_rewrites import _scalar, _seed, _text

from pkm import refs, spans, text_limits, unlink
from pkm.database import connect
from pkm.contracts.ops import (BlockUid, ClientId, RewriteKind, Sha256Hex, SyncSeq,
                               text_hash)
from pkm.server import ops_apply, ops_core, replay_core, rewrite_log
from pkm.server.config import Config
from pkm.server.db import open_db
from pkm.server.replay_core import BlockRewrite
from pkm.server.page_events import PageEvents
from pkm.test_data.ids import (batch_id_of, canonical_title_of, client_id_of,
                               seq_of, uid_of)
from rawread import query_plan, trace

MODULES = (unlink, refs, spans, ops_core, replay_core, ops_apply,
           text_limits)
ORIGINAL = "the text the step started from"
GONE = uid_of("rst_gone_001")
_batch_counter = 0
_block_counter = 0


def _skipped(client, ops, seen_seq: SyncSeq | None = None) -> list[str]:
    """Post one batch; the reasons its ack gives for the ops it skipped."""
    global _batch_counter
    _batch_counter += 1
    body: dict[str, object] = {
        "client_id": client_id_of("steptitles"),
        "batch_id": batch_id_of(f"rst_{_batch_counter:08d}"), "ops": ops}
    if seen_seq is not None:
        body["seen_seq"] = seen_seq
    r = client.post("/api/ops", json=body)
    assert r.status_code == 200, r.text[:300]
    return [s["reason"] for s in r.json()["skipped"]]


def _post(client, ops, seen_seq: SyncSeq | None = None) -> None:
    _skipped(client, ops, seen_seq)


def _fresh_uid() -> BlockUid:
    global _block_counter
    _block_counter += 1
    return uid_of(f"rst_blk_{_block_counter:04d}")


def _row(base: str, after: str, old: str = "", new: str = "",
         kind: RewriteKind = "unlink", at: int = 1) -> BlockRewrite:
    """A row of the step from the text `base` to `after` that the event at
    `at` made."""
    return step_row(text_hash(base), text_hash(after), at - 1, at, old, new,
                    kind)


def _titled_step(config: Config, k: int) -> BlockUid:
    """A fresh block holding `current`, whose one recorded step, from
    `ORIGINAL`, has `k` rows, a title each, and those pages' deletes."""
    uid = _fresh_uid()
    _seed(config, [(uid, "Src", "current")])
    store_rewrites(config, [(uid, _row(ORIGINAL, "after", f"t{i}"))
                            for i in range(k)],
                   [deleted(1, f"t{i}") for i in range(k)])
    return uid


def _copied_step(config: Config, copy: str) -> BlockUid:
    """`_titled_step` with one row, of `copy` for a deleted block `GONE`."""
    uid = _fresh_uid()
    _seed(config, [(uid, "Src", "current")])
    store_rewrites(config, [(uid, _row(ORIGINAL, "after", GONE, copy,
                                       "inline"))])
    return uid


def _edits(uid: BlockUid, texts: list[str]) -> list[dict[str, object]]:
    return [{"op": "update_text", "uid": uid, "text": text,
             "base_text_hash": text_hash(ORIGINAL)} for text in texts]


def _rows_of(config, uid: BlockUid) -> object:
    return _scalar(config, "SELECT count(*) AS n FROM block_rewrites"
                   " WHERE uid = ?", (uid,))


def _per_op(work: Callable[[int, int], int], k: int, few: int,
            many: int) -> int:
    """The work `many - few` more ops add against a step of `k` titles:
    what each op costs, less what the batch pays once."""
    return work(k, many) - work(k, few)


def test_tiny_edits_after_a_step_of_many_titles_cost_the_same_per_op(
        client, seeded_config):
    # Each edit is a few characters and links nothing the step names. Its
    # walk read every row and rebuilt the steps, per op.
    def work(k: int, ops: int) -> int:
        uid = _titled_step(seeded_config, k)
        return loop_steps(MODULES, lambda: _post(
            client, _edits(uid, [f"x{i}" for i in range(ops)])))

    small = _per_op(work, 100, 10, 40)
    large = _per_op(work, 10_000, 10, 40)
    assert large < 1.5 * small, (small, large)


def test_edits_a_step_changes_cost_what_the_budget_affords(
        client, seeded_config):
    # Each edit cites the block the step holds a copy for, so it makes the
    # copy's text and records the copy again. Both are charged, so a few
    # edits take the budget and the rest keep the ref; four times the ops
    # cost about what the budget does.
    copy = "[[a]] " * 60_000

    def work(ops: int) -> tuple[int, list[str]]:
        uid = _copied_step(seeded_config, copy)
        got: list[list[str]] = []

        def run() -> None:
            got.append(_skipped(client, _edits(
                uid, [f"(({GONE})) y{i}" for i in range(ops)])))

        return loop_steps(MODULES, run), got[0]

    (few, _), (many, skipped) = work(10), work(40)
    assert many < 1.5 * few, (few, many)
    assert skipped.count("text_limit") > 30


def test_an_op_records_one_row_however_many_titles_its_step_has(
        client, seeded_config):
    # The next edit of the client's queue is hashed on what this op sent,
    # and walks this row for the age of that text. The events say where each
    # title went, one this text does not link too.
    k = 50
    uid = _titled_step(seeded_config, k)
    _post(client, _edits(uid, [f"[[t0]] y{i}" for i in range(3)]))
    assert _rows_of(seeded_config, uid) == k + 3
    assert _text(seeded_config, uid) == "t0 y2"
    _post(client, [{"op": "update_text", "uid": uid, "text": "[[t1]] y",
                    "base_text_hash": text_hash("[[t0]] y2")}])
    assert _text(seeded_config, uid) == "t1 y"


def test_a_batch_reads_a_hashs_rows_once_however_many_ops_record(
        client, seeded_config, monkeypatch):
    # Each op that recorded rows dropped the block's rows from the batch's
    # cache, so the next op read every row again.
    uid = _titled_step(seeded_config, 50)
    read = [0]
    real = ops_apply.rewrites_within

    def counted(db, block: BlockUid, base: Sha256Hex, allowance: int):
        got = real(db, block, base, allowance)
        read[0] += 0 if got is None else len(got[0])
        return got

    monkeypatch.setattr(ops_apply, "rewrites_within", counted)
    _post(client, _edits(uid, [f"[[t0]] y{i}" for i in range(10)]))
    assert read[0] == 50
    assert _rows_of(seeded_config, uid) == 50 + 10


def test_an_edit_replays_the_rows_its_own_batch_recorded(
        client, seeded_config):
    # The batch keeps the rows it records in what it read: the same
    # device's next edit, hashed against the text it sent, walks them to
    # the text the server wrote, and applies cleanly. The second edit's row
    # replaces the first's; the third records its own.
    uid = _titled_step(seeded_config, 3)
    sent = "[[t0]] [[t1]] y"
    _post(client, [
        *_edits(uid, [sent, sent]),
        {"op": "update_text", "uid": uid, "text": f"{sent} more",
         "base_text_hash": text_hash(sent)}])
    assert _text(seeded_config, uid) == "t0 t1 y more"
    assert _rows_of(seeded_config, uid) == 3 + 1 + 1


def test_tiny_edits_cost_the_same_per_op_however_many_steps_the_block_has(
        client, seeded_config):
    # The steps were rebuilt from every row and searched one by one for
    # the edit's base, per op: work set by the block's stored rows.
    def work(steps: int, ops: int) -> int:
        uid = _fresh_uid()
        _seed(seeded_config, [(uid, "Src", "current")])
        store_rewrites(seeded_config, [
            (uid, _row(ORIGINAL, "after", "t")),
            *((uid, _row(f"other {i}", f"after {i}", "t"))
              for i in range(steps))])
        return loop_steps(MODULES, lambda: _post(
            client, _edits(uid, [f"x{i}" for i in range(ops)])))

    small = _per_op(work, 20, 10, 40)
    large = _per_op(work, 2_000, 10, 40)
    assert large < 1.5 * small, (small, large)


def test_an_edit_reads_only_the_rows_its_walk_reaches(client, seeded_config):
    # An ordinary edit, hashed on the text the block holds, has no step
    # to take; it read every row the block held all the same.
    def work(rows: int) -> int:
        uid = _fresh_uid()
        _seed(seeded_config, [(uid, "Src", "current")])
        store_rewrites(seeded_config, [
            (uid, _row(ORIGINAL, "after", f"t{i}")) for i in range(rows)])
        return loop_steps(MODULES, lambda: _post(client, [
            {"op": "update_text", "uid": uid, "text": "edited",
             "base_text_hash": text_hash("current")}]))

    assert work(100_000) < 1.5 * work(1_000)


def test_rows_past_the_budget_cost_what_the_budget_does(
        client, seeded_config, monkeypatch):
    # The edit's base hash holds more rows than the batch may read. They
    # were read whole; now the read measures what the budget could pay
    # for, stops, and the edit lands with every link plain.
    monkeypatch.setattr(ops_apply, "MAX_BATCH_REPLAY_WORK",
                        1_000 * replay_core.ROW_CHARS)

    def work(k: int) -> tuple[int, list[str]]:
        uid = _titled_step(seeded_config, k)
        got: list[list[str]] = []
        steps = loop_steps(MODULES, lambda: got.append(
            _skipped(client, _edits(uid, ["x"]))))
        return steps, got[0]

    (small, skipped), (large, _) = work(5_000), work(50_000)
    assert skipped == ["text_limit"]
    assert large < 1.5 * small, (small, large)


def test_one_statement_charges_a_hashs_rows_and_reads_only_what_fits(
        seeded_config):
    # The charge and the read are one statement. Each row is charged its two
    # hashes and its titles in bytes; past the allowance it joins no row, so
    # no title the batch cannot pay for is loaded, and the read returns None.
    uid = _fresh_uid()
    base = text_hash(ORIGINAL)
    store_rewrites(seeded_config, [
        *((uid, _row(ORIGINAL, "after", f"é{i}")) for i in range(5)),
        (uid, _row("other", "after", "o"))])
    con = open_db(seeded_config.db_path)
    try:
        def read(allowance: int):
            return rewrite_log.rewrites_within(con, uid, base, allowance)

        def raw(allowance: int):
            return con.select(rewrite_log._CHARGED_REWRITES,
                              rewrite_log._charge_params(uid, base, allowance))

        got = read(replay_core.MAX_BATCH_REPLAY_WORK)
        assert got is not None
        rows, cost = got
        each = replay_core.ROW_CHARS + len("é0".encode())
        assert cost == 5 * each
        assert [r.old_text for r in rows] == [f"é{i}" for i in range(4, -1, -1)]
        assert read(cost) == got
        assert read(cost - 1) is None
        assert [(r["rewrite_old_text"], r["n"]) for r in raw(cost - 1)] \
            == [("", cost)]
        # past the rows the allowance could pay for, none are measured
        assert [r["n"] for r in raw(2 * each)] == [3 * each]
        assert read(0) is None
        assert rewrite_log.rewrites_within(
            con, uid, text_hash("nothing"), 0) == ((), 0)
        other = rewrite_log.rewrites_within(con, uid, text_hash("other"), each)
        assert other == ((_row("other", "after", "o"),),
                         replay_core.ROW_CHARS + 1)
    finally:
        con.close()


def test_a_row_with_no_position_costs_a_row_and_is_not_read(seeded_config):
    # One from before the positions were recorded. It is counted, so that a
    # hash of a great many of them is still too costly to go through.
    uid, base = _fresh_uid(), text_hash(ORIGINAL)
    old = replace(_row(ORIGINAL, "after", "x" * 500), base_seq=None,
                  after_seq=None)
    new = _row(ORIGINAL, "after", "t")
    store_rewrites(seeded_config, [(uid, old), (uid, new), (uid, old)])
    cost = 3 * replay_core.ROW_CHARS + 1
    con = open_db(seeded_config.db_path)
    try:
        assert rewrite_log.rewrites_within(con, uid, base, cost) == (
            (new,), cost)
        assert rewrite_log.rewrites_within(con, uid, base, cost - 1) is None
        # only the old
        con.execute("DELETE FROM block_rewrites WHERE base_seq IS NOT NULL")
        assert rewrite_log.rewrites_within(con, uid, base, cost) == (
            (), 2 * replay_core.ROW_CHARS)
    finally:
        con.close()


def _break_overflow_chains(path, table: str) -> int:
    """Point every overflow page of `table` that links on at a page past
    the file's end, so reading any long value of the table through its
    chain fails as a malformed database. The number of pages broken."""
    con = connect(path)
    try:
        con.execute("PRAGMA wal_checkpoint(TRUNCATE)")
        con.execute("PRAGMA journal_mode=DELETE")
        size = con.select("SELECT page_size AS n FROM pragma_page_size()")[0]["n"]
        pages = [row["n"] for row in con.select(
            "SELECT pageno AS n FROM dbstat WHERE name = ?"
            " AND pagetype = 'overflow'", (table,))]
    finally:
        con.close()
    broken = 0
    with open(path, "r+b") as f:
        for page in pages:
            f.seek((page - 1) * size)
            if f.read(4) != bytes(4):
                f.seek((page - 1) * size)
                f.write((2**31 - 1).to_bytes(4, "big"))
                broken += 1
    return broken


def test_the_charge_sizes_rows_without_reading_their_text(seeded_config):
    # Sizing a row must cost its record header, not its text: a hash of
    # long rows would otherwise be read whole under the write lock before
    # it is refused. The rows' overflow chains are broken, so any read of
    # their text fails; the refused measure must not reach them.
    uid = _fresh_uid()
    base = text_hash(ORIGINAL)
    long = "x" * 50_000
    store_rewrites(seeded_config, [
        (uid, _row(ORIGINAL, "after", long, long, "inline"))
        for _ in range(3)])
    con = open_db(seeded_config.db_path)
    try:
        got = rewrite_log.rewrites_within(con, uid, base,
                                         replay_core.MAX_BATCH_REPLAY_WORK)
    finally:
        con.close()
    assert got is not None
    cost = got[1]
    assert cost >= 3 * 2 * len(long)
    assert _break_overflow_chains(seeded_config.db_path, "block_rewrites")
    con = open_db(seeded_config.db_path)
    try:
        assert rewrite_log.rewrites_within(con, uid, base, cost - 1) is None
        # the broken chains do fail a read of the text
        with pytest.raises(sqlite3.DatabaseError, match="malformed"):
            rewrite_log.rewrites_within(con, uid, base, cost)
    finally:
        con.close()


def test_a_row_with_no_position_has_none_of_its_text_read(seeded_config):
    # its titles are not charged, so they must not be loaded
    uid = _fresh_uid()
    old = _row(ORIGINAL, "after", "x" * 50_000)
    store_rewrites(seeded_config, [
        (uid, replace(old, base_seq=None, after_seq=None))])
    assert _break_overflow_chains(seeded_config.db_path, "block_rewrites")
    con = open_db(seeded_config.db_path)
    try:
        assert rewrite_log.rewrites_within(
            con, uid, text_hash(ORIGINAL), replay_core.ROW_CHARS) == (
            (), replay_core.ROW_CHARS)
    finally:
        con.close()


def test_a_negative_allowance_still_measures_at_most_one_row(seeded_config):
    # SQLite reads a negative LIMIT as none, so an allowance below zero
    # must still cap the measure, at the one row that shows it is past.
    uid = _fresh_uid()
    base = text_hash(ORIGINAL)
    store_rewrites(seeded_config,
                   [(uid, _row(ORIGINAL, "after", "t"))] * 20)
    con = open_db(seeded_config.db_path)
    try:
        got = rewrite_log.rewrites_within(con, uid, base,
                                         replay_core.MAX_BATCH_REPLAY_WORK)
        assert got is not None and got[1] % 20 == 0
        each = got[1] // 20
        for allowance in (-each - 1, -100 * each, -1):
            assert [r["n"] for r in con.select(
                rewrite_log._CHARGED_REWRITES,
                rewrite_log._charge_params(uid, base, allowance))] == [each]
            assert rewrite_log.rewrites_within(con, uid, base, allowance) \
                is None
    finally:
        con.close()


def test_an_edit_whose_rows_cost_past_the_budget_lands_every_link_plain(
        client, seeded_config, monkeypatch):
    # Rows too costly to read leave the age of the text unknown, so the
    # landing makes every link plain: any could name a deleted page, and
    # left linked it would re-create it. The block keeps its text.
    monkeypatch.setattr(ops_apply, "MAX_BATCH_REPLAY_WORK",
                        10 * replay_core.ROW_CHARS)
    uid = _titled_step(seeded_config, 100)
    assert _skipped(client, _edits(uid, ["[[t0]] [[AI]] #t1 x"])) == \
        ["text_limit"]
    assert _text(seeded_config, uid) == "current"
    assert _scalar(seeded_config, "SELECT count(*) AS n FROM blocks"
                   " WHERE text = 't0 AI t1 x'") == 1
    assert _scalar(seeded_config, "SELECT count(*) AS n FROM pages"
                   " WHERE title IN ('t0', 't1')") == 0


def test_the_same_stale_edit_posted_again_adds_no_rows(
        client, seeded_config):
    store_rewrites(seeded_config, [], [deleted(1, "t0"), renamed(1, "t1", "u")])
    b4 = uid_of("uid_b4")
    for _ in range(3):
        _post(client, [{"op": "update_text", "uid": b4,
                        "text": "[[t0]] [[t1]]"}], seen_seq=seq_of(0))
    assert _rows_of(seeded_config, b4) == 1


def test_a_batch_touching_many_blocks_reads_what_its_budget_pays_for(
        client, seeded_config, monkeypatch):
    # One tiny edit each on blocks whose step holds many titles: the batch
    # read every block's rows, however many blocks it touched. The reads
    # are charged now, so past the budget no more are read.
    monkeypatch.setattr(ops_apply, "MAX_BATCH_REPLAY_WORK",
                        5 * 2_000 * (replay_core.ROW_CHARS + 5))

    def work(blocks: int) -> int:
        uids = [_titled_step(seeded_config, 2_000) for _ in range(blocks)]
        return loop_steps(MODULES, lambda: _post(
            client, [op for uid in uids for op in _edits(uid, ["x"])]))

    assert work(40) < 1.5 * work(10)


def test_the_same_text_sent_from_an_older_position_records_its_own_step(
        client, seeded_config):
    # The same stale text sent with two `seen_seq`s lands as two texts: two
    # steps from one hash. The client's next edit takes the newest, and with
    # the first alone it would leave t1 linked.
    store_rewrites(seeded_config, [], [deleted(5, "t1"), deleted(10, "t0")])
    x = _fresh_uid()
    _seed(seeded_config, [(x, "Src", "current")])
    sent = "[[t0]] [[t1]] w"
    _post(client, [{"op": "update_text", "uid": x, "text": sent}], seen_seq=seq_of(7))
    _post(client, [{"op": "update_text", "uid": x, "text": sent}], seen_seq=seq_of(0))
    assert _rows_of(seeded_config, x) == 2
    _post(client, [{"op": "update_text", "uid": x, "text": "[[t0]] [[t1]] z",
                    "base_text_hash": text_hash(sent)}])
    assert _text(seeded_config, x) == "t0 t1 z"


def test_edits_past_the_budget_cost_the_same_per_op_however_many_titles(
        client, seeded_config, monkeypatch):
    # With the budget spent each edit lands with its links made plain. The
    # step's titles were canonicalised again for every op.
    monkeypatch.setattr(ops_apply, "MAX_BATCH_REPLAY_WORK", 0)

    def work(k: int, ops: int) -> int:
        uid = _titled_step(seeded_config, k)
        return loop_steps(MODULES, lambda: _post(
            client, _edits(uid, [f"[[t0]] x{i}" for i in range(ops)])))

    small = _per_op(work, 100, 10, 40)
    large = _per_op(work, 10_000, 10, 40)
    assert large < 1.5 * small, (small, large)


def test_the_rows_a_batch_records_for_its_replays_fit_its_budget(
        client, seeded_config):
    # A step holds copies for many blocks. Each tiny edit citing one gets
    # it, and records every copy again, since its device's next edit can
    # cite any. The rows are charged, so the batch writes no more of them
    # than its budget, and the edits past it land with the ref.
    k = 2_000
    uids = [uid_of(f"rst_many_{i:04d}") for i in range(k)]
    uid = _fresh_uid()
    _seed(seeded_config, [(uid, "Src", "current")])
    store_rewrites(seeded_config, [
        (uid, _row(ORIGINAL, "after", cited, "a copy of it", "inline"))
        for cited in uids])
    skipped = _skipped(client, _edits(
        uid, [f"(({uids[i]})) x{i}" for i in range(500)]))
    recorded = _scalar(
        seeded_config,
        "SELECT sum(? + length(old_title) + length(new_title)) AS n"
        " FROM block_rewrites WHERE uid = ? AND base_hash <> ?",
        (replay_core.ROW_CHARS, uid, text_hash(ORIGINAL)))
    assert isinstance(recorded, int)
    assert 0 < recorded <= replay_core.MAX_BATCH_REPLAY_WORK, recorded
    assert "text_limit" in skipped


# --- a later edit of the same queue -----------------------------------------
#
# An op's rows are keyed by the text it sent, and the client's next queued
# edit is hashed on that text. These pin what that edit gets when it
# adds back a ref or link the op's own text had dropped.


def test_a_queued_edit_that_adds_a_ref_back_gets_its_copy(
        client, seeded_config):
    ua, ub, x = uid_of("rruaaa"), uid_of("rrubbb"), uid_of("rrxxxx")
    _seed(seeded_config, [(ua, "Gone", "alpha"), (ub, "Gone", "beta")])
    t0 = f"(({ua})) (({ub})) x"
    _seed(seeded_config, [(x, "Src", t0)])
    assert client.delete("/api/page/Gone").status_code == 200
    e1 = f"(({ua})) y"
    _post(client, [
        {"op": "update_text", "uid": x, "text": e1,
         "base_text_hash": text_hash(t0)},
        {"op": "update_text", "uid": x, "text": f"(({ua})) (({ub})) z",
         "base_text_hash": text_hash(e1)}])
    assert _text(seeded_config, x) == "alpha beta z"


def test_a_queued_edit_that_adds_a_link_back_does_not_recreate_the_page(
        client, seeded_config):
    # The second batch carries no seen_seq, so only the first edit's step
    # says how old its text is.
    x = uid_of("rrx222")
    _seed(seeded_config, [(x, "Src2", "current")])
    con = open_db(seeded_config.db_path)
    try:
        con.executemany("INSERT INTO page_deletions(title, seq, deleted_at)"
                        " VALUES (?, 1, 0)", [("rra",), ("rrb",)])
        con.commit()
    finally:
        con.close()
    e0 = "[[rra]] [[rrb]] w"
    _post(client, [{"op": "update_text", "uid": x, "text": e0}], seen_seq=seq_of(0))
    e1 = "[[rra]] y"
    _post(client, [
        {"op": "update_text", "uid": x, "text": e1,
         "base_text_hash": text_hash(e0)},
        {"op": "update_text", "uid": x, "text": "[[rra]] [[rrb]] z",
         "base_text_hash": text_hash(e1)}])
    assert _text(seeded_config, x) == "rra rrb z"
    assert _scalar(seeded_config, "SELECT count(*) AS n FROM pages"
                   " WHERE title = 'rrb'") == 0


# --- the batch's history ---------------------------------------------------

_HASHES = [text_hash(f"h{i}") for i in range(4)]
_CITED = "uid_u0000002"
_ROW = st.builds(
    lambda base, after, kind, old, new, low, wide: step_row(
        base, after, low, low + wide, old, new, kind),
    st.sampled_from(_HASHES), st.sampled_from(_HASHES),
    st.sampled_from(["unlink", "retitle", "inline"]),
    st.sampled_from(["a", "b", _CITED]), st.sampled_from(["", "c", "d"]),
    st.integers(0, 2), st.integers(1, 2))


def _steps(history: replay_core.RewriteHistory
           ) -> dict[Sha256Hex, list[replay_core.RewriteStep]]:
    """Each base hash's steps, newest first."""
    out: dict[Sha256Hex, list[replay_core.RewriteStep]] = {}
    for base in _HASHES:
        taken: set[int] = set()
        while (step := history.newest(base, taken, seq_of(0))) is not None:
            taken.add(id(step))
            out.setdefault(base, []).append(step)
    return out


@settings(max_examples=1000, deadline=None)
@given(st.lists(_ROW, max_size=8),
       st.lists(st.lists(_ROW, min_size=1, max_size=4), max_size=3),
       st.lists(st.sampled_from(_HASHES), max_size=4),
       st.sets(st.sampled_from(_HASHES), max_size=1))
def test_a_batch_keeps_the_rows_it_reads_and_records_as_a_read_of_all(
        stored, recorded, reached, costly):
    # The batch reads one base hash's rows at a time, in the order its
    # walks reach them, then keeps what it records, one step per write. A
    # step recorded takes the place of the stored one between the same two
    # texts. For each hash it has read, its steps are the ones a read of
    # every row makes, in the same order. One too costly to read stays so,
    # whatever is recorded.
    table = list(stored)
    history = replay_core.RewriteHistory.lazy()
    for base in costly:
        history.add_too_costly(base)

    def read_in(base: Sha256Hex) -> None:
        if history.needs_read(base):
            history.add_read(base, [r for r in reversed(table)
                                    if r.base_hash == base])

    for base in reached:
        read_in(base)
    replaced = False
    for drawn in recorded:
        first = drawn[0]
        rows = [replace(r, base_hash=first.base_hash,
                        after_hash=first.after_hash, base_seq=first.base_seq,
                        after_seq=first.after_seq) for r in drawn]
        read_in(first.base_hash)
        history.record(rows)
        older = [r for r in table if (r.base_hash, r.after_hash)
                 == (first.base_hash, first.after_hash)]
        replaced |= bool(older)
        table = [r for r in table if r not in older] + rows
    whole = replay_core.RewriteHistory(list(reversed(table)))
    read = {b for b in _HASHES if not history.needs_read(b)} - costly
    assert {b: w for b, w in _steps(history).items() if b in read} == \
        {b: w for b, w in _steps(whole).items() if b in read}
    for base in costly:
        assert history.too_costly(base) and history.next_unread(base, None) is None
        assert _walked(history, base) == [(base, None)]
    if replaced:
        event("a recorded step replaces a stored one")
    if read and len(read) < len({r.base_hash for r in stored}):
        event("some hashes never read")


def _walked(history: replay_core.RewriteHistory, base: Sha256Hex
            ) -> list[tuple[Sha256Hex, Sha256Hex | None]]:
    """Each hash a walk from `base` reaches, with the after hash of the step
    it takes there, None where it stops at rows it has not read."""
    return [(at.base_hash, None if at.step is None else at.step.after_hash)
            for at in history.walk(base, None)]


def _hop(base: Sha256Hex, after: Sha256Hex, low: int, high: int,
         sent_by: ClientId | None = None) -> BlockRewrite:
    return replace(step_row(base, after, low, high), sent_by=sent_by)


def test_a_walk_stops_blind_at_a_hash_too_costly_to_read():
    # The shell reads each hash the walk reaches; one too costly is marked
    # so, and the walk stops there, an over_limit edit with no link left.
    history = replay_core.RewriteHistory.lazy()
    first, second = text_hash("a"), text_hash("b")
    assert history.next_unread(first, None) == first
    history.add_read(first, [_hop(first, second, 0, 1)])
    assert history.next_unread(first, None) == second
    history.add_too_costly(second)
    assert history.next_unread(first, None) is None
    assert _walked(history, first) == [(first, second), (second, None)]
    walk = history.walk_to(first, text_hash("current"))
    assert walk.blind
    outcome = replay_core.classify_text_edit(
        "[[z]] [[y]] #w", walk, None, PageEvents(()), "current",
        lambda raw: canonical_title_of(raw), client_id_of("me_client"),
        NO_BOUND)
    assert (outcome.kind, outcome.text) == ("over_limit", "z y w")


def test_a_step_is_its_pairs_newest_rows():
    h0, h1 = text_hash("w0"), text_hash("w1")
    me, other = client_id_of("me_client"), client_id_of("other_client")
    copy = replace(step_row(h0, h1, 4, 6, _CITED, "new", "inline"),
                   sent_by=me)
    stale = replace(step_row(h0, h1, 2, 6, GONE, "old", "inline"), sent_by=me)
    theirs = replace(stale, base_seq=seq_of(4), sent_by=other)
    old = replace(_hop(h0, h1, 9, 9), base_seq=None, after_seq=None)
    history = replay_core.RewriteHistory(
        [old, copy, _hop(h0, h1, 4, 6, me), stale, theirs])
    [step] = history.walk_to(h0, None).steps
    assert (step.base_seq, step.after_seq, step.sent_by) == (4, 6, me)
    assert set(step.copies) == {_CITED}


@pytest.mark.parametrize("sender,aged,low,high,want", [
    (None, False, 5, 9, (4, 9, 5)),        # a route's: its age, for everyone
    (None, False, 5, 7, (4, 8, 5)),     # and as far as either was brought
    (None, False, 8, 9, (8, 9, None)),    # the op's text is from after it
    ("other", False, 5, 9, (5, 9, None)),
    ("other", True, 5, 9, (4, 9, 5)),      # an op's that took a route's age
    ("me", True, 1, 9, (4, 9, 1)),         # its sender's, sent again
])
def test_an_ops_step_takes_the_age_of_the_route_step_it_replaces(
        sender, aged, low, high, want):
    h0, h1 = text_hash("w0"), text_hash("w1")
    me = client_id_of("me_client")
    older = replace(
        _hop(h0, h1, 4, 8, sender and client_id_of(f"{sender}_client")),
        own_base_seq=seq_of(2) if aged else None)
    history = replay_core.RewriteHistory([older])
    held = history.step_to(h0, h1)
    assert held is not None and history.step_to(h1, h0) is None
    copy = replace(step_row(h0, h1, low, high, GONE, "copy", "inline"),
                   copy_seq=seq_of(2), sent_by=me)
    rows = replay_core.in_place_of(held, [_hop(h0, h1, low, high, me), copy])
    assert {r.sent_by for r in rows} == {me}
    assert [(r.base_seq, r.after_seq, r.own_base_seq) for r in rows] == [
        want] * 2
    assert [r.copy_seq for r in rows] == [None, 2]


@pytest.mark.parametrize("sender,low,seen,want", [
    ("other", 3, 9, 4),     # the block held the text at 4, then was renamed
    ("other", 3, 2, 2),     # synced before that
    ("other", 6, 9, 9),     # the other's text is from after the rename
    ("me", 3, 9, 3),        # its own step says how old it is
    (None, 3, 9, 3),
    ("other", 3, None, 3),  # nothing but the walk tells an age
])
def test_another_clients_step_hides_no_age_the_block_gave_the_text(
        sender, low, seen, want):
    h0, h1, h2, h3 = (text_hash(f"w{i}") for i in range(4))
    me, other = client_id_of("me_client"), client_id_of("other_client")
    first = _hop(h0, h2, low, 8, {"me": me, "other": other, None: None}[sender])
    history = replay_core.RewriteHistory(
        [first, _hop(h0, h1, 4, 6), _hop(h0, h3, 1, 2)])
    walk = history.walk_to(h0, h2)
    assert [step.after_hash for step in walk.steps] == [h2]
    age = replay_core.text_age(None if seen is None else seq_of(seen),
                               walk.steps, me, history.newest_route(h0))
    assert age is not None and age.since == want


@pytest.mark.parametrize("sender,own,seen,want", [
    ("me", 1, 9, 1),        # the text this client sent is from before
    ("me", 1, 0, 0),
    ("me", 6, 9, 4),        # or from after the block last held it
    ("other", 1, 9, 4),     # another's says nothing of this client's
    ("me", 1, None, 4),     # nor to an edit with no position
])
def test_an_edit_is_as_old_as_the_text_its_client_sent(
        sender, own, seen, want):
    h0, h1 = text_hash("w0"), text_hash("w1")
    step = replace(_hop(h0, h1, 4, 8, client_id_of(f"{sender}_client")),
                   own_base_seq=seq_of(own))
    history = replay_core.RewriteHistory([step])
    age = replay_core.text_age(
        None if seen is None else seq_of(seen), history.walk_to(h0, h1).steps,
        client_id_of("me_client"), history.newest_route(h0))
    assert age is not None and age.since == want


def test_walk_yields_steps_newest_first_until_an_unread_hash():
    # Two steps start from h0. The walk takes the newer that is not before
    # the step it came by, and stops at h2, unread.
    h0, h1, h2 = (text_hash(f"w{i}") for i in range(3))
    history = replay_core.RewriteHistory.lazy()
    history.add_read(h0, [_hop(h0, h1, 0, 1), _hop(h0, h2, 2, 3)])
    history.add_read(h1, [_hop(h1, h0, 1, 2)])
    assert _walked(history, h0) == [(h0, h1), (h1, h0), (h0, h2), (h2, None)]
    # at a read hash with no step left the chain ends, not blind
    history.add_read(h2, [])
    assert _walked(history, h0) == [(h0, h1), (h1, h0), (h0, h2)]


def test_a_walk_goes_forward_in_time():
    # A to B, back to A, and to B again: from the third rename the second
    # leads on, but it was before it. A step may start where one ended.
    a, b = text_hash("[[A]]"), text_hash("[[B]]")
    renames = [_hop(a, b, 0, 1), _hop(b, a, 1, 2)]
    history = replay_core.RewriteHistory(list(reversed(renames)))
    assert _walked(history, a) == [(a, b), (b, a)]
    history.record([_hop(a, b, 2, 3)])
    assert _walked(history, a) == [(a, b)]
    assert _walked(history, b) == [(b, a), (a, b)]


def test_walk_ends_with_none_at_a_hash_too_costly():
    h0, h1 = text_hash("w0"), text_hash("w1")
    history = replay_core.RewriteHistory.lazy()
    history.add_read(h0, [_hop(h0, h1, 0, 1)])
    history.add_too_costly(h1)
    assert _walked(history, h0) == [(h0, h1), (h1, None)]


def test_walk_stops_at_the_bound_without_none():
    # A chain past the bound: the hash the bound's last step reaches is
    # unread. The walk takes the bound's steps and stops, neither asking
    # for that hash's rows nor stopping blind.
    n = replay_core.MAX_REPLAYED_REWRITES
    hashes = [text_hash(f"w{i}") for i in range(n + 1)]
    history = replay_core.RewriteHistory.lazy()
    for i in range(n):
        history.add_read(hashes[i], [_hop(hashes[i], hashes[i + 1], i, i + 1)])
    walked = _walked(history, hashes[0])
    assert walked == [(hashes[i], hashes[i + 1]) for i in range(n)]
    assert history.next_unread(hashes[0], None) is None
    walk = history.walk_to(hashes[0], None)
    assert not walk.blind and len(walk.steps) == n


# --- the writer ------------------------------------------------------------


def _stored(config: Config, uid: BlockUid) -> list[tuple[str, int]]:
    con = open_db(config.db_path)
    try:
        return [(r["rewrite_old_text"], r["base_seq"] or 0)
                for r in con.select(
                    "SELECT old_title AS rewrite_old_text, base_seq"
                    " FROM block_rewrites WHERE uid = ? ORDER BY rowid",
                    (uid,))]
    finally:
        con.close()


def test_a_step_written_replaces_its_blocks_older_one(seeded_config):
    # of the same two texts, whoever wrote it and with no position too
    uid, near = _fresh_uid(), _fresh_uid()
    old = _row("a", "b", "old", at=1)
    store_rewrites(seeded_config, [
        (uid, replace(old, base_seq=None, after_seq=None)), (uid, old),
        (uid, _row("a", "c", "other end")), (uid, _row("x", "b", "other base")),
        (near, old)])
    con = open_db(seeded_config.db_path)
    try:
        rewrite_log.write_steps(con, [
            (uid, [_row("a", "b", "new", at=3), _row("a", "b", "too", at=3)])],
            0)
        con.commit()
    finally:
        con.close()
    assert _stored(seeded_config, uid) == [
        ("other end", 0), ("other base", 0), ("new", 2), ("too", 2)]
    assert _stored(seeded_config, near) == [("old", 0)]


def test_replacing_a_step_costs_one_statement_and_the_pairs_own_rows(
        seeded_config):
    # A rename writes a step for each of many blocks, and any of them can
    # hold a great many rows of other texts.
    uids = [_fresh_uid() for _ in range(50)]
    store_rewrites(seeded_config, [
        (uid, _row(f"other {i}", "after")) for uid in uids for i in range(20)])
    con = open_db(seeded_config.db_path)
    try:
        ran: list[str] = []
        trace(con, ran.append)
        rewrite_log.write_steps(con, [(uid, [_row("a", "b")])
                                      for uid in uids], 0)
        trace(con, None)
        [deleting] = [sql for sql in ran if "DELETE" in sql]
        plan = query_plan(con, deleting)
        assert any("idx_block_rewrites_uid" in step and "base_hash=?" in step
                   for step in plan), plan
    finally:
        con.close()


def test_an_op_deletes_rows_only_where_it_replaces_a_step(
        client, seeded_config, monkeypatch):
    ran: list[str] = []
    real = ops_apply.write_steps

    def traced(db, *args, **kwargs):
        trace(db, ran.append)
        try:
            real(db, *args, **kwargs)
        finally:
            trace(db, None)

    monkeypatch.setattr(ops_apply, "write_steps", traced)
    store_rewrites(seeded_config, [], [deleted(1, "t")])
    uid, sent = _fresh_uid(), "[[t]] x"
    edit: dict[str, object] = {"op": "update_text", "uid": uid, "text": sent}

    def deletes(op: dict[str, object]) -> int:
        ran.clear()
        _post(client, [op], seen_seq=seq_of(0))
        assert _text(seeded_config, uid) == "t x"
        assert _rows_of(seeded_config, uid) == 1
        assert any("INSERT" in sql for sql in ran)
        return sum("DELETE" in sql for sql in ran)

    assert deletes({"op": "create", "uid": uid, "page_title": "Src",
                    "parent_uid": None, "order_idx": 0, "text": sent}) == 0
    assert deletes(edit) == 1


def test_a_page_deleted_again_leaves_one_step_for_a_text(
        client, seeded_config):
    uid = _fresh_uid()
    _seed(seeded_config, [(uid, "Src", "[[Twice]] x")])
    for n in range(3):
        _post(client, [{"op": "create_page", "page_title": "Twice"},
                       {"op": "update_text", "uid": uid,
                        "text": "[[Twice]] x"}])
        assert client.delete("/api/page/Twice").status_code == 200
        assert _text(seeded_config, uid) == "Twice x"
        assert _rows_of(seeded_config, uid) == 1, n


def test_a_copy_late_in_a_walk_brings_the_older_events_in(
        client, seeded_config):
    # The walk's first step is newer than the device's sync and holds no
    # copy. The second holds one from before a rename the device has seen.
    uid = _fresh_uid()
    base, ref = f"[[Src]] (({GONE}))", f"[[Now]] (({GONE}))"
    _seed(seeded_config, [(uid, "Src", "[[Now]] [[Old]]")])
    first = step_row(text_hash(base), text_hash(ref), 5, 6)
    second = step_row(text_hash(ref), text_hash("[[Now]] [[Old]]"), 7, 8,
                      GONE, "[[Old]]", "inline")
    store_rewrites(seeded_config, [
        (uid, first), (uid, replace(second, copy_seq=seq_of(1)))],
        [renamed(2, "Old", "New"), renamed(6, "Src", "Now")])
    _post(client, [{"op": "update_text", "uid": uid, "text": base + " y",
                    "base_text_hash": text_hash(base)}], seen_seq=seq_of(4))
    assert _text(seeded_config, uid) == "[[Now]] [[New]] y"


def test_a_step_from_a_hash_too_costly_to_read_is_written_beside_its_rows(
        client, seeded_config, monkeypatch):
    # An edit with no hash of a text many rows start from. The batch cannot
    # pay to go through them, and the device's next edit needs its step.
    monkeypatch.setattr(ops_apply, "MAX_BATCH_REPLAY_WORK",
                        20 * replay_core.ROW_CHARS)
    uid, sent = _fresh_uid(), "[[t]] x"
    _seed(seeded_config, [(uid, "Src", "current")])
    store_rewrites(seeded_config, [(uid, _row(sent, "t x", f"old {i}"))
                                   for i in range(30)], [deleted(1, "t")])
    _post(client, [{"op": "update_text", "uid": uid, "text": sent}],
          seen_seq=seq_of(0))
    assert _text(seeded_config, uid) == "t x"
    assert _rows_of(seeded_config, uid) == 30 + 1
    # read by a batch that can pay: the newest is the step
    monkeypatch.undo()
    _post(client, [{"op": "update_text", "uid": uid, "text": f"{sent} y",
                    "base_text_hash": text_hash(sent)}])
    assert _text(seeded_config, uid) == "t x y"
