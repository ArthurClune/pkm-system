import fcntl
import os
import sys
import time

import pytest

from perfcheck import build as b
from perfcheck.fixture import generate
from rawread import read
from pkm.database import connect


@pytest.fixture()
def cache(tmp_path, monkeypatch):
    monkeypatch.setenv("PKM_PERF_CACHE", str(tmp_path / "cache"))
    return tmp_path / "cache"


def test_build_applies_every_create(tmp_path):
    dest = tmp_path / "fx.sqlite3"
    b.build(dest, seed=1, scale=0.02)
    fx = generate(1, 0.02)
    n_creates = sum(1 for bt in fx.batches for op in bt.ops if op["op"] == "create")
    con = connect(dest)
    assert read(con, "SELECT COUNT(*) FROM blocks").fetchone()[0] == n_creates
    assert read(con, "SELECT COUNT(*) FROM assets").fetchone()[0] == len(fx.assets)
    assert read(con, "SELECT COUNT(*) FROM sidebar_entries").fetchone()[0] == len(fx.sidebar)
    # triggers ran: FTS and the change journal are populated
    assert read(con, "SELECT COUNT(*) FROM blocks_fts").fetchone()[0] == n_creates
    assert read(con, "SELECT COUNT(*) FROM changes").fetchone()[0] > 0
    assert read(con, "PRAGMA integrity_check").fetchone()[0] == "ok"


def test_cached_fixture_reuses_file(cache, monkeypatch):
    p1 = b.cached_fixture(1, 0.02)
    inode = p1.stat().st_ino
    monkeypatch.setattr(b, "build", lambda *a, **k: pytest.fail("rebuilt a cached fixture"))
    p2 = b.cached_fixture(1, 0.02)
    assert p1 == p2 and p2.stat().st_ino == inode
    assert p1.parent == cache


def test_cache_key_tracks_ddl_but_fixture_hash_does_not(monkeypatch):
    k1, h1 = b.cache_key(1, 1.0), b.fixture_hash()
    monkeypatch.setattr(b, "DDL", b.DDL + "\n-- changed")
    assert b.cache_key(1, 1.0) != k1
    assert b.fixture_hash() == h1


def test_cache_key_tracks_product_source(tmp_path, monkeypatch):
    # refs and block_refs are written by Python in the product's write path,
    # not by triggers, so a product change must rebuild the fixture
    (tmp_path / "server").mkdir()
    src = tmp_path / "server" / "store.py"
    src.write_text("x = 1\n")
    monkeypatch.setattr(b, "_PRODUCT_ROOT", tmp_path)
    k1, h1 = b.cache_key(1, 1.0), b.fixture_hash()
    src.write_text("x = 2\n")
    assert b.cache_key(1, 1.0) != k1
    src.write_text("x = 1\n")
    assert b.cache_key(1, 1.0) == k1
    src.rename(tmp_path / "store.py")  # same bytes, different module
    assert b.cache_key(1, 1.0) != k1
    assert b.fixture_hash() == h1


def test_cache_key_tracks_build_module_source(monkeypatch):
    # build.py drives the write path (apply_batch calls, insert order); a
    # change there must rebuild the cached fixture too
    k1 = b.cache_key(1, 1.0)
    monkeypatch.setattr(b, "_BUILD_SRC", b"changed")
    assert b.cache_key(1, 1.0) != k1


def test_cache_key_parts_are_delimited(monkeypatch):
    monkeypatch.setattr(b, "_FIXTURE_SRC", b"ab")
    monkeypatch.setattr(b, "DDL", "c")
    k1 = b.cache_key(1, 1.0)
    monkeypatch.setattr(b, "_FIXTURE_SRC", b"a")
    monkeypatch.setattr(b, "DDL", "bc")
    assert b.cache_key(1, 1.0) != k1


def _age(path, seconds):
    t = time.time() - seconds
    os.utime(path, (t, t))


def test_cached_fixture_prunes_unused_fixtures_and_orphaned_temps(cache):
    cache.mkdir()
    day = 86_400
    for name, age in [("fixture-old.sqlite3", 8 * day), ("fixture-old.sqlite3-wal", 8 * day),
                      ("fixture-recent.sqlite3", 2 * day),
                      ("tmporphan.sqlite3", 2 * 3600), ("tmporphan.sqlite3-shm", 2 * 3600),
                      ("tmpfresh.sqlite3", 0)]:
        (cache / name).write_bytes(b"")
        _age(cache / name, age)
    target = b.cached_fixture(1, 0.02)
    left = sorted(p.name for p in cache.glob("*.sqlite3*"))
    assert left == sorted(["fixture-recent.sqlite3", "tmpfresh.sqlite3", target.name])
    # a reused fixture counts as used now, so it is never the stale one
    _age(target, 30 * day)
    b.cached_fixture(1, 0.02)
    assert time.time() - target.stat().st_mtime < 60


def test_cache_lock_fails_naming_the_holder_after_waiting(cache, monkeypatch):
    cache.mkdir()
    monkeypatch.setattr(b, "LOCK_WAIT_S", 0)
    with (cache / "cache.lock").open("a") as held:
        fcntl.flock(held, fcntl.LOCK_EX | fcntl.LOCK_NB)
        with pytest.raises(b.CacheLockTimeout, match="the fixture cache"):
            with b.cache_lock("cache", "the fixture cache"):
                pytest.fail("took a held lock")
    with b.cache_lock("cache", "the fixture cache"):
        pass  # released with the holder's file


def test_build_seeds_a_rename_with_a_block_rewrites_row(tmp_path):
    from pkm.contracts.ops import text_hash

    from perfcheck.fixture import (RENAME_REF_TEXT, RENAME_SOURCE_TITLE,
                                   RENAME_TARGET_TITLE)

    dest = tmp_path / "fx.sqlite3"
    b.build(dest, seed=1, scale=0.02)
    fx = generate(1, 0.02)
    con = connect(dest)
    try:
        titles = {r["title"] for r in con.select("SELECT title FROM pages")}
        assert RENAME_TARGET_TITLE in titles
        assert RENAME_SOURCE_TITLE not in titles
        rewritten = con.select(
            "SELECT base_hash, after_hash, old_title AS rewrite_old_text,"
            " new_title AS rewrite_new_text FROM block_rewrites"
            " WHERE uid = ?", (fx.landmarks.rename_ref_uid,))
        assert len(rewritten) == 1
        base_hash, after_hash = rewritten[0]["base_hash"], rewritten[0]["after_hash"]
        old_title, new_title = rewritten[0]["rewrite_old_text"], rewritten[0]["rewrite_new_text"]
        assert base_hash == text_hash(RENAME_REF_TEXT)
        assert old_title == RENAME_SOURCE_TITLE
        assert new_title == RENAME_TARGET_TITLE
        current_text = con.select("SELECT text FROM blocks WHERE uid = ?", (fx.landmarks.rename_ref_uid,))[0]["text"]
        assert after_hash == text_hash(current_text)
        assert current_text == RENAME_REF_TEXT.replace(RENAME_SOURCE_TITLE, RENAME_TARGET_TITLE)
    finally:
        con.close()


def test_failed_build_leaves_no_cache_file(cache, monkeypatch):
    def boom(*a, **k):
        raise RuntimeError("boom")
    monkeypatch.setattr(b, "apply_batch", boom)
    with pytest.raises(RuntimeError):
        b.cached_fixture(1, 0.02)
    assert not list(cache.glob("*.sqlite3"))


def _batch():
    from pkm.contracts.ops import CreatePageOp, OpBatch
    from pkm.test_data.ids import batch_id_of, client_id_of, raw_title_of
    return OpBatch(client_id=client_id_of("perf-test"),
                   batch_id=batch_id_of("perf-test-1"),
                   ops=[CreatePageOp(op="create_page",
                                     page_title=raw_title_of("Perf"))])


def test_build_judges_a_batch_where_this_tree_has_the_judge():
    from pkm.server.ops_core import JudgedBatch
    assert isinstance(b._judged(_batch()), JudgedBatch)


def test_build_passes_the_batch_through_on_a_base_without_the_judge(
        monkeypatch):
    # The merge-base run imports this harness with an older `pkm`, whose
    # apply_batch takes the batch itself and judges it there.
    monkeypatch.delattr(b.ops_core, "judge_batch")
    batch = _batch()
    assert b._judged(batch) is batch


def _rename_args(db_path):
    from pkm.refs import normalize_title
    from pkm.test_data.ids import canonical_title_of, page_id_of
    old = canonical_title_of(normalize_title("Old"))
    new = canonical_title_of(normalize_title("New"))
    return (connect(db_path), page_id_of(1), old, new, 2, str)


def _record_renames(monkeypatch, module) -> list[tuple]:
    calls: list[tuple] = []
    monkeypatch.setattr(module, "rename_page_rows",
                        lambda *args: calls.append(args), raising=False)
    return calls


def test_build_renames_through_page_changes(tmp_path, monkeypatch):
    from pkm.server import page_changes
    calls = _record_renames(monkeypatch, page_changes)
    args = _rename_args(tmp_path / "x.sqlite3")
    b._rename_page(*args)
    assert calls == [args]


def test_build_renames_through_store_on_a_base_without_page_changes(
        tmp_path, monkeypatch):
    # The merge-base run imports this harness with an older `pkm`, which
    # keeps rename_page_rows in store.
    from pkm.server import store
    calls = _record_renames(monkeypatch, store)
    monkeypatch.setitem(sys.modules, "pkm.server.page_changes", None)
    args = _rename_args(tmp_path / "x.sqlite3")
    b._rename_page(*args)
    assert calls == [args]


def test_build_does_not_hide_another_missing_module(tmp_path, monkeypatch):
    from pkm.server import store
    _record_renames(monkeypatch, store)
    monkeypatch.delitem(sys.modules, "pkm.server.page_changes",
                        raising=False)
    monkeypatch.setitem(sys.modules, "pkm.server.rewrite_log", None)
    with pytest.raises(ModuleNotFoundError, match="rewrite_log"):
        b._rename_page(*_rename_args(tmp_path / "x.sqlite3"))


def test_build_pins_db_generation(tmp_path):
    # the schema seeds a random db_generation that rides in the gzipped sync
    # snapshot; two builds must agree on it or H/cold api_bytes jitters
    gens = []
    for name in ("a.sqlite3", "b.sqlite3"):
        dest = tmp_path / name
        b.build(dest, seed=1, scale=0.02)
        con = connect(dest)
        gens.append(read(
            con, "SELECT value FROM sync_meta WHERE key='db_generation'"
        ).fetchone()[0])
        con.close()
    assert gens[0] == gens[1] == b.FIXTURE_DB_GENERATION


@pytest.mark.parametrize("table", ["blocks_fts", "pages_fts"])
def test_build_leaves_each_fts_index_as_one_segment(tmp_path, table):
    # an unmerged index makes the first FTS write of a scenario pay a segment
    # merge whose size depends on the fixture, shifting every write count
    dest = tmp_path / "fx.sqlite3"
    b.build(dest, seed=1, scale=0.02)
    con = connect(dest)
    segments = read(con, f"SELECT COUNT(DISTINCT segid) FROM {table}_idx").fetchone()[0]
    con.close()
    assert segments == 1
