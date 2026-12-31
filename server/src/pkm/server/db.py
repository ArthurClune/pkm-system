# pattern: Imperative Shell
"""SQLite connection helper and FastAPI dependencies."""
from __future__ import annotations

import sqlite3
from collections.abc import Generator, Iterator
from contextlib import contextmanager
from pathlib import Path

from fastapi import HTTPException, Request

from pkm.database import Db, connect
from pkm.refs import extract
from pkm.schema import BLOCKS_CHG_AD_TRIGGER, DDL, TODO_INDEX_DDL
from pkm.server.config import Config
from pkm.server.db_core import sqlite_too_old
from pkm.todo import marker_sql


# Genuine writer contention (two connections' write transactions racing)
# should retry briefly rather than fail outright; init_db() below removes
# the far larger, un-retriable source of lock errors (per-connection
# WAL/DDL setup racing an in-flight transaction).
BUSY_TIMEOUT_MS = 5000


def _ensure_schema_migrations(con: Db) -> None:
    """Apply additive migrations that cannot be expressed with IF NOT EXISTS."""
    columns = con.table_columns("blocks")
    if "view_type" not in columns:
        con.execute(
            "ALTER TABLE blocks ADD COLUMN view_type TEXT "
            "CHECK(view_type IN ('numbered','document'))")
    asset_columns = con.table_columns("assets")
    for col, decl in (("description", "TEXT"), ("described_at", "INTEGER"),
                      ("describe_error", "TEXT")):
        if col not in asset_columns:
            con.execute(f"ALTER TABLE assets ADD COLUMN {col} {decl}")
    rewrite_columns = con.table_columns("block_rewrites")
    if "kind" not in rewrite_columns:
        con.execute(
            "ALTER TABLE block_rewrites ADD COLUMN kind TEXT NOT NULL"
            " DEFAULT 'retitle' CHECK(kind IN ('retitle','unlink','inline'))")
    for col, decl in (("base_seq", "INTEGER"), ("after_seq", "INTEGER"),
                      ("copy_seq", "INTEGER"), ("sent_by", "TEXT"),
                      ("own_base_seq", "INTEGER")):
        if col not in rewrite_columns:
            con.execute(f"ALTER TABLE block_rewrites ADD COLUMN {col} {decl}")
    _ensure_changes_page_id(con)
    _ensure_todo_index(con)


def _ensure_todo_index(con: Db) -> None:
    """Replace an index made for an earlier `marker_sql`: IF NOT EXISTS keeps
    it, and no query repeats its predicate any more."""
    index = con.stored_sql("index", "idx_blocks_todo")
    if index is None or marker_sql("text") not in index:
        con.execute("DROP INDEX IF EXISTS idx_blocks_todo")
        con.execute(TODO_INDEX_DDL)


def _ensure_changes_page_id(con: Db) -> None:
    """Bring a journal that predates `changes.page_id` up to date: the
    column (NULL on every existing row) and a delete trigger that fills
    it. The trigger is checked on its own, not through the column, so a
    startup interrupted between the two finishes the job on the next one."""
    columns = con.table_columns("changes")
    if "page_id" not in columns:
        con.execute("ALTER TABLE changes ADD COLUMN page_id INTEGER")
    trigger = con.stored_sql("trigger", "blocks_chg_ad")
    if trigger is None or "page_id" not in trigger:
        con.execute("DROP TRIGGER IF EXISTS blocks_chg_ad")
        con.execute(BLOCKS_CHG_AD_TRIGGER)


def _backfill_created_at(con: Db) -> None:
    """Fill NULL blocks.created_at from the block's page, for
    blocks that predate created_at existing (old Roam imports lacking
    :create/time). MIN() of the page's created_at and the block's own
    updated_at, because a merged/moved block can sit on a page created
    after the block was last edited -- taking the page's value alone could
    then mint a created_at *after* updated_at, which no genuine "created"
    timestamp should ever be. COALESCE covers pages whose own created_at is
    NULL, falling back to the block's updated_at so the UPDATE can never
    write NULL back. Plain `WHERE created_at IS NULL` makes this a no-op
    on any later run, and it is a normal UPDATE -- the blocks_chg_au
    trigger fires as usual, so replicas pick the backfilled values up
    through ordinary sync."""
    con.execute(
        "UPDATE blocks SET created_at = MIN("
        "  COALESCE((SELECT created_at FROM pages WHERE pages.id = blocks.page_id),"
        "           updated_at),"
        "  updated_at)"
        " WHERE created_at IS NULL AND updated_at IS NOT NULL")


def _backfill_block_refs(con: Db) -> None:
    """One-time historical catch-up. Blocks written before
    ops_apply maintained block_refs are indexed exactly once, guarded by a
    sync_meta marker rather than "table is empty" -- an empty table is a
    legitimate state for a graph with no ((refs)). Runs inside init_db's
    single commit: a failure aborts startup rather than leaving a
    half-filled index that silently undercounts. The write path owns all
    rows after the marker is set."""
    done = con.select_one(
        "SELECT value AS sync_meta_value FROM sync_meta"
        " WHERE key = 'block_refs_backfilled'")
    if done is not None and done["sync_meta_value"] == "1":
        return
    for row in con.select("SELECT uid, text FROM blocks"):
        targets = extract(row["text"]).block_refs
        if targets:
            con.executemany("INSERT OR IGNORE INTO block_refs VALUES (?,?)",
                            [(row["uid"], t) for t in targets])
    con.execute(
        "INSERT INTO sync_meta(key, value) VALUES ('block_refs_backfilled','1')"
        " ON CONFLICT(key) DO UPDATE SET value = '1'")


def init_db(path: Path) -> None:
    """One-time, idempotent database setup: switch to WAL journal mode and
    apply the base schema. Call this once at process startup (serve
    entrypoints) or from test fixtures, before any connection-per-request
    is opened — never from open_db() itself. Both operations here take
    locks that are incompatible with any other connection's open write
    transaction, so running them per-request (the previous behavior)
    could raise 'database is locked' on an ordinary concurrent request.

    schema.DDL is entirely IF-NOT-EXISTS, and guarded column
    migrations run immediately afterwards, so setup is safe for every
    database this can be pointed at: a brand-new, empty
    data dir (no Roam import ever run -- previously left with zero
    tables, so every page route 500'd with 'no such table: pages'), a
    database the importer already built (same DDL, so this is a no-op),
    and an already-populated database missing a table added
    since (e.g. sidebar_entries or blocks.view_type), which picks it up
    with no manual migration step. Then _backfill_created_at() fills any
    NULL blocks.created_at left by old Roam imports; like the
    migrations above it is guarded to be a no-op past the first run.
    _backfill_block_refs() catches up the `((uid))` index once,
    guarded by a sync_meta marker.

    It first refuses a SQLite older than the SQL the server runs needs
    (`db_core.sqlite_too_old`), before the file is opened or made."""
    problem = sqlite_too_old(sqlite3.sqlite_version)
    if problem is not None:
        raise RuntimeError(problem)
    con = connect(path)
    try:
        con.execute("PRAGMA journal_mode=WAL")
        con.execute("PRAGMA recursive_triggers=ON")
        con.executescript(DDL)
        _ensure_schema_migrations(con)
        _backfill_created_at(con)
        _backfill_block_refs(con)
        con.commit()
    finally:
        con.close()


def open_db(path: Path) -> Db:
    con = connect(path, check_same_thread=False)
    con.execute("PRAGMA foreign_keys=ON")
    con.execute("PRAGMA recursive_triggers=ON")
    con.execute(f"PRAGMA busy_timeout={BUSY_TIMEOUT_MS}")
    return con


def get_config(request: Request) -> Config:
    return request.app.state.config


def get_db(request: Request) -> Iterator[Db]:
    con = open_db(request.app.state.config.db_path)
    try:
        yield con
    finally:
        con.close()


@contextmanager
def write_txn(db: Db) -> Generator[None]:
    """The write transaction of a route that advances the journal: `BEGIN
    IMMEDIATE` on entry, so the body's first read already holds the write
    lock; a lock the busy timeout could not take is a 503 with
    `Retry-After`, never the raw `OperationalError`; a raise rolls back
    and propagates; a clean exit, a `return` included, commits. The body
    never commits, rolls back or awaits, and the nudge follows the `with`.
    """
    try:
        db.begin_immediate()
    except sqlite3.OperationalError as exc:
        if "locked" not in str(exc):
            raise
        raise HTTPException(status_code=503, headers={"Retry-After": "1"},
                            detail="database busy, retry") from exc
    try:
        yield
        db.commit()
    except BaseException:
        db.rollback()
        raise


@contextmanager
def read_txn(db: Db) -> Generator[None]:
    """One read snapshot for a multi-statement read, so a write committed
    between its statements cannot reach half of a payload. The body never
    writes; the snapshot ends on exit, a raise or a `return`."""
    db.execute("BEGIN")
    try:
        yield
    finally:
        db.rollback()
