# pattern: Imperative Shell
"""Test-only launcher for the web sync property harness: the real pkm app on
port 8978 plus a few /__proptest/* control routes that reset the database,
move the server clock, rotate the sync generation, and read applied_batches
and the page renames and deletes in commit order. The routes live here and
never in pkm.server.app.

Run (cwd server/, as proptest/check.sh runs run.py):
    TZ=Europe/London PYTHONPATH=tooling uv run python -m proptest.sync_server

Invariant: the harness logs in once, at START_MS, and the clock never moves
before START_MS or more than a year past it. Session cookies are signed with
the server clock and rejected when issued more than 5 minutes in the future
or more than a year ago, so any other clock position would log the harness out.
"""
from __future__ import annotations

import atexit
import copy
import dataclasses
import itertools
import logging
import os
import shutil
import signal
import sys
import tempfile
import threading
import time
from collections.abc import Mapping, Sequence, Set as AbstractSet
from datetime import datetime
from pathlib import Path
from types import FrameType
from typing import NamedTuple
from zoneinfo import ZoneInfo

import time_machine
import uvicorn
from fastapi import Depends, FastAPI, Request
from fastapi.responses import PlainTextResponse
from starlette.types import ASGIApp

from pkm.contracts.ops import (MAX_BLOCK_TEXT_CHARS, MAX_LINK_NESTING, BatchId, BlockOp, BlockUid, ClientId,
                               CreateOp, CreatePageOp, OpBatch, OrderIdx, SyncSeq, UpdateTextOp)
from pkm.contracts.strict import StrictModel
from pkm.database import Db
from pkm.contracts.titles import CanonicalTitle, RawTitle
from pkm.refs import link_nesting_depth
from pkm.server import ops_apply, ops_core, routes_ops, stale_text, sync_meta
from pkm.server.app import create_app
from pkm.server.auth import require_auth
from pkm.server.auth_core import hash_password
from pkm.server.config import Config
from pkm.server.db import init_db, open_db
from pkm.server.notify import Frame, OpsFrame
from pkm.server.ops_apply import BatchEffects, apply_batch
from pkm.server.ops_core import (ConflictLanding, DeleteConflictContext, Effect,
                                 FreshHeader, InsertBlock, JudgedBatch,
                                 LandedSkipContext, OpContext,
                                 OpTextLimitViolation, StuckMoveContext,
                                 TextConflictContext, TextOverLimitContext,
                                 find_op_text_limit_violation, judge_batch,
                                 plan_op, rewrite_effects)
from pkm.server.page_events import PageEvents
from pkm.server.stale_text import (RewriteHistory, RewriteStep, TextAge,
                                   may_be_typed_since, text_age)
from pkm.server.run import serve as serve_as_production
from pkm.server.rewrite_log import SeenEvents, load_events
from pkm.text_limits import TextLimitViolation

PORT = int(os.environ.get("PROPTEST_PORT", "8978"))
PASSWORD = "proptest-pw"
SALT = bytes.fromhex("22" * 16)
SEED_PAGE = "Proptest"
SEED_UIDS = tuple(f"pt_seed_{i}" for i in range(1, 6))
# pt_seed_6 is reserved: it is the only block of FIXTURE_PAGE, which no title
# pool draw, Rename, DeletePage or Edit names. It stays live on the server for
# the whole example, so a create of it is always a 400 (BadBatch) and every
# page in the title pool may be deleted.
FIXTURE_PAGE = "Fixture"
FIXTURE_UIDS = ("pt_seed_6",)
# A second page, so moves and creates can cross pages.
SECOND_PAGE = "Second"
SECOND_UIDS = tuple(f"pt_sec_{i}" for i in range(1, 4))

# Harness-only: every page rename (a page_renames insert), in commit order,
# with the applied batch it followed. A rename is a route of its own, not a
# batch, so the serial replay could not otherwise put it back between the
# right two batches. The log outlives the 30 days the product keeps its own
# rows. The trigger runs inside the rename's own write transaction, so the
# highest applied_batches rowid it reads is exactly the last batch that
# committed before it (no applied_batches row is ever deleted). `at` is the
# server clock the route ran at, the same now_ms it stamps the page and its
# block rewrites with, so a replay with the clock set there reproduces every
# timestamp the rename wrote. No suite draws a merge; the replay posts each
# row as a plain rename, which the server would refuse for one. Nothing the
# oracle compares reads this table.
RENAME_LOG_DDL = """
CREATE TABLE proptest_renames(
  old_title   TEXT NOT NULL,
  new_title   TEXT NOT NULL,
  seq         INTEGER NOT NULL,
  after_batch INTEGER NOT NULL,
  at          INTEGER NOT NULL,
  ord         INTEGER NOT NULL
);
CREATE TRIGGER proptest_renames_ai AFTER INSERT ON page_renames BEGIN
  INSERT INTO proptest_renames(old_title, new_title, seq, after_batch, at, ord)
  VALUES (NEW.old_title, NEW.new_title, NEW.seq,
          (SELECT COALESCE(MAX(rowid), 0) FROM applied_batches), NEW.renamed_at,
          MAX(COALESCE((SELECT MAX(ord) FROM proptest_renames), 0),
              COALESCE((SELECT MAX(ord) FROM proptest_deletes), 0)) + 1);
END;
"""

# Harness-only: every recorded user page delete (a page_deletions insert, so
# daily notes and merges are absent), in commit order, shaped like the rename
# log and sharing its `ord` counter so the replay can interleave the two.
# `uids` is the JSON array of block uids the delete removed. The page's
# blocks are gone before page_deletions is written, so the trigger reads
# them from the change journal: delete_page_rows journals the block deletes
# (carrying the page id) directly before the page's own delete row, and the
# run of those rows ending at that row is exactly this delete's blocks;
# blocks an earlier op removed sit before a row of another kind.
DELETE_LOG_DDL = """
CREATE TABLE proptest_deletes(
  title       TEXT NOT NULL,
  seq         INTEGER NOT NULL,
  after_batch INTEGER NOT NULL,
  at          INTEGER NOT NULL,
  ord         INTEGER NOT NULL,
  uids        TEXT NOT NULL
);
CREATE TRIGGER proptest_deletes_ai AFTER INSERT ON page_deletions BEGIN
  INSERT INTO proptest_deletes(title, seq, after_batch, at, ord, uids)
  SELECT NEW.title, NEW.seq,
         (SELECT COALESCE(MAX(rowid), 0) FROM applied_batches), NEW.deleted_at,
         MAX(COALESCE((SELECT MAX(ord) FROM proptest_renames), 0),
             COALESCE((SELECT MAX(ord) FROM proptest_deletes), 0)) + 1,
         (SELECT COALESCE(json_group_array(entity_id), '[]') FROM (
            SELECT c.entity_id FROM changes c
             WHERE c.kind = 'block' AND c.deleted = 1 AND c.page_id = CAST(p.entity_id AS INTEGER)
               AND c.seq < p.seq
               AND c.seq > COALESCE((SELECT MAX(o.seq) FROM changes o
                                      WHERE o.seq < p.seq
                                        AND NOT (o.kind = 'block' AND o.deleted = 1
                                                 AND o.page_id = c.page_id)), 0)
             ORDER BY c.seq))
    FROM (SELECT seq, entity_id FROM changes
           WHERE kind = 'page' AND deleted = 1 ORDER BY seq DESC LIMIT 1) p;
END;
"""

# Harness-only: every copy of a text the server kept on a daily note, in
# commit order: the block it is about, the op of the batch that left it, and
# the header it went under. The headers alone would not do: a block has one a
# day, whatever it was first made for, and later copies go under it.
COPY_LOG_DDL = """
CREATE TABLE proptest_copies(
  uid        TEXT NOT NULL,
  target_uid TEXT NOT NULL,
  header_uid TEXT NOT NULL,
  new_header INTEGER NOT NULL,
  why        TEXT NOT NULL,
  batch_id   TEXT NOT NULL,
  op         INTEGER NOT NULL
);
"""

# Harness-only: the journal's latest seq as each applied batch began, one row
# a batch, in commit order. The server gives a stale edit's rewrite of its
# block this place, and compares a later batch's seen_seq with it, so a
# replay needs it to send that seen_seq as of the same place.
HEAD_LOG_DDL = "CREATE TABLE proptest_heads(latest_seq INTEGER NOT NULL);"
START_MS = int(datetime(2026, 3, 1, 12, 0, 0, tzinfo=ZoneInfo("Europe/London")).timestamp() * 1000)

logger = logging.getLogger("pkm.proptest_server")


class Clock:
    """The server clock: a time_machine traveller that never ticks, moved
    explicitly. Starts at START_MS."""

    def __init__(self) -> None:
        self._travel = time_machine.travel(START_MS / 1000, tick=False)
        self._traveller = self._travel.start()

    def set_ms(self, ms: int) -> None:
        self._traveller.move_to(ms / 1000)

    def stop(self) -> None:
        self._travel.stop()


def build_template(path: Path) -> None:
    """A fresh DB holding page "Proptest" with five top-level blocks, page
    "Second" with three and page "Fixture" with one, written through the real
    op pipeline so the change journal and refs are as a client's creates would
    leave them, plus the rename, delete, conflict and head logs
    (RENAME_LOG_DDL, DELETE_LOG_DDL, CONFLICT_LOG_DDL, HEAD_LOG_DDL). The
    app's schema setup is all IF NOT EXISTS and leaves a table and trigger it
    does not know alone."""
    init_db(path)
    con = open_db(path)
    try:
        ops: list[BlockOp] = [CreateOp(op="create", uid=BlockUid(uid), page_title=RawTitle(title), parent_uid=None,
                        order_idx=OrderIdx(i * 10), text=f"{label} {i + 1}")
               for title, label, uids in ((SEED_PAGE, "seed", SEED_UIDS),
                                          (SECOND_PAGE, "second", SECOND_UIDS),
                                          (FIXTURE_PAGE, "fixture", FIXTURE_UIDS))
               for i, uid in enumerate(uids)]
        batch = OpBatch(client_id=ClientId("proptest-seed"),
                        batch_id=BatchId("proptest-seed-batch"),
                        ops=ops)
        con.execute("BEGIN IMMEDIATE")
        apply_batch(con, judge_batch(batch), START_MS)
        con.commit()
        con.executescript(RENAME_LOG_DDL + DELETE_LOG_DDL + COPY_LOG_DDL + HEAD_LOG_DDL)
    finally:
        con.close()


class _Copy(NamedTuple):
    uid: BlockUid
    target_uid: BlockUid
    header_uid: BlockUid
    new_header: bool
    why: str
    op: int


# The copies that the batch being applied has kept so far. One batch is
# applied at a time: the route holds the database's write lock.
_copies: list[_Copy] = []


def _copy_reason(ctx: OpContext) -> tuple[str, ConflictLanding] | None:
    """Why an op with this context keeps a copy, and where; None for one that
    keeps none."""
    if isinstance(ctx, TextConflictContext):
        return "overwritten", ctx.landing
    if isinstance(ctx, TextOverLimitContext):
        return "over limit", ctx.landing
    if isinstance(ctx, DeleteConflictContext):
        return "deleted", ctx.landing
    if isinstance(ctx, (LandedSkipContext, StuckMoveContext)):
        return "skipped", ctx.landing
    assert not hasattr(ctx, "landing"), f"a copy with no reason here: {type(ctx)}"
    return None


def _plan_op_noting_copies(index: int, op: BlockOp, ctx: OpContext) -> tuple[Effect, ...]:
    """plan_op, noting the copy its effects keep. ops_apply reads plan_op
    through its module global, which build_app points here."""
    effects = plan_op(index, op, ctx)
    kept = _copy_reason(ctx)
    if kept is not None:
        why, landing = kept
        assert not isinstance(op, CreatePageOp)
        _copies.extend(
            _Copy(eff.uid, op.uid, landing.header.uid,
                  isinstance(landing.header, FreshHeader), why, index)
            for eff in effects
            if isinstance(eff, InsertBlock) and eff.uid == landing.entry_uid)
    return effects


def _apply_batch_logging(db: Db, judged: JudgedBatch, now_ms: int) -> BatchEffects:
    """apply_batch for POST /api/ops, which runs it once for each batch it
    applies, inside the batch's transaction: a refused batch's rows go with
    the rest of it. build_app points the route's module global here, for the
    life of the process, so in a test run it also meets the product's own
    databases, which have no such logs."""
    _copies.clear()
    [logs] = db.select("SELECT COUNT(*) AS n FROM sqlite_master WHERE name = 'proptest_heads'")
    if logs["n"] == 0:
        return apply_batch(db, judged, now_ms)
    db.execute("INSERT INTO proptest_heads VALUES (?)", (sync_meta.latest_seq(db),))
    applied = apply_batch(db, judged, now_ms)
    db.executemany(
        "INSERT INTO proptest_copies(uid, target_uid, header_uid, new_header, why, op, batch_id)"
        " VALUES (?,?,?,?,?,?,?)",
        [(*c, judged.batch.batch_id) for c in _copies])
    return applied


# Harness-only teeth for the sync oracle's "delete wins": while armed, no
# batch learns of a rename, merge or delete since its seen_seq, so a stale
# create or link re-creates a deleted page. ops_apply reads load_events
# through its module global, which build_app points here; disarmed, it is
# the real function. Module state, not per app: one harness app serves at a
# time, and build_app and every reset disarm it.
_stale_teeth = {"empty": False}


def _load_events_with_teeth(db: Db, seen_seq: SyncSeq) -> SeenEvents:
    seen = load_events(db, seen_seq)
    return seen._replace(events=()) if _stale_teeth["empty"] else seen


# Harness-only teeth for the sync oracle's "conflict noise": while armed, a
# hashed edit whose walk took a step records none of its own, as before such
# steps existed, so the same device's next edit of the block, hashed against
# its own previous text, matches nothing and lands a conflict. The step of an
# edit whose walk took none is kept. ops_apply reads rewrite_effects through
# its module global, which build_app points here; disarmed, it is the real
# function. Reset disarms it, as it does _stale_teeth.
_rewrite_teeth = {"drop_replayed": False}


def _rewrite_effects_with_teeth(
        uid: BlockUid, sent: str, written: str, base_seq: SyncSeq,
        after_seq: SyncSeq, steps: Sequence[RewriteStep],
        client_id: ClientId) -> tuple[Effect, ...]:
    if _rewrite_teeth["drop_replayed"] and steps:
        return ()
    return rewrite_effects(uid, sent, written, base_seq, after_seq, steps,
                           client_id)


# Harness-only teeth for "delete wins" again: while armed, an edit's text is as
# old as its batch's sync, whatever its walk says, so an edit of an older text
# can bring a deleted page back. ops_apply reads text_age through its module
# global, which build_app points here; disarmed, it is the real function.
# Reset disarms it, as it does _stale_teeth.
_age_teeth = {"as_synced": False}


# Harness-only teeth for "conflict noise" again: while armed, an edit that
# takes a link out keeps a copy wherever any rename or delete since its text was
# of the link's title, and not only where the events tell of a link typed since.
# A device that undid a rename then has a needless one. stale_text reads
# may_be_typed_since through its own global, which build_app points here;
# disarmed, it is the real function. Reset disarms it, as it does _stale_teeth.
_typed_teeth = {"any_event": False}


def _may_be_typed_since_with_teeth(
        titles: AbstractSet[CanonicalTitle], steps: Sequence[RewriteStep],
        age: TextAge, events: PageEvents) -> bool:
    if _typed_teeth["any_event"]:
        return any(event.old in titles for event in events.after(age.since))
    return may_be_typed_since(titles, steps, age, events)


def _text_age_with_teeth(seen: SyncSeq | None, steps: Sequence[RewriteStep],
                         history: RewriteHistory, client_id: ClientId
                         ) -> TextAge | None:
    blind = _age_teeth["as_synced"] and seen is not None
    return text_age(seen, () if blind else steps, history, client_id)


# Harness-only teeth for the ops property's "rejection" check. With "off",
# /api/ops judges no text against the length and nesting limits, as before
# the limits existed, so the server stores a text the replica's enqueue
# refuses. With "at_limit", it refuses a text at a limit too (each limit one
# lower), so it refuses a text the replica stores. judge_batch reads
# find_op_text_limit_violation through ops_core's module global, which
# build_app points here; disarmed, it is the real function. Reset disarms
# both, as it does _stale_teeth.
_limit_teeth = {"off": False, "at_limit": False}


def _at_a_limit(text: str) -> TextLimitViolation | None:
    """`text` judged against limits one lower than the real ones."""
    if len(text) >= MAX_BLOCK_TEXT_CHARS:
        return TextLimitViolation("length", len(text), MAX_BLOCK_TEXT_CHARS - 1)
    if text.count("[[") >= MAX_LINK_NESTING:
        depth = link_nesting_depth(text)
        if depth >= MAX_LINK_NESTING:
            return TextLimitViolation("nesting", depth, MAX_LINK_NESTING - 1)
    return None


def _find_op_text_limit_violation_with_teeth(
        ops: Sequence[BlockOp]) -> OpTextLimitViolation | None:
    if _limit_teeth["off"]:
        return None
    if _limit_teeth["at_limit"]:
        for index, op in enumerate(ops):
            if isinstance(op, (CreateOp, UpdateTextOp)) and \
                    (violation := _at_a_limit(op.text)) is not None:
                return OpTextLimitViolation(index, op.uid, violation)
        return None
    return find_op_text_limit_violation(ops)


class _ClockBody(StrictModel):
    ms: int


class _TeethBody(StrictModel):
    drop_cross_page_title: bool


class _StaleTeethBody(StrictModel):
    empty: bool


class _RewriteTeethBody(StrictModel):
    drop_replayed: bool


class _AgeTeethBody(StrictModel):
    as_synced: bool


class _TypedTeethBody(StrictModel):
    any_event: bool


class _LimitTeethBody(StrictModel):
    off: bool


class _StrictLimitTeethBody(StrictModel):
    on: bool


def _batch_lookup(con: Db) -> list[tuple[int, BatchId]]:
    """Every applied batch as (rowid, batch_id), in rowid order."""
    rows = con.select("SELECT rowid AS applied_rowid, batch_id FROM applied_batches ORDER BY rowid")
    return [(r["applied_rowid"], r["batch_id"]) for r in rows]


def _after_rowids(con: Db, log: str) -> list[int]:
    """The applied_batches rowid each row of `log` recorded, in row order;
    0 when no batch had been applied. `log` is one of the harness's own
    table names, never user input."""
    rows = con.select(f"SELECT after_batch AS after_batch_rowid FROM {log} ORDER BY rowid")
    return [r["after_batch_rowid"] for r in rows]


def _after_batches(con: Db, log: str, lookup: list[tuple[int, BatchId]]) -> list[BatchId | None]:
    named = dict(lookup)
    return [named.get(n) for n in _after_rowids(con, log)]


def build_app(data: Path, clock: Clock, config: Config | None = None) -> FastAPI:
    data.mkdir(parents=True, exist_ok=True)
    (data / "assets").mkdir(exist_ok=True)
    template = data / "template.sqlite3"
    build_template(template)
    db_numbers = itertools.count(1)
    if config is None:
        config = Config(
            db_path=template, assets_dir=data / "assets",
            password_salt=SALT.hex(), password_hash=hash_password(PASSWORD, SALT),
            session_secret="ff" * 32, cookie_secure=False,
            openai_api_key_file=data / "no_openai_key", zai_api_key_file=data / "no_zai_key",
            goodlinks_api_key_file=data / "no_goodlinks_key")
    # The template is never served: each example, and the server's first
    # requests before any reset, run on a private copy of it.
    def fresh_copy() -> Path:
        db_path = data / f"db-{next(db_numbers)}.sqlite3"
        shutil.copyfile(template, db_path)
        return db_path

    app = create_app(dataclasses.replace(config, db_path=fresh_copy()))

    # The ops of the last broadcast frame that carried any (seq nudges carry
    # none), kept until taken or reset. With teeth armed the recorded copy
    # loses the page_title of every move that names one, a deliberate echo
    # corruption the ops suite must notice.
    echo: dict = {"ops": None, "drop_cross_page_title": False}
    broadcast = app.state.hub.broadcast

    async def recording_broadcast(message: Frame) -> None:
        ops = message.ops if isinstance(message, OpsFrame) else None
        if ops is not None:
            recorded = copy.deepcopy(ops)
            if echo["drop_cross_page_title"]:
                for op in recorded:
                    if op.get("op") == "move" and op.get("page_title") is not None:
                        op["page_title"] = None
            echo["ops"] = recorded
        await broadcast(message)

    app.state.hub.broadcast = recording_broadcast
    routes_ops.apply_batch = _apply_batch_logging
    ops_apply.plan_op = _plan_op_noting_copies
    ops_apply.load_events = _load_events_with_teeth
    _stale_teeth["empty"] = False
    ops_apply.rewrite_effects = _rewrite_effects_with_teeth
    _rewrite_teeth["drop_replayed"] = False
    ops_apply.text_age = _text_age_with_teeth
    _age_teeth["as_synced"] = False
    stale_text.may_be_typed_since = _may_be_typed_since_with_teeth
    _typed_teeth["any_event"] = False
    ops_core.find_op_text_limit_violation = _find_op_text_limit_violation_with_teeth
    _limit_teeth["off"] = _limit_teeth["at_limit"] = False

    @app.post("/__proptest/reset", dependencies=[Depends(require_auth)])
    def reset(request: Request) -> dict:
        # app.state audit: config is the only attribute bound to the DB
        # (every request opens its own connection from config.db_path).
        # hub holds websocket clients only, login_throttle holds login
        # attempts, assistant and goodlinks hold no DB path, and describe
        # keeps the construction-time config but is disabled here (no
        # OpenAI key), so it never opens a DB. No title or query cache
        # exists on app.state, so there is nothing else to clear.
        db_path = fresh_copy()
        request.app.state.config = dataclasses.replace(request.app.state.config, db_path=db_path)
        clock.set_ms(START_MS)
        echo["ops"] = None
        echo["drop_cross_page_title"] = False
        _stale_teeth["empty"] = False
        _rewrite_teeth["drop_replayed"] = False
        _age_teeth["as_synced"] = False
        _typed_teeth["any_event"] = False
        _limit_teeth["off"] = _limit_teeth["at_limit"] = False
        return {"db_path": str(db_path)}

    @app.post("/__proptest/clock", dependencies=[Depends(require_auth)])
    def set_clock(body: _ClockBody) -> dict:
        clock.set_ms(body.ms)
        return {"ms": body.ms}

    @app.post("/__proptest/rotate-generation", dependencies=[Depends(require_auth)])
    def rotate(request: Request) -> dict:
        con = open_db(request.app.state.config.db_path)
        try:
            generation = sync_meta.rotate_database_generation(con)
            con.commit()
        finally:
            con.close()
        return {"generation": generation}

    @app.get("/__proptest/applied", dependencies=[Depends(require_auth)])
    def applied(request: Request) -> list[dict]:
        con = open_db(request.app.state.config.db_path)
        try:
            rows = con.select(
                "SELECT batch_id, applied_at FROM applied_batches ORDER BY rowid")
            heads = con.select("SELECT latest_seq FROM proptest_heads ORDER BY rowid")
        finally:
            con.close()
        return [{"batch_id": r["batch_id"], "applied_at": r["applied_at"], "head": h["latest_seq"]}
                for r, h in zip(rows, heads, strict=True)]

    @app.get("/__proptest/renames", dependencies=[Depends(require_auth)])
    def renames(request: Request) -> list[dict]:
        con = open_db(request.app.state.config.db_path)
        try:
            # The batch each followed is read apart (see _batch_lookup): the
            # log keeps its applied_batches rowid, and 0 means no batch
            # preceded.
            rows = con.select(
                "SELECT old_title AS log_old_title,"
                " new_title AS log_new_title, seq, at AS log_at,"
                " ord AS log_ord"
                " FROM proptest_renames ORDER BY rowid")
            after = _after_batches(con, "proptest_renames", _batch_lookup(con))
        finally:
            con.close()
        return [{"old_title": r["log_old_title"],
                 "new_title": r["log_new_title"], "seq": r["seq"],
                 "after_batch_id": batch_id,
                 "at": r["log_at"], "ord": r["log_ord"]}
                for r, batch_id in zip(rows, after, strict=True)]

    @app.get("/__proptest/deletes", dependencies=[Depends(require_auth)])
    def deletes(request: Request) -> list[dict]:
        con = open_db(request.app.state.config.db_path)
        try:
            # Read as for renames. Each deleted block uid is its own row,
            # grouped by the delete's `ord` (unique across both logs).
            rows = con.select(
                "SELECT title, seq, at AS log_at, ord AS log_ord"
                " FROM proptest_deletes ORDER BY rowid")
            uid_rows = con.select(
                "SELECT d.ord AS log_ord, j.value AS uid"
                " FROM proptest_deletes d, json_each(d.uids) j"
                " ORDER BY d.rowid, j.key")
            after = _after_batches(con, "proptest_deletes", _batch_lookup(con))
        finally:
            con.close()
        uids: dict[int, list[str]] = {}
        for u in uid_rows:
            uids.setdefault(u["log_ord"], []).append(u["uid"])
        return [{"title": r["title"], "seq": r["seq"],
                 "after_batch_id": batch_id, "at": r["log_at"],
                 "ord": r["log_ord"], "uids": uids.get(r["log_ord"], [])}
                for r, batch_id in zip(rows, after, strict=True)]

    @app.get("/__proptest/copies", dependencies=[Depends(require_auth)])
    def copies(request: Request) -> list[dict]:
        con = open_db(request.app.state.config.db_path)
        try:
            rows = con.select(
                "SELECT uid, target_uid, header_uid, new_header AS log_new_header,"
                " why AS log_why, batch_id, op AS log_op"
                " FROM proptest_copies ORDER BY rowid")
        finally:
            con.close()
        return [{"uid": r["uid"], "block": r["target_uid"], "header_uid": r["header_uid"],
                 "new_header": bool(r["log_new_header"]), "why": r["log_why"],
                 "batch_id": r["batch_id"], "op": r["log_op"]} for r in rows]

    @app.post("/__proptest/echo/take", dependencies=[Depends(require_auth)])
    def echo_take() -> dict:
        ops, echo["ops"] = echo["ops"], None
        return {"ops": ops}

    @app.post("/__proptest/echo/teeth", dependencies=[Depends(require_auth)])
    def echo_teeth(body: _TeethBody) -> dict:
        echo["drop_cross_page_title"] = body.drop_cross_page_title
        return {"drop_cross_page_title": body.drop_cross_page_title}

    @app.post("/__proptest/stale/teeth", dependencies=[Depends(require_auth)])
    def stale_teeth(body: _StaleTeethBody) -> dict:
        _stale_teeth["empty"] = body.empty
        return {"empty": body.empty}

    @app.post("/__proptest/rewrites/teeth", dependencies=[Depends(require_auth)])
    def rewrite_teeth(body: _RewriteTeethBody) -> dict:
        _rewrite_teeth["drop_replayed"] = body.drop_replayed
        return {"drop_replayed": body.drop_replayed}

    @app.post("/__proptest/age/teeth", dependencies=[Depends(require_auth)])
    def age_teeth(body: _AgeTeethBody) -> dict:
        _age_teeth["as_synced"] = body.as_synced
        return {"as_synced": body.as_synced}

    @app.post("/__proptest/typed/teeth", dependencies=[Depends(require_auth)])
    def typed_teeth(body: _TypedTeethBody) -> dict:
        _typed_teeth["any_event"] = body.any_event
        return {"any_event": body.any_event}

    @app.post("/__proptest/limits/teeth", dependencies=[Depends(require_auth)])
    def limit_teeth(body: _LimitTeethBody) -> dict:
        _limit_teeth["off"] = body.off
        return {"off": body.off}

    @app.post("/__proptest/limits/strict", dependencies=[Depends(require_auth)])
    def strict_limit_teeth(body: _StrictLimitTeethBody) -> dict:
        _limit_teeth["at_limit"] = body.on
        return {"on": body.on}

    return app


def log_path(env: Mapping[str, str], data: Path) -> Path:
    return Path(env["PROPTEST_SERVER_LOG"]) if env.get("PROPTEST_SERVER_LOG") else data / "server.log"


def _log_config(path: Path) -> dict:
    # uvicorn's dictConfig closes handlers attached beforehand, so the file
    # handler has to be part of its config.
    config = copy.deepcopy(uvicorn.config.LOGGING_CONFIG)
    config["handlers"]["proptest_file"] = {
        "class": "logging.FileHandler", "filename": str(path), "mode": "w", "formatter": "default"}
    config["loggers"]["pkm.proptest_server"] = {
        "handlers": ["proptest_file"], "level": "ERROR", "propagate": False}
    return config


def serve(app: ASGIApp, log_file: Path) -> None:
    serve_as_production(app, port=PORT, log_config=_log_config(log_file))


def _watch_parent(initial_ppid: int, poll_s: float = 2.0) -> None:
    while os.getppid() == initial_ppid:
        time.sleep(poll_s)
    os.kill(os.getpid(), signal.SIGTERM)


def main() -> int:  # pragma: no cover - process entry point, exercised by the smoke run
    os.environ["PKM_ROW_CHECK"] = "1"
    data = Path(tempfile.mkdtemp(prefix="pkm-proptest-"))
    atexit.register(shutil.rmtree, data, ignore_errors=True)

    def _handle_signal(signum: int, frame: FrameType | None) -> None:
        shutil.rmtree(data, ignore_errors=True)
        sys.exit(0)

    signal.signal(signal.SIGINT, _handle_signal)
    signal.signal(signal.SIGTERM, _handle_signal)
    threading.Thread(target=_watch_parent, args=(os.getppid(),), daemon=True).start()

    web_dist = data / "dist"
    web_dist.mkdir()
    (web_dist / "app-assets").mkdir()
    (web_dist / "index.html").write_text("<!doctype html><title>proptest</title>", encoding="utf-8")

    clock = Clock()
    app = build_app(data, clock)
    app.state.config = dataclasses.replace(app.state.config, web_dist=web_dist)

    @app.exception_handler(Exception)
    async def _log_unhandled(request: Request, exc: Exception) -> PlainTextResponse:
        logger.error("unhandled exception for %s %s", request.method, request.url, exc_info=exc)
        return PlainTextResponse("internal server error", status_code=500)

    serve(app, log_path(os.environ, data))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
