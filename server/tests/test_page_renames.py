"""page_renames: each rename and merge leaves one row at its place in the
journal, beside page_deletions, and the `block_rewrites` rows a route leaves
carry the positions either side of its event."""
from __future__ import annotations

from collections.abc import Iterator

import pytest
from fastapi.testclient import TestClient

from pkm.contracts.ops import MAX_BLOCK_TEXT_CHARS, PageId, SyncSeq
from pkm.database import Db
from pkm.server.db import open_db
from pkm.server.rewrite_log import BLOCK_REWRITE_RETENTION_MS
from pkm.server.sync_meta import latest_seq
from pkm.server.title_migration import (apply_title_migration,
                                        audit_title_migration)
from pkm.test_data.ids import page_id_of

ML = "Machine Learning"
ML_ID, AI_ID = page_id_of(1), page_id_of(2)
DAILY = "July 7th, 2026"


@pytest.fixture()
def db(seeded_config) -> Iterator[Db]:
    con = open_db(seeded_config.db_path)
    yield con
    con.close()


def _rename(client: TestClient, old: str, new: str,
            merge: bool = False) -> None:
    r = client.post(f"/api/page/{old}/rename",
                    json={"new_title": new, "allow_merge": merge})
    assert r.status_code == 200, r.text
    assert r.json()["result"] == ("merged" if merge else "renamed")


def _delete(client: TestClient, title_text: str) -> None:
    r = client.delete(f"/api/page/{title_text}")
    assert r.status_code == 200, r.text


def _renames(db: Db) -> list[tuple[str, str, int]]:
    return [(r["old_title"], r["new_title"], r["merged"]) for r in db.select(
        "SELECT old_title, new_title, merged FROM page_renames"
        " ORDER BY rowid")]


def _event_seqs(db: Db) -> list[SyncSeq]:
    return [r["seq"] for table in ("page_renames", "page_deletions")
            for r in db.select(f"SELECT seq FROM {table} ORDER BY rowid")]


def _page_row_seq(db: Db, page_id: PageId, deleted: int) -> SyncSeq:
    """Where the journal last has this page's row changed, or removed."""
    row = db.select_one(
        "SELECT seq FROM changes WHERE kind = 'page' AND entity_id = ?"
        " AND deleted = ? ORDER BY seq DESC", (str(page_id), deleted))
    assert row is not None
    return row["seq"]


def _spans(db: Db) -> set[tuple[SyncSeq | None, SyncSeq | None]]:
    """The positions of every recorded rewrite, which must be some."""
    spans = {(r["base_seq"], r["after_seq"]) for r in db.select(
        "SELECT base_seq, after_seq FROM block_rewrites")}
    assert spans
    return spans


def test_a_rename_leaves_one_row_at_the_head_after_the_retitle(client, db):
    before = latest_seq(db)
    _rename(client, ML, "ML")
    assert _renames(db) == [(ML, "ML", 0)]
    [seq] = _event_seqs(db)
    assert before < seq == _page_row_seq(db, ML_ID, deleted=0)
    # uid_b4's link is rewritten after the page row
    assert seq < latest_seq(db)


def test_a_merge_leaves_one_row_marked_merged(client, db):
    _rename(client, "AI", ML, merge=True)
    assert _renames(db) == [("AI", ML, 1)]
    assert _event_seqs(db) == [_page_row_seq(db, AI_ID, deleted=1)]


@pytest.mark.parametrize("merge", [False, True])
def test_a_pinned_pages_sidebar_row_comes_after_the_event(client, db, merge):
    assert client.post("/api/sidebar", json={"title": ML}).status_code == 200
    _rename(client, ML, "AI" if merge else "ML", merge=merge)
    [seq] = _event_seqs(db)
    assert seq == _page_row_seq(db, ML_ID, deleted=int(merge))
    follows = db.select_one(
        "SELECT kind AS change_kind FROM changes WHERE seq > ? ORDER BY seq",
        (seq,))
    assert follows == {"change_kind": "sidebar"}
    [entry] = db.select("SELECT title FROM sidebar_entries")
    assert entry["title"] == ("AI" if merge else "ML")


def test_a_pinned_pages_sidebar_row_comes_after_its_deletes_event(client, db):
    assert client.post("/api/sidebar", json={"title": ML}).status_code == 200
    before = latest_seq(db)
    _delete(client, ML)
    [seq] = _event_seqs(db)
    assert seq == _page_row_seq(db, ML_ID, deleted=1)
    assert [(r["change_kind"], r["deleted"]) for r in db.select(
        "SELECT kind AS change_kind, deleted FROM changes WHERE seq > ?",
        (seq,))] == [("sidebar", 1)]
    assert _spans(db) == {(before, seq)}


def test_a_pinned_days_sidebar_row_comes_after_its_steps(client, db):
    assert client.post("/api/sidebar",
                       json={"title": DAILY}).status_code == 200
    day = db.select_one("SELECT id AS page_id FROM pages WHERE title = ?",
                        (DAILY,))
    assert day is not None
    r = client.post("/api/ops", json={
        "client_id": "online", "batch_id": "links_the_day_1", "ops": [
            {"op": "update_text", "uid": "uid_b6", "text": f"[[{DAILY}]]"}]})
    assert r.status_code == 200, r.text
    before = latest_seq(db)
    _delete(client, DAILY)
    assert _event_seqs(db) == []
    assert _spans(db) == {
        (before, _page_row_seq(db, day["page_id"], deleted=1))}


def test_a_merge_allowed_onto_a_free_title_is_a_rename(client, db):
    r = client.post(f"/api/page/{ML}/rename",
                    json={"new_title": "ML", "allow_merge": True})
    assert r.json()["result"] == "renamed"
    assert _renames(db) == [(ML, "ML", 0)]


def test_a_change_of_spelling_leaves_a_row(client, db):
    _rename(client, ML, "machine learning")
    assert _renames(db) == [(ML, "machine learning", 0)]


def test_a_rename_that_changes_no_block_still_leaves_a_row(client, db):
    db.execute("INSERT INTO pages(title) VALUES ('Unlinked')")
    db.commit()
    _rename(client, "Unlinked", "Renamed")
    assert _renames(db) == [("Unlinked", "Renamed", 0)]
    assert db.select("SELECT uid FROM block_rewrites") == []


def test_a_refused_rename_leaves_none(client, db):
    r = client.post(f"/api/page/{ML}/rename", json={"new_title": "AI"})
    assert r.status_code == 409
    link = f"[[{ML}]]"
    db.execute("UPDATE blocks SET text = ? WHERE uid = 'uid_b4'",
               (link + "x" * (MAX_BLOCK_TEXT_CHARS - len(link)),))
    db.commit()
    r = client.post(f"/api/page/{ML}/rename", json={"new_title": ML + "s"})
    assert r.status_code == 422
    assert r.json()["detail"].startswith("rename refused")
    assert _renames(db) == []


def _seed_padded_title(db: Db) -> None:
    """A page the title migration merges into Paper, with a link to it."""
    db.execute("INSERT INTO pages(id, title) VALUES (60, ' Paper')")
    db.execute("INSERT INTO blocks(uid, page_id, order_idx, text)"
               " VALUES ('uid_pad', 3, 9, 'see [[ Paper]]')")
    db.execute("INSERT INTO refs VALUES ('uid_pad', 60, 'link')")
    db.commit()


def test_the_title_migration_leaves_none(db):
    _seed_padded_title(db)
    done = apply_title_migration(db, audit_title_migration(db).digest, 9_000)
    assert (done.pages_merged, done.blocks_rewritten) == (1, 1)
    assert _renames(db) == []


def test_the_title_migrations_rows_span_the_migration(db):
    _seed_padded_title(db)
    before = latest_seq(db)
    apply_title_migration(db, audit_title_migration(db).digest, 9_000)
    assert before < latest_seq(db)
    assert _spans(db) == {(before, latest_seq(db))}


@pytest.mark.parametrize("event", ["rename", "merge", "delete"])
def test_a_routes_rows_span_its_event(client, db, event):
    before = latest_seq(db)
    if event == "delete":
        _delete(client, ML)
    else:
        _rename(client, ML, "AI" if event == "merge" else "ML",
                merge=event == "merge")
    [seq] = _event_seqs(db)
    assert before < seq
    assert _spans(db) == {(before, seq)}


def test_a_daily_notes_delete_leaves_positions_and_no_event(client, db):
    db.execute("INSERT INTO blocks(uid, page_id, order_idx, text)"
               " VALUES ('uid_day', 4, 9, ?)", (f"on [[{DAILY}]]",))
    db.execute("INSERT INTO refs VALUES ('uid_day', 3, 'link')")
    db.commit()
    before = latest_seq(db)
    _delete(client, DAILY)
    assert _event_seqs(db) == []
    assert _spans(db) == {(before, latest_seq(db))}


def test_a_copy_has_the_deletes_position(client, db):
    _delete(client, ML)
    [seq] = _event_seqs(db)
    assert {(r["rewrite_kind"], r["copy_seq"]) for r in db.select(
        "SELECT kind AS rewrite_kind, copy_seq FROM block_rewrites")} == {
            ("unlink", None), ("inline", seq)}


def test_a_page_renamed_back_and_forth_piles_up_no_rows(client, db):
    # A stale edit pays to read every row of its text's hash, so a repeat of
    # a rename replaces the rows of the one before.
    def rows() -> list[tuple[str, str]]:
        return sorted((r["rewrite_old_text"], r["rewrite_new_text"])
                      for r in db.select(
            "SELECT old_title AS rewrite_old_text,"
            " new_title AS rewrite_new_text FROM block_rewrites"
            " WHERE uid = 'uid_b4'"))

    for _ in range(4):
        _rename(client, ML, "ML")
        _rename(client, "ML", ML)
        assert rows() == [("ML", ML), (ML, "ML")]
    # the rows left are the last two renames', as a draft made now needs
    [*_, there, back] = _event_seqs(db)
    assert {after for _, after in _spans(db)} == {there, back}


def test_rename_rows_past_retention_are_pruned_by_a_rename(client, db):
    db.execute("INSERT INTO page_renames(old_title, new_title, merged, seq,"
               " renamed_at) VALUES ('Old', 'Older', 0, 1, 1)")
    db.commit()
    _rename(client, ML, "ML")
    assert _renames(db) == [(ML, "ML", 0)]


def test_a_rename_within_retention_is_kept(client, db):
    _rename(client, ML, "ML")
    db.execute("UPDATE page_renames SET renamed_at = renamed_at - ?",
               (BLOCK_REWRITE_RETENTION_MS - 60_000,))
    db.commit()
    _rename(client, "ML", ML)
    assert _renames(db) == [(ML, "ML", 0), ("ML", ML, 0)]


def test_no_two_events_share_a_seq(client, db):
    _rename(client, ML, "ML")
    _rename(client, "AI", "ML", merge=True)
    _delete(client, "Paper")
    _rename(client, "ML", ML)
    seqs = _event_seqs(db)
    assert len(seqs) == len(set(seqs)) == 4
