from __future__ import annotations

import dataclasses
import re
from datetime import datetime
from zoneinfo import ZoneInfo
from collections.abc import Iterator
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from rawread import read
from pkm.contracts.ops import MAX_BLOCK_TEXT_CHARS, BatchId, BlockUid, text_hash
from pkm.server.app import create_app
from proptest import sync_server
from proptest.sync_server import (FIXTURE_PAGE, FIXTURE_UIDS, PASSWORD, SECOND_UIDS,
                                  SEED_UIDS, START_MS, Clock, build_app)
from pkm.test_data.ids import batch_id_of, uid_of
from pkm.database import connect
from pkm.rows import KEYS


@pytest.fixture()
def clock() -> Iterator[Clock]:
    c = Clock()
    yield c
    c.stop()


@pytest.fixture()
def client(tmp_path: Path, clock: Clock) -> Iterator[TestClient]:
    with TestClient(build_app(tmp_path, clock)) as c:
        assert c.post("/api/login", json={"password": PASSWORD}).status_code in (200, 204)
        yield c


def _create(uid: BlockUid, batch_id: BatchId) -> dict:
    return {"client_id": "t", "batch_id": batch_id, "ops": [
        {"op": "create", "uid": uid, "page_title": "Proptest", "parent_uid": None,
         "order_idx": 0, "text": "x"}]}


def _post(client: TestClient, uid: BlockUid, batch_id: BatchId) -> None:
    r = client.post("/api/ops", json=_create(uid, batch_id))
    assert r.status_code == 200, r.text


def test_reset_gives_a_fresh_seeded_db(client: TestClient) -> None:
    _post(client, uid_of("pt_extra_1"), batch_id_of("batch_extra_01"))
    r = client.post("/__proptest/reset")
    assert r.status_code == 200
    snap = client.get("/api/sync/snapshot").json()
    blocks = snap["blocks"]
    assert sorted(b["uid"] for b in blocks) == sorted(
        SEED_UIDS + SECOND_UIDS + FIXTURE_UIDS)
    assert sorted(p["title"] for p in snap["pages"]) == sorted(["Proptest", "Second", FIXTURE_PAGE])
    assert client.get("/__proptest/applied").json() == []


def test_seed_is_ordered_and_has_refs_consistent_with_the_journal(client: TestClient) -> None:
    client.post("/__proptest/reset")
    con = connect(client.post("/__proptest/reset").json()["db_path"])
    for title, uids in (("Proptest", SEED_UIDS), ("Second", SECOND_UIDS),
                        (FIXTURE_PAGE, FIXTURE_UIDS)):
        rows = con.select(
            "SELECT b.uid, b.order_idx, b.parent_uid FROM blocks b JOIN pages p"
            " ON p.id = b.page_id WHERE p.title = ? ORDER BY b.order_idx", (title,))
        assert rows == [{"uid": uid, "order_idx": i * 10, "parent_uid": None}
                        for i, uid in enumerate(uids)]
    assert read(con, "SELECT COUNT(*) FROM changes").fetchone()[0] >= 9
    assert read(con, "SELECT COUNT(*) FROM applied_batches").fetchone()[0] == 0


def test_clock_sets_applied_at(client: TestClient) -> None:
    assert client.post("/__proptest/clock", json={"ms": START_MS + 5000}).json() == {"ms": START_MS + 5000}
    _post(client, uid_of("pt_extra_1"), batch_id_of("batch_extra_01"))
    [row] = client.get("/__proptest/applied").json()
    assert (row["batch_id"], row["applied_at"]) == ("batch_extra_01", START_MS + 5000)


def test_reset_restores_the_start_clock(client: TestClient) -> None:
    client.post("/__proptest/clock", json={"ms": START_MS + 99_000})
    client.post("/__proptest/reset")
    _post(client, uid_of("pt_extra_1"), batch_id_of("batch_extra_01"))
    assert client.get("/__proptest/applied").json()[0]["applied_at"] == START_MS


def test_rotate_generation_changes_snapshot_generation(client: TestClient) -> None:
    before = client.get("/api/sync/snapshot").json()
    rotated = client.post("/__proptest/rotate-generation").json()["generation"]
    after = client.get("/api/sync/snapshot").json()
    gen_key = next(k for k in after if "generation" in k)
    assert after[gen_key] == rotated != before[gen_key]


def test_applied_is_in_commit_order(client: TestClient) -> None:
    ids = ["batch_zz_001", "batch_aa_002", "batch_mm_003"]
    for i, bid in enumerate(ids):
        _post(client, uid_of(f"pt_extra_{i}"), batch_id_of(bid))
    assert [a["batch_id"] for a in client.get("/__proptest/applied").json()] == ids


def test_applied_has_the_journal_head_each_batch_began_at(client: TestClient) -> None:
    def head() -> int:
        return client.get("/api/sync/changes?since=0").json()["latest_seq"]

    first = _create(uid_of("pt_extra_1"), batch_id_of("batch_extra_01"))
    heads = [head()]
    assert client.post("/api/ops", json=first).status_code == 200
    # past the rename's own seq: its other rows come after that one
    assert client.post("/api/page/Second/rename",
                       json={"new_title": "Third", "allow_merge": False}).status_code == 200
    # neither a batch refused nor one sent again counts
    refused = {**first, "batch_id": "batch_extra_02"}
    assert client.post("/api/ops", json=refused).status_code == 400
    assert client.post("/api/ops", json=first).status_code == 200
    heads.append(head())
    dated = {**_create(uid_of("pt_extra_3"), batch_id_of("batch_extra_03")), "seen_seq": 0}
    assert client.post("/api/ops", json=dated).status_code == 200
    assert heads[0] < client.get("/__proptest/renames").json()[0]["seq"] <= heads[1] < head()
    assert [(a["batch_id"], a["head"]) for a in client.get("/__proptest/applied").json()] == [
        ("batch_extra_01", heads[0]), ("batch_extra_03", heads[1])]


def test_session_survives_reset_and_clock_moves(client: TestClient) -> None:
    client.post("/__proptest/reset")
    client.post("/__proptest/clock", json={"ms": START_MS + 2 * 24 * 3600 * 1000})
    assert client.get("/api/sync/snapshot").status_code == 200


def test_proptest_routes_need_auth(tmp_path: Path, clock: Clock) -> None:
    with TestClient(build_app(tmp_path, clock)) as anon:
        assert anon.post("/__proptest/reset").status_code == 401
        assert anon.get("/__proptest/applied").status_code == 401


def test_proptest_routes_are_not_in_the_product_app(tmp_path: Path, clock: Clock) -> None:
    app = build_app(tmp_path, clock)
    template = tmp_path / "t.sqlite3"
    product = create_app(dataclasses.replace(app.state.config, db_path=template))
    assert not [r for r in product.routes if "/__proptest" in getattr(r, "path", "")]
    assert [r for r in app.routes if "/__proptest" in getattr(r, "path", "")]


def test_server_log_path_honours_override(tmp_path: Path) -> None:
    assert sync_server.log_path({"PROPTEST_SERVER_LOG": "/x/y.log"}, tmp_path) == Path("/x/y.log")
    assert sync_server.log_path({}, tmp_path) == tmp_path / "server.log"


def test_cookie_from_start_survives_every_clock_the_harness_uses(client: TestClient) -> None:
    def local_ms(y: int, m: int, d: int) -> int:
        return int(datetime(y, m, d, 23, 59, 55, tzinfo=ZoneInfo("Europe/London")).timestamp() * 1000)

    for ms in (local_ms(2026, 3, 29), local_ms(2026, 10, 25), START_MS + 300 * 24 * 3600 * 1000):
        client.post("/__proptest/clock", json={"ms": ms})
        assert client.get("/api/sync/snapshot").status_code == 200
        assert client.post("/__proptest/reset").status_code == 200
        assert client.get("/api/sync/snapshot").status_code == 200


def _rename(client: TestClient, old: str, new: str) -> int:
    return client.post(f"/api/page/{old}/rename",
                       json={"new_title": new, "allow_merge": False}).status_code


def test_renames_are_logged_after_the_last_applied_batch_at_the_server_clock(
        client: TestClient) -> None:
    con = connect(client.post("/__proptest/reset").json()["db_path"])
    assert client.get("/__proptest/renames").json() == []
    client.post("/__proptest/clock", json={"ms": START_MS + 1000})
    assert _rename(client, "Second", "Third") == 200
    _post(client, uid_of("pt_extra_1"), batch_id_of("batch_extra_01"))
    _post(client, uid_of("pt_extra_2"), batch_id_of("batch_extra_02"))
    client.post("/__proptest/clock", json={"ms": START_MS + 2000})
    assert _rename(client, "Third", "Second") == 200
    # A refused rename retitles nothing, so it logs nothing.
    assert _rename(client, "Second", "Proptest") == 409
    assert _rename(client, "Nowhere", "Fourth") == 404
    assert read(con, "SELECT after_batch FROM proptest_renames ORDER BY rowid").fetchall() == [
        (0,), (read(con, "SELECT MAX(rowid) FROM applied_batches").fetchone()[0],)]
    first, second = [row["seq"] for row in con.select(
        "SELECT seq FROM page_renames ORDER BY rowid")]
    assert first < second
    assert client.get("/__proptest/renames").json() == [
        {"old_title": "Second", "new_title": "Third", "seq": first,
         "after_batch_id": None, "at": START_MS + 1000, "ord": 1},
        {"old_title": "Third", "new_title": "Second", "seq": second,
         "after_batch_id": "batch_extra_02", "at": START_MS + 2000, "ord": 2},
    ]
    # The log is the harness's own: the snapshot the oracle compares has no
    # trace of it, and a reset empties it.
    assert "proptest_renames" not in client.get("/api/sync/snapshot").text
    client.post("/__proptest/reset")
    assert client.get("/__proptest/renames").json() == []


def test_renames_route_needs_auth(tmp_path: Path, clock: Clock) -> None:
    with TestClient(build_app(tmp_path, clock)) as anon:
        assert anon.get("/__proptest/renames").status_code == 401


def _delete(client: TestClient, title_text: str) -> int:
    return client.delete(f"/api/page/{title_text}").status_code


def test_deletes_are_logged_with_the_uids_the_page_held_in_order_with_renames(
        client: TestClient) -> None:
    con = connect(client.post("/__proptest/reset").json()["db_path"])
    assert client.get("/__proptest/deletes").json() == []
    client.post("/__proptest/clock", json={"ms": START_MS + 1000})
    assert _rename(client, "Second", "Third") == 200
    _post(client, uid_of("pt_extra_1"), batch_id_of("batch_extra_01"))
    client.post("/__proptest/clock", json={"ms": START_MS + 2000})
    # A block removed by an op before the delete is not what the delete removed.
    gone = {"client_id": "t", "batch_id": "batch_gone_01", "ops": [
        {"op": "delete", "uid": "pt_seed_1"}]}
    assert client.post("/api/ops", json=gone).status_code == 200
    assert _delete(client, "Proptest") == 200
    assert _delete(client, "Nowhere") == 404
    assert _rename(client, "Third", "Second") == 200
    deletes = client.get("/__proptest/deletes").json()
    assert len(deletes) == 1
    record = deletes[0]
    assert record["title"] == "Proptest"
    assert record["after_batch_id"] == "batch_gone_01"
    assert record["at"] == START_MS + 2000
    deleted = con.select_one(
        "SELECT seq FROM page_deletions WHERE title = 'Proptest'")
    assert deleted is not None
    assert record["seq"] == deleted["seq"]
    assert sorted(record["uids"]) == sorted(
        [u for u in SEED_UIDS if u != "pt_seed_1"] + ["pt_extra_1"])
    renames = client.get("/__proptest/renames").json()
    assert [r["ord"] for r in renames] == [1, 3]
    assert record["ord"] == 2
    client.post("/__proptest/reset")
    assert client.get("/__proptest/deletes").json() == []


def test_deletes_route_needs_auth(tmp_path: Path, clock: Clock) -> None:
    with TestClient(build_app(tmp_path, clock)) as anon:
        assert anon.get("/__proptest/deletes").status_code == 401


def _take(client: TestClient) -> list[dict] | None:
    r = client.post("/__proptest/echo/take")
    assert r.status_code == 200, r.text
    return r.json()["ops"]


def _batch(batch_id: BatchId, ops: list[dict]) -> dict:
    return {"client_id": "t", "batch_id": batch_id, "ops": ops}


def _move_to_second(batch_id: BatchId) -> dict:
    return _batch(batch_id, [
        {"op": "move", "uid": SEED_UIDS[0], "parent_uid": None, "order_idx": 0,
         "page_title": "Second"}])


def test_echo_take_returns_the_last_batch_ops_then_none(client: TestClient) -> None:
    assert _take(client) is None
    r = client.post("/api/ops", json=_batch(batch_id_of("batch_echo_01"), [
        {"op": "create_page", "page_title": "Echo Page"},
        {"op": "create", "uid": "pt_echo_1", "page_title": "Echo Page", "parent_uid": None,
         "order_idx": 0, "text": "x"}]))
    assert r.status_code == 200, r.text
    ops = _take(client)
    assert ops is not None and [o["op"] for o in ops] == ["create_page", "create"]
    assert all(o["page_title"] == "Echo Page" for o in ops)
    assert _take(client) is None


def test_echo_take_is_none_after_a_rejected_batch(client: TestClient) -> None:
    _post(client, uid_of("pt_extra_1"), batch_id_of("batch_extra_01"))
    assert _take(client) is not None
    r = client.post("/api/ops", json=_create(uid_of(SEED_UIDS[0]), batch_id_of("batch_extra_02")))
    assert r.status_code == 400
    assert _take(client) is None


def test_echo_is_cleared_by_reset(client: TestClient) -> None:
    _post(client, uid_of("pt_extra_1"), batch_id_of("batch_extra_01"))
    client.post("/__proptest/reset")
    assert _take(client) is None


def test_echo_teeth_drops_cross_page_move_titles(client: TestClient) -> None:
    assert client.post("/__proptest/echo/teeth", json={"drop_cross_page_title": True}).status_code == 200
    assert client.post("/api/ops", json=_move_to_second(batch_id_of("batch_move_01"))).status_code == 200
    ops = _take(client)
    assert ops is not None and ops[0]["op"] == "move" and ops[0]["page_title"] is None
    client.post("/__proptest/reset")
    assert client.post("/api/ops", json=_move_to_second(batch_id_of("batch_move_02"))).status_code == 200
    ops = _take(client)
    assert ops is not None and ops[0]["page_title"] == "Second"


def test_echo_routes_need_auth(tmp_path: Path, clock: Clock) -> None:
    with TestClient(build_app(tmp_path, clock)) as anon:
        assert anon.post("/__proptest/echo/take").status_code == 401
        assert anon.post("/__proptest/echo/teeth", json={"drop_cross_page_title": True}).status_code == 401


def _stale_create(batch_id: BatchId) -> dict:
    # seen_seq 0: made before every delete, so stale for each deleted title.
    return {**_batch(batch_id, [
        {"op": "create", "uid": f"pt_{batch_id}", "page_title": "Second", "parent_uid": None,
         "order_idx": 0, "text": "stale"}]), "seen_seq": 0}


def _titles(client: TestClient) -> set[str]:
    return {p["title"] for p in client.get("/api/sync/snapshot").json()["pages"]}


def test_stale_teeth_make_every_batch_fresh_until_reset(client: TestClient) -> None:
    try:
        assert client.post("/__proptest/stale/teeth", json={"empty": True}).status_code == 200
        assert _delete(client, "Second") == 200
        assert client.post("/api/ops", json=_stale_create(batch_id_of("batch_stale_01"))).status_code == 200
        assert "Second" in _titles(client)
    finally:
        client.post("/__proptest/reset")
    assert _delete(client, "Second") == 200
    assert client.post("/api/ops", json=_stale_create(batch_id_of("batch_stale_02"))).status_code == 200
    assert "Second" not in _titles(client)


def test_stale_teeth_hide_a_rename_until_reset(client: TestClient) -> None:
    try:
        assert client.post("/__proptest/stale/teeth", json={"empty": True}).status_code == 200
        assert _rename(client, "Second", "Third") == 200
        assert client.post("/api/ops", json=_stale_create(batch_id_of("batch_stale_01"))).status_code == 200
        assert {"Second", "Third"} <= _titles(client)
    finally:
        client.post("/__proptest/reset")
    assert _rename(client, "Second", "Third") == 200
    assert client.post("/api/ops", json=_stale_create(batch_id_of("batch_stale_02"))).status_code == 200
    assert "Second" not in _titles(client)


def test_stale_teeth_route_needs_auth(tmp_path: Path, clock: Clock) -> None:
    with TestClient(build_app(tmp_path, clock)) as anon:
        assert anon.post("/__proptest/stale/teeth", json={"empty": True}).status_code == 401


def _edit(batch_id: BatchId, text: str, base: str | None = None) -> dict:
    op: dict = {"op": "update_text", "uid": SEED_UIDS[0], "text": text}
    if base is not None:
        op["base_text_hash"] = text_hash(base)
    return _batch(batch_id, [op])


def _chained_edits_after_a_rename(client: TestClient) -> None:
    """One device's chain: it wrote [[Second]] into the block, Second was
    renamed, and two more edits it made before seeing the rename arrive."""
    assert client.post("/api/ops", json=_edit(batch_id_of("batch_chain_01"), "[[Second]] a")).status_code == 200
    assert _rename(client, "Second", "Third") == 200
    for batch_id, (base, text) in (("batch_chain_02", ("[[Second]] a", "[[Second]] b")),
                                   ("batch_chain_03", ("[[Second]] b", "[[Second]] c"))):
        r = client.post("/api/ops", json=_edit(batch_id_of(batch_id), text, base))
        assert r.status_code == 200, r.text


def _text_of(client: TestClient, uid: BlockUid) -> str:
    return next(b["text"] for b in client.get("/api/sync/snapshot").json()["blocks"]
                if b["uid"] == uid)


def _copies(client: TestClient) -> list[dict]:
    return client.get("/__proptest/copies").json()


def test_copies_are_logged_with_their_block_batch_and_op(client: TestClient) -> None:
    assert _copies(client) == []
    _post(client, uid_of("pt_extra_1"), batch_id_of("batch_extra_01"))
    edits = [_edit(batch_id_of("batch_copy_01"), "theirs", "seed 1"),
             _edit(batch_id_of("batch_copy_02"), "mine", "seed 1")]
    edits[1]["ops"].insert(0, {"op": "set_collapsed", "uid": SEED_UIDS[1], "collapsed": True})
    for edit in edits:
        assert client.post("/api/ops", json=edit).status_code == 200
    [logged] = _copies(client)
    assert logged == {
        "uid": logged["uid"], "block": SEED_UIDS[0], "header_uid": logged["header_uid"],
        "new_header": True, "why": "overwritten", "batch_id": "batch_copy_02", "op": 1}
    blocks = {b["uid"]: b for b in client.get("/api/sync/snapshot").json()["blocks"]}
    assert blocks[logged["uid"]]["text"] == "theirs"
    assert blocks[logged["uid"]]["parent_uid"] == logged["header_uid"]
    assert blocks[logged["header_uid"]]["text"].endswith(
        f" — overwritten by (({SEED_UIDS[0]}))")
    assert "proptest_copies" not in client.get("/api/sync/snapshot").text
    client.post("/__proptest/reset")
    assert _copies(client) == []


def test_a_copy_under_a_header_already_there_is_logged(client: TestClient) -> None:
    gone = {"op": "move", "uid": SEED_UIDS[0], "parent_uid": "pt_nowhere", "order_idx": 0}
    update = _edit(batch_id_of("batch_copy_02"), "mine", "elsewhere")
    again = _edit(batch_id_of("batch_copy_03"), "more", "elsewhere")
    again["ops"] += _edit(batch_id_of("batch_unused_1"), "most", "elsewhere")["ops"]
    for batch in (_batch(batch_id_of("batch_copy_01"), [gone]), update, again):
        r = client.post("/api/ops", json=batch)
        assert r.status_code == 200, r.text
    logged = _copies(client)
    assert [(c["why"], c["batch_id"], c["op"], c["new_header"]) for c in logged] == [
        ("skipped", "batch_copy_01", 0, True), ("overwritten", "batch_copy_02", 0, False),
        ("overwritten", "batch_copy_03", 0, False), ("overwritten", "batch_copy_03", 1, False)]
    assert len({c["header_uid"] for c in logged}) == 1


def test_every_reason_for_a_copy_is_logged(client: TestClient) -> None:
    long = "[[Second]]" + "x" * (MAX_BLOCK_TEXT_CHARS - len("[[Second]]"))
    assert client.post("/api/ops", json=_edit(batch_id_of("batch_copy_01"), "[[Second]]")
                       ).status_code == 200
    assert _rename(client, "Second", "Second renamed") == 200
    ops = [
        {"op": "update_text", "uid": SEED_UIDS[0], "text": long,
         "base_text_hash": text_hash("[[Second]]")},
        {"op": "delete", "uid": SEED_UIDS[1], "base_subtree_hash": "0" * 64},
        {"op": "update_text", "uid": "pt_nowhere", "text": "lost"},
    ]
    batch = {**_batch(batch_id_of("batch_copy_02"), ops), "seen_seq": 0}
    r = client.post("/api/ops", json=batch)
    assert r.status_code == 200, r.text
    assert [(c["why"], c["block"], c["op"]) for c in _copies(client)] == [
        ("over limit", SEED_UIDS[0], 0), ("deleted", SEED_UIDS[1], 1),
        ("skipped", "pt_nowhere", 2)]


def test_a_refused_batch_logs_no_copy(client: TestClient) -> None:
    batch = _edit(batch_id_of("batch_copy_01"), "mine", "elsewhere")
    batch["ops"].append({"op": "create", "uid": SEED_UIDS[1], "page_title": "Proptest",
                         "parent_uid": None, "order_idx": 0, "text": "taken"})
    assert client.post("/api/ops", json=batch).status_code == 400
    assert _copies(client) == []
    _post(client, uid_of("pt_extra_1"), batch_id_of("batch_extra_01"))
    assert _copies(client) == []


def test_copies_route_needs_auth(tmp_path: Path, clock: Clock) -> None:
    with TestClient(build_app(tmp_path, clock)) as anon:
        assert anon.get("/__proptest/copies").status_code == 401


def test_rewrite_teeth_drop_the_rewrite_rows_until_reset(client: TestClient) -> None:
    try:
        assert client.post("/__proptest/rewrites/teeth",
                           json={"drop_replayed": True}).status_code == 200
        _chained_edits_after_a_rename(client)
        assert [(c["batch_id"], c["block"]) for c in _copies(client)] == [
            ("batch_chain_03", SEED_UIDS[0])]
    finally:
        client.post("/__proptest/reset")
    _chained_edits_after_a_rename(client)
    assert _copies(client) == []
    assert _text_of(client, uid_of(SEED_UIDS[0])) == "[[Third]] c"


def test_rewrite_teeth_route_needs_auth(tmp_path: Path, clock: Clock) -> None:
    with TestClient(build_app(tmp_path, clock)) as anon:
        assert anon.post("/__proptest/rewrites/teeth",
                         json={"drop_replayed": True}).status_code == 401


def _edit_older_than_its_sync(client: TestClient) -> None:
    """A device links Second, syncs after the page's delete, and edits that
    text once another page has had the title and been deleted under it."""
    def send(batch_id: BatchId, base: str, text: str) -> None:
        body = {**_batch(batch_id, [{"op": "update_text", "uid": FIXTURE_UIDS[0],
                                     "text": text, "base_text_hash": text_hash(base)}]),
                "seen_seq": seen}
        assert client.post("/api/ops", json=body).status_code == 200

    def head() -> int:
        return client.get("/api/sync/snapshot").json()["seq"]

    seen = head()
    send(batch_id_of("batch_age_01"), "fixture 1", "[[Second]] a")
    assert _delete(client, "Second") == 200
    seen = head()
    assert _rename(client, "Proptest", "Second") == 200
    assert _delete(client, "Second") == 200
    send(batch_id_of("batch_age_02"), "[[Second]] a", "[[Second]] b")


def test_age_teeth_read_an_edit_as_of_its_sync_until_reset(client: TestClient) -> None:
    try:
        assert client.post("/__proptest/age/teeth", json={"as_synced": True}).status_code == 200
        _edit_older_than_its_sync(client)
        assert "Second" in _titles(client)
    finally:
        client.post("/__proptest/reset")
    _edit_older_than_its_sync(client)
    assert "Second" not in _titles(client)
    assert _text_of(client, uid_of(FIXTURE_UIDS[0])) == "Second b"


def test_age_teeth_route_needs_auth(tmp_path: Path, clock: Clock) -> None:
    with TestClient(build_app(tmp_path, clock)) as anon:
        assert anon.post("/__proptest/age/teeth", json={"as_synced": True}).status_code == 401


def _takes_its_link_out_after_a_rename_undone(client: TestClient) -> int:
    """The copies it leaves, with nobody else typing."""
    def send(batch_id: BatchId, base: str, text: str) -> None:
        body = {**_batch(batch_id, [{"op": "update_text", "uid": FIXTURE_UIDS[0],
                                     "text": text, "base_text_hash": text_hash(base)}]),
                "seen_seq": seen}
        assert client.post("/api/ops", json=body).status_code == 200

    seen = client.get("/api/sync/snapshot").json()["seq"]
    send(batch_id_of("batch_typed_01"), "fixture 1", "[[Second]] a")
    assert _rename(client, "Second", "Third") == 200
    assert _rename(client, "Third", "Second") == 200
    send(batch_id_of("batch_typed_02"), "[[Second]] a", "a")
    return len(client.get("/__proptest/copies").json())


def test_typed_teeth_keep_a_copy_after_any_event_until_reset(client: TestClient) -> None:
    try:
        assert client.post("/__proptest/typed/teeth", json={"any_event": True}).status_code == 200
        assert _takes_its_link_out_after_a_rename_undone(client) == 1
    finally:
        client.post("/__proptest/reset")
    assert _takes_its_link_out_after_a_rename_undone(client) == 0


def test_typed_teeth_route_needs_auth(tmp_path: Path, clock: Clock) -> None:
    with TestClient(build_app(tmp_path, clock)) as anon:
        assert anon.post("/__proptest/typed/teeth", json={"any_event": True}).status_code == 401


def _nest(depth: int) -> str:
    """`[[` runs nested `depth` deep, none of them a ref (`a//` is no
    title), so only the nesting limit can refuse it."""
    return "[[a//" * depth + "x" + "]]" * depth


def _deep_create(batch_id: BatchId, depth: int = 33) -> dict:
    return _batch(batch_id, [
        {"op": "create", "uid": f"pt_{batch_id}", "page_title": "Proptest",
         "parent_uid": None, "order_idx": 0, "text": _nest(depth)}])


def test_limit_teeth_let_text_past_the_limits_through_until_reset(client: TestClient) -> None:
    try:
        r = client.post("/__proptest/limits/teeth", json={"off": True})
        assert r.status_code == 200 and r.json() == {"off": True}
        r = client.post("/api/ops", json=_deep_create(batch_id_of("batch_deep_01")))
        assert r.status_code == 200, r.text
        assert _text_of(client, uid_of("pt_batch_deep_01")) == _nest(33)
    finally:
        client.post("/__proptest/reset")
    r = client.post("/api/ops", json=_deep_create(batch_id_of("batch_deep_02")))
    assert r.status_code == 400
    assert "nested 33 levels deep is over the limit of 32" in r.text


def test_limit_teeth_route_needs_auth(tmp_path: Path, clock: Clock) -> None:
    with TestClient(build_app(tmp_path, clock)) as anon:
        assert anon.post("/__proptest/limits/teeth",
                         json={"off": True}).status_code == 401
        assert anon.post("/__proptest/limits/strict",
                         json={"on": True}).status_code == 401


def _at_cap_edit(batch_id: BatchId) -> dict:
    return _edit(batch_id, "\U0001f600" * 1_000_000)


def test_strict_limit_teeth_refuse_text_at_the_limits_until_reset(client: TestClient) -> None:
    try:
        r = client.post("/__proptest/limits/strict", json={"on": True})
        assert r.status_code == 200 and r.json() == {"on": True}
        r = client.post("/api/ops", json=_deep_create(batch_id_of("batch_deep_03"), 32))
        assert r.status_code == 400
        assert r.json()["detail"]["reason"] == (
            "block pt_batch_deep_03: [[ nested 32 levels deep is over the limit of 31")
        r = client.post("/api/ops", json=_at_cap_edit(batch_id_of("batch_cap_01")))
        assert r.status_code == 400
        assert r.json()["detail"]["reason"].endswith(
            "text of 1000000 characters is over the limit of 999999")
        assert client.post("/api/ops", json=_edit(batch_id_of("batch_short_01"),
                                                  "short")).status_code == 200
    finally:
        client.post("/__proptest/reset")
    for batch_id, body in (("batch_deep_04", _deep_create(batch_id_of("batch_deep_04"), 32)),
                           ("batch_cap_02", _at_cap_edit(batch_id_of("batch_cap_02")))):
        r = client.post("/api/ops", json=body)
        assert r.status_code == 200, (batch_id, r.text[:300])


def test_no_harness_alias_puts_another_kind_of_value_under_a_vocabulary_key():
    """`ord AS n` read an ordinal under the count key. An alias to a `Row`
    key outside the harness's own four must name a value of that key's own
    meaning: `j.value` is a block uid out of a JSON array, the one such
    computed value."""
    source = Path(sync_server.__file__).read_text(encoding="utf-8")
    harness = {"applied_rowid", "after_batch_rowid", "log_at", "log_ord",
               "log_old_title", "log_new_title", "log_new_header",
               "log_why", "log_op"}
    aliased = {(m["expr"], m["alias"]) for m in re.finditer(r"(?P<expr>[\w.]+)\s+AS\s+(?P<alias>\w+)", source)
               if m["alias"] in KEYS}
    assert {a for a in aliased if a[1] not in harness} == {("j.value", "uid")}
    assert {a for a in aliased if a[1] in harness} == {
        ("rowid", "applied_rowid"), ("after_batch", "after_batch_rowid"),
        ("at", "log_at"), ("ord", "log_ord"), ("d.ord", "log_ord"),
        ("old_title", "log_old_title"), ("new_title", "log_new_title"),
        ("new_header", "log_new_header"), ("why", "log_why"), ("op", "log_op")}
