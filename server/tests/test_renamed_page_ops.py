"""A batch built before its device saw a page renamed, merged or deleted:
the page an op names is the one that had the title when the device last
synced, wherever it went since."""
from __future__ import annotations

from collections.abc import Callable
from datetime import date

import pytest
from fastapi.testclient import TestClient

from pkm.contracts.daily import title_for_date
from pkm.contracts.ops import (BlockOp, BlockUid, CreateOp, CreatePageOp,
                               DeleteOp, MoveOp, SyncSeq, UpdateTextOp)
from pkm.database import connect
from pkm.server.config import Config
from pkm.server.ops_core import placed_on, placing_title
from pkm.server.sync_meta import latest_seq
from pkm.test_data.ids import (canonical_title_of, order_idx_of,
                               raw_title_of, seq_of, uid_of)

A, B = "Machine Learning", "Deep Learning"
AI = "AI"
DAY = "July 7th, 2026"
LINE, CHILD = uid_of("line0001"), uid_of("child001")
# uid_b6 is the one block of the page AI
OF_AI = uid_of("uid_b6")
GONE = uid_of("gone0001")

Post = Callable[..., list[dict]]


@pytest.fixture()
def seen(seeded_config: Config) -> SyncSeq:
    """The journal head before the test changes any page."""
    return _head(seeded_config)


@pytest.fixture()
def post(client: TestClient) -> Post:
    """Sends one batch and returns what the ack says was skipped."""
    sent = 0

    def send(*ops: dict, seen_seq: SyncSeq | None) -> list[dict]:
        nonlocal sent
        sent += 1
        body: dict[str, object] = {
            "client_id": "offline", "batch_id": f"renamed_page_{sent}",
            "ops": list(ops)}
        if seen_seq is not None:
            body["seen_seq"] = seen_seq
        r = client.post("/api/ops", json=body)
        assert r.status_code == 200, r.text
        return r.json()["skipped"]

    return send


def _head(config: Config) -> SyncSeq:
    con = connect(config.db_path)
    try:
        return latest_seq(con)
    finally:
        con.close()


def _rename(client: TestClient, old: str, new: str,
            merge: bool = False) -> None:
    r = client.post(f"/api/page/{old}/rename",
                    json={"new_title": new, "allow_merge": merge})
    assert r.status_code == 200, r.text


def _delete(client: TestClient, title_text: str) -> None:
    r = client.delete(f"/api/page/{title_text}")
    assert r.status_code == 200, r.text


def _outline(client: TestClient, title_text: str) -> list | None:
    """Each block of the page as `(text, children)`; None for no page."""
    def lines(blocks: list[dict]) -> list:
        return [(b["text"], lines(b["children"])) for b in blocks]

    r = client.get(f"/api/page/{title_text}")
    return None if r.status_code == 404 else lines(r.json()["blocks"])


def _texts(client: TestClient, title_text: str) -> list[str]:
    """The top-level lines of a page that must exist."""
    outline = _outline(client, title_text)
    assert outline is not None, f"no page {title_text}"
    return [text for text, _ in outline]


def _notes(client: TestClient) -> list[tuple[str, list[str]]]:
    """Each conflict header on today's note, with the lines under it."""
    outline = _outline(client, title_for_date(date.today())) or []
    return [(text, [child for child, _ in children])
            for text, children in outline if text.startswith("[[conflict]]")]


def _create(uid: BlockUid, text: str, page: str,
            parent: BlockUid | None = None) -> dict:
    return {"op": "create", "uid": uid, "page_title": page,
            "parent_uid": parent, "order_idx": 0, "text": text}


def _move(uid: BlockUid, page: str) -> dict:
    return {"op": "move", "uid": uid, "parent_uid": None, "order_idx": 0,
            "page_title": page}


def _make(page: str) -> dict:
    return {"op": "create_page", "page_title": page}


ORPHAN = "edit to a block the server no longer has"


def test_a_new_line_on_a_renamed_page_lands_on_it(client, post, seen):
    _rename(client, A, B)
    assert post(_create(LINE, "a thought", A), seen_seq=seen) == []
    assert _texts(client, B)[0] == "a thought"
    assert _outline(client, A) is None


def test_a_line_and_its_child_land_together(client, post, seen):
    _rename(client, A, B)
    assert post(_create(LINE, "parent", A), _create(CHILD, "child", A, LINE),
                seen_seq=seen) == []
    assert ("parent", [("child", [])]) in (_outline(client, B) or [])
    assert _outline(client, A) is None


def test_a_block_moved_onto_a_renamed_page_lands_on_it(client, post, seen):
    _rename(client, A, B)
    [moved] = _texts(client, AI)
    assert post(_move(OF_AI, A), seen_seq=seen) == []
    assert _texts(client, B)[0] == moved
    assert _outline(client, A) is None and _outline(client, AI) == []


def test_a_new_line_on_a_merged_page_lands_on_the_target(client, post, seen):
    _rename(client, A, AI, merge=True)
    assert post(_create(LINE, "a thought", A), seen_seq=seen) == []
    assert _texts(client, AI)[0] == "a thought"
    assert _outline(client, A) is None


def test_a_new_line_on_a_page_renamed_then_deleted_is_parked(
        client, post, seen):
    _rename(client, A, B)
    _delete(client, B)
    [skip] = post(_create(LINE, "a thought", A), seen_seq=seen)
    assert (skip["uid"], skip["reason"]) == (LINE, "page_deleted")
    assert _notes(client) == [
        (f"[[conflict]] `{A}` (page not found) — {ORPHAN}", ["a thought"])]
    assert _outline(client, A) is None and _outline(client, B) is None


def test_a_move_onto_a_page_renamed_then_deleted_stays_put(
        client, post, seen):
    _rename(client, A, B)
    _delete(client, B)
    before = _outline(client, AI)
    [skip] = post(_move(OF_AI, A), seen_seq=seen)
    assert (skip["uid"], skip["reason"]) == (OF_AI, "page_deleted")
    assert _outline(client, AI) == before
    assert _notes(client) == [(f"[[conflict]] [[{AI}]] — (({OF_AI}))",
                               [f"move skipped: page `{A}` was deleted"])]
    assert _outline(client, A) is None and _outline(client, B) is None


def test_create_page_for_a_renamed_page_changes_nothing(client, post, seen):
    _rename(client, A, B)
    before = _outline(client, B)
    assert post(_make(A), seen_seq=seen) == []
    assert _outline(client, A) is None and _outline(client, B) == before


def test_create_page_for_one_renamed_then_deleted_is_dropped(
        client, post, seen):
    _rename(client, A, B)
    _delete(client, B)
    assert post(_make(A), seen_seq=seen) == []
    assert _outline(client, A) is None and _outline(client, B) is None


def test_a_page_made_offline_keeps_its_lines_though_the_name_was_borrowed(
        client, post, seen):
    _rename(client, AI, B)
    _delete(client, B)
    assert post(_make(B), _create(LINE, "a thought", B), seen_seq=seen) == []
    assert _outline(client, B) == [("a thought", [])]
    assert _notes(client) == []


def test_a_blank_page_title_follows_untitled(client, post, seeded_config):
    post(_create(LINE, "first", " "), seen_seq=None)
    seen = _head(seeded_config)
    _rename(client, "Untitled", B)
    assert post(_create(CHILD, "second", " "), seen_seq=seen) == []
    assert _texts(client, B) == ["second", "first"]
    assert _outline(client, "Untitled") is None


def test_a_blank_page_title_is_parked_once_untitled_is_deleted(
        client, post, seeded_config):
    post(_make(" "), seen_seq=None)
    seen = _head(seeded_config)
    _delete(client, "Untitled")
    [skip] = post(_create(LINE, "a thought", " "), seen_seq=seen)
    assert skip["reason"] == "page_deleted"
    assert _notes(client) == [
        (f"[[conflict]] (page unknown) — {ORPHAN}", ["a thought"])]
    assert _outline(client, "Untitled") is None


def test_an_edit_of_a_gone_block_names_the_renamed_page(client, post, seen):
    _rename(client, A, B)
    [skip] = post({"op": "update_text", "uid": GONE, "text": "an edit",
                   "page_title": A}, seen_seq=seen)
    assert skip["reason"] == "block_not_found"
    assert _notes(client) == [
        (f"[[conflict]] [[{B}]] — {ORPHAN}", ["an edit"])]
    assert _outline(client, A) is None


def test_an_edit_of_a_gone_block_names_a_deleted_page_as_sent(
        client, post, seen):
    """Though another page has the title by now."""
    _delete(client, A)
    post(_make(A), seen_seq=None)
    post({"op": "update_text", "uid": GONE, "text": "an edit",
          "page_title": A}, seen_seq=seen)
    assert _notes(client) == [
        (f"[[conflict]] `{A}` (page not found) — {ORPHAN}", ["an edit"])]


def test_a_line_under_a_gone_parent_names_the_renamed_page(
        client, post, seen):
    _rename(client, A, B)
    [skip] = post(_create(LINE, "a thought", A, GONE), seen_seq=seen)
    assert skip["reason"] == "parent_not_found"
    assert _notes(client) == [
        (f"[[conflict]] [[{B}]] — {ORPHAN}", ["a thought"])]
    assert _outline(client, A) is None


def _reshipped(config: Config, before: SyncSeq, page: str) -> bool:
    """Whether the journal has a row past `before` for every top-level line
    of `page`, which must have some."""
    con = connect(config.db_path)
    try:
        lines = {r["uid"] for r in con.select(
            "SELECT b.uid FROM blocks b JOIN pages p ON p.id = b.page_id"
            " WHERE p.title = ? AND b.parent_uid IS NULL", (page,))}
        journalled = {r["entity_id"] for r in con.select(
            "SELECT entity_id FROM changes WHERE seq > ?"
            " AND kind = 'block' AND deleted = 0", (before,))}
    finally:
        con.close()
    assert lines
    return lines <= journalled


def test_the_move_of_a_gone_block_journals_the_new_pages_lines(
        client, post, seen, seeded_config):
    _rename(client, A, B)
    before = _head(seeded_config)
    [skip] = post(_move(GONE, A), seen_seq=seen)
    assert skip["reason"] == "block_not_found"
    assert _reshipped(seeded_config, before, B)
    assert _outline(client, A) is None


def test_the_move_of_a_gone_block_to_a_gone_page_journals_its_successors_lines(
        client, post, seen, seeded_config):
    _delete(client, A)
    post(_create(LINE, "a new page's line", A), seen_seq=None)
    before = _head(seeded_config)
    [skip] = post(_move(GONE, A), seen_seq=seen)
    assert skip["reason"] == "block_not_found"
    assert _reshipped(seeded_config, before, A)


def test_a_child_goes_on_its_parents_page_though_its_title_was_deleted(
        client, post, seen):
    _delete(client, A)
    assert post(_create(LINE, "a thought", A, OF_AI), seen_seq=seen) == []
    [(_, children)] = _outline(client, AI) or []
    assert children == [("a thought", [])]
    assert _outline(client, A) is None


def test_a_page_renamed_away_and_back_is_itself(client, post, seen):
    _rename(client, A, B)
    _rename(client, B, A)
    assert post(_create(LINE, "a thought", A), seen_seq=seen) == []
    assert _texts(client, A)[0] == "a thought"
    assert _outline(client, B) is None


def test_a_line_goes_with_its_page_when_another_takes_the_name(
        client, post, seen):
    _rename(client, A, B)
    _rename(client, AI, A)
    assert post(_create(LINE, "a thought", A), seen_seq=seen) == []
    assert _texts(client, B)[0] == "a thought"
    assert "a thought" not in _texts(client, A)


def test_a_line_follows_its_page_into_a_daily_note(client, post, seen):
    _rename(client, A, DAY, merge=True)
    assert post(_create(LINE, "a thought", A), seen_seq=seen) == []
    assert _texts(client, DAY)[0] == "a thought"
    assert _outline(client, A) is None


def test_a_deleted_daily_note_is_made_again_for_a_renamed_pages_line(
        client, post, seen):
    """No event says that a day went, since its page is made on demand."""
    day = "July 8th, 2026"
    _rename(client, A, day)
    _delete(client, day)
    assert post(_create(LINE, "a thought", A), seen_seq=seen) == []
    assert _outline(client, day) == [("a thought", [])]
    assert _outline(client, A) is None


def test_a_seen_seq_beyond_the_head_follows_every_rename(client, post, seen):
    _rename(client, A, B)
    assert post(_create(LINE, "a thought", A),
                seen_seq=seq_of(seen + 1000)) == []
    assert _texts(client, B)[0] == "a thought"
    assert _outline(client, A) is None


def test_without_seen_seq_a_new_line_makes_the_old_page(client, post):
    _rename(client, A, B)
    assert post(_create(LINE, "a thought", A), seen_seq=None) == []
    assert _outline(client, A) == [("a thought", [])]


def test_a_device_that_saw_the_rename_makes_a_new_page(
        client, post, seeded_config):
    _rename(client, A, B)
    assert post(_create(LINE, "a thought", A),
                seen_seq=_head(seeded_config)) == []
    assert _outline(client, A) == [("a thought", [])]
    assert "a thought" not in _texts(client, B)


PLACED: list[BlockOp] = [
    CreateOp(op="create", uid=LINE, page_title=raw_title_of(A),
             parent_uid=None, order_idx=order_idx_of(3), text="a thought",
             heading=2, view_type="numbered"),
    MoveOp(op="move", uid=LINE, parent_uid=None, order_idx=order_idx_of(3),
           page_title=raw_title_of(A)),
    CreatePageOp(op="create_page", page_title=raw_title_of(A))]


@pytest.mark.parametrize("op", PLACED, ids=lambda op: op.op)
def test_an_op_put_on_another_page_keeps_all_but_the_title(op):
    # else a field the copy forgets would compare equal
    assert op.model_fields_set == set(type(op).model_fields)
    assert placing_title(op) == A
    assert placed_on(op, canonical_title_of(B)).model_dump() == {
        **op.model_dump(), "page_title": B}


@pytest.mark.parametrize("op", [
    CreateOp(op="create", uid=LINE, page_title=raw_title_of(A),
             parent_uid=GONE, order_idx=order_idx_of(0), text=""),
    MoveOp(op="move", uid=LINE, parent_uid=GONE, order_idx=order_idx_of(0),
           page_title=raw_title_of(A)),
    MoveOp(op="move", uid=LINE, parent_uid=None, order_idx=order_idx_of(0)),
    UpdateTextOp(op="update_text", uid=LINE, text="",
                 page_title=raw_title_of(A)),
    DeleteOp(op="delete", uid=LINE)], ids=lambda op: op.op)
def test_no_title_places_a_child_or_an_op_that_stays(op):
    assert placing_title(op) is None
