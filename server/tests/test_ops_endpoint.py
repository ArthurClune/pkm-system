import json
import uuid
from datetime import date
from pathlib import Path

import pytest

from rawread import read
from pkm.contracts.daily import title_for_date
from pkm.contracts.ops import BatchId, BlockUid, ClientId, subtree_hash, SyncSeq, text_hash
from pkm.server import ops_apply
from pkm.test_data.ids import batch_id_of, client_id_of, raw_title_of, sha_of, uid_of
from pkm.database import connect


_batch_counter = 0

def _post(client, *ops, client_id: ClientId = client_id_of("c1"),
          batch_id: BatchId | None = None):
    global _batch_counter
    if batch_id is None:
        _batch_counter += 1
        batch_id = batch_id_of(f"batch_{_batch_counter:08d}")
    return client.post("/api/ops",
                       json={"client_id": client_id, "batch_id": batch_id,
                             "ops": list(ops)})


def test_ops_require_auth(anon_client):
    r = anon_client.post("/api/ops", json={
        "client_id": "c1",
        "batch_id": "auth_test1",
        "ops": [{"op": "delete", "uid": "uid_b1"}]})
    assert r.status_code == 401


def test_create_then_read_back(client):
    r = _post(client, {"op": "create", "uid": "newuid1",
                       "page_title": "Machine Learning", "parent_uid": "uid_b2",
                       "order_idx": 1, "text": "fresh [[Novel Page]]"})
    assert r.status_code == 200
    body = r.json()
    assert body["ok"] is True and body["applied"] == 1
    page = client.get("/api/page/Machine Learning").json()
    papers = page["blocks"][1]
    assert [c["text"] for c in papers["children"]] == \
        ["[[Attention Is All You Need]] is a [[Paper]]", "fresh [[Novel Page]]"]
    # implicit page + backlink
    novel = client.get("/api/page/Novel Page").json()
    [group] = novel["backlinks"]["groups"]
    assert group["page_title"] == "Machine Learning"


def test_update_text_moves_search_and_backlinks(client):
    r = _post(client, {"op": "update_text", "uid": "uid_b4",
                       "text": "now about [[Paper]] instead"})
    assert r.status_code == 200
    hits = client.get("/api/search", params={"q": "Studying"}).json()
    assert hits["blocks"] == []
    paper = client.get("/api/page/Paper").json()
    uids = {i["uid"] for g in paper["backlinks"]["groups"] for i in g["items"]}
    assert "uid_b4" in uids
    ml = client.get("/api/page/Machine Learning").json()
    assert ml["backlinks"]["groups"] == []  # old link gone


def test_move_and_collapse_roundtrip(client):
    r = _post(client,
              {"op": "move", "uid": "uid_b3", "parent_uid": None,
               "order_idx": 0},
              {"op": "set_collapsed", "uid": "uid_b2", "collapsed": True})
    assert r.status_code == 200
    page = client.get("/api/page/Machine Learning").json()
    assert [b["text"] for b in page["blocks"]] == \
        ["[[Attention Is All You Need]] is a [[Paper]]", "Tags:: #AI", "Papers"]
    assert page["blocks"][2]["collapsed"] is True
    assert page["blocks"][2]["children"] == []


def test_set_heading_via_endpoint(client):
    r = _post(client, {"op": "set_heading", "uid": "uid_b2", "heading": 2})
    assert r.status_code == 200
    page = client.get("/api/page/Machine Learning").json()
    assert page["blocks"][1]["heading"] == 2


def test_set_heading_rejects_out_of_range(client):
    r = _post(client, {"op": "set_heading", "uid": "uid_b2", "heading": 5})
    assert r.status_code == 422


def test_set_view_type_persists_and_roundtrips_in_page_reads(client):
    before = client.get("/api/page/Machine Learning").json()["blocks"][1]
    assert before["view_type"] is None
    r = _post(client, {"op": "set_view_type", "uid": "uid_b2",
                       "view_type": "numbered"})
    assert r.status_code == 200
    after = client.get("/api/page/Machine Learning").json()["blocks"][1]
    assert after["view_type"] == "numbered"
    assert after["text"] == before["text"]
    assert after["collapsed"] == before["collapsed"]
    assert [c["uid"] for c in after["children"]] == \
        [c["uid"] for c in before["children"]]


def test_set_view_type_rejects_unknown_value(client):
    r = _post(client, {"op": "set_view_type", "uid": "uid_b2",
                       "view_type": "table"})
    assert r.status_code == 422


def test_delete_subtree_via_endpoint(client):
    assert _post(client, {"op": "delete", "uid": "uid_b2"}).status_code == 200
    page = client.get("/api/page/Machine Learning").json()
    assert [b["text"] for b in page["blocks"]] == ["Tags:: #AI"]
    assert client.get("/api/search",
                      params={"q": "Papers"}).json()["blocks"] == []


def _write_state(config):
    queries = {
        "pages": "SELECT id AS page_id, title, created_at, updated_at"
                 " FROM pages ORDER BY id",
        "blocks": "SELECT * FROM blocks ORDER BY uid",
        "refs": (
            "SELECT src_block_uid, target_page_id, kind AS ref_kind FROM refs"
            " ORDER BY 1, 2, 3"
        ),
        "changes": "SELECT seq, kind AS change_kind, entity_id, deleted,"
                   " page_id AS change_page_id FROM changes ORDER BY seq",
        "applied_batches": "SELECT * FROM applied_batches ORDER BY batch_id",
    }
    index_queries = {
        "pages_fts": "SELECT rowid, title AS indexed_title FROM pages_fts"
                     " ORDER BY rowid",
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


@pytest.mark.parametrize(
    ("invalid_op", "source", "title_text"),
    [
        (
            {"op": "create_page", "page_title": "New #Old"},
            "page_title",
            "New #Old",
        ),
        (
            {"op": "create", "uid": "atomicbad02",
             "page_title": "New #Old", "parent_uid": None,
             "order_idx": 0, "text": "plain"},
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
            {"op": "create", "uid": "atomicbad03", "page_title": "AI",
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
        (
            {"op": "create", "uid": "atomicbad04", "page_title": "AI",
             "parent_uid": None, "order_idx": 0,
             "text": "[[Outer [[New #Old]]]]"},
            "reference",
            "Outer [[New #Old]]",
        ),
    ],
    ids=[
        "create_page",
        "create",
        "move",
        "create_ref",
        "update_ref",
        "nested_ref",
    ],
)
def test_forbidden_title_in_second_op_refuses_complete_batch_before_mutation(
        client, seeded_config, invalid_op, source, title_text):
    before = _write_state(seeded_config)

    response = _post(
        client,
        {"op": "create", "uid": "atomicgood1",
         "page_title": "Atomic First Page", "parent_uid": None,
         "order_idx": 0, "text": "[[Atomic Safe Ref]]"},
        invalid_op,
    )

    assert response.status_code == 400
    assert response.json()["detail"] == {
        "index": 1,
        "reason": f"unsupported {source} title syntax: {title_text!r}",
    }
    assert _write_state(seeded_config) == before


def test_a_ref_title_with_a_hash_is_refused(client, seeded_config):
    before = _write_state(seeded_config)

    response = _post(client, {"op": "update_text", "uid": "uid_b4",
                              "text": "see [[a#b]]"})

    assert response.status_code == 400
    assert response.json()["detail"] == {
        "index": 0,
        "reason": "unsupported reference title syntax: 'a#b'",
    }
    assert _write_state(seeded_config) == before


@pytest.mark.parametrize("text", [
    "see [[a`b]]",
    "see #[[x`]]",
    "see [[Stray`b]] and #[[Other`]] end",
])
def test_a_backtick_in_a_link_is_plain_text_and_makes_no_page(
        client, seeded_config, text):
    before = _write_state(seeded_config)

    response = _post(client, {"op": "update_text", "uid": "uid_b4",
                              "text": text})

    assert response.status_code == 200
    after = _write_state(seeded_config)
    assert ([(p["page_id"], p["title"]) for p in after["pages"]]
            == [(p["page_id"], p["title"]) for p in before["pages"]])
    assert [r for r in after["refs"] if r["src_block_uid"] == "uid_b4"] == []


def test_batch_is_atomic_and_reports_index(client):
    r = _post(client,
              {"op": "set_collapsed", "uid": "uid_b2", "collapsed": True},
              {"op": "create", "uid": "uid_b1", "page_title": "AI",
               "order_idx": 0, "text": "dup"})
    assert r.status_code == 400
    assert r.json()["detail"]["index"] == 1
    assert "already exists" in r.json()["detail"]["reason"]
    page = client.get("/api/page/Machine Learning").json()
    assert page["blocks"][1]["collapsed"] is False  # op 0 rolled back


def test_malformed_batch_422(client):
    r = client.post("/api/ops", json={"client_id": "c1",
                                      "batch_id": "malform1",
                                      "ops": [{"op": "explode"}]})
    assert r.status_code == 422


def test_cross_page_move_under_parent(client, seeded_config):
    # uid_b4 (on "July 7th, 2026") becomes a child of uid_b2 (on "Machine
    # Learning"): subtree page_id follows, uid unchanged.
    r = client.post("/api/ops", json={"client_id": "t", "batch_id": "cross_move_1",
                                      "ops": [
        {"op": "move", "uid": "uid_b4", "parent_uid": "uid_b2",
         "order_idx": 99}]})
    assert r.status_code == 200
    con = connect(seeded_config.db_path)
    row = con.select_one(
        "SELECT page_id, parent_uid FROM blocks WHERE uid='uid_b4'")
    assert row is not None
    assert row["page_id"] == 1 and row["parent_uid"] == "uid_b2"
    con.close()


def test_cross_page_move_top_level_auto_creates_page(client, seeded_config):
    r = client.post("/api/ops", json={"client_id": "t", "batch_id": "auto_page1",
                                      "ops": [
        {"op": "move", "uid": "uid_b4", "parent_uid": None, "order_idx": 0,
         "page_title": "July 1st, 2026"}]})
    assert r.status_code == 200
    con = connect(seeded_config.db_path)
    page = con.select_one(
        "SELECT id AS page_id FROM pages WHERE title='July 1st, 2026'")
    assert page is not None
    row = con.select_one(
        "SELECT page_id, parent_uid FROM blocks WHERE uid='uid_b4'")
    assert row is not None
    assert row["page_id"] == page["page_id"] and row["parent_uid"] is None
    con.close()


def test_cross_page_move_subtree_and_backlinks_survive(client, seeded_config):
    # uid_b2 has child uid_b3 ("[[Attention Is All You Need]] is a [[Paper]]").
    # Move uid_b2 to July 7th: child's page_id follows; refs rows untouched;
    # the moved text is still findable via search (FTS keyed by rowid).
    r = client.post("/api/ops", json={"client_id": "t", "batch_id": "subtree1",
                                      "ops": [
        {"op": "move", "uid": "uid_b2", "parent_uid": None, "order_idx": 9,
         "page_title": "July 7th, 2026"}]})
    assert r.status_code == 200
    con = connect(seeded_config.db_path)
    pages = {r_["uid"]: r_["page_id"] for r_ in con.select(
        "SELECT uid, page_id FROM blocks WHERE uid IN ('uid_b2','uid_b3')")}
    assert pages == {"uid_b2": 3, "uid_b3": 3}
    refs = read(con,
        "SELECT count(*) FROM refs WHERE src_block_uid='uid_b3'").fetchone()[0]
    assert refs == 2
    con.close()
    hits = client.get("/api/search", params={"q": "Attention"}).json()
    assert any(b["uid"] == "uid_b3" for b in hits["blocks"])
    assert all(b["page_title"] == "July 7th, 2026"
               for b in hits["blocks"] if b["uid"] == "uid_b3")


def test_batch_rollback_undoes_auto_created_page(client, seeded_config):
    # op 0 moves uid_b4 to a brand-new page (get_or_create_page inserts a
    # pages row mid-batch); op 1 fails. The whole transaction must roll back —
    # the auto-created page and the move both vanish. Exercises the real
    # db.rollback() in routes_ops, not just the pure planner.
    r = client.post("/api/ops", json={"client_id": "t", "batch_id": "rollback1",
                                      "ops": [
        {"op": "move", "uid": "uid_b4", "parent_uid": None, "order_idx": 0,
         "page_title": "Brand New Page"},
        {"op": "create", "uid": "uid_b1", "page_title": "AI",
         "order_idx": 0, "text": "dup"}]})  # uid exists
    assert r.status_code == 400
    assert r.json()["detail"]["index"] == 1
    con = connect(seeded_config.db_path)
    assert con.select_one(
        "SELECT id AS page_id FROM pages WHERE title='Brand New Page'") is None
    row = con.select_one(
        "SELECT page_id, parent_uid FROM blocks WHERE uid='uid_b4'")
    assert row is not None
    assert row["page_id"] == 3 and row["parent_uid"] is None  # move undone
    con.close()


def test_create_page_op_creates_and_is_idempotent(client):
    body = {"client_id": "c1", "batch_id": "create_page1", "ops": [
        {"op": "create_page", "page_title": "Offline Made Me"}]}
    assert client.post("/api/ops", json=body).status_code == 200
    assert client.post("/api/ops", json=body).status_code == 200  # replayable
    r = client.get("/api/page/Offline%20Made%20Me")
    assert r.status_code == 200
    # exactly one page: titles endpoint returns it once
    titles = client.get("/api/titles?q=Offline%20Made%20Me").json()["titles"]
    assert titles.count("Offline Made Me") == 1


def test_create_page_op_reaches_changes_feed(client):
    start = client.get("/api/sync/changes").json()["latest_seq"]
    client.post("/api/ops", json={"client_id": "c1", "batch_id": "feed_vis1",
                                  "ops": [
        {"op": "create_page", "page_title": "Feed Visible"}]})
    feed = client.get(f"/api/sync/changes?since={start}").json()
    assert "Feed Visible" in {p["title"] for p in feed["pages"]}


# --- conflicts land in the daily note ---------------------------------------
#
# Every text conflict lands on today's daily page as a top-level
# "[[conflict]] [[Page]] — ..." header, with the lost texts as its children,
# one header per block per day.

def _conflicts(client, day=None):
    """(header text, [child texts]) for each [[conflict]] header on the
    daily page for `day` (default: today)."""
    title = title_for_date(day if day is not None else date.today())
    r = client.get(f"/api/page/{title}")
    if r.status_code == 404:
        return []
    return [(b["text"], [c["text"] for c in b["children"]])
            for b in r.json()["blocks"]
            if b["text"].startswith("[[conflict]]")]


def _orphan_edit(uid: BlockUid, text, hint=None):
    op = {"op": "update_text", "uid": uid, "text": text,
          "base_text_hash": text_hash("whatever")}
    if hint is not None:
        op["page_title"] = raw_title_of(hint)
    return op


ORPHAN_SUFFIX = " — edit to a block the server no longer has"


def test_live_conflict_goes_to_daily_note_not_the_page(client):
    # uid_b1's live text is "Tags:: #AI" (conftest seed); simulate an
    # offline edit based on stale text
    start = client.get("/api/sync/changes").json()["latest_seq"]
    r = _post(client, {"op": "update_text", "uid": "uid_b1",
                       "text": "offline edit",
                       "base_text_hash": text_hash("some stale base"),
                       # a live block's header names its own page, never
                       # the client's hint
                       "page_title": "Elsewhere"})
    assert r.status_code == 200
    texts = _ml_texts(client)
    assert "offline edit" in texts
    assert not any("[[conflict]]" in t for t in texts)
    header = "[[conflict]] [[Machine Learning]] — overwritten by ((uid_b1))"
    assert _conflicts(client) == [(header, ["Tags:: #AI"])]

    # the header is an ordinary block: its refs are indexed ...
    daily = client.get(f"/api/page/{title_for_date(date.today())}").json()
    [header_block] = [b for b in daily["blocks"] if b["text"] == header]
    header_uid = header_block["uid"]
    child_uid = header_block["children"][0]["uid"]
    for title in ("conflict", "Machine%20Learning"):
        page = client.get(f"/api/page/{title}").json()
        uids = {i["uid"] for g in page["backlinks"]["groups"]
                for i in g["items"]}
        assert header_uid in uids
    # ... and both new blocks reach the changes journal
    feed = client.get(f"/api/sync/changes?since={start}").json()
    assert {header_uid, child_uid} <= {b["uid"] for b in feed["blocks"]}


def test_clean_hashed_edit_does_not_create_todays_daily_page(
        client, seeded_config):
    from pkm.server.db import open_db

    r = _post(client, {"op": "update_text", "uid": "uid_b1",
                       "text": "clean edit",
                       "base_text_hash": text_hash("Tags:: #AI")})
    assert r.status_code == 200
    # checked in the DB: a GET of today's page would itself create it
    con = open_db(seeded_config.db_path)
    row = read(con, "SELECT 1 FROM pages WHERE title = ?",
                      (title_for_date(date.today()),)).fetchone()
    con.close()
    assert row is None


def test_orphan_conflict_names_hinted_page(client):
    _post(client, {"op": "delete", "uid": "uid_b6"})
    r = _post(client, _orphan_edit(uid_of("uid_b6"), "edited after delete",
                                   hint="Machine Learning"))
    assert r.status_code == 200
    assert _conflicts(client) == [
        ("[[conflict]] [[Machine Learning]]" + ORPHAN_SUFFIX,
         ["edited after delete"])]


# --- the op an editor draft flushes ------------------------------------------
#
# shared/fixtures/draft_flush.json binds this to the editor half
# (web/src/views/EditablePage.draftFlush.test.tsx): the draft's flush carries
# the hash of the text it was typed over, so a concurrent edit from the same
# base keeps both texts whichever arrives first, and a flush for a deleted
# block lands on the daily note.

DRAFT_FLUSH = json.loads(
    (Path(__file__).parents[2] / "shared" / "fixtures" / "draft_flush.json")
    .read_text(encoding="utf-8"))


def _draft_flush_ops():
    f = DRAFT_FLUSH
    remote_op = {"op": "update_text", "uid": f["uid"], "text": f["remote"],
                 "base_text_hash": text_hash(f["base"])}
    draft_op = {"op": "update_text", "uid": f["uid"], "text": f["draft"],
                "base_text_hash": text_hash(f["base"]),
                "page_title": f["page_title"]}
    return remote_op, draft_op


def _seed_draft_flush_base(client):
    f = DRAFT_FLUSH
    r = _post(client, {"op": "update_text", "uid": f["uid"], "text": f["base"],
                       "base_text_hash": text_hash("Tags:: #AI")},
              client_id=client_id_of("seed"))
    assert r.status_code == 200
    assert f["base"] in _ml_texts(client)
    assert _conflicts(client) == []


@pytest.mark.parametrize("order", ["remote_first", "draft_first"])
def test_draft_flush_keeps_both_texts_whichever_arrives_first(client, order):
    _seed_draft_flush_base(client)
    remote_op, draft_op = _draft_flush_ops()
    posts = [(remote_op, client_id_of("other")),
             (draft_op, client_id_of("editor"))]
    if order == "draft_first":
        posts.reverse()
    for op, client_id in posts:
        assert _post(client, op, client_id=client_id).status_code == 200
    (first, _), (second, _) = posts
    assert second["text"] in _ml_texts(client)
    assert _conflicts(client) == [
        ("[[conflict]] [[Machine Learning]] — overwritten by ((uid_b1))",
         [first["text"]])]


def test_draft_flush_after_delete_lands_on_the_daily_note(client):
    _seed_draft_flush_base(client)
    _, draft_op = _draft_flush_ops()
    assert _post(client, {"op": "delete", "uid": DRAFT_FLUSH["uid"]},
                 client_id=client_id_of("other")).status_code == 200
    assert _post(client, draft_op, client_id=client_id_of("editor")).status_code == 200
    assert _conflicts(client) == [
        ("[[conflict]] [[Machine Learning]]" + ORPHAN_SUFFIX,
         [DRAFT_FLUSH["draft"]])]


def test_orphan_conflict_hint_naming_a_renamed_away_page_does_not_recreate_it(
        client, seeded_config):
    # The client's hint can be stale -- "Machine Learning" was renamed
    # away before this offline edit reached the server. The header must name
    # it without linking it (a [[link]] would make the ref indexer recreate
    # an empty page under the old title -- exactly what replay_core.replay
    # exists to prevent for live blocks).
    from pkm.server.db import open_db

    r = client.post("/api/page/Machine Learning/rename",
                    json={"new_title": "ML Renamed"})
    assert r.status_code == 200
    r = _post(client, _orphan_edit(uid_of("uid_zz_renamed"), "edited after rename",
                                   hint="Machine Learning"))
    assert r.status_code == 200
    assert _conflicts(client) == [
        ("[[conflict]] `Machine Learning` (page not found)" + ORPHAN_SUFFIX,
         ["edited after rename"])]
    con = open_db(seeded_config.db_path)
    row = read(con, "SELECT 1 FROM pages WHERE title = ?",
                      ("Machine Learning",)).fetchone()
    con.close()
    assert row is None


def test_repeated_orphan_edits_group_under_one_header(client):
    for text in ("O", "Op", "Ope"):
        assert _post(client, _orphan_edit(uid_of("uid_zz1"), text)).status_code == 200
    assert _conflicts(client) == [
        ("[[conflict]] (page unknown)" + ORPHAN_SUFFIX, ["O", "Op", "Ope"])]


def test_two_conflicts_in_one_batch_group(client):
    r = _post(client, _orphan_edit(uid_of("uid_zz2"), "first"),
              _orphan_edit(uid_of("uid_zz2"), "second"))
    assert r.status_code == 200
    assert _conflicts(client) == [
        ("[[conflict]] (page unknown)" + ORPHAN_SUFFIX, ["first", "second"])]


def test_deleted_header_starts_a_fresh_one(client):
    _post(client, _orphan_edit(uid_of("uid_zz3"), "before"))
    daily = client.get(f"/api/page/{title_for_date(date.today())}").json()
    [header] = [b for b in daily["blocks"]
                if b["text"].startswith("[[conflict]]")]
    assert _post(client, {"op": "delete", "uid": header["uid"]}
                 ).status_code == 200
    _post(client, _orphan_edit(uid_of("uid_zz3"), "after"))
    assert _conflicts(client) == [
        ("[[conflict]] (page unknown)" + ORPHAN_SUFFIX, ["after"])]


def test_new_day_starts_a_fresh_header_and_prunes(client, seeded_config):
    import time_machine
    from datetime import datetime, timedelta
    from pkm.server.db import open_db

    def on(day):
        return time_machine.travel(
            datetime(day.year, day.month, day.day, 12).astimezone(),
            tick=False)

    # later days than today: the session cookie is stamped at the real clock
    # and rejects a request from before it was issued
    day1 = date.today() + timedelta(days=1)
    day2 = day1 + timedelta(days=1)
    with on(day1):
        assert _post(client, _orphan_edit(uid_of("uid_zz4"), "day one")
                     ).status_code == 200
    with on(day2):
        assert _post(client, _orphan_edit(uid_of("uid_zz4"), "day two")
                     ).status_code == 200

    label = "[[conflict]] (page unknown)" + ORPHAN_SUFFIX
    assert _conflicts(client, day1) == [(label, ["day one"])]
    assert _conflicts(client, day2) == [(label, ["day two"])]
    con = open_db(seeded_config.db_path)
    days = [r["day"] for r in con.select("SELECT day FROM conflict_headers")]
    con.close()
    assert days == [title_for_date(day2)]


def test_unusable_hint_is_labelled_not_rejected(client):
    r = _post(client, _orphan_edit(uid_of("uid_zz5"), "kept",
                                   hint="bad[[title"))
    assert r.status_code == 200
    assert _conflicts(client) == [
        ("[[conflict]] (page unknown)" + ORPHAN_SUFFIX, ["kept"])]


def test_replayed_conflict_batch_adds_nothing(client):
    op = _orphan_edit(uid_of("uid_zz6"), "once")
    assert _post(client, op, batch_id=batch_id_of("replayed_conflict1")).status_code == 200
    assert _post(client, op, batch_id=batch_id_of("replayed_conflict1")).status_code == 200
    assert _conflicts(client) == [
        ("[[conflict]] (page unknown)" + ORPHAN_SUFFIX, ["once"])]


def test_no_false_conflict_after_structural_change(client):
    base = "Tags:: #AI"
    # a collapse (structural op) between base and push must NOT conflict
    client.post("/api/ops", json={"client_id": "c1", "batch_id": "struct_chg1",
                                  "ops": [
        {"op": "set_collapsed", "uid": "uid_b1", "collapsed": True}]})
    r = client.post("/api/ops", json={"client_id": "c1", "batch_id": "struct_chg2",
                                      "ops": [
        {"op": "update_text", "uid": "uid_b1", "text": "clean edit",
         "base_text_hash": text_hash(base)}]})
    assert r.status_code == 200
    page = client.get("/api/page/Machine%20Learning").json()
    assert not any("[[conflict]]" in b["text"] for b in page["blocks"])


def test_hashless_update_on_missing_block_lands_like_a_hashed_one(client):
    # the in-memory fallback lane and a same-batch create send edits
    # without a hash; the block's absence is the signal, not the hash
    r = _post(client, {"op": "update_text", "uid": "gone_uid1", "text": "x",
                       "page_title": "AI"})
    assert r.status_code == 200
    assert _conflicts(client) == [("[[conflict]] [[AI]]" + ORPHAN_SUFFIX,
                                   ["x"])]


# --- a delete guarded by the subtree it was based on --------------------------
#
# Page P holds r ("root") with children c1 ("one", child g "deep") and c2
# ("two"), plus an outside top-level block x. H0 is the hash of r's subtree
# as the deleting device saw it. A mismatch still deletes, but first lands
# the server's texts, nested as they were, under today's conflict header.

GD_PAGE = "P"
GD_R, GD_C1, GD_C2, GD_G = (uid_of(u) for u in ("gd_r00", "gd_c01", "gd_c02", "gd_g01"))
GD_C3, GD_X = uid_of("gd_c03"), uid_of("gd_x01")
GD_SUBTREE = {GD_R, GD_C1, GD_C2, GD_G}
GD_H0 = subtree_hash([(GD_R, "root"), (GD_C1, "one"), (GD_C2, "two"),
                      (GD_G, "deep")])
GD_DELETED_HEADER = f"[[conflict]] [[{GD_PAGE}]] — deleted while edited elsewhere"


def _gd_create(uid: BlockUid, parent, idx, text):
    return {"op": "create", "uid": uid, "page_title": GD_PAGE,
            "parent_uid": parent, "order_idx": idx, "text": text}


def _gd_seed(client):
    r = _post(client,
              _gd_create(GD_R, None, 0, "root"),
              _gd_create(GD_C1, GD_R, 0, "one"),
              _gd_create(GD_C2, GD_R, 1, "two"),
              _gd_create(GD_G, GD_C1, 0, "deep"),
              _gd_create(GD_X, None, 1, "outside"),
              client_id=client_id_of("seed"))
    assert r.status_code == 200


def _gd_delete(uid: BlockUid = GD_R, base=GD_H0):
    op = {"op": "delete", "uid": uid}
    if base is not None:
        op["base_subtree_hash"] = base
    return op


def _gd_page_uids(client):
    def walk(blocks):
        for b in blocks:
            yield b["uid"]
            yield from walk(b["children"])
    return set(walk(_page_blocks(client, GD_PAGE)))


def _nested(blocks):
    return [(b["text"], _nested(b["children"])) for b in blocks]


def _conflict_trees(client):
    """Like _conflicts, but each header's children as nested
    (text, [children]) trees."""
    r = client.get(f"/api/page/{title_for_date(date.today())}")
    if r.status_code == 404:
        return []
    return [(b["text"], _nested(b["children"])) for b in r.json()["blocks"]
            if b["text"].startswith("[[conflict]]")]


def test_matching_guarded_delete_lands_no_copy(client):
    _gd_seed(client)
    assert _post(client, _gd_delete()).status_code == 200
    assert _gd_page_uids(client) & GD_SUBTREE == set()
    assert _conflicts(client) == []


def test_hashless_delete_is_unchanged(client):
    _gd_seed(client)
    assert _post(client, {"op": "update_text", "uid": GD_G,
                          "text": "deep, edited elsewhere"},
                 client_id=client_id_of("other")).status_code == 200
    assert _post(client, _gd_delete(base=None)).status_code == 200
    assert _gd_page_uids(client) & GD_SUBTREE == set()
    assert _conflicts(client) == []


_ONE = ("one", [("deep", [])])

@pytest.mark.parametrize("divergence, landed", [
    ({"op": "update_text", "uid": GD_G, "text": "deep, edited elsewhere"},
     [("one", [("deep, edited elsewhere", [])]), ("two", [])]),
    (_gd_create(GD_C3, GD_R, 2, "three"),
     [_ONE, ("two", []), ("three", [])]),
    ({"op": "move", "uid": GD_X, "parent_uid": GD_C2, "order_idx": 0},
     [_ONE, ("two", [("outside", [])])]),
], ids=["edit_descendant", "create_under_root", "move_in_from_outside"])
def test_diverged_delete_lands_the_subtree_nested(client, divergence, landed):
    _gd_seed(client)
    assert _post(client, divergence, client_id=client_id_of("other")).status_code == 200
    assert _post(client, _gd_delete()).status_code == 200
    assert _gd_page_uids(client) & (GD_SUBTREE | {GD_C3}) == set()
    assert _conflict_trees(client) == [
        (GD_DELETED_HEADER, [("root", landed)])]


@pytest.mark.parametrize("restructure", [
    {"op": "move", "uid": GD_C2, "parent_uid": GD_R, "order_idx": 0},
    {"op": "move", "uid": GD_C2, "parent_uid": GD_C1, "order_idx": 1},
], ids=["reorder", "indent"])
def test_reorder_inside_the_subtree_lands_no_copy(client, restructure):
    _gd_seed(client)
    assert _post(client, restructure, client_id=client_id_of("other")).status_code == 200
    assert _post(client, _gd_delete()).status_code == 200
    assert _gd_page_uids(client) & GD_SUBTREE == set()
    assert _conflicts(client) == []


def test_batch_deleting_child_then_parent_lands_no_copy(client):
    # each delete is compared against the tree as the batch has left it
    _gd_seed(client)
    r = _post(client,
              _gd_delete(GD_C1, subtree_hash([(GD_C1, "one"),
                                              (GD_G, "deep")])),
              _gd_delete(GD_R, subtree_hash([(GD_R, "root"),
                                             (GD_C2, "two")])))
    assert r.status_code == 200
    assert _gd_page_uids(client) & GD_SUBTREE == set()
    assert _conflicts(client) == []


def test_diverged_delete_appends_under_todays_existing_header(client):
    _gd_seed(client)
    assert _post(client, {"op": "update_text", "uid": GD_R,
                          "text": "root, edited elsewhere",
                          "base_text_hash": text_hash("a stale base")},
                 client_id=client_id_of("other")).status_code == 200
    overwritten = f"[[conflict]] [[{GD_PAGE}]] — overwritten by (({GD_R}))"
    assert _conflicts(client) == [(overwritten, ["root"])]
    assert _post(client, _gd_delete()).status_code == 200
    assert _gd_page_uids(client) & GD_SUBTREE == set()
    assert _conflict_trees(client) == [
        (overwritten, [("root", []),
                       ("root, edited elsewhere", [_ONE, ("two", [])])])]


def test_diverged_delete_never_lands_under_a_header_it_deletes(
        client, seeded_config):
    # r sits on today's daily page and today's header for r has been moved
    # under r: appending there would put the copies inside the subtree the
    # delete removes, and the cascade would take them (and the earlier
    # conflict copy) with it
    from pkm.server.db import open_db

    today = title_for_date(date.today())
    r_uid, c_uid = uid_of("gt_r00"), uid_of("gt_c01")
    assert _post(client,
                 {"op": "create", "uid": r_uid, "page_title": today,
                  "parent_uid": None, "order_idx": 0, "text": "root"},
                 {"op": "create", "uid": c_uid, "page_title": today,
                  "parent_uid": r_uid, "order_idx": 0, "text": "one"},
                 client_id=client_id_of("seed")).status_code == 200
    assert _post(client, {"op": "update_text", "uid": r_uid,
                          "text": "root, edited elsewhere",
                          "base_text_hash": text_hash("a stale base")},
                 client_id=client_id_of("other")).status_code == 200
    overwritten = f"[[conflict]] [[{today}]] — overwritten by (({r_uid}))"
    [header] = [b for b in _page_blocks(client, today)
                if b["text"] == overwritten]
    assert _post(client, {"op": "move", "uid": header["uid"],
                          "parent_uid": r_uid, "order_idx": 1},
                 client_id=client_id_of("other")).status_code == 200

    base = subtree_hash([(r_uid, "root"), (c_uid, "one")])
    assert _post(client, _gd_delete(r_uid, base)).status_code == 200

    assert _conflict_trees(client) == [
        (f"[[conflict]] [[{today}]] — deleted while edited elsewhere",
         [("root, edited elsewhere",
           [("one", []), (overwritten, [("root", [])])])])]
    con = open_db(seeded_config.db_path)
    dangling = con.select("SELECT uid FROM blocks WHERE parent_uid IS NOT NULL"
        " AND parent_uid NOT IN (SELECT uid FROM blocks)")
    gone = con.select("SELECT uid FROM blocks WHERE uid IN (?, ?, ?)", (r_uid, c_uid, header["uid"]))
    con.close()
    assert dangling == [] and gone == []


def test_diverged_delete_copies_roll_back_with_a_failing_batch(client):
    _gd_seed(client)
    r = _post(client,
              _gd_delete(base=sha_of("0" * 64)),
              {"op": "create", "uid": "uid_b1", "page_title": "AI",
               "order_idx": 0, "text": "dup"})
    assert r.status_code == 400
    assert r.json()["detail"]["index"] == 1
    assert GD_SUBTREE <= _gd_page_uids(client)
    assert _conflicts(client) == []


# --- ops on missing blocks never reject their batch -------------------------
#
# Each is skipped (with a note where the ruling asks for one), the rest of
# the batch applies, and the uids a replica may hold a ghost of are
# journalled so the feed corrects it.

def _skip_note(what, uid: BlockUid):
    return f"{what} skipped: block {uid} not found"


def _skipped(index, op, uid: BlockUid, reason, noted=True):
    return {"index": index, "op": op, "uid": uid, "reason": reason,
            "note_page": title_for_date(date.today()) if noted else None}


UNKNOWN_ORPHAN = "[[conflict]] (page unknown)" + ORPHAN_SUFFIX
CLEAN_EDIT = {"op": "update_text", "uid": "uid_b1", "text": "kept edit",
              "base_text_hash": text_hash("Tags:: #AI")}


def _latest_seq(client):
    return client.get("/api/sync/changes?since=0&limit=1").json()["latest_seq"]


def _feed_since(client, seq: SyncSeq):
    feed = client.get(f"/api/sync/changes?since={seq}").json()
    return ({b["uid"]: b for b in feed["blocks"]},
            {t["entity_id"] for t in feed["tombstones"] if t["kind"] == "block"})


def _page_exists(seeded_config, title_text: str):
    from pkm.server.db import open_db
    con = open_db(seeded_config.db_path)
    row = read(con, "SELECT 1 FROM pages WHERE title = ?",
                      (title_text,)).fetchone()
    con.close()
    return row is not None


@pytest.mark.parametrize("op", [
    {"op": "set_collapsed", "uid": "ghost_c1", "collapsed": True},
    {"op": "delete", "uid": "ghost_c1"},
], ids=["set_collapsed", "delete"])
def test_noop_on_missing_block_applies_the_rest_and_lands_nothing(
        client, seeded_config, op):
    start = _latest_seq(client)
    r = _post(client, op, CLEAN_EDIT)
    assert r.status_code == 200
    assert r.json()["skipped"] == [
        _skipped(0, op["op"], uid_of("ghost_c1"), "block_not_found", noted=False)]
    assert r.json()["applied"] == 2  # ops processed, skipped ones included
    assert _ml_texts(client)[0] == "kept edit"
    # no note, and a clean batch never pays for today's daily page
    assert not _page_exists(seeded_config, title_for_date(date.today()))
    blocks, tombstones = _feed_since(client, start)
    assert "uid_b1" in blocks
    # a replica that collapsed the block holds a ghost of it; one that
    # deleted it has already dropped its copy
    assert tombstones == ({"ghost_c1"} if op["op"] == "set_collapsed"
                          else set())


@pytest.mark.parametrize("op, what", [
    ({"op": "move", "uid": "ghost_s1", "parent_uid": None, "order_idx": 0,
      "page_title": "Nowhere Yet"}, "move"),
    ({"op": "set_heading", "uid": "ghost_s1", "heading": 2},
     "heading change"),
    ({"op": "set_view_type", "uid": "ghost_s1", "view_type": "numbered"},
     "view type change"),
], ids=["move", "set_heading", "set_view_type"])
def test_structural_op_on_missing_block_is_skipped_with_a_note(
        client, seeded_config, op, what):
    start = _latest_seq(client)
    r = _post(client, op, CLEAN_EDIT)
    assert r.status_code == 200
    assert r.json()["skipped"] == [
        _skipped(0, op["op"], uid_of("ghost_s1"), "block_not_found")]
    assert _ml_texts(client)[0] == "kept edit"
    assert _conflicts(client) == [(UNKNOWN_ORPHAN, [_skip_note(what, uid_of("ghost_s1"))])]
    # a skipped cross-page move must not create its destination page
    assert not _page_exists(seeded_config, "Nowhere Yet")
    _, tombstones = _feed_since(client, start)
    assert "ghost_s1" in tombstones
    assert r.json()["seq"] == _latest_seq(client)


def test_skipped_op_shares_the_header_of_an_orphan_edit_to_the_same_block(
        client):
    r = _post(client, _orphan_edit(uid_of("ghost_s2"), "lost words",
                                   hint="AI"),
              {"op": "move", "uid": "ghost_s2", "parent_uid": None,
               "order_idx": 0})
    assert r.status_code == 200
    assert _conflicts(client) == [
        ("[[conflict]] [[AI]]" + ORPHAN_SUFFIX,
         ["lost words", _skip_note("move", uid_of("ghost_s2"))])]


def test_create_under_missing_parent_lands_its_text_not_the_block(
        client, seeded_config):
    start = _latest_seq(client)
    r = _post(client,
              {"op": "create", "uid": "diverted1", "page_title": "AI",
               "parent_uid": "ghost_p1", "order_idx": 0,
               "text": "typed under a deleted block"},
              CLEAN_EDIT)
    assert r.status_code == 200
    assert r.json()["skipped"] == [
        _skipped(0, "create", uid_of("diverted1"), "parent_not_found")]
    assert _ml_texts(client)[0] == "kept edit"
    assert "diverted1" not in {b["uid"] for b in
                               client.get("/api/page/AI").json()["blocks"]}
    assert _conflicts(client) == [
        ("[[conflict]] [[AI]]" + ORPHAN_SUFFIX,
         ["typed under a deleted block"])]
    # the replica's optimistic copy of the block (and any ghost of its
    # parent) is dropped by tombstones, not by a snapshot repair
    _, tombstones = _feed_since(client, start)
    assert {"diverted1", "ghost_p1"} <= tombstones


def test_create_under_missing_parent_does_not_create_its_page(
        client, seeded_config):
    r = _post(client, {"op": "create", "uid": "diverted2",
                       "page_title": "Gone Page", "parent_uid": "ghost_p2",
                       "order_idx": 0, "text": "orphaned child"})
    assert r.status_code == 200
    assert _conflicts(client) == [
        ("[[conflict]] `Gone Page` (page not found)" + ORPHAN_SUFFIX,
         ["orphaned child"])]
    assert not _page_exists(seeded_config, "Gone Page")


def test_blank_create_under_missing_parent_lands_nothing(
        client, seeded_config):
    start = _latest_seq(client)
    r = _post(client, {"op": "create", "uid": "diverted3", "page_title": "AI",
                       "parent_uid": "ghost_p3", "order_idx": 0, "text": ""})
    assert r.status_code == 200
    assert not _page_exists(seeded_config, title_for_date(date.today()))
    _, tombstones = _feed_since(client, start)
    assert {"diverted3", "ghost_p3"} <= tombstones


def test_move_to_missing_parent_leaves_the_block_where_it_is(
        client, seeded_config):
    start = _latest_seq(client)
    r = _post(client,
              {"op": "move", "uid": "uid_b3", "parent_uid": "ghost_p4",
               "order_idx": 0, "page_title": "Nowhere Yet"},
              CLEAN_EDIT)
    assert r.status_code == 200
    assert _ml_texts(client)[0] == "kept edit"
    page = client.get("/api/page/Machine%20Learning").json()
    [papers] = [b for b in page["blocks"] if b["uid"] == "uid_b2"]
    assert [c["uid"] for c in papers["children"]] == ["uid_b3"]
    assert _conflicts(client) == [
        ("[[conflict]] [[Machine Learning]] — ((uid_b3))",
         ["move skipped: target parent ghost_p4 not found"])]
    assert not _page_exists(seeded_config, "Nowhere Yet")
    # the replica re-hydrates the block's real position and drops any ghost
    # of the parent it was moved under
    blocks, tombstones = _feed_since(client, start)
    assert blocks["uid_b3"]["parent_uid"] == "uid_b2"
    assert "ghost_p4" in tombstones
    assert r.json()["skipped"] == [
        _skipped(0, "move", uid_of("uid_b3"), "parent_not_found")]


def test_move_to_missing_parent_reships_the_moved_blocks_descendants(client):
    # A replica that applied the move holds uid_b2 -- and its child uid_b3
    # -- under a ghost of uid_ghostP. The parent's tombstone cascades that
    # whole subtree away there, so the feed must ship every row of it back,
    # not just the moved block.
    start = _latest_seq(client)
    r = _post(client, {"op": "move", "uid": "uid_b2",
                       "parent_uid": "uid_ghostP", "order_idx": 0})
    assert r.status_code == 200
    blocks, tombstones = _feed_since(client, start)
    assert "uid_ghostP" in tombstones
    assert {"uid_b2", "uid_b3"} <= set(blocks)
    assert blocks["uid_b3"]["parent_uid"] == "uid_b2"


def test_tombstones_lead_the_journal_rows_a_skipped_op_writes(
        client, seeded_config):
    # a window boundary can fall anywhere: the ghost's tombstone must never
    # land in a later window than the live rows it would cascade away
    from pkm.server.db import open_db
    start = _latest_seq(client)
    assert _post(client, {"op": "move", "uid": "uid_b2",
                          "parent_uid": "uid_ghostP", "order_idx": 0}
                 ).status_code == 200
    con = open_db(seeded_config.db_path)
    rows = [(r["entity_id"], r["deleted"]) for r in con.select(
        "SELECT entity_id, deleted FROM changes WHERE seq > ? AND"
        " kind = 'block' ORDER BY seq", (start,))]
    con.close()
    assert rows[0] == ("uid_ghostP", 1)
    assert rows.index(("uid_b2", 0)) < rows.index(("uid_b3", 0))


def test_hint_that_would_not_link_back_is_named_not_linked(
        client, seeded_config):
    # `[[x]]]` reads back as a ref to "x", so a hint "x]" is generic: naming
    # it would make the ref indexer create a page "x"
    r = _post(client, _orphan_edit(uid_of("uid_gone01"), "t", hint="x]"))
    assert r.status_code == 200
    assert _conflicts(client) == [
        ("[[conflict]] (page unknown)" + ORPHAN_SUFFIX, ["t"])]
    assert not _page_exists(seeded_config, "x")


def test_blank_orphan_edit_lands_nothing(client, seeded_config):
    start = _latest_seq(client)
    r = _post(client, {"op": "update_text", "uid": "uid_gone02", "text": ""})
    assert r.status_code == 200
    assert r.json()["skipped"] == [
        _skipped(0, "update_text", uid_of("uid_gone02"), "block_not_found",
                 noted=False)]
    assert not _page_exists(seeded_config, title_for_date(date.today()))
    _, tombstones = _feed_since(client, start)
    assert "uid_gone02" in tombstones


def test_impossible_uid_on_a_missing_target_still_400s(client):
    r = _post(client, {"op": "delete", "uid": "not a uid!"})
    assert r.status_code == 400
    assert r.json()["detail"] == {"index": 0,
                                  "reason": "block not found: not a uid!"}


def test_clean_batch_ack_carries_an_empty_skipped_list(client):
    # the response model always serializes the list, empty or not, so a
    # clean write's ack carries skipped: [] rather than omitting the key
    r = _post(client, CLEAN_EDIT)
    assert r.status_code == 200
    assert r.json()["skipped"] == []
    assert isinstance(r.json()["seq"], int)


def test_ops_chained_on_a_diverted_create_lose_no_text(client):
    # X is created under a missing parent, then edited, then given a child:
    # once X is diverted it is missing too, so each follow-on op lands
    # instead of rejecting the batch
    start = _latest_seq(client)
    r = _post(client,
              {"op": "create", "uid": "chain_x1", "page_title": "AI",
               "parent_uid": "ghost_p5", "order_idx": 0, "text": "x first"},
              {"op": "update_text", "uid": "chain_x1", "text": "x edited",
               "base_text_hash": text_hash("x first"), "page_title": "AI"},
              {"op": "create", "uid": "chain_y1", "page_title": "AI",
               "parent_uid": "chain_x1", "order_idx": 0, "text": "y child"},
              {"op": "move", "uid": "uid_b6", "parent_uid": "chain_x1",
               "order_idx": 0})
    assert r.status_code == 200
    assert _conflicts(client) == [
        ("[[conflict]] [[AI]]" + ORPHAN_SUFFIX, ["x first"]),
        ("[[conflict]] [[AI]]" + ORPHAN_SUFFIX, ["x edited", "y child"]),
        ("[[conflict]] [[AI]] — ((uid_b6))",
         ["move skipped: target parent chain_x1 not found"]),
    ]
    _, tombstones = _feed_since(client, start)
    assert {"chain_x1", "chain_y1", "ghost_p5"} <= tombstones
    assert r.json()["skipped"] == [
        _skipped(0, "create", uid_of("chain_x1"), "parent_not_found"),
        _skipped(1, "update_text", uid_of("chain_x1"), "block_not_found"),
        _skipped(2, "create", uid_of("chain_y1"), "parent_not_found"),
        _skipped(3, "move", uid_of("uid_b6"), "parent_not_found")]


# --- concurrent structure edits never reject their batch --------------------
#
# Another device moved blocks after these ops were queued. A create or move
# under a live parent follows the parent to its current page; a move that
# would nest a block under its own descendant is skipped with a note.

def _page_blocks(client, title_text: str):
    return client.get(f"/api/page/{title_text}").json()["blocks"]


def test_create_under_a_parent_moved_to_another_page_follows_it(
        client, seeded_config):
    # queued as a child of uid_b2 on Machine Learning; another device has
    # since moved uid_b2 to the top of AI
    assert _post(client, {"op": "move", "uid": "uid_b2", "parent_uid": None,
                          "order_idx": 0, "page_title": "AI"}
                 ).status_code == 200
    start = _latest_seq(client)
    r = _post(client,
              {"op": "create", "uid": "follow_e1",
               "page_title": "Machine Learning", "parent_uid": "uid_b2",
               "order_idx": 1, "text": "typed child"},
              CLEAN_EDIT)
    assert r.status_code == 200
    assert r.json()["skipped"] == []
    assert _ml_texts(client)[0] == "kept edit"
    [papers] = [b for b in _page_blocks(client, "AI") if b["uid"] == "uid_b2"]
    assert [c["uid"] for c in papers["children"]] == ["uid_b3", "follow_e1"]
    # nothing lands on the daily note: the create applied
    assert _conflicts(client) == []
    # the replica placed its copy on the stale page; the feed ships the row
    # the server wrote, on the parent's page
    blocks, _ = _feed_since(client, start)
    assert blocks["follow_e1"]["page_id"] == 2
    assert blocks["follow_e1"]["parent_uid"] == "uid_b2"


def test_create_under_a_moved_parent_creates_no_page_for_a_stale_title(
        client, seeded_config):
    r = _post(client, {"op": "create", "uid": "follow_e2",
                       "page_title": "Page Since Deleted",
                       "parent_uid": "uid_b6", "order_idx": 0,
                       "text": "typed child"})
    assert r.status_code == 200
    assert [c["uid"] for b in _page_blocks(client, "AI")
            for c in b["children"]] == ["follow_e2"]
    assert not _page_exists(seeded_config, "Page Since Deleted")


def test_move_with_a_stale_page_title_follows_the_parent(
        client, seeded_config):
    start = _latest_seq(client)
    r = _post(client,
              # uid_b2 is on Machine Learning, not the page the move named
              {"op": "move", "uid": "uid_b4", "parent_uid": "uid_b2",
               "order_idx": 0, "page_title": "Page Since Deleted"},
              CLEAN_EDIT)
    assert r.status_code == 200
    assert r.json()["skipped"] == []
    [papers] = [b for b in _page_blocks(client, "Machine%20Learning")
                if b["uid"] == "uid_b2"]
    assert [c["uid"] for c in papers["children"]] == ["uid_b4", "uid_b3"]
    assert not _page_exists(seeded_config, "Page Since Deleted")
    blocks, _ = _feed_since(client, start)
    assert blocks["uid_b4"]["page_id"] == 1


def test_move_that_would_make_a_cycle_is_skipped_with_a_note(
        client, seeded_config):
    # Two devices moved uid_b2 and uid_b3 under each other; the server
    # already holds uid_b3 under uid_b2, so this move would loop them.
    start = _latest_seq(client)
    r = _post(client,
              {"op": "move", "uid": "uid_b2", "parent_uid": "uid_b3",
               "order_idx": 0, "page_title": "Page Since Deleted"},
              CLEAN_EDIT)
    assert r.status_code == 200
    assert r.json()["skipped"] == [_skipped(0, "move", uid_of("uid_b2"), "cycle")]
    assert r.json()["applied"] == 2
    assert _ml_texts(client) == ["kept edit", "Papers"]
    [papers] = [b for b in _page_blocks(client, "Machine%20Learning")
                if b["uid"] == "uid_b2"]
    assert [c["uid"] for c in papers["children"]] == ["uid_b3"]
    assert _conflicts(client) == [
        ("[[conflict]] [[Machine Learning]] — ((uid_b2))",
         ["move skipped: would create a cycle"])]
    assert not _page_exists(seeded_config, "Page Since Deleted")
    # a replica that applied the move gets the moved subtree's real rows
    # back, without a snapshot repair
    blocks, tombstones = _feed_since(client, start)
    assert blocks["uid_b2"]["parent_uid"] is None
    assert blocks["uid_b3"]["parent_uid"] == "uid_b2"
    assert not {"uid_b2", "uid_b3"} & tombstones
    assert r.json()["seq"] == _latest_seq(client)


def test_cycle_note_shares_the_blocks_header_with_another_skip(client):
    r = _post(client,
              {"op": "move", "uid": "uid_b2", "parent_uid": "uid_b3",
               "order_idx": 0},
              {"op": "move", "uid": "uid_b2", "parent_uid": "ghost_cy1",
               "order_idx": 0})
    assert r.status_code == 200
    assert _conflicts(client) == [
        ("[[conflict]] [[Machine Learning]] — ((uid_b2))",
         ["move skipped: would create a cycle",
          "move skipped: target parent ghost_cy1 not found"])]


@pytest.mark.parametrize("op", [
    {"op": "set_collapsed", "uid": "ghost_r1", "collapsed": True},
    {"op": "delete", "uid": "ghost_r1"},
    {"op": "move", "uid": "ghost_r1", "parent_uid": None, "order_idx": 0},
    {"op": "set_heading", "uid": "ghost_r1", "heading": 1},
    {"op": "set_view_type", "uid": "ghost_r1", "view_type": "document"},
    {"op": "update_text", "uid": "ghost_r1", "text": "unhashed"},
    {"op": "create", "uid": "ghost_r2", "page_title": "AI",
     "parent_uid": "ghost_r1", "order_idx": 0, "text": "diverted"},
    {"op": "move", "uid": "uid_b3", "parent_uid": "ghost_r1",
     "order_idx": 0},
    {"op": "move", "uid": "uid_b2", "parent_uid": "uid_b3",
     "order_idx": 0},
], ids=["set_collapsed", "delete", "move", "set_heading", "set_view_type",
        "update_text", "create", "move_parent", "move_cycle"])
def test_replayed_missing_target_batch_lands_nothing_twice(client, op):
    first = _post(client, op, batch_id=batch_id_of("missing_replay1"))
    assert first.status_code == 200
    conflicts, seq = _conflicts(client), _latest_seq(client)
    again = _post(client, op, batch_id=batch_id_of("missing_replay1"))
    assert again.status_code == 200
    assert again.json() == first.json()
    assert _conflicts(client) == conflicts
    assert _latest_seq(client) == seq


# --- stale edits across a rename or merge ---------------------------------
#
# uid_b1's seeded text is "Tags:: #AI", so renaming the "AI" page rewrites
# it. A device that edited the block before syncing that rename pushes the
# old spelling with the pre-rename hash; the rename is replayed over the
# incoming text rather than letting the old title win.

STALE_BASE = "Tags:: #AI"
STALE_EDIT = "Tags:: #AI plus offline words"


def _rename(client, title_text: str, new, allow_merge=False):
    r = client.post(f"/api/page/{title_text}/rename",
                    json={"new_title": raw_title_of(new), "allow_merge": allow_merge})
    assert r.status_code == 200, r.text
    return r


def _ml_texts(client):
    page = client.get("/api/page/Machine%20Learning").json()
    return [b["text"] for b in page["blocks"]]


def _stale_push(client, base_text, text=STALE_EDIT):
    r = _post(client, {"op": "update_text", "uid": "uid_b1", "text": text,
                       "base_text_hash": text_hash(base_text)})
    assert r.status_code == 200, r.text
    return r


def test_stale_edit_replays_a_rename_instead_of_resurrecting_the_title(client):
    start = client.get("/api/sync/changes").json()["latest_seq"]
    _rename(client, "AI", "Artificial Intelligence")
    _stale_push(client, STALE_BASE)

    rewritten = "Tags:: #[[Artificial Intelligence]] plus offline words"
    assert _ml_texts(client)[0] == rewritten
    assert client.get("/api/page/AI").status_code == 404
    assert client.get("/api/page/conflict").status_code == 404
    feed = client.get(f"/api/sync/changes?since={start}").json()
    assert {b["uid"]: b["text"] for b in feed["blocks"]}["uid_b1"] == rewritten


def test_stale_edit_replays_a_merge_instead_of_resurrecting_the_title(client):
    _rename(client, "AI", "Paper", allow_merge=True)
    _stale_push(client, STALE_BASE)

    assert _ml_texts(client)[0] == "Tags:: #Paper plus offline words"
    assert client.get("/api/page/AI").status_code == 404
    assert client.get("/api/page/conflict").status_code == 404


def test_stale_edit_replays_a_chain_of_renames(client):
    _rename(client, "AI", "Artificial Intelligence")
    _rename(client, "Artificial Intelligence", "Cognition")
    _stale_push(client, STALE_BASE)

    assert _ml_texts(client)[0] == "Tags:: #[[Cognition]] plus offline words"
    assert client.get("/api/page/AI").status_code == 404
    assert client.get("/api/page/Artificial%20Intelligence").status_code == 404
    assert client.get("/api/page/conflict").status_code == 404


def test_stale_edit_matching_no_rewrite_still_takes_the_conflict_path(client):
    _rename(client, "AI", "Artificial Intelligence")
    _stale_push(client, "some stale base", text="offline edit")

    assert "offline edit" in _ml_texts(client)
    [(_, lost)] = _conflicts(client)
    assert lost == ["Tags:: #[[Artificial Intelligence]]"]


def test_edit_after_a_rename_keeps_the_conflict_path_under_the_new_title(client):
    _rename(client, "AI", "Artificial Intelligence")
    r = _post(client, {"op": "update_text", "uid": "uid_b1",
                       "text": "Tags:: #[[Artificial Intelligence]] fresh"})
    assert r.status_code == 200
    _stale_push(client, STALE_BASE)

    texts = _ml_texts(client)
    assert texts[0] == "Tags:: #[[Artificial Intelligence]] plus offline words"
    [(_, lost)] = _conflicts(client)
    assert lost == ["Tags:: #[[Artificial Intelligence]] fresh"]
    assert not any("#AI" in t for t in texts + lost)
    assert client.get("/api/page/AI").status_code == 404


def test_stale_edit_of_a_padded_link_stays_unlinked_under_plain_space(
        client, seeded_config):
    con = connect(seeded_config.db_path)
    con.execute("UPDATE sync_meta SET value = '1'"
                " WHERE key = 'plain_space_title_canonicalization'")
    con.commit()
    con.close()
    padded = "x [[ AI ]] y"
    r = _post(client, {"op": "update_text", "uid": "uid_b1", "text": padded,
                       "base_text_hash": text_hash(STALE_BASE)})
    assert r.status_code == 200, r.text
    assert client.delete("/api/page/AI").status_code == 200
    assert _ml_texts(client)[0] == "x  AI  y"

    _stale_push(client, padded, text="x [[ AI ]] y offline")

    assert _ml_texts(client)[0] == "x  AI  y offline"
    assert client.get("/api/page/AI").status_code == 404
    assert client.get("/api/page/conflict").status_code == 404


def test_stale_edit_replays_a_rename_over_a_padded_link_under_plain_space(
        client, seeded_config):
    # The rename matched `[[ AI ]]` as the page AI; its replay must too.
    con = connect(seeded_config.db_path)
    con.execute("UPDATE sync_meta SET value = '1'"
                " WHERE key = 'plain_space_title_canonicalization'")
    con.commit()
    con.close()
    _rename(client, "AI", "Artificial Intelligence")

    _stale_push(client, STALE_BASE, text="Tags:: #AI and [[ AI ]]")

    assert _ml_texts(client)[0] == (
        "Tags:: #[[Artificial Intelligence]]"
        " and [[Artificial Intelligence]]")
    assert client.get("/api/page/AI").status_code == 404
    assert client.get("/api/page/conflict").status_code == 404


def test_rewrite_records_are_pruned_past_the_retention_window(
        client, seeded_config):
    from pkm.server.db import open_db

    con = open_db(seeded_config.db_path)
    con.execute(
        "INSERT INTO block_rewrites(uid, base_hash, after_hash, old_title,"
        " new_title, created_at) VALUES ('uid_b1','h0','h1','Old','New',1)")
    con.commit()
    con.close()

    _rename(client, "AI", "Artificial Intelligence")

    con = open_db(seeded_config.db_path)
    rows = [(r["uid"], r["rewrite_old_text"], r["rewrite_new_text"])
            for r in con.select(
        "SELECT uid, old_title AS rewrite_old_text,"
        " new_title AS rewrite_new_text FROM block_rewrites")]
    con.close()
    assert rows == [("uid_b1", "AI", "Artificial Intelligence")]


def test_stale_edit_replays_a_delete_unlink_instead_of_resurrecting_the_title(
        client):
    assert client.delete("/api/page/AI").status_code == 200
    _stale_push(client, STALE_BASE)

    assert _ml_texts(client)[0] == "Tags:: AI plus offline words"
    assert client.get("/api/page/AI").status_code == 404
    assert client.get("/api/page/conflict").status_code == 404


# --- a replay that would carry a stale edit past a text limit -----------
#
# The edit was judged when it arrived; the rename replayed over it was not
# sent by anyone. Stored, it could be far past the cap (each link grows by
# the title's growth). It lands as a conflict entry instead, with the
# renamed-away title made plain, and the block keeps its text: a 400 would
# poison the queue over text the client never wrote.

REPLAY_HEADER = "[[conflict]] [[Machine Learning]] — ((uid_b1))"


def _replay_over_limit(client, stale: str, landed: str):
    r = _post(client, {"op": "update_text", "uid": "uid_b1", "text": stale,
                       "base_text_hash": text_hash(STALE_BASE)})
    assert r.status_code == 200, r.text
    [skip] = r.json()["skipped"]
    assert (skip["op"], skip["uid"], skip["reason"]) == (
        "update_text", "uid_b1", "text_limit")
    assert skip["note_page"] == title_for_date(date.today())
    assert _conflicts(client) == [(REPLAY_HEADER, [landed])]
    assert client.get("/api/page/AI").status_code == 404


def test_stale_edit_whose_rename_replay_passes_the_length_cap_is_not_stored(
        client):
    _rename(client, "AI", "Z" * 1000)
    renamed = _ml_texts(client)[0]
    seq = _latest_seq(client)
    _replay_over_limit(client, "[[AI]] " * 2000, "AI " * 2000)

    assert _ml_texts(client)[0] == renamed
    # the block is journalled, so a replica that applied the edit drops it
    feed = client.get(f"/api/sync/changes?since={seq}").json()
    assert {b["uid"]: b["text"] for b in feed["blocks"]}["uid_b1"] == renamed


def test_stale_edit_whose_rename_replay_nests_past_the_cap_is_not_stored(
        client):
    _rename(client, "AI", "Artificial Intelligence")
    stale = "[[a//" * 32 + " #AI" + "]]" * 32
    _replay_over_limit(client, stale, stale.replace("#AI", "AI"))

    assert _ml_texts(client)[0] == "Tags:: #[[Artificial Intelligence]]"


def test_stale_edit_whose_delete_replay_inlines_past_the_cap_is_not_stored(
        client):
    # The page delete inlines an at-cap copy into a block holding only the
    # ref; a stale edit adding a word to that ref replays past the cap (the
    # ops property's model, props/model.py, predicts the same).
    at_cap = "\U0001f600" * 1_000_000
    r = _post(client,
              {"op": "create", "uid": "capsrc01", "page_title": "Cap Source",
               "parent_uid": None, "order_idx": 0, "text": at_cap},
              {"op": "create", "uid": "capref01", "page_title": "Cap Ref",
               "parent_uid": None, "order_idx": 0, "text": "((capsrc01))"})
    assert r.status_code == 200, r.text
    assert client.delete("/api/page/Cap Source").status_code == 200
    stale = "((capsrc01)) more"
    r = _post(client, {"op": "update_text", "uid": "capref01", "text": stale,
                       "base_text_hash": text_hash("((capsrc01))")})
    assert r.status_code == 200, r.text
    assert [s["reason"] for s in r.json()["skipped"]] == ["text_limit"]
    page = client.get("/api/page/Cap%20Ref").json()
    assert page["blocks"][0]["text"] == at_cap
    assert _conflicts(client) == [
        ("[[conflict]] [[Cap Ref]] — ((capref01))", [stale])]


def test_stale_edit_whose_rename_replay_lands_at_the_cap_applies(client):
    _rename(client, "AI", "Z" * 1000)
    grown = 900 * len("[[" + "Z" * 1000 + "]] ")
    stale = "[[AI]] " * 900 + "x" * (1_000_000 - grown)
    _stale_push(client, STALE_BASE, stale)

    assert len(_ml_texts(client)[0]) == 1_000_000
    assert _conflicts(client) == []


# --- chained offline edits after a replay --------------------------------
#
# The replica stamps edit N+1's base hash from its own text after edit N,
# which still holds the old title: the server must have recorded that hash.


def _chained_push(client, base_text, *texts, seen_seq: SyncSeq | None = None, one_batch=False):
    """Edits of uid_b1, each hashed against the text of the one before as
    the client sent it, starting from `base_text`."""
    ops, base = [], base_text
    for text in texts:
        ops.append({"op": "update_text", "uid": "uid_b1", "text": text,
                    "base_text_hash": text_hash(base)})
        base = text
    batches = [ops] if one_batch else [[op] for op in ops]
    for i, batch in enumerate(batches):
        body: dict[str, object] = {
            "client_id": "c1", "batch_id": f"chain_{uuid.uuid4().hex}",
            "ops": batch}
        if seen_seq is not None:
            body["seen_seq"] = seen_seq
        r = client.post("/api/ops", json=body)
        assert r.status_code == 200, r.text


def _rewrite_rows(seeded_config):
    from pkm.server.db import open_db

    con = open_db(seeded_config.db_path)
    try:
        return [(r["uid"], r["rewrite_kind"], r["rewrite_old_text"],
                 r["rewrite_new_text"])
                for r in con.select(
                    "SELECT uid, kind AS rewrite_kind,"
                    " old_title AS rewrite_old_text,"
                    " new_title AS rewrite_new_text"
                    " FROM block_rewrites ORDER BY rowid")]
    finally:
        con.close()


@pytest.mark.parametrize("op, reason, landed, budget", [
    ({"op": "update_text", "uid": "uid_b1", "text": "[[AI]] " * 2000 + "[[Gone]]",
      "base_text_hash": text_hash(STALE_BASE)},
     "text_limit", "AI " * 2000 + "Gone", None),
    # no rename is replayed, so the rows would lead to the text that lands
    ({"op": "update_text", "uid": "uid_b1", "text": "[[Gone]] x",
      "base_text_hash": text_hash(STALE_BASE)}, "text_limit", "Gone x", 0),
    ({"op": "update_text", "uid": "ghost_rw1", "text": "[[Gone]] x"},
     "block_not_found", "Gone x", None),
    ({"op": "create", "uid": "newuid_rw1", "page_title": "Paper",
      "parent_uid": "ghost_rw2", "order_idx": 0, "text": "[[Gone]] x"},
     "parent_not_found", "Gone x", None),
], ids=["over a limit", "over the budget", "block gone", "parent gone"])
def test_text_parked_with_a_title_made_plain_records_no_rewrite(
        client, seeded_config, monkeypatch, op, reason, landed, budget):
    if budget is not None:
        monkeypatch.setattr(ops_apply, "MAX_BATCH_REPLAY_WORK", budget)
    r = _post(client, {"op": "create_page", "page_title": "Gone"})
    assert r.status_code == 200, r.text
    seen = _latest_seq(client)
    _rename(client, "AI", "Z" * 1000)
    assert client.delete("/api/page/Gone").status_code == 200
    rows = _rewrite_rows(seeded_config)

    r = client.post("/api/ops", json={
        "client_id": "c1", "batch_id": f"parked_{uuid.uuid4().hex}",
        "seen_seq": seen, "ops": [op]})
    assert r.status_code == 200, r.text
    assert [s["reason"] for s in r.json()["skipped"]] == [reason]
    [(_, texts)] = _conflicts(client)
    assert texts == [landed]
    assert _rewrite_rows(seeded_config) == rows


@pytest.mark.parametrize("one_batch", [False, True])
def test_chained_edits_after_a_rename_replay_apply_clean(client, one_batch):
    _rename(client, "AI", "Artificial Intelligence")
    second = STALE_EDIT + " and more"

    _chained_push(client, STALE_BASE, STALE_EDIT, second,
                  one_batch=one_batch)

    assert _ml_texts(client)[0] == (
        "Tags:: #[[Artificial Intelligence]] plus offline words and more")
    assert _conflicts(client) == []
    assert client.get("/api/page/AI").status_code == 404


@pytest.mark.parametrize("one_batch", [False, True])
def test_chained_edits_after_a_delete_replay_apply_clean(client, one_batch):
    assert client.delete("/api/page/AI").status_code == 200

    _chained_push(client, STALE_BASE, STALE_EDIT, STALE_EDIT + " and more",
                  one_batch=one_batch)

    assert _ml_texts(client)[0] == "Tags:: AI plus offline words and more"
    assert _conflicts(client) == []


def test_chained_edits_after_a_two_step_rename_replay_apply_clean(client):
    _rename(client, "AI", "Artificial Intelligence")
    _rename(client, "Artificial Intelligence", "Cognition")

    _chained_push(client, STALE_BASE, STALE_EDIT, STALE_EDIT + " and more",
                  STALE_EDIT + " and more still")

    assert _ml_texts(client)[0] == (
        "Tags:: #[[Cognition]] plus offline words and more still")
    assert _conflicts(client) == []


def test_chained_edits_replaying_a_rename_and_a_stale_unlink_apply_clean(
        client):
    _rename(client, "AI", "Cognition")
    seen = _latest_seq(client)
    assert client.delete("/api/page/Paper").status_code == 200
    first = "Tags:: #AI [[Paper]] x"

    _chained_push(client, STALE_BASE, first, first + " y", seen_seq=seen,
                  one_batch=True)

    assert _ml_texts(client)[0] == "Tags:: #Cognition Paper x y"
    assert _conflicts(client) == []
    assert client.get("/api/page/Paper").status_code == 404


def test_plain_hashed_edit_records_no_rewrite_row(client, seeded_config):
    _chained_push(client, STALE_BASE, "Tags:: #AI plain edit")

    assert _ml_texts(client)[0] == "Tags:: #AI plain edit"
    assert _rewrite_rows(seeded_config) == []


def test_rename_alone_records_only_its_own_rows(client, seeded_config):
    _rename(client, "AI", "Artificial Intelligence")

    assert _rewrite_rows(seeded_config) == [
        ("uid_b1", "retitle", "AI", "Artificial Intelligence")]


def test_chained_edits_after_a_replayed_conflict_keep_the_page_renamed(client):
    _rename(client, "AI", "Artificial Intelligence")
    r = _post(client, {"op": "update_text", "uid": "uid_b1",
                       "text": "Tags:: #[[Artificial Intelligence]] fresh"})
    assert r.status_code == 200

    _chained_push(client, STALE_BASE, STALE_EDIT, STALE_EDIT + " and more")

    assert _ml_texts(client)[0] == (
        "Tags:: #[[Artificial Intelligence]] plus offline words and more")
    [(_, lost)] = _conflicts(client)
    assert lost == ["Tags:: #[[Artificial Intelligence]] fresh"]
    assert client.get("/api/page/AI").status_code == 404


def test_chained_edits_replaying_a_rename_and_a_stale_unlink_over_a_conflict(
        client):
    _rename(client, "AI", "Cognition")
    r = _post(client, {"op": "update_text", "uid": "uid_b1",
                       "text": "Tags:: #Cognition fresh"})
    assert r.status_code == 200
    seen = _latest_seq(client)
    assert client.delete("/api/page/Paper").status_code == 200
    first = "Tags:: #AI [[Paper]] x"

    _chained_push(client, STALE_BASE, first, first + " y", seen_seq=seen,
                  one_batch=True)

    assert _ml_texts(client)[0] == "Tags:: #Cognition Paper x y"
    [(_, lost)] = _conflicts(client)
    assert lost == ["Tags:: #Cognition fresh"]
    assert client.get("/api/page/AI").status_code == 404
    assert client.get("/api/page/Paper").status_code == 404


# --- an edit of the current text, whatever rows start from it -------------
#
# A user can type a block back to the text a rename or delete changed. The
# rewrite's row still starts from that text, but an edit hashed on it is an
# edit of what the block holds now, not one made before the rewrite.


def _type(client, text: str):
    r = _post(client, {"op": "update_text", "uid": "uid_b1", "text": text})
    assert r.status_code == 200, r.text


@pytest.mark.parametrize("edit", ["{{DONE}} " + STALE_BASE, STALE_EDIT,
                                  STALE_BASE])
def test_an_edit_of_text_typed_back_after_a_rename_applies_as_sent(
        client, edit):
    _rename(client, "AI", "Artificial Intelligence")
    _type(client, STALE_BASE)

    _stale_push(client, STALE_BASE, text=edit)

    assert _ml_texts(client)[0] == edit
    assert _conflicts(client) == []


def test_an_edit_of_text_typed_back_after_a_delete_applies_as_sent(client):
    assert client.delete("/api/page/AI").status_code == 200
    _type(client, STALE_BASE)

    _stale_push(client, STALE_BASE)

    assert _ml_texts(client)[0] == STALE_EDIT
    assert _conflicts(client) == []


def test_an_edit_of_text_the_server_rewrote_and_a_user_typed_back(client):
    _rename(client, "AI", "Artificial Intelligence")
    _stale_push(client, STALE_BASE)
    _type(client, STALE_EDIT)

    _stale_push(client, STALE_EDIT, text=STALE_EDIT + " and more")

    assert _ml_texts(client)[0] == STALE_EDIT + " and more"
    assert _conflicts(client) == []


def test_an_edit_after_a_rename_and_its_undo_keeps_the_title_it_names(client):
    # The rows lead from the current text round to itself, so replaying
    # them would turn the title the user typed into the page's own. An edit
    # made before both renames looks the same, so it re-creates the page.
    _rename(client, "AI", "Machines")
    _rename(client, "Machines", "AI")
    assert client.get("/api/page/Machines").status_code == 404

    _stale_push(client, STALE_BASE, text="Tags:: #AI not #Machines")

    assert _ml_texts(client)[0] == "Tags:: #AI not #Machines"
    assert _conflicts(client) == []
    assert client.get("/api/page/Machines").json()["blocks"] == []


def test_a_stale_edit_of_retyped_text_recreates_a_page_it_links(client):
    # The device missed both renames. Its base is the current text again,
    # so nothing says the title it links has been renamed away.
    _rename(client, "AI", "Machines")
    _rename(client, "Machines", "Cognition")
    _type(client, STALE_BASE)

    _stale_push(client, STALE_BASE, text="Tags:: #AI not #Machines")

    assert _ml_texts(client)[0] == "Tags:: #AI not #Machines"
    assert _conflicts(client) == []
    assert client.get("/api/page/Machines").json()["blocks"] == []


@pytest.mark.parametrize("one_batch", [False, True])
def test_edits_made_between_a_rename_and_its_undo_take_only_the_undo(
        client, one_batch):
    # Mid's row leads to the current text, and an older row leads on from
    # there: replaying that one too would undo the undo.
    _rename(client, "AI", "Mid")
    _rename(client, "Mid", "AI")

    _chained_push(client, "Tags:: #Mid", "Tags:: #Mid phone",
                  "Tags:: #Mid phone again", one_batch=one_batch)

    assert _ml_texts(client)[0] == "Tags:: #AI phone again"
    assert _conflicts(client) == []
    assert client.get("/api/page/Mid").status_code == 404


@pytest.mark.parametrize("one_batch", [False, True])
def test_a_stale_edit_replays_only_as_far_as_a_middle_text_typed_back(
        client, one_batch):
    _rename(client, "AI", "Mid")
    _rename(client, "Mid", "Cognition")
    _type(client, "Tags:: #Mid")

    _chained_push(client, STALE_BASE, STALE_EDIT, STALE_EDIT + " and more",
                  one_batch=one_batch)

    assert _ml_texts(client)[0] == "Tags:: #Mid plus offline words and more"
    assert _conflicts(client) == []
    assert client.get("/api/page/AI").status_code == 404


def test_a_stale_edit_replays_only_the_deletes_before_the_current_text(client):
    both = "[[AI]] [[Paper]]"
    _type(client, both)
    assert client.delete("/api/page/AI").status_code == 200
    assert client.delete("/api/page/Paper").status_code == 200
    _type(client, "AI [[Paper]]")

    _stale_push(client, both, text=both + " x")

    assert _ml_texts(client)[0] == "AI [[Paper]] x"
    assert _conflicts(client) == []
    assert client.get("/api/page/AI").status_code == 404


# A page delete unlinks the block, a user types the link back, and a device
# that missed the delete sends an edit of the text it holds. The unlink of
# that edit would drop the link the user typed.


def _push_missing_a_delete(client, base: str, text: str, retyped: str):
    seen = _latest_seq(client)
    assert client.delete("/api/page/AI").status_code == 200
    _type(client, retyped)
    _chained_push(client, base, text, seen_seq=seen)


@pytest.mark.parametrize("edit", [STALE_EDIT, STALE_BASE])
def test_a_stale_unlink_of_a_link_typed_back_keeps_the_overwritten_text(
        client, edit):
    _push_missing_a_delete(client, STALE_BASE, edit, STALE_BASE)

    assert _ml_texts(client)[0] == edit.replace("#AI", "AI")
    [(_, lost)] = _conflicts(client)
    assert lost == [STALE_BASE]


def test_a_stale_unlink_after_a_replay_keeps_the_overwritten_text(client):
    old, new = "[[Paper]] [[AI]]", "[[Draft]] [[AI]]"
    _type(client, old)
    _rename(client, "Paper", "Draft")

    _push_missing_a_delete(client, old, old + " x", new)

    assert _ml_texts(client)[0] == "[[Draft]] AI x"
    [(_, lost)] = _conflicts(client)
    assert lost == [new]


@pytest.mark.parametrize("one_batch", [False, True])
def test_a_link_typed_back_whose_page_is_then_renamed_follows_the_rename(
        client, one_batch):
    seen = _latest_seq(client)
    assert client.delete("/api/page/AI").status_code == 200
    _type(client, STALE_BASE)
    _rename(client, "AI", "Cognition")

    _chained_push(client, STALE_BASE, STALE_EDIT, STALE_EDIT + " and more",
                  seen_seq=seen, one_batch=one_batch)

    assert _ml_texts(client)[0] == (
        "Tags:: #Cognition plus offline words and more")
    assert _conflicts(client) == []


@pytest.mark.parametrize("one_batch", [False, True])
def test_a_queue_follows_its_own_unlink_past_a_newer_rename(client, one_batch):
    # The first edit's unlink is the rewrite the page's delete recorded, so
    # its row is stored already, but a rename has recorded a newer row from
    # the same text. The second edit must follow the first one's.
    _type(client, BOTH)
    seen = _latest_seq(client)
    assert client.delete("/api/page/AI").status_code == 200
    _type(client, BOTH)
    _rename(client, "AI2", "Cognition")
    _type(client, "online")

    _chained_push(client, BOTH, BOTH, BOTH + " x", seen_seq=seen,
                  one_batch=one_batch)

    assert _ml_texts(client)[0] == "see AI and [[Cognition]] x"
    [(_, lost)] = _conflicts(client)
    assert lost == ["online"]


def test_the_same_edit_sent_again_adds_no_rows_to_a_chain_that_goes_round(
        client, seeded_config):
    # The replay passes the edit's own text twice: AI > Mid > AI > Cognition.
    # Only the later row from it has to be the newest.
    _rename(client, "AI", "Cognition")
    _type(client, STALE_BASE)
    _rename(client, "AI", "Mid")
    _rename(client, "Mid", "AI")
    _type(client, "online")
    _stale_push(client, STALE_BASE)
    rows = _rewrite_rows(seeded_config)
    assert _ml_texts(client)[0] == "Tags:: #Cognition plus offline words"

    for _ in range(3):
        _stale_push(client, STALE_BASE)

    assert _rewrite_rows(seeded_config) == rows


BOTH = "see [[AI]] and [[AI2]]"


@pytest.mark.parametrize("one_batch", [False, True])
def test_a_queue_follows_a_chain_that_takes_one_rename_twice(
        client, one_batch):
    # AI > Mid > AI > Mid > Cognition: the block's own text never repeats,
    # but the edit took out the link that made it differ.
    _type(client, BOTH)
    _rename(client, "AI", "Mid")
    _rename(client, "AI2", "AI3")
    _rename(client, "Mid", "AI")
    _rename(client, "AI3", "AI4")
    _rename(client, "AI", "Mid")
    _rename(client, "Mid", "Cognition")

    _chained_push(client, BOTH, "see [[AI]]", "see [[AI]] x",
                  one_batch=one_batch)

    assert _ml_texts(client)[0] == "see [[Cognition]] x"
    assert _conflicts(client) == []


def _ai_deleted_and_ai2_takes_its_name(client):
    _type(client, BOTH)
    seen = _latest_seq(client)
    assert client.delete("/api/page/AI").status_code == 200
    _rename(client, "AI2", "AI")
    return seen


@pytest.mark.parametrize("one_batch", [False, True])
def test_a_queue_leaves_no_copy_when_a_page_took_a_deleted_ones_name(
        client, one_batch):
    seen = _ai_deleted_and_ai2_takes_its_name(client)

    _chained_push(client, BOTH, *(f"{BOTH} w{i}" for i in range(4)),
                  seen_seq=seen, one_batch=one_batch)

    assert _ml_texts(client)[0] == "see AI and [[AI]] w3"
    assert _conflicts(client) == []


def test_taking_out_the_link_of_a_page_that_took_the_name_applies_clean(
        client):
    # The block's only link to AI is the one that read AI2, and the sender
    # took that out.
    seen = _ai_deleted_and_ai2_takes_its_name(client)

    _chained_push(client, BOTH, "see [[AI]] and", seen_seq=seen)

    assert _ml_texts(client)[0] == "see AI and"
    assert _conflicts(client) == []


def _forget_kept_titles(seeded_config):
    con = connect(seeded_config.db_path)
    con.execute("DELETE FROM block_rewrites WHERE old_title = new_title")
    con.commit()
    con.close()


@pytest.mark.parametrize("recorded", [True, False])
def test_a_stale_unlink_of_one_of_two_links_to_a_page_keeps_the_text(
        client, seeded_config, recorded):
    # The link typed back and the merged page's link read the same, and the
    # edit keeps only the second. A merge from before merges recorded the
    # title the block linked already leaves only the count to tell.
    _type(client, BOTH)
    seen = _latest_seq(client)
    assert client.delete("/api/page/AI").status_code == 200
    _type(client, BOTH)
    _rename(client, "AI2", "AI", allow_merge=True)
    if not recorded:
        _forget_kept_titles(seeded_config)

    _chained_push(client, BOTH, BOTH + " x", seen_seq=seen)

    assert _ml_texts(client)[0] == "see AI and [[AI]] x"
    [(_, lost)] = _conflicts(client)
    assert lost == ["see [[AI]] and [[AI]]"]


def _match_titles_without_their_padding(seeded_config):
    con = connect(seeded_config.db_path)
    con.execute("UPDATE sync_meta SET value = '1'"
                " WHERE key = 'plain_space_title_canonicalization'")
    con.commit()
    con.close()


def test_a_stale_unlink_of_a_padded_link_typed_back_keeps_the_text(
        client, seeded_config):
    _match_titles_without_their_padding(seeded_config)
    padded = "see [[ AI ]]"
    _type(client, padded)
    seen = _latest_seq(client)
    assert client.delete("/api/page/AI").status_code == 200
    _type(client, padded)

    _chained_push(client, padded, padded + " x", padded + " x y",
                  seen_seq=seen)

    assert _ml_texts(client)[0] == "see  AI  x y"
    [(_, lost)] = _conflicts(client)
    assert lost == [padded]


@pytest.mark.parametrize("one_batch", [False, True])
def test_a_queue_of_padded_links_leaves_no_copy_when_a_page_took_the_name(
        client, seeded_config, one_batch):
    _match_titles_without_their_padding(seeded_config)
    padded = "see [[ AI ]] and [[ AI2 ]]"
    _type(client, padded)
    seen = _latest_seq(client)
    assert client.delete("/api/page/AI").status_code == 200
    _rename(client, "AI2", "AI")

    _chained_push(client, padded, *(f"{padded} w{i}" for i in range(4)),
                  seen_seq=seen, one_batch=one_batch)

    assert _ml_texts(client)[0] == "see  AI  and [[AI]] w3"
    assert _conflicts(client) == []


# A deleted title in an edit names the page that had it when the edit was
# made. Here that page was renamed, and another took its name and was deleted.


def _ai_renamed_and_ai2_deleted_under_its_name(client):
    _type(client, BOTH)
    seen = _latest_seq(client)
    _rename(client, "AI", "Cognition")
    _rename(client, "AI2", "AI")
    assert client.delete("/api/page/AI").status_code == 200
    assert _ml_texts(client)[0] == "see [[Cognition]] and AI"
    return seen


@pytest.mark.parametrize("one_batch", [False, True])
@pytest.mark.parametrize("edits", [1, 2, 3])
def test_a_link_to_a_renamed_page_outlives_the_delete_of_its_old_name(
        client, edits, one_batch):
    seen = _ai_renamed_and_ai2_deleted_under_its_name(client)

    _chained_push(client, BOTH, *(f"{BOTH} w{i}" for i in range(edits)),
                  seen_seq=seen, one_batch=one_batch)

    assert _ml_texts(client)[0] == f"see [[Cognition]] and AI w{edits - 1}"
    assert _conflicts(client) == []
    assert client.get("/api/page/AI").status_code == 404


@pytest.mark.parametrize("one_batch", [False, True])
def test_a_link_added_to_a_renamed_page_hides_no_lost_one(client, one_batch):
    seen = _ai_renamed_and_ai2_deleted_under_its_name(client)
    first = BOTH + " [[Cognition]]"

    _chained_push(client, BOTH, first, first + " x", seen_seq=seen,
                  one_batch=one_batch)

    assert _ml_texts(client)[0] == (
        "see [[Cognition]] and AI [[Cognition]] x")
    assert _conflicts(client) == []


def test_an_edit_records_the_rename_that_owned_its_deleted_title(
        client, seeded_config):
    seen = _ai_renamed_and_ai2_deleted_under_its_name(client)
    before = len(_rewrite_rows(seeded_config))

    _chained_push(client, BOTH, BOTH + " x", seen_seq=seen)

    assert _rewrite_rows(seeded_config)[before:] == [
        ("uid_b1", "retitle", "AI", "Cognition"),
        ("uid_b1", "retitle", "AI2", "AI"),
        ("uid_b1", "unlink", "AI", "")]


@pytest.mark.parametrize("one_batch", [False, True])
def test_a_link_to_a_page_back_under_its_name_outlives_anothers_delete(
        client, one_batch):
    # The block never linked AI2, and it reads as it did, so no rewrite says
    # that the page AI deleted since was another one.
    text = "see [[AI]]"
    _type(client, text)
    r = client.post("/api/ops", json={
        "client_id": "c1", "batch_id": "make_ai2",
        "ops": [{"op": "create_page", "page_title": "AI2"}]})
    assert r.status_code == 200
    seen = _latest_seq(client)
    _rename(client, "AI", "Cognition")
    _rename(client, "AI2", "AI")
    assert client.delete("/api/page/AI").status_code == 200
    _rename(client, "Cognition", "AI")

    _chained_push(client, text, text + " x", text + " x y", seen_seq=seen,
                  one_batch=one_batch)

    assert _ml_texts(client)[0] == "see [[AI]] x y"
    assert _conflicts(client) == []


@pytest.mark.parametrize("one_batch", [False, True])
@pytest.mark.parametrize("renamed_first", [False, True])
def test_a_dead_link_does_not_open_the_page_that_took_its_name(
        client, renamed_first, one_batch):
    # A user typed in the block before the delete, so the block's rewrites
    # stop short of it: its link to AI is to the page that was AI2.
    text = "see [[AI]]"
    _type(client, text)
    seen = _latest_seq(client)
    if renamed_first:
        _rename(client, "AI", "Cognition")
        _rename(client, "Cognition", "AI")
    _type(client, "see [[AI]] and [[AI2]]")
    assert client.delete("/api/page/AI").status_code == 200
    _rename(client, "AI2", "AI")
    assert _ml_texts(client)[0] == "see AI and [[AI]]"

    _chained_push(client, text, text + " x", text + " x y", seen_seq=seen,
                  one_batch=one_batch)

    assert _ml_texts(client)[0] == "see AI x y"
    [(_, lost)] = _conflicts(client)
    assert lost == ["see AI and [[AI]]"]


@pytest.mark.parametrize("one_batch", [False, True])
def test_a_link_to_a_renamed_page_deleted_since_opens_no_other(
        client, one_batch):
    # The rename's row takes the link to Cognition. That page was deleted
    # after a user typed in the block, and AI3 has its name now.
    text = "see [[AI]]"
    _type(client, text + " [[AI2]] [[AI3]]")
    _type(client, text)
    seen = _latest_seq(client)
    _rename(client, "AI", "Cognition")
    _rename(client, "AI2", "AI")
    assert client.delete("/api/page/AI").status_code == 200
    _type(client, "see [[Cognition]] typed")
    assert client.delete("/api/page/Cognition").status_code == 200
    _rename(client, "AI3", "Cognition")

    _chained_push(client, text, text + " x", text + " x y", seen_seq=seen,
                  one_batch=one_batch)

    assert _ml_texts(client)[0] == "see AI x y"
    [(_, lost)] = _conflicts(client)
    assert lost == ["see Cognition typed"]


@pytest.mark.parametrize("one_batch", [False, True])
def test_a_link_to_a_page_renamed_twice_opens_no_other(client, one_batch):
    # The rows know the first rename only, since a user typed in the block
    # before the second. AI3 has the name between the two now.
    text = "see [[AI]]"
    _type(client, text + " [[AI2]] [[AI3]]")
    _type(client, text)
    seen = _latest_seq(client)
    _rename(client, "AI", "Cognition")
    _rename(client, "AI2", "AI")
    assert client.delete("/api/page/AI").status_code == 200
    _type(client, "see [[Cognition]] typed")
    _rename(client, "Cognition", "Thought")
    _rename(client, "AI3", "Cognition")

    _chained_push(client, text, text + " x", text + " x y", seen_seq=seen,
                  one_batch=one_batch)

    assert _ml_texts(client)[0] == "see AI x y"
    [(_, lost)] = _conflicts(client)
    assert lost == ["see [[Thought]] typed"]


def test_a_link_to_a_renamed_page_deleted_since_does_not_make_it_again(
        client):
    # A user typed over the block before the page was renamed back and
    # deleted, so the block's rewrites stop at the first rename.
    seen = _latest_seq(client)
    _rename(client, "AI", "Cognition")
    _type(client, "online")
    _rename(client, "Cognition", "AI")
    assert client.delete("/api/page/AI").status_code == 200

    _chained_push(client, STALE_BASE, STALE_EDIT, STALE_EDIT + " and more",
                  seen_seq=seen)

    assert _ml_texts(client)[0] == "Tags:: AI plus offline words and more"
    [(_, lost)] = _conflicts(client)
    assert lost == ["online"]
    assert client.get("/api/page/Cognition").status_code == 404


@pytest.mark.parametrize("copies", [1, 2])
def test_a_link_in_a_copy_makes_up_for_no_lost_one(client, copies):
    # the other link to AI is in the text of a block the delete copied in
    r = client.post("/api/ops", json={
        "client_id": "c1", "batch_id": "make_note",
        "ops": [{"op": "create", "uid": "note_block", "parent_uid": None,
                 "page_title": "Note", "order_idx": 0, "text": "see [[AI]]"}]})
    assert r.status_code == 200, r.text
    text = "[[AI]] ((note_block))"
    _type(client, text)
    seen = _latest_seq(client)
    assert client.delete("/api/page/AI").status_code == 200
    r = _post(client, {"op": "update_text", "uid": "note_block",
                       "text": "see [[AI]]"})
    assert r.status_code == 200
    _type(client, text)
    assert client.delete("/api/page/Note").status_code == 200

    _chained_push(client, text,
                  "[[AI]]" + " ((note_block))" * copies, seen_seq=seen)

    assert _ml_texts(client)[0] == "AI" + " see [[AI]]" * copies
    [(_, lost)] = _conflicts(client)
    assert lost == ["[[AI]] see [[AI]]"]


@pytest.mark.parametrize("text,kept", [
    ("see [[AI]] and [[AI2]]", [("uid_b1", "retitle", "AI", "AI")]),
    ("see #AI2 and [[AI2]]", []),
    ("see [[ AI2 ]] and `[[AI]]`", []),
])
def test_a_merge_records_that_the_block_linked_the_target_already(
        client, seeded_config, text, kept):
    _match_titles_without_their_padding(seeded_config)
    _type(client, text)

    _rename(client, "AI2", "AI", allow_merge=True)

    assert _rewrite_rows(seeded_config) == [
        ("uid_b1", "retitle", "AI2", "AI"), *kept]


@pytest.mark.parametrize("one_batch", [False, True])
def test_a_link_typed_back_before_a_merge_is_not_lost_unreported(
        client, one_batch):
    # The edit adds a link to the merged page, as many as an unlink of the
    # one typed back would cost.
    _type(client, BOTH)
    seen = _latest_seq(client)
    assert client.delete("/api/page/AI").status_code == 200
    _type(client, BOTH)
    _rename(client, "AI2", "AI", allow_merge=True)
    first = BOTH + " also [[AI2]]"

    _chained_push(client, BOTH, first, first + " x", seen_seq=seen,
                  one_batch=one_batch)

    assert _ml_texts(client)[0] == "see AI and [[AI]] also [[AI]] x"
    [(_, lost)] = _conflicts(client)
    assert lost == ["see [[AI]] and [[AI]]"]


@pytest.mark.parametrize("one_batch", [False, True])
def test_a_link_typed_back_to_a_page_renamed_and_back_is_lost_once(
        client, one_batch):
    # Replaying both renames leaves the first edit as sent, so no rewrite
    # tells the second edit what they did.
    seen = _latest_seq(client)
    assert client.delete("/api/page/AI").status_code == 200
    _type(client, STALE_BASE)
    _rename(client, "AI", "Mid")
    _rename(client, "Mid", "AI")

    _chained_push(client, STALE_BASE, STALE_EDIT, STALE_EDIT + " and more",
                  seen_seq=seen, one_batch=one_batch)

    assert _ml_texts(client)[0] == "Tags:: AI plus offline words and more"
    [(_, lost)] = _conflicts(client)
    assert lost == [STALE_BASE]


@pytest.mark.parametrize("one_batch", [False, True])
def test_a_link_taken_out_before_a_merge_is_not_lost_by_the_next_edit(
        client, one_batch):
    _type(client, BOTH)
    seen = _latest_seq(client)
    assert client.delete("/api/page/AI").status_code == 200
    _type(client, BOTH)
    _rename(client, "AI2", "AI", allow_merge=True)

    _chained_push(client, BOTH, "see [[AI2]]", "see [[AI2]] [[AI]]",
                  seen_seq=seen, one_batch=one_batch)

    assert _ml_texts(client)[0] == "see [[AI]] AI"
    assert _conflicts(client) == []


@pytest.mark.parametrize("one_batch", [False, True])
def test_a_link_typed_back_and_merged_with_one_taken_out_is_lost_once(
        client, one_batch):
    _type(client, BOTH)
    seen = _latest_seq(client)
    assert client.delete("/api/page/AI").status_code == 200
    _type(client, BOTH)
    _rename(client, "AI2", "AI", allow_merge=True)

    _chained_push(client, BOTH, "see [[AI]]", "see [[AI]] x", seen_seq=seen,
                  one_batch=one_batch)

    assert _ml_texts(client)[0] == "see AI x"
    [(_, lost)] = _conflicts(client)
    assert lost == ["see [[AI]] and [[AI]]"]


def test_a_new_link_to_a_deleted_page_applies_clean_beside_a_live_one(client):
    # The deleted page was not linked here, so no rewrite names its delete.
    _type(client, "see [[AI2]]")
    seen = _latest_seq(client)
    assert client.delete("/api/page/AI").status_code == 200
    _rename(client, "AI2", "AI")

    _chained_push(client, "see [[AI2]]", "see [[AI2]] [[AI]]", seen_seq=seen)

    assert _ml_texts(client)[0] == "see [[AI]] AI"
    assert _conflicts(client) == []


@pytest.mark.parametrize("edit", ["Tags:: no link", "Tags:: AI"])
def test_a_stale_edit_that_drops_a_link_typed_back_applies_clean(client, edit):
    # the user took the link out, so nothing is lost that they did not drop
    _push_missing_a_delete(client, STALE_BASE, edit, STALE_BASE)

    assert _ml_texts(client)[0] == edit
    assert _conflicts(client) == []


def test_a_stale_unlink_of_a_link_the_block_lacks_applies_clean(client):
    seen = _latest_seq(client)
    assert client.delete("/api/page/Paper").status_code == 200

    _chained_push(client, STALE_BASE, STALE_BASE + " [[Paper]]", seen_seq=seen)

    assert _ml_texts(client)[0] == "Tags:: #AI Paper"
    assert _conflicts(client) == []


@pytest.mark.parametrize("one_batch", [False, True])
def test_chained_edits_of_text_typed_back_apply_as_sent(client, one_batch):
    _rename(client, "AI", "Artificial Intelligence")
    _type(client, STALE_BASE)

    _chained_push(client, STALE_BASE, STALE_EDIT, STALE_BASE,
                  STALE_EDIT + " and more", one_batch=one_batch)

    assert _ml_texts(client)[0] == STALE_EDIT + " and more"
    assert _conflicts(client) == []


def _post_one_op(client, batch_id: BatchId, op):
    return client.post("/api/ops", json={
        "client_id": "t", "batch_id": batch_id, "ops": [op]})


@pytest.mark.parametrize("raw_idx", ["1", 1.0])
def test_a_create_op_refuses_a_coerced_order_idx(client, raw_idx):
    r = _post_one_op(client, batch_id_of("strict_order_idx"), {
        "op": "create", "uid": "strict_new1", "parent_uid": None,
        "page_title": "Machine Learning", "order_idx": raw_idx,
        "text": "x"})
    assert r.status_code == 422
    assert r.json()["detail"][0]["loc"][-1] == "order_idx"


@pytest.mark.parametrize("op, idx, status", [
    ("create", 2 ** 53 - 1, 200), ("create", 2 ** 53, 422),
    ("create", -1, 422), ("create", 2 ** 63 - 1, 422),
    ("move", 2 ** 53, 422), ("move", -1, 422)])
def test_an_op_order_idx_stays_in_the_js_safe_range(client, op, idx, status):
    body = {"op": op, "uid": "uid_b4" if op == "move" else "range_new1",
            "parent_uid": None, "page_title": "Machine Learning",
            "order_idx": idx}
    if op == "create":
        body["text"] = "x"
    r = _post_one_op(client, batch_id_of("order_range"), body)
    assert r.status_code == status, r.text


def test_two_creates_at_the_widest_order_idx_shift_without_overflow(client):
    top = 2 ** 53 - 1
    for uid, idx in (("wide_new1", top), ("wide_new2", 0), ("wide_new3", 0)):
        r = _post_one_op(client, batch_id_of(f"wide_{uid}"), {
            "op": "create", "uid": uid, "parent_uid": None,
            "page_title": "Machine Learning", "order_idx": idx, "text": uid})
        assert r.status_code == 200, r.text
    blocks = client.get("/api/page/Machine Learning").json()["blocks"]
    assert all(isinstance(b["order_idx"], int) for b in blocks)


def test_a_set_collapsed_op_refuses_an_int_for_a_bool(client):
    r = _post_one_op(client, batch_id_of("strict_collapsed"), {
        "op": "set_collapsed", "uid": "uid_b1", "collapsed": 1})
    assert r.status_code == 422
    assert r.json()["detail"][0]["loc"][-1] == "collapsed"


def _post_expect(client, expect, *ops, batch_id: BatchId | None = None):
    batch_id = batch_id or batch_id_of(f"expect_{uuid.uuid4().hex[:12]}")
    return client.post("/api/ops", json={
        "client_id": "c1", "batch_id": batch_id, "ops": list(ops),
        "expect": expect})


def _stored_text(config, which: str) -> str | None:
    db = connect(config.db_path)
    try:
        row = db.select_one("SELECT text FROM blocks WHERE uid = ?", (which,))
        return None if row is None else row["text"]
    finally:
        db.close()


def _text_of(config, which: str) -> str:
    text = _stored_text(config, which)
    assert text is not None
    return text


def test_expect_refuses_the_whole_batch_with_412(client, seeded_config):
    seed = _text_of(seeded_config, "uid_b4")
    ops = [{"op": "create", "uid": "newexp1", "page_title": "AI",
            "parent_uid": None, "order_idx": 5, "text": "X"},
           {"op": "update_text", "uid": "uid_b4", "text": "changed"}]
    bad = [{"uid": "uid_b4", "kind": "text",
            "shown_hash": text_hash("not the text")}]
    r = _post_expect(client, bad, *ops, batch_id=batch_id_of("batch-expect-1"))
    assert r.status_code == 412
    assert r.json()["detail"] == {
        "index": None,
        "reason": "block ((uid_b4)) changed after the approval card showed"
                  " it, so nothing was written"}
    assert _text_of(seeded_config, "uid_b4") == seed
    assert _stored_text(seeded_config, "newexp1") is None
    met = [{"uid": "uid_b4", "kind": "text", "shown_hash": text_hash(seed)}]
    assert _post_expect(client, met, *ops,
                        batch_id=batch_id_of("batch-expect-1")).status_code == 200


def test_expect_met_applies(client, seeded_config):
    met = [{"uid": "uid_b4", "kind": "text",
            "shown_hash": text_hash(_text_of(seeded_config, "uid_b4"))}]
    r = _post_expect(client, met, {"op": "update_text", "uid": "uid_b4",
                                   "text": "replaced"})
    assert r.status_code == 200
    assert _text_of(seeded_config, "uid_b4") == "replaced"


def test_expect_subtree_sees_a_new_child(client, seeded_config):
    shown = subtree_hash([("uid_b2", "Papers"),
                          ("uid_b3", _text_of(seeded_config, "uid_b3"))])
    expect = [{"uid": "uid_b2", "kind": "subtree", "shown_hash": shown}]
    noop = {"op": "set_collapsed", "uid": "uid_b2", "collapsed": False}
    assert _post_expect(client, expect, noop).status_code == 200
    assert _post(client, {"op": "create", "uid": "newchld1",
                          "page_title": "Machine Learning",
                          "parent_uid": "uid_b2", "order_idx": 5,
                          "text": "kid"}).status_code == 200
    r = _post_expect(client, expect, noop)
    assert r.status_code == 412
    assert "or a block under it changed" in r.json()["detail"]["reason"]


def test_expect_absent(client):
    noop = {"op": "set_collapsed", "uid": "uid_b2", "collapsed": False}
    free = [{"uid": "neverused1", "kind": "absent"}]
    assert _post_expect(client, free, noop).status_code == 200
    taken = [{"uid": "uid_b4", "kind": "absent"}]
    r = _post_expect(client, taken, noop)
    assert r.status_code == 412
    assert "did not exist when" in r.json()["detail"]["reason"]


_H = text_hash("x")


@pytest.mark.parametrize("expect", [
    [{"uid": "uid_b4", "kind": "absent", "shown_hash": _H}],
    [{"uid": "uid_b4", "kind": "text"}],
    [{"uid": "uid_b4", "kind": "text", "shown_hash": _H[:63]}],
    [{"uid": "uid_b4", "kind": "text", "shown_hash": _H},
     {"uid": "uid_b4", "kind": "subtree", "shown_hash": _H}],
    [{"uid": f"uid_{i:06d}", "kind": "absent"} for i in range(501)],
], ids=["absent-with-hash", "text-without-hash", "short-hash", "duplicate",
        "too-many"])
def test_expect_validation_422(client, expect):
    r = _post_expect(client, expect, {"op": "set_collapsed",
                                      "uid": "uid_b2", "collapsed": False})
    assert r.status_code == 422
