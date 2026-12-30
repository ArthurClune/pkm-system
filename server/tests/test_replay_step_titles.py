"""What a block's rewrite rows cost an op of an `/api/ops` batch.

One stale edit linking many deleted titles records a step with a row per
title. Every later hashed edit made before that step replays it, in any
batch, for the rows' retention. Each such op read every row of the block,
canonicalised and sorted the step's titles, and, when the step changed
its text, recorded the whole step again as new rows, which the next op
then read back: work set by the server's history, not the request, and
quadratic in the ops of a batch. A batch now reads only the base hashes
an edit's walk reaches, charged to its replay budget, keeps them as it
records more, derives each step once, and charges the rows it records;
an identical row is never stored twice. Past the budget an edit lands as
sent."""
from __future__ import annotations

import sqlite3
import subprocess
import sys
from collections.abc import Callable

import pytest

from hypothesis import event, given, settings
from hypothesis import strategies as st
from replay_cases import classify
from scaling import loop_steps
from test_text_limits_rewrites import _scalar, _seed, _text

from pkm import refs, spans, text_limits, unlink
from pkm.database import connect
from pkm.contracts.ops import BlockUid, Sha256Hex, SyncSeq, text_hash
from pkm.refs import normalize_title
from pkm.server import ops_apply, ops_core, replay_core, rewrite_log
from pkm.server.config import Config
from pkm.server.db import open_db
from pkm.test_data.ids import batch_id_of, client_id_of, seq_of, uid_of

MODULES = (unlink, refs, spans, ops_core, replay_core, ops_apply,
           text_limits)
ORIGINAL = "the text the step started from"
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


def _insert_rows(config, uid: BlockUid,
                 rows: list[tuple[str, str, str, str, str]]) -> None:
    """`(base_hash, after_hash, kind, old, new)` rows for `uid`, written in
    that order, so the last is the newest."""
    con = open_db(config.db_path)
    try:
        con.executemany(
            "INSERT INTO block_rewrites(uid, base_hash, after_hash,"
            " old_title, new_title, created_at, kind)"
            " VALUES (?,?,?,?,?,?,?)",
            [(uid, base, after, old, new, i, kind)
             for i, (base, after, kind, old, new) in enumerate(rows)])
        con.commit()
    finally:
        con.close()


def _titled_step(config: Config, k: int) -> BlockUid:
    """A fresh block holding `current`, whose one recorded step, from
    `ORIGINAL`, unlinked `k` titles: what one stale edit linking `k`
    deleted titles leaves."""
    uid = _fresh_uid()
    _seed(config, [(uid, "Src", "current")])
    _insert_rows(config, uid, [
        (text_hash(ORIGINAL), text_hash("after"), "unlink", f"t{i}", "")
        for i in range(k)])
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
    # Each edit is a few characters and changes nothing the step names,
    # so it records no rows. Its replay read every row, rebuilt the steps
    # and canonicalised every title of the step, per op.
    def work(k: int, ops: int) -> int:
        uid = _titled_step(seeded_config, k)
        return loop_steps(MODULES, lambda: _post(
            client, _edits(uid, [f"x{i}" for i in range(ops)])))

    small = _per_op(work, 100, 10, 40)
    large = _per_op(work, 10_000, 10, 40)
    assert large < 1.5 * small, (small, large)


def test_edits_a_step_changes_cost_what_the_budget_affords(
        client, seeded_config):
    # Each edit links one of the step's titles, so the step changes it and
    # the op records the whole step again, and the batch's next op read
    # those rows back: quadratic in the ops. The rows are charged now, so
    # a few edits record them and the rest land as sent; four times the
    # ops cost about what the budget does.
    k = 20_000

    def work(ops: int) -> tuple[int, list[str]]:
        uid = _titled_step(seeded_config, k)
        got: list[list[str]] = []

        def run() -> None:
            got.append(_skipped(client, _edits(
                uid, [f"[[t0]] y{i}" for i in range(ops)])))

        return loop_steps(MODULES, run), got[0]

    (few, _), (many, skipped) = work(10), work(40)
    assert many < 1.5 * few, (few, many)
    assert skipped.count("text_limit") > 30


def test_an_op_a_step_changes_records_the_whole_step(client, seeded_config):
    # The next edit of the client's queue is hashed on what this op sent
    # and replays these rows, so they name every title of the step, not
    # only the one this text links.
    k = 50
    uid = _titled_step(seeded_config, k)
    _post(client, _edits(uid, [f"[[t0]] y{i}" for i in range(3)]))
    assert _rows_of(seeded_config, uid) == k + 3 * k
    assert _text(seeded_config, uid) == "t0 y2"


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
    assert _rows_of(seeded_config, uid) == 50 + 10 * 50


def test_an_edit_replays_the_rows_its_own_batch_recorded(
        client, seeded_config):
    # The batch keeps the rows it records in what it read: the same
    # device's next edit, hashed against the text it sent, replays them
    # onto the text the server wrote, and applies cleanly. The second
    # edit's rows are the first's, stored once; the third records its own.
    uid = _titled_step(seeded_config, 3)
    sent = "[[t0]] [[t1]] y"
    _post(client, [
        *_edits(uid, [sent, sent]),
        {"op": "update_text", "uid": uid, "text": f"{sent} more",
         "base_text_hash": text_hash(sent)}])
    assert _text(seeded_config, uid) == "t0 t1 y more"
    assert _rows_of(seeded_config, uid) == 3 + 3 + 3


def test_tiny_edits_cost_the_same_per_op_however_many_steps_the_block_has(
        client, seeded_config):
    # The steps were rebuilt from every row and searched one by one for
    # the edit's base, per op: work set by the block's stored rows.
    def work(steps: int, ops: int) -> int:
        uid = _fresh_uid()
        _seed(seeded_config, [(uid, "Src", "current")])
        _insert_rows(seeded_config, uid, [
            (text_hash(ORIGINAL), text_hash("after"), "unlink", "t", ""),
            *((text_hash(f"other {i}"), text_hash(f"after {i}"), "unlink",
               "t", "") for i in range(steps))])
        return loop_steps(MODULES, lambda: _post(
            client, _edits(uid, [f"x{i}" for i in range(ops)])))

    small = _per_op(work, 20, 10, 40)
    large = _per_op(work, 2_000, 10, 40)
    assert large < 1.5 * small, (small, large)


def test_an_edit_reads_only_the_rows_its_walk_reaches(client, seeded_config):
    # An ordinary edit, hashed on the text the block holds, has no step
    # to replay; it read every row the block held all the same.
    def work(rows: int) -> int:
        uid = _fresh_uid()
        _seed(seeded_config, [(uid, "Src", "current")])
        _insert_rows(seeded_config, uid, [
            (text_hash(ORIGINAL), text_hash("after"), "unlink", f"t{i}", "")
            for i in range(rows)])
        return loop_steps(MODULES, lambda: _post(client, [
            {"op": "update_text", "uid": uid, "text": "edited",
             "base_text_hash": text_hash("current")}]))

    assert work(100_000) < 1.5 * work(1_000)


def test_rows_past_the_budget_cost_what_the_budget_does(
        client, seeded_config, monkeypatch):
    # The edit's base hash holds more rows than the batch may read. They
    # were read whole; now the read measures what the budget could pay
    # for, stops, and the edit lands as sent.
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
    # The charge and the read are one statement. Each row is charged at
    # least its titles in bytes, rows alike; past the allowance it
    # joins no row, so no title the batch cannot pay for is loaded, and
    # the read returns None.
    uid = _fresh_uid()
    base = text_hash(ORIGINAL)
    _insert_rows(seeded_config, uid, [
        (base, text_hash("after"), "unlink", f"é{i}", "") for i in range(5)]
        + [(text_hash("other"), text_hash("after"), "unlink", "o", "")])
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
        assert cost >= 5 * len("é0".encode()) and cost % 5 == 0, cost
        each = cost // 5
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
        assert other is not None
        assert other[0] == (replay_core.BlockRewrite(
            text_hash("other"), text_hash("after"), "o", "", "unlink"),)
        assert len("o") <= other[1] <= each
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
    _insert_rows(seeded_config, uid, [
        (base, text_hash("after"), "inline", long, long) for _ in range(3)])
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


def test_a_negative_allowance_still_measures_at_most_one_row(seeded_config):
    # SQLite reads a negative LIMIT as none, so an allowance below zero
    # must still cap the measure, at the one row that shows it is past.
    uid = _fresh_uid()
    base = text_hash(ORIGINAL)
    _insert_rows(seeded_config, uid, [
        (base, text_hash("after"), "unlink", "t", "") for _ in range(20)])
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
    # Rows too costly to read leave the titles the chain deleted unknown,
    # so the landing makes every link plain: any could name a deleted page,
    # and left linked it would re-create it. The block keeps its text.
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
    # Each post of one stale edit recorded its unlink's rows again, so
    # posting it repeatedly multiplied the block's rows without bound.
    k = 1_000
    con = open_db(seeded_config.db_path)
    try:
        con.executemany("INSERT INTO page_deletions(title, seq, deleted_at)"
                        " VALUES (?, 1, 0)", [(f"t{i}",) for i in range(k)])
        con.commit()
    finally:
        con.close()
    text = " ".join(f"[[t{i}]]" for i in range(k))
    for _ in range(3):
        _post(client, [{"op": "update_text", "uid": "uid_b4", "text": text}],
              seen_seq=seq_of(0))
    assert _rows_of(seeded_config, uid_of("uid_b4")) == k


def test_a_batch_touching_many_blocks_reads_what_its_budget_pays_for(
        client, seeded_config, monkeypatch):
    # One tiny edit each on blocks whose step holds many titles: the batch
    # read every block's rows, however many blocks it touched. The reads
    # are charged now, so past the budget the edits land as sent.
    monkeypatch.setattr(ops_apply, "MAX_BATCH_REPLAY_WORK",
                        5 * 2_000 * (replay_core.ROW_CHARS + 5))

    def work(blocks: int) -> int:
        uids = [_titled_step(seeded_config, 2_000) for _ in range(blocks)]
        return loop_steps(MODULES, lambda: _post(
            client, [op for uid in uids for op in _edits(uid, ["x"])]))

    assert work(40) < 1.5 * work(10)


def test_a_row_is_stored_again_under_another_step_of_the_same_text(
        client, seeded_config):
    # The same stale text sent with two `seen_seq`s unlinks two sets of
    # titles from it: two steps from one hash, both naming t0. The second
    # step's t0 row is no copy of the first's, and without it the client's
    # next edit, which replays the newest step, would leave t0 linked.
    con = open_db(seeded_config.db_path)
    try:
        con.executemany("INSERT INTO page_deletions(title, seq, deleted_at)"
                        " VALUES (?, ?, 0)", [("t1", 5), ("t0", 10)])
        con.commit()
    finally:
        con.close()
    x = _fresh_uid()
    _seed(seeded_config, [(x, "Src", "current")])
    sent = "[[t0]] [[t1]] w"
    _post(client, [{"op": "update_text", "uid": x, "text": sent}], seen_seq=seq_of(7))
    _post(client, [{"op": "update_text", "uid": x, "text": sent}], seen_seq=seq_of(0))
    # t0 from the first step; t0 and t1 from the second
    assert _rows_of(seeded_config, x) == 3
    _post(client, [{"op": "update_text", "uid": x, "text": "[[t0]] [[t1]] z",
                    "base_text_hash": text_hash(sent)}])
    assert _text(seeded_config, x) == "t0 t1 z"


def test_edits_past_the_budget_cost_the_same_per_op_however_many_titles(
        client, seeded_config, monkeypatch):
    # With the budget spent each edit lands as sent, its links made plain.
    # The step's titles were canonicalised again for every op.
    monkeypatch.setattr(ops_apply, "MAX_BATCH_REPLAY_WORK", 0)

    def work(k: int, ops: int) -> int:
        uid = _titled_step(seeded_config, k)
        return loop_steps(MODULES, lambda: _post(
            client, _edits(uid, [f"[[t0]] x{i}" for i in range(ops)])))

    small = _per_op(work, 100, 10, 40)
    large = _per_op(work, 10_000, 10, 40)
    assert large < 1.5 * small, (small, large)


def test_each_step_derives_its_titles_once_per_batch(
        client, seeded_config, monkeypatch):
    # Canonicalising a step's titles is work in the step's size; part of
    # it runs in C, which loop steps do not see, so this counts how often
    # it runs.
    uid = _titled_step(seeded_config, 1_000)
    derived = [0]
    real = replay_core._derive

    def counted(step, canonical):
        derived[0] += 1
        return real(step, canonical)

    monkeypatch.setattr(replay_core, "_derive", counted)
    _post(client, _edits(uid, [f"x{i}" for i in range(20)]))
    assert derived[0] == 1


def test_the_rows_a_batch_records_for_its_replays_fit_its_budget(
        client, seeded_config):
    # A delete step inlined a copy dense with links to the step's own
    # titles. Each tiny edit referring to the copy replays it, unlinks
    # every link and records the step again, a row per title and the copy:
    # writing them costs more than reading the links, which was all the
    # budget charged. The rows are charged too, so the batch writes no
    # more of them than its budget, and the edits past it land as sent.
    k = 2_000
    copy = " ".join(f"[[t{i}]]" for i in range(k))
    ref = f"(({_UID}))"
    uid = _fresh_uid()
    _seed(seeded_config, [(uid, "Src", "current")])
    _insert_rows(seeded_config, uid, [
        (text_hash(ref), text_hash("after"), "inline", _UID, copy),
        *((text_hash(ref), text_hash("after"), "unlink", f"t{i}", "")
          for i in range(k))])
    _post(client, [{"op": "update_text", "uid": uid, "text": f"{ref} x{i}",
                    "base_text_hash": text_hash(ref)} for i in range(500)])
    recorded = _scalar(
        seeded_config,
        "SELECT sum(? + length(old_title) + length(new_title)) AS n"
        " FROM block_rewrites WHERE uid = ? AND base_hash <> ?",
        (replay_core.ROW_CHARS, uid, text_hash(ref)))
    assert isinstance(recorded, int)
    assert 0 < recorded <= replay_core.MAX_BATCH_REPLAY_WORK, recorded


def test_a_step_derives_under_one_canonicalisation():
    # A batch derives every step under its one title reader; a second
    # function asking for the same step's titles is a shell bug, which
    # would otherwise derive the step again under it.
    step = replay_core.RewriteStep(text_hash("a"), text_hash("b"), {},
                                   {"t"}, {})
    replay_core._derived(step, normalize_title)
    with pytest.raises(AssertionError):
        replay_core._derived(step, lambda raw: normalize_title(raw).lower())


def test_the_one_canonicalisation_guard_survives_optimisation():
    # Under `python -O` an assert is stripped, and the second function
    # would silently get the first one's titles.
    code = (
        "from pkm.contracts.ops import text_hash\n"
        "from pkm.refs import normalize_title\n"
        "from pkm.server import replay_core\n"
        "step = replay_core.RewriteStep(text_hash('a'), text_hash('b'),"
        " {}, {'t'}, {})\n"
        "replay_core._derived(step, normalize_title)\n"
        "try:\n"
        "    replay_core._derived(step, str.lower)\n"
        "except AssertionError:\n"
        "    raise SystemExit(0)\n"
        "raise SystemExit(1)\n")
    done = subprocess.run([sys.executable, "-O", "-c", code],
                          capture_output=True, text=True, check=False)
    assert done.returncode == 0, done.stderr


def test_a_step_keeps_its_key_for_every_op():
    # The step's share of its key is frozensets of its titles, built once:
    # rebuilt for each op, it hashed every title per op, in C.
    step = replay_core.RewriteStep(text_hash("a"), text_hash("b"), {},
                                {f"t{i}" for i in range(100)}, {})
    first = replay_core._step_key("x0", step, normalize_title)
    assert replay_core._step_key("x1", step, normalize_title)[1] is first[1]


# --- a later edit of the same queue -----------------------------------------
#
# A replay's rows are keyed by the text the op sent, and the client's next
# queued edit is hashed on that text. These pin what that edit gets when it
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
    # The second batch carries no seen_seq, so no stale unlink catches it.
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

_UID = "uid_u0000002"
_HASHES = [text_hash(f"h{i}") for i in range(4)]
_ROW = st.tuples(st.sampled_from(_HASHES), st.sampled_from(_HASHES),
                 st.sampled_from(["unlink", "retitle", "inline"]),
                 st.sampled_from(["a", "b", _UID]),
                 st.sampled_from(["", "c", "d"]))


def _rows(drawn) -> tuple[replay_core.BlockRewrite, ...]:
    """Drawn rows in the order written."""
    return tuple(replay_core.BlockRewrite(base, after, old, new, kind)
                 for base, after, kind, old, new in drawn)


def _walks(history: replay_core.RewriteHistory
           ) -> dict[Sha256Hex, list[tuple[object, ...]]]:
    """Each base hash's steps, newest first, as what they hold."""
    out: dict[Sha256Hex, list[tuple[object, ...]]] = {}
    for base in _HASHES:
        taken: set[int] = set()
        while (step := history.newest(base, taken)) is not None:
            taken.add(id(step))
            out.setdefault(base, []).append(
                (step.after_hash, list(step.retitles.items()),
                 step.unlinked, list(step.inlines.items())))
    return out


@settings(max_examples=1000, deadline=None)
@given(st.lists(_ROW, max_size=8),
       st.lists(st.lists(_ROW, min_size=1, max_size=4), max_size=3),
       st.lists(st.sampled_from(_HASHES), max_size=4),
       st.sets(st.sampled_from(_HASHES), max_size=1))
def test_a_batch_keeps_the_rows_it_reads_and_records_as_a_read_of_all(
        stored, recorded, reached, costly):
    # The batch reads one base hash's rows at a time, in the order its
    # walks reach them, then keeps what it records. The rows it records
    # are newer than every stored row, and read back newest first they
    # come in reverse of the order they were written. For each hash it
    # has read, its steps are the ones a read of every row makes, in the
    # same order. One too costly to read stays so, whatever is recorded.
    newest_first = list(reversed(_rows(stored)))
    history = replay_core.RewriteHistory.lazy()
    for base in costly:
        history.add_too_costly(base)
    for base in reached:
        if history.needs_read(base):
            history.add_read(base, [r for r in newest_first
                                    if r.base_hash == base])
    for rows in recorded:
        for base in {b for b, *_ in rows}:
            if history.needs_read(base):
                history.add_read(base, [r for r in newest_first
                                        if r.base_hash == base])
        history.record(_rows(rows))
        newest_first = [*reversed(_rows(rows)), *newest_first]
    whole = replay_core.RewriteHistory(newest_first)
    read = {b for b in _HASHES if not history.needs_read(b)} - costly
    assert {b: w for b, w in _walks(history).items() if b in read} == \
        {b: w for b, w in _walks(whole).items() if b in read}
    for base in read:
        assert history.stored(base) == whole.stored(base)
    for base in costly:
        assert history.too_costly(base) and history.next_unread(base, None) is None
        assert _walked(history, base) == [(base, None)]
    stored_pairs = {(b, a) for b, a, *_ in stored}
    if any((b, a) in stored_pairs for rows in recorded
           for b, a, *_ in rows):
        event("a recorded row joins a step the batch read")
    if read and len(read) < len({b for b, *_ in stored}):
        event("some hashes never read")


def test_a_walk_stops_blind_at_a_hash_too_costly_to_read():
    # The shell reads each hash the walk reaches; one too costly is marked
    # so, and the replay stops there, an over_limit edit whose landing
    # knows no titles.
    history = replay_core.RewriteHistory.lazy()
    first, second = text_hash("a"), text_hash("b")
    assert history.next_unread(first, None) == first
    history.add_read(first, [replay_core.BlockRewrite(first, second, "z", "",
                                                   "unlink")])
    assert history.next_unread(first, None) == second
    history.add_too_costly(second)
    assert history.next_unread(first, None) is None
    assert _walked(history, first) == [(first, second), (second, None)]
    outcome = classify("[[z]] [[y]] #w", first, "current",
                       history, normalize_title)
    assert (outcome.kind, outcome.text) == ("over_limit", "z y w")


def _walked(history: replay_core.RewriteHistory, base: Sha256Hex
            ) -> list[tuple[Sha256Hex, Sha256Hex | None]]:
    """Each hash a walk from `base` reaches, with the after hash of the step
    it takes there, None where it stops at rows it has not read."""
    return [(at.base_hash, None if at.step is None else at.step.after_hash)
            for at in history.walk(base, None)]


def _row(base: Sha256Hex, after: Sha256Hex,
         old_text: str) -> replay_core.BlockRewrite:
    return replay_core.BlockRewrite(base, after, old_text, "", "unlink")


def test_only_a_stored_row_a_walk_would_take_is_not_written_again():
    h0, h1, h2 = (text_hash(f"w{i}") for i in range(3))
    row, other = _row(h0, h1, "a"), _row(h0, h2, "b")

    def fresh(stored, rows):
        return replay_core.RewriteHistory(stored).not_stored(rows)

    assert fresh([], [row]) == (row,)
    assert fresh([row], [row]) == ()
    assert fresh([row], [_row(h0, h1, "b")]) == (_row(h0, h1, "b"),)
    # behind a later rewrite of the same text
    assert fresh([other, row], [row]) == (row,)
    # a chain that passes h0 twice: only its last step from there must be
    # the newest
    assert fresh([other, row], [row, other]) == ()

    costly = replay_core.RewriteHistory.lazy()
    costly.add_too_costly(h0)
    costly.record([row])
    assert costly.not_stored([row]) == (row,)


def test_walk_yields_steps_newest_first_until_an_unread_hash():
    # Two steps start from h0. The walk takes the newer, comes back to h0,
    # takes the older one, the only one left, and stops at h2, unread.
    h0, h1, h2 = (text_hash(f"w{i}") for i in range(3))
    history = replay_core.RewriteHistory.lazy()
    history.add_read(h0, [_row(h0, h1, "newer"), _row(h0, h2, "older")])
    history.add_read(h1, [_row(h1, h0, "back")])
    assert _walked(history, h0) == [(h0, h1), (h1, h0), (h0, h2), (h2, None)]
    # at a read hash with no step left the chain ends, not blind
    history.add_read(h2, [])
    assert _walked(history, h0) == [(h0, h1), (h1, h0), (h0, h2)]


def test_walk_ends_with_none_at_a_hash_too_costly():
    h0, h1 = text_hash("w0"), text_hash("w1")
    history = replay_core.RewriteHistory.lazy()
    history.add_read(h0, [_row(h0, h1, "a")])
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
        history.add_read(hashes[i], [_row(hashes[i], hashes[i + 1], "a")])
    walked = _walked(history, hashes[0])
    assert walked == [(hashes[i], hashes[i + 1]) for i in range(n)]
    assert history.next_unread(hashes[0], None) is None
    walk = history.walk_to(hashes[0], None)
    assert not walk.blind and len(walk.steps) == n
    assert replay_core.replay("x", walk, normalize_title).text == "x"
