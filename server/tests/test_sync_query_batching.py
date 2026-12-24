"""Hydration must not run one SQL statement per changed entity.
A legal 5,000-entity window would otherwise run one block query plus one
refs query per uid -- 10,000+ statements inside a single read transaction.
These tests seed a window and a snapshot spanning multiple chunk boundaries:
the window's statement count is bounded by chunk count, not by entity count,
and the snapshot reads each whole table in one statement."""
import math

from rawread import read, trace
from pkm.server.db import open_db
from pkm.server.routes_sync import changes_payload as sync_changes
from pkm.server.routes_sync import snapshot_payload as sync_snapshot
from pkm.server.sync_core import CHUNK_SIZE
from pkm.test_data.ids import page_id_of, seq_of
from pkm.contracts.ops import PageId

# spans 3 chunks so chunking (not just "fits in one query") is exercised
BULK_N = CHUNK_SIZE * 2 + 200


def _seed_bulk(con, n, page_id: PageId = page_id_of(1),
               target_page_id: PageId = page_id_of(4)):
    rows = [(f"uid_bulk_{i}", page_id, None, 1000 + i,
              f"bulk block {i} refs [[Paper]]", None, 0, None, None)
             for i in range(n)]
    con.executemany(
        "INSERT INTO blocks(uid, page_id, parent_uid, order_idx, text,"
        " heading, collapsed, created_at, updated_at)"
        " VALUES (?,?,?,?,?,?,?,?,?)", rows)
    con.executemany(
        "INSERT INTO refs VALUES (?,?,?)",
        [(f"uid_bulk_{i}", target_page_id, "link") for i in range(n)])
    con.commit()


def _traced(con, fn):
    queries: list[str] = []
    trace(con, queries.append)
    try:
        return fn(), queries
    finally:
        trace(con, None)


def test_changes_feed_query_count_bounded_by_chunks_not_entities(seeded_config):
    con = open_db(seeded_config.db_path)
    _seed_bulk(con, BULK_N)

    payload, queries = _traced(
        con, lambda: sync_changes(since=seq_of(0), limit=5000, db=con))

    assert len(payload.blocks) == read(con,
        "SELECT count(*) FROM blocks").fetchone()[0]
    expected_chunks = math.ceil(
        len(payload.blocks) / CHUNK_SIZE)
    # old N+1 hydration issued ~2 statements per uid here (~2400+ for
    # BULK_N=1200); batched hydration issues a small, chunk-bounded count.
    assert len(queries) < 4 * expected_chunks + 10
    con.close()


def test_snapshot_reads_blocks_and_refs_once_each(seeded_config):
    con = open_db(seeded_config.db_path)
    _seed_bulk(con, BULK_N)

    payload, queries = _traced(con, lambda: sync_snapshot(db=con))

    assert len(payload.blocks) == read(con,
        "SELECT count(*) FROM blocks").fetchone()[0]
    assert len([q for q in queries if " FROM blocks" in q]) == 1
    assert len([q for q in queries if " FROM refs" in q]) == 1
    con.close()


def test_snapshot_lists_blocks_by_uid_and_refs_by_key(seeded_config):
    """The order is part of the body's bytes. The uids go in reversed, so
    insertion order is not uid order, and a parent sorts after its child."""
    uids = ["Order_B", "a_order", "order_-1", "order_10", "order_2", "z_order"]
    con = open_db(seeded_config.db_path)
    con.executemany(
        "INSERT INTO blocks(uid, page_id, parent_uid, order_idx, text,"
        " collapsed) VALUES (?,1,?,?,'t',0)",
        [(uid, None if uid == "z_order" else "z_order", i)
         for i, uid in enumerate(reversed(uids))])
    keys = [(1, "link"), (1, "tag"), (4, "attribute"), (4, "link")]
    con.executemany("INSERT INTO refs VALUES ('a_order',?,?)", keys[::-1])
    con.commit()

    blocks = sync_snapshot(db=con).blocks
    con.close()

    listed = [b.uid for b in blocks]
    assert listed == sorted(listed)
    assert [uid for uid in listed if uid in uids] == uids
    [refs] = [b.refs for b in blocks if b.uid == "a_order"]
    assert [(r.target_page_id, r.kind) for r in refs] == keys
