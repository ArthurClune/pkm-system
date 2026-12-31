"""Guarded ALTERs in db._ensure_schema_migrations must upgrade a database
predating the assets description columns in place."""
import sqlite3

import pytest

from rawread import query_plan, read
from pkm.server.db import init_db, open_db
from pkm.server.routes_search import TODO_ROWS
from pkm.server.sync_meta import plain_space_title_canonicalization_active
from pkm.contracts.ops import BlockUid, PageId, text_hash
from pkm.database import connect
from pkm.test_data.ids import page_id_of, uid_of

OLD_ASSETS_DDL = """
CREATE TABLE assets(
  sha256      TEXT PRIMARY KEY,
  filename    TEXT NOT NULL,
  mime        TEXT NOT NULL,
  size        INTEGER NOT NULL,
  created_at  INTEGER
);
"""


def test_existing_assets_table_gains_description_columns(tmp_path):
    db_path = tmp_path / "pkm.sqlite3"
    con = connect(db_path)
    con.executescript(OLD_ASSETS_DDL)
    con.execute("INSERT INTO assets VALUES ('ab'*32, 'a.png', 'image/png', 3, NULL)")
    con.commit()
    con.close()

    init_db(db_path)  # IF-NOT-EXISTS DDL skips the table; migration must ALTER it

    con = open_db(db_path)
    cols = {r[1] for r in read(con, "PRAGMA table_info(assets)")}
    assert {"description", "described_at", "describe_error"} <= cols
    row = con.select_one("SELECT description, described_at, describe_error"
                         " FROM assets")
    assert row == {"description": None, "described_at": None,
                   "describe_error": None}
    con.close()


def test_fresh_db_has_description_columns(tmp_path):
    db_path = tmp_path / "pkm.sqlite3"
    init_db(db_path)
    con = open_db(db_path)
    cols = {r[1] for r in read(con, "PRAGMA table_info(assets)")}
    assert {"description", "described_at", "describe_error"} <= cols
    con.close()


def test_existing_db_gains_plain_space_title_canonicalization_metadata(tmp_path):
    db_path = tmp_path / "pkm.sqlite3"
    con = connect(db_path)
    con.executescript(OLD_ASSETS_DDL)
    con.commit()
    con.close()

    init_db(db_path)

    con = open_db(db_path)
    row = con.select_one(
        "SELECT value AS sync_meta_value FROM sync_meta"
        " WHERE key = 'plain_space_title_canonicalization'")
    assert row is not None
    assert row["sync_meta_value"] == "0"
    assert plain_space_title_canonicalization_active(con) is False
    con.close()


def test_block_refs_backfill_fills_historical_rows(tmp_path):
    from pkm.server.db import init_db, open_db
    db_path = tmp_path / "pkm.sqlite3"
    init_db(db_path)
    con = open_db(db_path)
    con.execute("INSERT INTO pages VALUES (1, 'P', NULL, NULL)")
    con.execute(
        "INSERT INTO blocks(uid, page_id, parent_uid, order_idx, text,"
        " heading, collapsed) VALUES ('uid_src01', 1, NULL, 0,"
        " 'see ((uid_tgt01))', NULL, 0)")
    # simulate a database predating block_refs: rows exist but no index, no
    # marker
    con.execute("DELETE FROM sync_meta WHERE key = 'block_refs_backfilled'")
    con.commit()
    con.close()

    init_db(db_path)  # idempotent second run performs the catch-up
    con = open_db(db_path)
    rows = {tuple(r.values()) for r in con.select(
        "SELECT src_block_uid, target_block_uid FROM block_refs")}
    marker = con.select(
        "SELECT value AS sync_meta_value FROM sync_meta WHERE key = 'block_refs_backfilled'")[0]["sync_meta_value"]
    con.close()
    assert rows == {("uid_src01", "uid_tgt01")}
    assert marker == "1"


def test_block_refs_backfill_is_guarded(tmp_path):
    from pkm.server.db import init_db, open_db
    db_path = tmp_path / "pkm.sqlite3"
    init_db(db_path)  # empty graph: marker set, table legitimately empty
    con = open_db(db_path)
    con.execute("INSERT INTO pages VALUES (1, 'P', NULL, NULL)")
    con.execute(
        "INSERT INTO blocks(uid, page_id, parent_uid, order_idx, text,"
        " heading, collapsed) VALUES ('uid_src02', 1, NULL, 0,"
        " 'see ((uid_tgt02))', NULL, 0)")
    con.commit()
    con.close()

    init_db(db_path)  # marker present: must NOT re-scan
    con = open_db(db_path)
    rows = con.select("SELECT * FROM block_refs")
    con.close()
    assert rows == []  # write path owns post-marker rows, not startup


# The journal as it stood before block tombstones recorded their page.
OLD_CHANGES_DDL = """
CREATE TABLE changes(
  seq        INTEGER PRIMARY KEY AUTOINCREMENT,
  kind       TEXT NOT NULL CHECK(kind IN ('block','page','sidebar')),
  entity_id  TEXT NOT NULL,
  deleted    INTEGER NOT NULL DEFAULT 0
);
CREATE TRIGGER blocks_chg_ad AFTER DELETE ON blocks BEGIN
  INSERT INTO changes(kind, entity_id, deleted) VALUES ('block', old.uid, 1);
END;
"""


def _old_journal_db(db_path):
    from pkm.schema import BASE_DDL
    con = connect(db_path)
    con.executescript(BASE_DDL + OLD_CHANGES_DDL)
    con.execute("INSERT INTO pages VALUES (1, 'P', NULL, NULL)")
    con.execute(
        "INSERT INTO blocks(uid, page_id, parent_uid, order_idx, text,"
        " heading, collapsed) VALUES ('uid_old01', 1, NULL, 0, 'a', NULL, 0)")
    con.execute("DELETE FROM blocks WHERE uid = 'uid_old01'")
    con.commit()
    con.close()


def _delete_one(db_path, uid: BlockUid, page_id: PageId):
    con = open_db(db_path)
    con.execute(
        "INSERT INTO blocks(uid, page_id, parent_uid, order_idx, text,"
        " heading, collapsed) VALUES (?, ?, NULL, 0, 'b', NULL, 0)",
        (uid, page_id))
    con.execute("DELETE FROM blocks WHERE uid = ?", (uid,))
    con.commit()
    rows = [tuple(r.values()) for r in con.select(
        "SELECT kind AS change_kind, entity_id, deleted,"
        " page_id AS change_page_id FROM changes"
        " WHERE entity_id = ? ORDER BY seq", (uid,))]
    con.close()
    return rows


def test_existing_journal_gains_the_tombstone_page_and_its_trigger(tmp_path):
    db_path = tmp_path / "pkm.sqlite3"
    _old_journal_db(db_path)

    init_db(db_path)  # IF-NOT-EXISTS DDL skips table and trigger
    init_db(db_path)  # and a second startup changes nothing

    con = open_db(db_path)
    assert "page_id" in {r[1] for r in read(con, "PRAGMA table_info(changes)")}
    old = con.select("SELECT deleted, page_id AS change_page_id FROM changes"
                     " WHERE entity_id = 'uid_old01' AND deleted = 1")[0]
    assert tuple(old.values()) == (1, None)
    assert read(con,
        "SELECT COUNT(*) FROM sqlite_master WHERE type = 'trigger'"
        " AND name = 'blocks_chg_ad'").fetchone()[0] == 1
    con.close()
    assert _delete_one(db_path, uid_of("uid_new01"), page_id_of(1)) == [
        ("block", "uid_new01", 0, None), ("block", "uid_new01", 1, 1)]


def test_fresh_journal_records_a_deleted_blocks_page(tmp_path):
    db_path = tmp_path / "pkm.sqlite3"
    init_db(db_path)
    con = open_db(db_path)
    con.execute("INSERT INTO pages VALUES (7, 'P', NULL, NULL)")
    con.commit()
    con.close()
    assert _delete_one(db_path, uid_of("uid_new02"), page_id_of(7)) == [
        ("block", "uid_new02", 0, None), ("block", "uid_new02", 1, 7)]


def test_block_rewrites_gains_kind_on_an_old_database(tmp_path):
    db_path = tmp_path / "pkm.sqlite3"
    con = connect(db_path)
    con.executescript("""
        CREATE TABLE block_rewrites(
          uid        TEXT NOT NULL,
          base_hash  TEXT NOT NULL,
          after_hash TEXT NOT NULL,
          old_title  TEXT NOT NULL,
          new_title  TEXT NOT NULL,
          created_at INTEGER NOT NULL
        );
        INSERT INTO block_rewrites VALUES ('u1', 'a', 'b', 'Old', 'New', 1);
    """)
    con.commit()
    con.close()

    init_db(db_path)

    con = open_db(db_path)
    cols = {r[1] for r in read(con, "PRAGMA table_info(block_rewrites)")}
    assert "kind" in cols
    assert con.select(
        "SELECT kind AS rewrite_kind FROM block_rewrites")[0]["rewrite_kind"] == "retitle"
    with pytest.raises(sqlite3.IntegrityError):
        con.execute("INSERT INTO block_rewrites(uid, base_hash, after_hash,"
                    " old_title, new_title, created_at, kind) VALUES"
                    " ('u2', 'a', 'b', 'x', 'y', 1, 'bogus')")
    con.close()


def test_an_old_database_gains_page_renames_and_the_journal_positions(
        tmp_path):
    db_path = tmp_path / "pkm.sqlite3"
    before, after = text_hash("[[Old]]"), text_hash("[[New]]")
    con = connect(db_path)
    con.executescript(f"""
        CREATE TABLE block_rewrites(
          uid        TEXT NOT NULL,
          base_hash  TEXT NOT NULL,
          after_hash TEXT NOT NULL,
          old_title  TEXT NOT NULL,
          new_title  TEXT NOT NULL,
          created_at INTEGER NOT NULL,
          kind       TEXT NOT NULL DEFAULT 'retitle'
        );
        INSERT INTO block_rewrites VALUES
          ('uid_old1', '{before}', '{after}', 'Old', 'New', 1, 'retitle');
    """)
    con.commit()
    con.close()

    init_db(db_path)
    init_db(db_path)  # a second start finds nothing left to add

    con = open_db(db_path)
    assert con.select(
        "SELECT uid, base_hash, after_hash, old_title AS rewrite_old_text,"
        " new_title AS rewrite_new_text, base_seq, after_seq, copy_seq,"
        " sent_by, own_base_seq FROM block_rewrites") == [{
            "uid": "uid_old1", "base_hash": before, "after_hash": after,
            "rewrite_old_text": "Old", "rewrite_new_text": "New",
            "base_seq": None, "after_seq": None, "copy_seq": None,
            "sent_by": None, "own_base_seq": None}]
    assert con.select("SELECT * FROM page_renames") == []
    con.close()


@pytest.mark.parametrize("before", [
    None,
    "CREATE INDEX idx_blocks_todo ON blocks(uid)"
    " WHERE instr(text, 'TODO') BETWEEN 3 AND 7"])
def test_an_old_database_finds_its_todos_by_index(tmp_path, before):
    db_path = tmp_path / "pkm.sqlite3"
    init_db(db_path)
    con = open_db(db_path)
    con.execute("DROP INDEX idx_blocks_todo")
    if before is not None:
        con.execute(before)
    con.commit()
    con.close()

    init_db(db_path)

    con = open_db(db_path)
    plan = query_plan(con, f"{TODO_ROWS} ORDER BY p.title")
    con.close()
    assert "SCAN b USING INDEX idx_blocks_todo" in plan
