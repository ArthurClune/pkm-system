import sqlite3
from urllib.parse import quote

import pytest

from rawread import read
from pkm.server.db import open_db
from pkm.server.page_changes import (
    append_page_without_rewrite,
    retitle_page_without_rewrite,
    rewrite_snapshotted_blocks,
)
from pkm.server.sync_meta import title_reader
from pkm.test_data.ids import (canonical_title_of, page_id_of, raw_title_of,
                               seq_of, uid_of)
from pkm.contracts.ops import PageId
from pkm.database import connect


def _rename(client, title_text: str, new, allow_merge=False):
    return client.post(f"/api/page/{title_text}/rename",
                       json={"new_title": raw_title_of(new),
                             "allow_merge": allow_merge})


def _write_state(config):
    queries = {
        "pages": "SELECT id AS page_id, title, created_at, updated_at"
                 " FROM pages ORDER BY id",
        "blocks": "SELECT * FROM blocks ORDER BY uid",
        "refs": (
            "SELECT src_block_uid, target_page_id, kind AS ref_kind FROM refs"
            " ORDER BY 1, 2, 3"
        ),
        "sidebar_entries": "SELECT id AS sidebar_entry_id, title,"
                           " order_idx AS sidebar_order_idx"
                           " FROM sidebar_entries ORDER BY id",
        "changes": "SELECT seq, kind AS change_kind, entity_id, deleted,"
                   " page_id AS change_page_id FROM changes ORDER BY seq",
    }
    index_queries = {
        "pages_fts": "SELECT rowid, title AS indexed_title FROM pages_fts ORDER BY rowid",
        "blocks_fts": "SELECT rowid, * FROM blocks_fts ORDER BY rowid",
    }
    con = connect(config.db_path)
    try:
        return {
            **{table: con.select(query) for table, query in queries.items()},
            **{table: read(con, query).fetchall()
               for table, query in index_queries.items()},
        }
    finally:
        con.close()


def test_rename_updates_title_and_referencing_text(client):
    r = _rename(client, "Machine Learning", "ML Stuff")
    assert r.status_code == 200
    assert r.json() == {"result": "renamed", "title": "ML Stuff"}

    assert client.get("/api/page/Machine Learning").status_code == 404
    body = client.get("/api/page/ML Stuff").json()
    assert [b["text"] for b in body["blocks"]] == ["Tags:: #AI", "Papers"]

    # the daily page's [[link]] text followed the rename
    daily = client.get("/api/page/July 7th, 2026").json()
    assert "Studying [[ML Stuff]] today" in [b["text"] for b in daily["blocks"]]


def test_rename_keeps_backlinks(client, seeded_config):
    _rename(client, "Machine Learning", "ML Stuff")
    con = connect(seeded_config.db_path)
    refs = con.select("SELECT src_block_uid, kind AS ref_kind FROM refs"
                      " WHERE target_page_id = 1")
    con.close()
    assert ("uid_b4", "link") in [(r["src_block_uid"], r["ref_kind"]) for r in refs]
    body = client.get("/api/page/ML Stuff").json()
    assert body["backlinks"]["total_pages"] == 1


def test_rename_does_not_recreate_old_page(client):
    _rename(client, "Machine Learning", "ML Stuff")
    # rewriting must not leave any block text resolving to the old title
    assert client.get("/api/page/Machine Learning").status_code == 404


def test_rename_updates_search_index(client):
    _rename(client, "Machine Learning", "Deep Learning Notes")
    pages = client.get("/api/search?q=Deep Learning Notes").json()["pages"]
    assert any(p["title"] == "Deep Learning Notes" for p in pages)


def test_rename_retitles_sidebar_entry(client):
    add = client.post("/api/sidebar", json={"title": "Machine Learning"})
    entry_id = add.json()["id"]
    _rename(client, "Machine Learning", "ML Stuff")
    entries = client.get("/api/sidebar").json()["entries"]
    assert any(e["id"] == entry_id and e["title"] == "ML Stuff"
               for e in entries)


def test_rename_case_fix_is_plain_rename(client):
    r = _rename(client, "AI", "ai")
    assert r.status_code == 200
    assert r.json()["result"] == "renamed"
    assert client.get("/api/page/ai").status_code == 200


def test_rename_missing_page_404(client):
    assert _rename(client, "No Such Page", "X").status_code == 404


def test_rename_unchanged_title_400(client):
    assert _rename(client, "AI", "AI").status_code == 400


def test_rename_blank_title_422(client):
    assert _rename(client, "AI", "   ").status_code == 422


@pytest.mark.parametrize("title_text", ["a]", "a[", "a`b", "`", "x #y"])
def test_rename_to_unspellable_title_422(client, title_text):
    r = _rename(client, "AI", title_text)
    assert r.status_code == 422
    assert "unsupported page-title syntax" in r.json()["detail"]
    assert client.get("/api/page/AI").status_code == 200


def test_a_merge_into_an_old_page_with_a_backtick_is_refused(
        client, seeded_config):
    con = open_db(seeded_config.db_path)
    try:
        con.execute("INSERT INTO pages(title) VALUES ('a`b')")
        con.commit()
    finally:
        con.close()
    r = _rename(client, "AI", "a`b", allow_merge=True)
    assert r.status_code == 422
    assert "unsupported page-title syntax" in r.json()["detail"]


def test_rename_follows_a_padded_ref_once_plain_space_titles_are_active(
        client, seeded_config):
    from pkm.server.sync_meta import set_plain_space_title_canonicalization
    con = connect(seeded_config.db_path)
    set_plain_space_title_canonicalization(con, True)
    con.commit()
    con.close()
    r = client.post("/api/ops", json={
        "client_id": "c1", "batch_id": "padded01",
        "ops": [{"op": "update_text", "uid": "uid_b4",
                 "text": "see [[ AI ]] and #[[ AI ]]"}]})
    assert r.status_code == 200
    ai_id = _page_id(seeded_config, "AI")

    assert _rename(client, "AI", "Artificial").status_code == 200

    con = connect(seeded_config.db_path)
    try:
        text = con.select("SELECT text FROM blocks WHERE uid = 'uid_b4'")
        targets = con.select(
            "SELECT DISTINCT target_page_id FROM refs"
            " WHERE src_block_uid = 'uid_b4'")
        titles = [row["title"] for row in con.select("SELECT title FROM pages")]
    finally:
        con.close()
    assert text[0]["text"] == "see [[Artificial]] and #[[Artificial]]"
    assert [row["target_page_id"] for row in targets] == [ai_id]
    assert "AI" not in titles


def _page_id(config, title_text: str):
    con = connect(config.db_path)
    try:
        return con.select("SELECT id AS page_id FROM pages WHERE title = ?",
                          (title_text,))[0]["page_id"]
    finally:
        con.close()


def test_rename_daily_note_source_400(client):
    r = _rename(client, "July 7th, 2026", "Old Diary")
    assert r.status_code == 400
    assert "daily" in r.json()["detail"]


def test_rename_to_date_shaped_title_allowed(client):
    r = _rename(client, "AI", "March 3rd, 2031")
    assert r.status_code == 200
    assert client.get("/api/page/March 3rd, 2031").status_code == 200


def test_rename_from_padded_path_title_when_plain_space_migration_is_active(
        client, seeded_config):
    """Matches the CLI client's old-title lookup, which only
    normalize_title()s (control whitespace), not canonicalize_title()
    (plain-space edges) -- a padded path title must still 404 the lookup
    without this fix."""
    con = connect(seeded_config.db_path)
    con.execute(
        "UPDATE sync_meta SET value = '1'"
        " WHERE key = 'plain_space_title_canonicalization'"
    )
    con.commit()
    con.close()
    created = client.post("/api/pages", json={"title": "CLI Rename Target"})
    assert created.status_code == 200

    r = client.post(
        f"/api/page/{quote(' CLI Rename Target ', safe='/')}/rename",
        json={"new_title": "CLI Rename Target 2", "allow_merge": False})

    assert r.status_code == 200
    assert r.json() == {"result": "renamed", "title": "CLI Rename Target 2"}
    assert client.get("/api/page/CLI Rename Target").status_code == 404
    assert client.get("/api/page/CLI Rename Target 2").status_code == 200


def test_rename_requires_auth(anon_client):
    r = anon_client.post("/api/page/AI/rename",
                         json={"new_title": "X", "allow_merge": False})
    assert r.status_code == 401


def test_rename_collision_409_changes_nothing(client):
    r = _rename(client, "AI", "Machine Learning")
    assert r.status_code == 409
    # both pages intact, text untouched
    assert client.get("/api/page/AI").status_code == 200
    ml = client.get("/api/page/Machine Learning").json()
    assert [b["text"] for b in ml["blocks"]] == ["Tags:: #AI", "Papers"]


def test_merge_appends_blocks_and_rewrites_refs(client):
    r = _rename(client, "AI", "Machine Learning", allow_merge=True)
    assert r.status_code == 200
    assert r.json() == {"result": "merged", "title": "Machine Learning"}

    assert client.get("/api/page/AI").status_code == 404
    ml = client.get("/api/page/Machine Learning").json()
    texts = [b["text"] for b in ml["blocks"]]
    # target blocks first, source's top-level block appended; uid_b1's
    # "#AI" tag rewrote to the bracketed form (new title has a space)
    assert texts == ["Tags:: #[[Machine Learning]]", "Papers",
                     "AI overview mentions Machine Learning in plain text"]


def test_merge_repoints_refs_to_target(client, seeded_config):
    _rename(client, "AI", "Machine Learning", allow_merge=True)
    con = connect(seeded_config.db_path)
    assert read(con,
        "SELECT count(*) FROM refs WHERE target_page_id = 2").fetchone()[0] == 0
    assert "uid_b1" in [r["src_block_uid"] for r in con.select(
        "SELECT src_block_uid FROM refs WHERE target_page_id = 1")]
    con.close()


def test_merge_preserves_source_subtrees(client, seeded_config):
    con = connect(seeded_config.db_path)
    con.execute(
        "INSERT INTO blocks(uid, page_id, parent_uid, order_idx, text,"
        " collapsed) VALUES ('uid_child', 2, 'uid_b6', 0, 'nested', 0)")
    con.commit()
    con.close()
    _rename(client, "AI", "Machine Learning", allow_merge=True)
    ml = client.get("/api/page/Machine Learning").json()
    appended = ml["blocks"][2]
    assert appended["text"].startswith("AI overview")
    assert [c["text"] for c in appended["children"]] == ["nested"]


def test_merge_case_variants(client):
    client.post("/api/pages", json={"title": "cLaude"})
    client.post("/api/pages", json={"title": "Claude"})
    r = _rename(client, "cLaude", "Claude")
    assert r.status_code == 409
    r = _rename(client, "cLaude", "Claude", allow_merge=True)
    assert r.status_code == 200 and r.json()["result"] == "merged"
    assert client.get("/api/page/cLaude").status_code == 404


def test_merge_block_with_both_titles_dedupes_refs(client, seeded_config):
    con = connect(seeded_config.db_path)
    con.executescript("""
        INSERT INTO pages(id, title) VALUES (60, 'cLaude'), (61, 'Claude');
        INSERT INTO blocks(uid, page_id, parent_uid, order_idx, text,
                           collapsed)
        VALUES ('uid_both', 4, NULL, 1, '[[cLaude]] vs [[Claude]]', 0);
        INSERT INTO refs VALUES ('uid_both', 60, 'link'),
                                ('uid_both', 61, 'link');
    """)
    con.commit()
    con.close()
    _rename(client, "cLaude", "Claude", allow_merge=True)
    con = connect(seeded_config.db_path)
    text = con.select("SELECT text FROM blocks WHERE uid = 'uid_both'")[0]["text"]
    refs = con.select("SELECT target_page_id, kind AS ref_kind FROM refs"
                      " WHERE src_block_uid = 'uid_both'")
    con.close()
    assert text == "[[Claude]] vs [[Claude]]"
    assert [(r["target_page_id"], r["ref_kind"]) for r in refs] == [(61, "link")]


def test_merge_sidebar_both_pinned_keeps_target_entry(client):
    client.post("/api/sidebar", json={"title": "AI"})
    add = client.post("/api/sidebar", json={"title": "Machine Learning"})
    target_entry = add.json()["id"]
    _rename(client, "AI", "Machine Learning", allow_merge=True)
    entries = client.get("/api/sidebar").json()["entries"]
    titles = [e["title"] for e in entries]
    assert titles.count("Machine Learning") == 1
    assert any(e["id"] == target_entry for e in entries)


def test_allow_merge_without_collision_is_plain_rename(client):
    r = _rename(client, "AI", "Fresh Title", allow_merge=True)
    assert r.status_code == 200
    assert r.json()["result"] == "renamed"


def test_rename_forbidden_hash_title_is_rejected_before_any_mutation(
        client, seeded_config):
    client.post("/api/sidebar", json={"title": "Machine Learning"})
    before = _write_state(seeded_config)

    response = _rename(client, "Machine Learning", "New #Old", allow_merge=True)

    assert response.status_code == 422
    assert response.json()["detail"] == (
        "unsupported page-title syntax: 'New #Old'"
    )
    assert _write_state(seeded_config) == before


@pytest.mark.parametrize(
    "bad_title",
    ["Project [[Acme", "Project Acme]]", "Project [[Acme]]"],
)
def test_rename_new_title_with_brackets_422(client, bad_title):
    response = _rename(client, "AI", bad_title)

    assert response.status_code == 422
    assert response.json()["detail"] == (
        f"unsupported page-title syntax: {bad_title!r}"
    )
    assert client.get("/api/page/AI").status_code == 200


def test_rename_new_title_with_open_brackets_422(client):
    r = _rename(client, "AI", "Evil [[Title")
    assert r.status_code == 422
    assert client.get("/api/page/AI").status_code == 200


def test_rename_new_title_with_close_brackets_422(client):
    r = _rename(client, "AI", "A]]B")
    assert r.status_code == 422
    assert client.get("/api/page/AI").status_code == 200


def test_rename_holds_the_write_lock_from_its_snapshot_on(
        client, seeded_config, monkeypatch):
    """A batch committing between the rename's snapshot of referencing
    blocks and its UPDATE would be ordered before the rename yet never have
    its [[link]] rewritten. The route must hold the write lock across the
    snapshot, so that second writer is refused until the rename commits."""
    from pkm.server import page_changes

    real_snapshot = page_changes._snapshot_referencing_blocks
    outcome = {}

    def racing(db, page_id: PageId):
        snapshots = real_snapshot(db, page_id)
        con2 = connect(seeded_config.db_path)
        con2.execute("PRAGMA busy_timeout=50")
        try:
            con2.execute("UPDATE blocks SET text = '[[Machine Learning]] late'"
                         " WHERE uid = 'uid_b6'")
            con2.commit()
            outcome["locked"] = False
        except sqlite3.OperationalError as exc:
            outcome["locked"] = "locked" in str(exc)
        finally:
            con2.close()
        return snapshots

    monkeypatch.setattr(page_changes, "_snapshot_referencing_blocks", racing)
    r = _rename(client, "Machine Learning", "ML Stuff")
    assert r.status_code == 200
    assert outcome == {"locked": True}


def test_rename_early_exits_leave_no_transaction_open(client):
    assert _rename(client, "No Such Page", "X").status_code == 404
    assert _rename(client, "AI", "AI").status_code == 400
    assert _rename(client, "AI", "[[bad").status_code == 422
    assert _rename(client, "AI", "Machine Learning").status_code == 409
    # a leaked write lock would make this fail or hang
    assert _rename(client, "Machine Learning", "ML Stuff").status_code == 200


def test_retitle_without_rewrite_changes_only_page_and_sidebar_title(seeded_config):
    """Mutation caught: phased retitle eagerly rewrites an inbound block."""
    db = open_db(seeded_config.db_path)
    db.execute(
        "INSERT INTO sidebar_entries(id, title, order_idx) VALUES (20, 'Machine Learning', 0)"
    )
    before_text = db.select("SELECT text FROM blocks WHERE uid='uid_b4'")[0]["text"]
    inbound_refs = ("SELECT src_block_uid, target_page_id, kind AS ref_kind"
                    " FROM refs WHERE src_block_uid='uid_b4'")
    before_refs = db.select(inbound_refs)

    retitle_page_without_rewrite(
        db, page_id_of(1), canonical_title_of("Machine Learning"),
        canonical_title_of("Deep Learning Notes"), 9_001
    )

    page = db.select_one("SELECT title, updated_at FROM pages WHERE id=1")
    assert page is not None
    assert (page["title"], page["updated_at"]) == ("Deep Learning Notes", 9_001)
    entry = db.select_one("SELECT id AS sidebar_entry_id, title"
                          " FROM sidebar_entries WHERE id=20")
    assert entry is not None
    assert (entry["sidebar_entry_id"], entry["title"]) == (20, "Deep Learning Notes")
    assert db.select("SELECT text FROM blocks WHERE uid='uid_b4'")[0]["text"] == before_text
    assert db.select(inbound_refs) == before_refs
    assert read(db,
        "SELECT count(*) FROM pages_fts WHERE pages_fts MATCH '\"Deep Learning Notes\"'"
    ).fetchone()[0] == 1
    db.rollback()
    db.close()


def test_append_without_rewrite_preserves_stable_subtrees_and_target_sidebar(seeded_config):
    """Mutation caught: append descendants as tops or discard target's pinned
    entry."""
    db = open_db(seeded_config.db_path)
    db.executescript(
        """
        INSERT INTO blocks(uid, page_id, parent_uid, order_idx, text, collapsed)
        VALUES ('source-second', 2, NULL, 5, 'source second', 0),
               ('source-child', 2, 'source-second', 2, 'source child', 0);
        INSERT INTO sidebar_entries(id, title, order_idx)
        VALUES (20, 'AI', 0), (21, 'Machine Learning', 1);
        """
    )

    moved = append_page_without_rewrite(
        db, page_id_of(2), page_id_of(1), canonical_title_of("AI"),
        canonical_title_of("Machine Learning"), 9_002
    )

    assert moved == 3
    assert read(db, "SELECT count(*) FROM pages WHERE id=2").fetchone()[0] == 0
    assert [(r["uid"], r["order_idx"]) for r in db.select(
        "SELECT uid, order_idx FROM blocks WHERE page_id=1 AND parent_uid IS NULL "
        "ORDER BY order_idx"
    )] == [("uid_b1", 0), ("uid_b2", 1), ("uid_b6", 2), ("source-second", 3)]
    child = db.select_one(
        "SELECT page_id, parent_uid, order_idx, updated_at FROM blocks "
        "WHERE uid='source-child'")
    assert child is not None
    assert (child["page_id"], child["parent_uid"], child["order_idx"],
            child["updated_at"]) == (1, "source-second", 2, 9_002)
    assert [(r["sidebar_entry_id"], r["title"]) for r in db.select(
        "SELECT id AS sidebar_entry_id, title FROM sidebar_entries ORDER BY id"
    )] == [(21, "Machine Learning")]
    assert db.select("SELECT text FROM blocks WHERE uid='uid_b1'")[0]["text"] == "Tags:: #AI"
    db.rollback()
    db.close()


def test_rewrite_snapshots_updates_and_reindexes_each_block_once(seeded_config):
    """Mutation caught: sequential source rewrites update/index intermediate
    text."""
    db = open_db(seeded_config.db_path)
    original = "[[AI]] then [[Paper]] and [[Machine Learning]]"
    db.execute(
        "INSERT INTO blocks(uid, page_id, parent_uid, order_idx, text, collapsed) "
        "VALUES ('uid_multi', 3, NULL, 2, ?, 0)",
        (original,),
    )
    db.executemany(
        "INSERT INTO refs(src_block_uid, target_page_id, kind) VALUES (?, ?, ?)",
        [
            ("uid_multi", 1, "link"),
            ("uid_multi", 2, "link"),
            ("uid_multi", 4, "link"),
        ],
    )
    changes_before = read(db,
        "SELECT count(*) FROM changes WHERE kind='block' AND entity_id='uid_multi'"
    ).fetchone()[0]

    rewritten = rewrite_snapshotted_blocks(
        db,
        ((uid_of("uid_multi"), original),),
        {"AI": raw_title_of("Machine Learning"),
         "Paper": raw_title_of("Machine Learning")},
        9_003,
        title_reader(db),
        base_seq=seq_of(0),
        after_seq=None,
    )

    assert rewritten == 1
    assert tuple(db.select(
        "SELECT text, updated_at FROM blocks WHERE uid='uid_multi'"
    )[0].values()) == (
        "[[Machine Learning]] then [[Machine Learning]] and [[Machine Learning]]",
        9_003,
    )
    assert [(r["target_page_id"], r["ref_kind"]) for r in db.select(
        "SELECT target_page_id, kind AS ref_kind FROM refs"
        " WHERE src_block_uid='uid_multi'")] == [(1, "link")]
    assert read(db,
        "SELECT count(*) FROM changes WHERE kind='block' AND entity_id='uid_multi'"
    ).fetchone()[0] == changes_before + 1
    assert read(db,
        "SELECT count(*) FROM blocks_fts JOIN blocks ON blocks.rowid=blocks_fts.rowid "
        "WHERE blocks.uid='uid_multi' AND blocks_fts MATCH 'AI'"
    ).fetchone()[0] == 0
    assert read(db,
        "SELECT count(*) FROM blocks_fts JOIN blocks ON blocks.rowid=blocks_fts.rowid "
        "WHERE blocks.uid='uid_multi' AND blocks_fts MATCH '\"Machine Learning\"'"
    ).fetchone()[0] == 1
    db.rollback()
    db.close()


def test_rename_self_referencing_block_rewrites_in_place(client, seeded_config):
    """A block on the page being renamed that itself links to that same
    page (e.g. a self-referential note) must be rewritten to the new
    title too, and its refs row must keep targeting the renamed page's id
    (the id never changes on a plain rename)."""
    con = connect(seeded_config.db_path)
    con.executescript("""
        INSERT INTO blocks(uid, page_id, parent_uid, order_idx, text,
                           collapsed)
        VALUES ('uid_self', 1, NULL, 2, 'About [[Machine Learning]] itself', 0);
        INSERT INTO refs VALUES ('uid_self', 1, 'link');
    """)
    con.commit()
    con.close()

    r = _rename(client, "Machine Learning", "ML Stuff")
    assert r.status_code == 200

    con = connect(seeded_config.db_path)
    text = con.select("SELECT text FROM blocks WHERE uid = 'uid_self'")[0]["text"]
    refs = con.select("SELECT target_page_id, kind AS ref_kind FROM refs"
                      " WHERE src_block_uid = 'uid_self'")
    con.close()
    assert text == "About [[ML Stuff]] itself"
    assert [(r["target_page_id"], r["ref_kind"]) for r in refs] == [(1, "link")]


@pytest.mark.parametrize("legacy_title, mention",
                         [("a]", "[[a]\n]]"), ("a`b", "[[a`b]]")])
def test_rename_with_a_legacy_forbidden_title_in_a_block_is_not_a_500(
        client, seeded_config, legacy_title, mention):
    con = open_db(seeded_config.db_path)
    con.execute("INSERT INTO pages(title) VALUES (?)", (legacy_title,))
    con.execute("UPDATE blocks SET text = ? WHERE uid = 'uid_b4'",
                (f"Studying [[Machine Learning]] and {mention}",))
    con.commit()
    con.close()
    response = _rename(client, "Machine Learning", "ML Stuff")
    assert response.status_code == 200
    daily = client.get("/api/page/July 7th, 2026").json()
    assert f"Studying [[ML Stuff]] and {mention}" in [
        b["text"] for b in daily["blocks"]]
