"""A batch built before its device saw a page renamed, merged or deleted:
the page an op names, and each its text links, is the one that had the title
when the device last synced, wherever it went since."""
from __future__ import annotations

from collections.abc import Callable
from datetime import date

import pytest
from fastapi.testclient import TestClient

from pkm.contracts.daily import title_for_date
from pkm.contracts.ops import (BlockOp, BlockUid, CreateOp, CreatePageOp,
                               DeleteOp, MoveOp, SyncSeq, UpdateTextOp,
                               subtree_hash, text_hash)
from pkm.database import connect
from pkm.server import ops_apply
from pkm.server.config import Config
from pkm.server.ops_core import placed_on, placing_title
from pkm.server.stale_text import ROW_CHARS
from pkm.server.sync_meta import latest_seq
from pkm.test_data.ids import (canonical_title_of, order_idx_of,
                               raw_title_of, seq_of, uid_of)

A, B = "Machine Learning", "Deep Learning"
AI, C = "AI", "Cognition"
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

    def send(*ops: dict, seen_seq: SyncSeq | None,
             device: str = "offline") -> list[dict]:
        nonlocal sent
        sent += 1
        body: dict[str, object] = {
            "client_id": device, "batch_id": f"renamed_page_{sent}",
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


def test_a_page_made_offline_goes_with_one_made_and_deleted_elsewhere(
        client, post, typed):
    seen = typed("plain")
    post(_make(B), seen_seq=None, device="online")
    _delete(client, B)
    [skip] = post(_make(B), _create(LINE, "a thought", B),
                  _edit("plain", f"plain [[{B}]]"), seen_seq=seen)
    assert skip["reason"] == "page_deleted"
    assert _outline(client, B) is None
    assert _notes(client) == [
        (f"[[conflict]] `{B}` (page not found) — {ORPHAN}", ["a thought"])]
    assert _note_text(client) == f"plain {B}"


def _pulled(client: TestClient, since: SyncSeq, rows: int
            ) -> tuple[SyncSeq, list[str]]:
    """Where a pull of `rows` journal rows after `since` stops, and the
    kinds it says are gone."""
    window = client.get("/api/sync/changes",
                        params={"since": since, "limit": rows}).json()
    return (seq_of(window["next_since"]),
            [t["kind"] for t in window["tombstones"]])


def test_a_device_with_a_pinned_pages_delete_makes_a_new_page(
        client, post, seeded_config):
    """Its pull stopped at the page's own row, before the sidebar's."""
    assert client.post("/api/sidebar", json={"title": A}).status_code == 200
    before = _head(seeded_config)
    _delete(client, A)
    at, gone = _pulled(client, before, _head(seeded_config) - before - 1)
    assert "page" in gone and "sidebar" not in gone
    assert post(_make(A), _create(LINE, "a thought", A), seen_seq=at) == []
    assert _outline(client, A) == [("a thought", [])]
    assert _notes(client) == []


def test_a_device_one_row_short_of_a_pages_delete_has_not_seen_it(
        client, post, seeded_config):
    assert client.post("/api/sidebar", json={"title": A}).status_code == 200
    before = _head(seeded_config)
    _delete(client, A)
    at, gone = _pulled(client, before, _head(seeded_config) - before - 2)
    assert "page" not in gone
    [skip] = post(_make(A), _create(LINE, "a thought", A), seen_seq=at)
    assert skip["reason"] == "page_deleted"
    assert _outline(client, A) is None
    assert _notes(client) == [
        (f"[[conflict]] `{A}` (page not found) — {ORPHAN}", ["a thought"])]


def test_a_page_told_gone_by_an_older_row_of_it_is_not_made_again(
        client, post, seeded_config):
    """The feed says a page is gone from any row of it, so a pull that stops
    between its last change and its delete has the delete. The batch does
    not say so, and the line goes to the daily note."""
    before = _head(seeded_config)
    post(_make(B), _create(CHILD, "a line", B), seen_seq=None,
         device="online")
    _delete(client, B)
    at, gone = _pulled(client, before, 1)
    assert gone == ["page"]
    [skip] = post(_make(B), _create(LINE, "a thought", B), seen_seq=at)
    assert skip["reason"] == "page_deleted"
    assert _outline(client, B) is None
    assert [lines for _, lines in _notes(client)] == [["a thought"]]


@pytest.mark.parametrize("merge", [False, True], ids=["renamed", "merged"])
def test_a_page_made_offline_goes_with_one_made_and_renamed_elsewhere(
        client, post, typed, merge):
    seen = typed("plain")
    post(_make(B), *([_make(C)] if merge else []),
         seen_seq=None, device="online")
    _rename(client, B, C, merge=merge)
    assert post(_make(B), _create(LINE, "a thought", B),
                _edit("plain", f"plain [[{B}]]"), seen_seq=seen) == []
    assert _outline(client, B) is None
    assert _outline(client, C) == [("a thought", [])]
    assert _note_text(client) == f"plain [[{C}]]" and _notes(client) == []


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


# -- links in a text ------------------------------------------------------
#
# One block on a page of its own, which another device types in.

NOTE, COPIED = uid_of("note0001"), uid_of("copied01")
OWN = "Own page"
Typed = Callable[[str], SyncSeq]


@pytest.fixture()
def typed(client: TestClient, post: Post, seeded_config: Config) -> Typed:
    """Leaves the block holding a text, and returns the journal head."""
    made = False

    def type_text(text: str) -> SyncSeq:
        nonlocal made
        post({"op": "update_text", "uid": NOTE, "text": text} if made
             else _create(NOTE, text, OWN), seen_seq=None, device="online")
        made = True
        assert _note_text(client) == text
        return _head(seeded_config)

    return type_text


def _note_text(client: TestClient) -> str:
    [text] = _texts(client, OWN)
    return text


def _edit(base: str, text: str, uid: BlockUid = NOTE) -> dict:
    return {"op": "update_text", "uid": uid, "text": text,
            "base_text_hash": text_hash(base)}


def _queue(base: str, *texts: str) -> list[dict]:
    """Edits each hashed on the text the device left before it."""
    return [_edit(before, text) for before, text
            in zip((base, *texts[:-1]), texts, strict=True)]


def _send(post: Post, ops: list[dict], one_batch: bool,
          seen_seq: SyncSeq | None) -> None:
    for batch in [ops] if one_batch else [[op] for op in ops]:
        assert post(*batch, seen_seq=seen_seq) == []


def _copies(client: TestClient) -> list[str]:
    """Every text kept on today's note."""
    return [text for _, texts in _notes(client) for text in texts]


SEE_A = f"see [[{A}]]"


def test_a_new_lines_link_follows_the_rename(client, post, seen):
    _rename(client, A, B)
    assert post(_create(LINE, SEE_A, AI), seen_seq=seen) == []
    assert _texts(client, AI)[0] == f"see [[{B}]]"
    assert _outline(client, A) is None


def test_a_hashless_edits_link_follows_the_rename(client, post, typed):
    seen = typed("plain")
    _rename(client, A, B)
    assert post({"op": "update_text", "uid": NOTE, "text": SEE_A},
                seen_seq=seen) == []
    assert _note_text(client) == f"see [[{B}]]"
    assert _outline(client, A) is None


def test_a_page_renamed_after_a_user_typed_over_the_block(
        client, post, typed):
    seen = typed(SEE_A)
    typed(SEE_A + " typed")
    _rename(client, A, B)
    assert post(_edit(SEE_A, SEE_A + " x"), seen_seq=seen) == []
    assert _note_text(client) == f"see [[{B}]] x"
    assert _copies(client) == [f"see [[{B}]] typed"]
    assert _outline(client, A) is None


def test_a_page_renamed_back_and_away_again_is_followed(client, post, typed):
    seen = typed(SEE_A)
    for old, new in ((A, B), (B, A), (A, B)):
        _rename(client, old, new)
    typed("typed over")
    assert post(_edit(SEE_A, SEE_A + " x"), seen_seq=seen) == []
    assert _note_text(client) == f"see [[{B}]] x"
    assert _copies(client) == ["typed over"]
    assert _outline(client, A) is None


def test_without_seen_seq_the_newest_rename_from_the_text_is_followed(
        client, post, typed):
    """The third rename leads the block on, and the walk goes no further
    back to the second."""
    typed(SEE_A)
    for old, new in ((A, B), (B, A), (A, B)):
        _rename(client, old, new)
    typed("typed over")
    post(_edit(SEE_A, SEE_A + " x"), seen_seq=None)
    assert _note_text(client) == f"see [[{B}]] x"
    assert _copies(client) == ["typed over"]


def test_a_page_renamed_then_deleted_after_a_user_typed_over_the_block(
        client, post, typed):
    seen = typed(SEE_A)
    _rename(client, A, C)
    typed("typed over")
    _delete(client, C)
    assert post(_edit(SEE_A, SEE_A + " x"), seen_seq=seen) == []
    assert _note_text(client) == f"see {C} x"
    assert _copies(client) == ["typed over"]
    assert _outline(client, A) is None and _outline(client, C) is None


@pytest.mark.parametrize("one_batch", [True, False])
def test_a_link_taken_out_and_put_back_follows_the_rename(
        client, post, typed, one_batch):
    base = f"see [[{A}]] and [[{AI}]]"
    seen = typed(base)
    _rename(client, A, C)
    _send(post, _queue(base, f"see [[{AI}]]", f"see [[{AI}]] [[{A}]]"),
          one_batch, seen)
    assert _note_text(client) == f"see [[{AI}]] [[{C}]]"
    assert _copies(client) == []
    assert _outline(client, A) is None


def test_a_link_typed_back_whose_new_page_was_renamed_goes_plain(
        client, post, typed):
    seen = typed(SEE_A)
    _delete(client, A)
    typed(SEE_A)
    _rename(client, A, C)
    assert post(_edit(SEE_A, SEE_A + " x"), seen_seq=seen) == []
    assert _note_text(client) == f"see {A} x"
    assert _copies(client) == [f"see [[{C}]]"]


def test_a_link_typed_back_after_a_rename_is_kept_and_the_edit_follows(
        client, post, typed):
    seen = typed(SEE_A)
    _rename(client, A, B)
    typed(SEE_A)
    assert post(_edit(SEE_A, SEE_A + " x"), seen_seq=seen) == []
    assert _note_text(client) == f"see [[{B}]] x"
    assert _copies(client) == [SEE_A]


@pytest.mark.parametrize("typed_over", [True, False])
def test_a_link_to_a_page_renamed_then_deleted_has_its_last_name(
        client, post, typed, typed_over):
    seen = typed(SEE_A)
    _rename(client, A, B)
    if typed_over:
        typed(f"see [[{B}]] typed")
    _delete(client, B)
    assert post(_edit(SEE_A, SEE_A + " x"), seen_seq=seen) == []
    assert _note_text(client) == f"see {B} x"
    assert _copies(client) == ([f"see {B} typed"] if typed_over else [])


def test_a_page_renamed_again_after_a_user_typed_is_followed_all_the_way(
        client, post, typed):
    seen = typed(SEE_A)
    _rename(client, A, B)
    typed(f"see [[{B}]] typed")
    _rename(client, B, C)
    assert post(_edit(SEE_A, SEE_A + " x"), seen_seq=seen) == []
    assert _note_text(client) == f"see [[{C}]] x"
    assert _copies(client) == [f"see [[{C}]] typed"]


def test_a_link_to_a_page_made_offline_stays_though_the_name_was_borrowed(
        client, post, typed):
    seen = typed("plain")
    _rename(client, AI, B)
    _delete(client, B)
    assert post(_make(B), _edit("plain", f"plain [[{B}]]"),
                seen_seq=seen) == []
    assert _note_text(client) == f"plain [[{B}]]"
    assert _outline(client, B) == [] and _copies(client) == []


@pytest.mark.parametrize("one_batch", [True, False])
def test_a_link_to_a_deleted_day_stays_and_makes_it_again(
        client, post, typed, one_batch):
    base = f"on [[{DAY}]]"
    seen = typed(base)
    _delete(client, DAY)
    assert _note_text(client) == f"on {DAY}"
    _send(post, _queue(base, base + " x", base + " x y"), one_batch, seen)
    assert _note_text(client) == base + " x y"
    assert _outline(client, DAY) == [] and _copies(client) == []


def test_pages_that_swapped_names_swap_in_a_text(client, post, typed):
    base = f"[[{A}]] [[{AI}]]"
    seen = typed(base)
    for old, new in ((A, "Aside"), (AI, A), ("Aside", AI)):
        _rename(client, old, new)
    assert _note_text(client) == f"[[{AI}]] [[{A}]]"
    assert post(_edit(base, base + " x"), seen_seq=seen) == []
    assert _note_text(client) == f"[[{AI}]] [[{A}]] x"
    assert _copies(client) == []


def test_a_page_renamed_away_and_back_applies_clean(client, post, typed):
    seen = typed(SEE_A)
    _rename(client, A, B)
    _rename(client, B, A)
    assert post(_edit(SEE_A, SEE_A + " x"), seen_seq=seen) == []
    assert _note_text(client) == SEE_A + " x"
    assert _copies(client) == [] and _outline(client, B) is None


def test_a_device_that_saw_the_rename_links_a_new_page(
        client, post, seeded_config):
    _rename(client, A, B)
    assert post(_create(LINE, SEE_A, AI),
                seen_seq=_head(seeded_config)) == []
    assert _texts(client, AI)[0] == SEE_A
    assert _outline(client, A) == []


@pytest.mark.parametrize("renamed_between", [True, False])
def test_a_queue_sent_in_separate_batches_applies_clean(
        client, post, typed, renamed_between):
    seen = typed(SEE_A)
    _rename(client, A, B)
    now = B
    first, *rest = _queue(SEE_A, *(SEE_A + " x" * n for n in range(1, 4)))
    assert post(first, seen_seq=seen) == []
    if renamed_between:
        _rename(client, B, C)
        now = C
    _send(post, rest, False, seen)
    assert _note_text(client) == f"see [[{now}]] x x x"
    assert _copies(client) == []


@pytest.mark.parametrize("op", [
    _edit(SEE_A, SEE_A, GONE),
    {"op": "update_text", "uid": GONE, "text": SEE_A},
    _create(LINE, SEE_A, A, GONE)], ids=["hashed", "hashless", "create"])
def test_an_edit_of_a_gone_block_lands_with_its_links_moved(
        client, post, seen, op):
    _rename(client, A, B)
    [skip] = post(op, seen_seq=seen)
    assert skip["reason"] in ("block_not_found", "parent_not_found")
    assert _copies(client) == [f"see [[{B}]]"]
    assert _outline(client, A) is None


def test_a_line_parked_for_its_gone_page_has_its_links_moved(
        client, post, seen):
    _rename(client, AI, C)
    _delete(client, A)
    [skip] = post(_create(LINE, f"[[{AI}]] and [[{A}]]", A), seen_seq=seen)
    assert skip["reason"] == "page_deleted"
    assert _copies(client) == [f"[[{C}]] and {A}"]
    assert _outline(client, A) is None and _outline(client, AI) is None


def test_a_create_past_the_budget_lands_plain_and_its_next_edit_is_clean(
        client, post, seen, monkeypatch):
    _rename(client, A, B)
    sent = f"see [[{A}]] and [[{AI}]]"
    with monkeypatch.context() as spent:
        spent.setattr(ops_apply, "MAX_BATCH_HISTORY_WORK", 0)
        assert post(_create(LINE, sent, OWN), seen_seq=seen) == []
    assert _texts(client, OWN) == [f"see {A} and [[{AI}]]"]
    assert post(_edit(sent, sent + " x", LINE), seen_seq=seen) == []
    assert _texts(client, OWN) == [f"see [[{B}]] and [[{AI}]] x"]
    assert _notes(client) == [] and _outline(client, A) is None


@pytest.mark.parametrize("hashless", [True, False])
def test_a_create_a_rename_would_take_past_the_cap_lands_plain(
        client, post, typed, hashless):
    seen = typed("plain")
    _rename(client, A, "Z" * 1000)
    text = f"[[{A}]] " * 2000
    assert post({"op": "update_text", "uid": NOTE, "text": text} if hashless
                else _create(LINE, text, AI), seen_seq=seen) == []
    assert (_note_text(client) if hashless else _texts(client, AI)[0]
            ) == f"{A} " * 2000
    assert _notes(client) == [] and _outline(client, A) is None


def test_without_seen_seq_the_blocks_notes_still_move_a_link(
        client, post, typed):
    typed(SEE_A)
    _rename(client, A, B)
    _send(post, _queue(SEE_A, SEE_A + " x", SEE_A + " x y"), False, None)
    assert _note_text(client) == f"see [[{B}]] x y"
    assert _copies(client) == [] and _outline(client, A) is None


def test_without_seen_seq_a_text_with_no_notes_lands_as_sent(
        client, post, typed):
    typed("plain")
    _rename(client, A, B)
    post(_edit("plain", SEE_A), seen_seq=None)
    assert _note_text(client) == SEE_A
    assert _outline(client, A) == []


def test_an_old_row_with_no_position_is_not_read(
        client, post, typed, seeded_config):
    """A rename from a server that recorded no positions, nor the rename."""
    typed(SEE_A)
    _rename(client, A, B)
    con = connect(seeded_config.db_path)
    con.execute("UPDATE block_rewrites SET base_seq = NULL,"
                " after_seq = NULL, copy_seq = NULL")
    con.execute("DELETE FROM page_renames")
    con.commit()
    con.close()
    post(_edit(SEE_A, SEE_A + " x"), seen_seq=None)
    assert _note_text(client) == SEE_A + " x"
    assert _copies(client) == [f"see [[{B}]]"]


@pytest.mark.parametrize("one_batch", [True, False])
def test_more_than_ten_deletes_leave_no_false_conflict(
        client, post, typed, one_batch):
    """However many events moved a sent text, it is one step to the next."""
    pages = [f"Gone{n}" for n in range(12)]
    post(*(_make(page) for page in pages), seen_seq=None)
    seen = typed("plain")
    for page in pages:
        _delete(client, page)
    linked = "plain " + " ".join(f"[[{page}]]" for page in pages)
    _send(post, _queue("plain", linked, linked + " x"), one_batch, seen)
    assert _note_text(client) == "plain " + " ".join(pages) + " x"
    assert _copies(client) == []


def test_a_draft_older_than_its_devices_sync_follows_the_rename(
        client, post, typed, seeded_config):
    """The rename reached the device while the line was being typed. Its
    event is older than the `seen_seq`, so the first edit brings the older
    ones in, and they say nothing of the titles of the ops round it."""
    typed(SEE_A)
    _rename(client, A, B)
    seen = _head(seeded_config)
    assert post(_create(LINE, "one", A), _edit(SEE_A, SEE_A + " x"),
                _create(CHILD, SEE_A, A), seen_seq=seen) == []
    assert _note_text(client) == f"see [[{B}]] x"
    assert _outline(client, A) == [(SEE_A, []), ("one", [])]
    assert _copies(client) == []


def _with_a_copy(client: TestClient, post: Post, typed: Typed) -> SyncSeq:
    """The block refers to a block that links A, on a page deleted before A
    is renamed. Returns the head before either."""
    post(_create(COPIED, SEE_A, "Source"), seen_seq=None)
    seen = typed(f"(({COPIED}))")
    _delete(client, "Source")
    assert _note_text(client) == SEE_A
    return seen


@pytest.mark.parametrize("one_batch", [True, False])
def test_a_copys_link_follows_a_later_rename(client, post, typed, one_batch):
    seen = _with_a_copy(client, post, typed)
    _rename(client, A, B)
    ref = f"(({COPIED}))"
    _send(post, _queue(ref, ref + " x", ref + " x y"), one_batch, seen)
    assert _note_text(client) == f"see [[{B}]] x y"
    assert _copies(client) == [] and _outline(client, A) is None


@pytest.mark.parametrize("moves,lands", [
    (lambda client: _rename(client, A, B), f"see [[{B}]] x"),
    (lambda client: _delete(client, A), f"see {A} x"),
], ids=["renamed", "deleted"])
@pytest.mark.parametrize("typed_back", [True, False])
def test_a_link_typed_back_where_a_copy_had_one_is_kept(
        client, post, typed, moves, lands, typed_back):
    seen = _with_a_copy(client, post, typed)
    moves(client)
    if typed_back:
        typed(SEE_A)
    ref = f"(({COPIED}))"
    assert post(_edit(ref, ref + " x"), seen_seq=seen) == []
    assert _note_text(client) == lands
    assert _copies(client) == ([SEE_A] if typed_back else [])


def test_a_queue_adds_a_link_that_its_copy_lost(
        client, post, typed, seeded_config):
    """The queue's step begins at its sync, but the copy in it is older, and
    so is the delete that made the copy's link plain."""
    seen = _with_a_copy(client, post, typed)
    _delete(client, A)
    text = f"(({COPIED})) x"
    assert post(_edit(f"(({COPIED}))", text), seen_seq=seen,
                device="third") == []
    seen = _head(seeded_config)
    for op in _queue(text, f"{text} [[{A}]]", f"{text} [[{A}]] y"):
        assert post(op, seen_seq=seen) == []
    assert _note_text(client) == f"see {A} x [[{A}]] y"
    assert _copies(client) == []


def test_a_link_typed_back_where_a_copy_formed_one_is_kept(
        client, post, typed):
    """The text sent has the brackets and the copy has the name."""
    post(_create(COPIED, A, "Source"), seen_seq=None)
    ref = f"[[(({COPIED}))]]"
    seen = typed(ref)
    _delete(client, "Source")
    assert _note_text(client) == f"[[{A}]]"
    _rename(client, A, B)
    typed(f"[[{A}]]")
    assert post(_edit(ref, ref + " x"), seen_seq=seen) == []
    assert _note_text(client) == f"[[{B}]] x"
    assert _copies(client) == [f"[[{A}]]"]


def test_a_link_typed_back_to_the_page_whose_delete_made_the_copy_is_kept(
        client, post, typed):
    """The delete left the name plain, so no rewrite ends at the text with
    the link: the edit conflicts though nothing asks about that title."""
    post(_create(COPIED, "Source", "Source"), seen_seq=None)
    ref = f"[[(({COPIED}))]]"
    seen = typed(ref)
    _delete(client, "Source")
    assert _note_text(client) == "Source"
    typed("[[Source]]")
    assert post(_edit(ref, ref + " x"), seen_seq=seen) == []
    assert _note_text(client) == "Source x"
    assert _copies(client) == ["[[Source]]"]


@pytest.mark.parametrize("typed_back", [True, False])
def test_a_link_typed_back_where_a_copy_in_a_copy_had_one_is_kept(
        client, post, typed, typed_back):
    inner, ref = uid_of("inner001"), f"(({COPIED}))"
    post(_create(inner, SEE_A, "Inner"), seen_seq=None)
    post(_create(COPIED, f"so (({inner}))", "Source"), seen_seq=None)
    seen = typed(ref)
    _delete(client, "Source")
    _delete(client, "Inner")
    assert _note_text(client) == f"so {SEE_A}"
    _rename(client, A, B)
    if typed_back:
        typed(f"so {SEE_A}")
    assert post(_edit(ref, ref + " x"), seen_seq=seen) == []
    assert _note_text(client) == f"so see [[{B}]] x"
    assert _copies(client) == ([f"so {SEE_A}"] if typed_back else [])


def test_a_copy_from_another_devices_step_is_as_old_as_it_was(
        client, post, typed, seeded_config):
    """That step does not age this device's text, but the copy in it is
    older than the `seen_seq` all the same."""
    seen = _with_a_copy(client, post, typed)
    ref = f"(({COPIED}))"
    assert post(_edit(ref, ref + " x"), seen_seq=seen, device="third") == []
    _rename(client, A, B)
    assert post(_edit(ref + " x", ref + " x y"),
                seen_seq=_head(seeded_config)) == []
    assert _note_text(client) == f"see [[{B}]] x y"
    assert _copies(client) == [] and _outline(client, A) is None


@pytest.mark.parametrize("undone", [(), (SEE_A + " t", SEE_A)],
                         ids=["once", "typed and undone"])
def test_another_devices_step_does_not_age_a_text(
        client, post, typed, seeded_config, undone):
    """Both send the same text, one before it saw the rename. The other had
    seen it, so its link is to a new page."""
    seen = typed("plain")
    _rename(client, A, B)
    for op in _queue("plain", SEE_A, *undone):
        assert post(op, seen_seq=seen, device="third") == []
    assert _note_text(client) == f"see [[{B}]]"
    assert post(_edit(SEE_A, SEE_A + " x"),
                seen_seq=_head(seeded_config)) == []
    assert _note_text(client) == SEE_A + " x"
    assert _outline(client, A) == []


@pytest.mark.parametrize("texts", [
    (SEE_A,), (SEE_A + " t", SEE_A)], ids=["sent again", "typed and undone"])
@pytest.mark.parametrize("gone", [False, True], ids=["renamed", "deleted"])
def test_a_text_sent_again_keeps_its_age_for_another_device(
        client, post, typed, seeded_config, texts, gone):
    """One device's op leaves a step between the same two texts as the
    rename's or delete's own. Another device still has a draft on the first
    text, though it has synced since."""
    seen = typed(SEE_A)
    if gone:
        _delete(client, A)
    else:
        _rename(client, A, B)
    now = f"see {A}" if gone else f"see [[{B}]]"
    _send(post, _queue(SEE_A, *texts), False, seen)
    assert _note_text(client) == now
    assert post(_edit(SEE_A, SEE_A + " x"), seen_seq=_head(seeded_config),
                device="second") == []
    assert _note_text(client) == now + " x"
    assert _copies(client) == [] and _outline(client, A) is None


@pytest.mark.parametrize("texts", [
    (SEE_A,), (SEE_A + " t", SEE_A)], ids=["sent again", "typed and undone"])
@pytest.mark.parametrize("gone", [False, True], ids=["renamed", "deleted"])
def test_a_text_sent_again_after_two_renames_keeps_its_age_for_another_device(
        client, post, typed, seeded_config, texts, gone):
    """One device's op leaves a step from the text the first rename changed
    to the one the second event left: no rename or delete made that step."""
    seen = typed(SEE_A)
    _rename(client, A, B)
    if gone:
        _delete(client, B)
    else:
        _rename(client, B, C)
    now = f"see {B}" if gone else f"see [[{C}]]"
    _send(post, _queue(SEE_A, *texts), False, seen)
    assert _note_text(client) == now
    assert post(_edit(SEE_A, SEE_A + " x"), seen_seq=_head(seeded_config),
                device="second") == []
    assert _note_text(client) == now + " x"
    assert _copies(client) == [] and _outline(client, A) is None


@pytest.mark.parametrize("sees_the_rename", [False, True])
def test_a_text_sent_again_keeps_its_copys_age_for_another_device(
        client, post, typed, seeded_config, sees_the_rename):
    """The link of the text and that of the copy are as old as each was."""
    post(_create(COPIED, f"on [[{A}]]", "Source"), seen_seq=None)
    text = f"(({COPIED})) {SEE_A}"
    seen = typed(text)
    _delete(client, "Source")
    assert post(_edit(text, text), seen_seq=seen) == []
    assert _note_text(client) == f"on [[{A}]] {SEE_A}"
    synced = _head(seeded_config)
    _rename(client, A, B)
    if sees_the_rename:
        synced = _head(seeded_config)
    assert post(_edit(text, text + " x"), seen_seq=synced,
                device="second") == []
    assert _note_text(client) == f"on [[{B}]] see [[{B}]] x"
    assert _copies(client) == [] and _outline(client, A) is None


def test_a_text_typed_after_a_page_took_the_name_is_no_older(
        client, post, typed):
    """The new page went the way the first did, so the device's op leaves a
    step between the same two texts as the first rename's. Its next edit
    still means the new page, not the first, which has moved on."""
    typed(SEE_A)
    _rename(client, A, B)
    _rename(client, B, C)
    typed(SEE_A)
    seen = typed("typed over")
    _rename(client, A, B)
    _send(post, _queue("typed over", SEE_A, SEE_A + " x"), False, seen)
    assert _note_text(client) == f"see [[{B}]] x"
    assert _copies(client) == []


def test_a_link_typed_back_is_kept_after_an_edit_with_no_seen_seq(
        client, post, typed):
    """The first edit was brought no further than the first rename. A step
    that claimed the head would hide the second from the next edit."""
    seen = typed(SEE_A)
    _rename(client, A, B)
    _rename(client, B, C)
    typed(f"see [[{B}]]")
    post(_edit(SEE_A, SEE_A + " one"), seen_seq=None)
    assert _note_text(client) == f"see [[{B}]] one" and _notes(client) == []
    assert post(_edit(SEE_A + " one", SEE_A + " two"), seen_seq=seen) == []
    assert _note_text(client) == f"see [[{C}]] two"
    assert _copies(client) == [f"see [[{B}]] one"]


def test_the_older_events_load_once_and_only_for_a_step(
        client, post, typed, seeded_config, monkeypatch):
    loads = [0]
    real = ops_apply.load_older_events

    def counted(*args):
        loads[0] += 1
        return real(*args)

    monkeypatch.setattr(ops_apply, "load_older_events", counted)
    before = typed(SEE_A)
    _rename(client, A, B)
    seen = _head(seeded_config)
    now = f"see [[{B}]]"
    post(_edit(now, now + " y"), _create(LINE, SEE_A, AI), seen_seq=seen)
    typed(now)
    post(_edit(SEE_A, SEE_A + " x"), seen_seq=before)
    assert loads == [0]
    typed(now)
    post(*_queue(SEE_A, SEE_A + " x", SEE_A + " x y"), seen_seq=seen)
    assert loads == [1]
    assert _note_text(client) == f"see [[{B}]] x y"


def test_a_devices_own_queue_keeps_the_age_of_its_text(
        client, post, typed, seeded_config):
    """A rename moved the text the device goes on to type, long before. Its
    step is as old as its own text, or its next edit would follow the page
    of that time and leave a copy nobody needs."""
    typed(SEE_A)
    _rename(client, A, B)
    typed(SEE_A)
    typed("other")
    seen = _head(seeded_config)
    _rename(client, A, C)
    _send(post, _queue("other", SEE_A, SEE_A + " x"), False, seen)
    assert _note_text(client) == f"see [[{C}]] x"
    assert _copies(client) == []


def test_a_link_another_device_sent_in_the_same_words_is_kept(
        client, post, typed):
    """Two devices sent one text, each meaning another page by it. The
    second one's is deleted, so its edit takes out the first one's link."""
    before = typed(SEE_A)
    _rename(client, A, B)
    seen = typed(SEE_A + " k")
    _delete(client, A)
    post(_edit(SEE_A, SEE_A + " k"), seen_seq=before, device="one")
    assert _note_text(client) == f"see [[{B}]] k"
    kept = _copies(client)
    assert post(_edit(SEE_A + " k", SEE_A + " k x"), seen_seq=seen) == []
    assert _note_text(client) == f"see {A} k x"
    assert _copies(client) == [*kept, f"see [[{B}]] k"]


def test_a_link_typed_back_is_kept_past_another_devices_edit(
        client, post, typed, seeded_config):
    """The block ends at the text a delete left, through a merge undone by
    the other device's edit. That edit's step takes the delete's age, and so
    covers the merge, which never moved the link the block has now."""
    base = f"see [[{A}]] [[{B}]]"
    seen = typed(base)
    _rename(client, B, C)
    before = _head(seeded_config)
    _delete(client, A)
    typed(f"see [[{A}]] [[{C}]]")
    _rename(client, A, B)
    _delete(client, C)
    typed(f"see [[{B}]] [[{C}]]")
    _rename(client, B, C, merge=True)
    again = f"see [[{B}]] [[{C}]]"
    post(_edit(again, again), seen_seq=before, device="one")
    now, kept = f"see [[{B}]] {C}", _copies(client)
    assert _note_text(client) == now
    assert post(_edit(base, base + " x"), seen_seq=seen) == []
    assert _note_text(client) == f"see {A} {C} x"
    assert _copies(client) == [*kept, now]


def test_a_link_an_own_earlier_edit_left_is_kept(
        client, post, typed, seeded_config):
    """The device queues two edits, and syncs between them. To the first a
    title names a page to be made, to the second the one that took it."""
    late = "Cognitive Science"
    typed(f"[[{C}]] first")
    typed("start")
    before = _head(seeded_config)
    _rename(client, A, B)
    _rename(client, C, late)
    middle = _head(seeded_config)
    _delete(client, late)
    first = f"start [[{A}]] [[{late}]]"
    assert post(_edit("start", first), seen_seq=before) == []
    now = f"start [[{B}]] [[{late}]]"
    assert _note_text(client) == now
    assert post(_edit(first, first + " x"), seen_seq=middle) == []
    assert _note_text(client) == f"start [[{B}]] {late} x"
    assert _copies(client) == [now]


def test_a_link_typed_back_is_kept_past_the_devices_own_edit(
        client, post, typed, seeded_config):
    """As above, but the link that goes is one another user typed back."""
    late = "Cognitive Science"
    text = f"start [[{late}]]"
    typed(f"[[{A}]] [[{C}]] first")
    before = _head(seeded_config)
    _rename(client, C, late)
    middle = _head(seeded_config)
    _delete(client, late)
    _delete(client, A)
    typed(text)
    first = f"{text} [[{A}]]"
    assert post(_edit(text, first), seen_seq=before) == []
    assert _note_text(client) == f"{text} {A}"
    assert post(_edit(first, first + " x"), seen_seq=middle) == []
    assert _note_text(client) == f"start {late} {A} x"
    assert _copies(client) == [f"{text} {A}"]


def test_a_link_to_a_page_that_took_the_name_in_anothers_step_is_kept(
        client, post, typed, seeded_config):
    """A is deleted, and C takes its name before the other device's edit
    lands. By the events of that edit's step nothing went from A."""
    base = f"see [[{A}]] [[{C}]]"
    seen = typed(base)
    _delete(client, A)
    before = _head(seeded_config)
    _rename(client, C, A)
    assert post(_edit(f"see {A} [[{C}]]", base), seen_seq=before,
                device="one") == []
    now = f"see [[{A}]] [[{A}]]"
    assert _note_text(client) == now
    assert post(_edit(base, base + " x"), seen_seq=seen) == []
    assert _note_text(client) == f"see {A} [[{A}]] x"
    assert _copies(client) == [now]


@pytest.mark.parametrize("sent,needless", [
    (f"{SEE_A} [[{C}]] k x", False),
    # the server cannot tell whose link the edit takes out
    (f"{SEE_A} k x", True),
], ids=["keeps every link", "takes one out"])
def test_past_another_devices_edit_only_a_link_that_goes_is_kept(
        client, post, typed, sent, needless):
    base = f"{SEE_A} [[{C}]]"
    seen = typed(base)
    _rename(client, A, B)
    assert post(_edit(base, base + " k"), seen_seq=seen, device="one") == []
    now = f"see [[{B}]] [[{C}]] k"
    assert _note_text(client) == now
    assert post(_edit(base + " k", sent), seen_seq=seen) == []
    assert _note_text(client) == sent.replace(A, B)
    assert _copies(client) == ([now] if needless else [])


def test_a_link_taken_out_after_a_sync_in_the_queue_leaves_a_needless_copy(
        client, post, typed, seeded_config):
    """The page that C names now took the name between the two syncs, so the
    server cannot tell whose the link to B is."""
    late = "Cognitive Science"
    typed(f"[[{C}]] first")
    before = typed(SEE_A)
    _rename(client, A, B)
    _rename(client, C, late)
    middle = _head(seeded_config)
    _delete(client, late)
    first = f"{SEE_A} [[{late}]]"
    assert post(_edit(SEE_A, first), seen_seq=before) == []
    now = f"see [[{B}]] [[{late}]]"
    assert _note_text(client) == now
    assert post(_edit(first, f"see [[{late}]]"), seen_seq=middle) == []
    assert _note_text(client) == f"see {late}"
    assert _copies(client) == [now]


@pytest.mark.parametrize("taken", [True, False], ids=["another", "no page"])
def test_a_link_another_device_sent_is_not_turned_unseen(
        client, post, typed, seeded_config, taken):
    """Two devices send the same words. The first means the page renamed
    since, the second the page that has the name now, or one to be made. No
    title moved since the second one's sync."""
    typed(f"[[{A}]] [[{C}]]")
    before = typed("see")
    _rename(client, A, B)
    if taken:
        _rename(client, C, A)
    seen = _head(seeded_config)
    assert post(_edit("see", SEE_A), seen_seq=before, device="one") == []
    assert _note_text(client) == f"see [[{B}]]"
    assert post(_edit(SEE_A, SEE_A + " x"), seen_seq=seen) == []
    assert _note_text(client) == SEE_A + " x"
    assert _copies(client) == [f"see [[{B}]]"]



@pytest.mark.parametrize("gone", [False, True], ids=["renamed", "deleted"])
def test_a_link_past_a_first_step_that_took_a_routes_age_is_kept(
        client, post, typed, seeded_config, gone):
    """The first device's op took over the step of the rename the second one's
    text is from, though its own text was from before that. The two devices'
    links are to two pages, and the walk's first step names nobody."""
    before = typed(SEE_A)
    _rename(client, A, B)
    _rename(client, B, C)
    typed(SEE_A)
    seen = _head(seeded_config)
    _rename(client, A, B)
    if gone:
        _delete(client, B)
    else:
        _rename(client, B, "Meta")
    _rename(client, C, B)
    assert post(_edit(SEE_A, SEE_A), seen_seq=before, device="one") == []
    landed = _note_text(client)
    assert landed == f"see [[{B}]]"
    kept = _copies(client)
    assert post(_edit(SEE_A, SEE_A + " x"), seen_seq=seen) == []
    assert _note_text(client) == (f"see {B} x" if gone else "see [[Meta]] x")
    assert sorted(_copies(client)) == sorted([*kept, landed])


def test_a_link_put_back_offline_is_not_turned_to_a_new_page_unseen(
        client, post, typed, seeded_config):
    """One device clears the text, and offline puts it back. The other syncs
    after the rename but keeps its draft, whose link names no page by then."""
    before = typed(SEE_A)
    assert post(_edit(SEE_A, ""), seen_seq=before, device="one") == []
    _rename(client, A, B)
    assert post(_edit("", SEE_A), seen_seq=before, device="one") == []
    assert _note_text(client) == f"see [[{B}]]"
    assert post(_edit(SEE_A, SEE_A + " x"),
                seen_seq=_head(seeded_config)) == []
    assert _note_text(client) == SEE_A + " x"
    assert _copies(client) == [f"see [[{B}]]"]


def test_a_link_formed_beside_one_of_its_title_is_not_moved(
        client, post, typed):
    """An accepted limit (contracts/write-path.md § How old a text is): the
    link that forms where the copy goes in opens the page that took the name,
    since the text has another link of that title by then. No strategy of the
    property draws a `((ref))` inside a link's brackets."""
    post(_create(COPIED, B, "Source"), seen_seq=None)
    post(_make(C), seen_seq=None)
    text = f"[[(({COPIED}))]] [[{A}]]"
    seen = typed(text)
    _delete(client, "Source")
    _rename(client, B, "Meta")
    _rename(client, C, B)
    assert _note_text(client) == f"[[Meta]] [[{A}]]"
    assert post(_edit(text, f"{text} x"), seen_seq=seen) == []
    assert _note_text(client) == f"[[Meta]] [[{A}]] x"
    assert post(_edit(f"{text} x", f"{text} [[{C}]]"), seen_seq=seen) == []
    assert _note_text(client) == f"[[{B}]] [[{A}]] [[{B}]]"
    assert _copies(client) == []


KEEP_BOTH = f"see [[{A}]] [[{AI}]]"


@pytest.mark.parametrize("texts", [
    (KEEP_BOTH,), (KEEP_BOTH + " t", KEEP_BOTH)],
    ids=["sent again", "typed and undone"])
@pytest.mark.parametrize("other", ["none", "before", "between"])
@pytest.mark.parametrize("dated", [True, False])
def test_a_devices_own_queue_takes_a_link_out_with_no_copy(
        client, post, typed, texts, other, dated):
    """One device, offline while a page it links is renamed, and another page
    too. Its first edits change nothing, so the step they leave has the age
    of the rename's own and covers both renames. Each title is to one page by
    that age and by the device's, with a `seen_seq` or none."""
    post(_make(C), seen_seq=None)
    head = typed(KEEP_BOTH)
    seen = head if dated else None
    _rename(client, A, B)
    if other == "before":
        _rename(client, C, "Meta")
    _send(post, _queue(KEEP_BOTH, *texts), False, seen)
    if other == "between":
        _rename(client, C, "Meta")
    assert post(_edit(KEEP_BOTH, SEE_A), seen_seq=seen) == []
    assert _note_text(client) == f"see [[{B}]]"
    assert _copies(client) == []


def test_a_link_taken_out_after_one_typed_ahead_is_kept(
        client, post, typed):
    """The queue first adds a link by a title no page had at the sync. One
    has taken it since, and no event tells whether the block went through a
    link to that page. So any link that goes can be another user's."""
    seen = typed(KEEP_BOTH)
    _rename(client, A, C)
    first = f"{KEEP_BOTH} [[{C}]]"
    _send(post, _queue(KEEP_BOTH, first, f"see [[{A}]] [[{C}]]"), False, seen)
    assert _note_text(client) == f"see [[{C}]] [[{C}]]"
    assert _copies(client) == [f"see [[{C}]] [[{AI}]] [[{C}]]"]


@pytest.mark.parametrize("device", ["offline", "another"])
@pytest.mark.parametrize("sync", ["none", "old", "new"])
def test_a_link_past_an_ops_step_that_is_not_the_first_is_kept(
        client, post, typed, device, sync):
    """The second edit is on an older text than the first, which the same
    client sent. That text followed its links another way, so its step does
    not say what became of the block's."""
    seen = typed(f"[[{A}]] [[{C}]]")
    _rename(client, A, B)
    _delete(client, C)
    _delete(client, B)
    now = f"[[{B}]] {C}"
    synced = {"none": None, "old": seen, "new": typed(now)}
    again = f"[[{B}]] [[{C}]]"
    assert post(_edit(again, again), seen_seq=seen) == []
    assert _note_text(client) == now
    first = f"[[{A}]] [[{C}]]"
    assert post(_edit(first, first), seen_seq=synced[sync],
                device=device) == []
    assert _note_text(client) == f"{B} {C}"
    assert _copies(client) == [now]


@pytest.mark.parametrize("first,second,kept", [
    ("reloaded", "reloaded", False), ("before", "reloaded", True)],
    ids=["the whole queue", "one edit landed before"])
def test_a_tab_reloaded_is_another_client(
        client, post, typed, first, second, kept):
    """A queue goes out under the id of the page load that sends it. A copy
    nobody needs is kept only where a reload comes between two of its edits,
    the first landed and the rename not pulled."""
    seen = typed(KEEP_BOTH)
    _rename(client, A, B)
    text = KEEP_BOTH + " t"
    assert post(_edit(KEEP_BOTH, text), seen_seq=seen, device=first) == []
    landed = _note_text(client)
    assert post(_edit(text, SEE_A + " t"), seen_seq=seen,
                device=second) == []
    assert _note_text(client) == f"see [[{B}]] t"
    assert _copies(client) == ([landed] if kept else [])


def test_a_link_typed_where_the_senders_was_is_kept(client, post, typed):
    """The edit takes the second link out. By then a user has typed one to
    another page there, and that page has the title the first one's had."""
    seen = typed(f"[[{A}]] [[{C}]]")
    _delete(client, A)
    _rename(client, C, A)
    now = f"{A} [[{A}]]"
    assert _note_text(client) == now
    typed("typed over")
    _delete(client, A)
    typed(f"{A} [[{AI}]]")
    _rename(client, AI, A)
    assert _note_text(client) == now
    assert post(_edit(f"[[{A}]] [[{C}]]", f"[[{A}]]"), seen_seq=seen) == []
    assert _note_text(client) == A
    assert _copies(client) == [now]


def test_a_link_typed_where_the_senders_was_goes_with_an_undated_edit(
        client, post, typed):
    """An accepted limit (contracts/write-path.md § How old a text is)."""
    typed(SEE_A)
    _rename(client, A, B)
    typed(SEE_A)
    assert post(_edit(SEE_A, "see"), seen_seq=None) == []
    assert _note_text(client) == "see"
    assert _copies(client) == []


@pytest.mark.parametrize("dated", [True, False])
def test_an_edit_after_an_undo_is_as_old_as_the_undo(
        client, post, typed, seeded_config, dated):
    """One device, nobody else typing. Its undo sends the words the block
    held until the last rename, so the undo's step has that rename's age. The
    device's next edit still means the page that it read."""
    before = typed(SEE_A)
    _rename(client, A, B)
    synced = _head(seeded_config)
    _rename(client, B, A)
    _rename(client, A, C)
    for op in _queue(SEE_A, SEE_A + " x", SEE_A):
        assert post(op, seen_seq=before) == []
    assert post(_edit(SEE_A, SEE_A + " z"),
                seen_seq=synced if dated else None) == []
    assert _note_text(client) == f"see [[{C}]] z"
    assert _copies(client) == [] and _outline(client, A) is None


@pytest.mark.parametrize("again,copies", [
    ("the device", []),
    # another's step says nothing of this device's text, so its link means
    # what it did at the sync, and the one it takes out is kept
    ("another", [f"see [[{C}]]"]),
])
def test_an_undo_sent_a_second_time_is_as_old_as_its_senders_text(
        client, post, typed, seeded_config, again, copies):
    before = typed(SEE_A)
    _rename(client, A, B)
    synced = _head(seeded_config)
    _rename(client, B, A)
    _rename(client, A, C)
    for device in ("the device", again):
        for op in _queue(SEE_A, SEE_A + " x", SEE_A):
            assert post(op, seen_seq=before, device=device) == []
    assert _note_text(client) == f"see [[{C}]]" and _copies(client) == []
    post(_edit(SEE_A, SEE_A + " z"), seen_seq=synced, device="the device")
    assert _note_text(client) == f"see [[{A if copies else C}]] z"
    assert _copies(client) == copies


def test_a_link_stays_after_an_own_step_with_a_later_deletes_age(
        client, post, typed, seeded_config):
    """The device's first edit means the first page, though by then its words
    are those the block held for a page made later and deleted."""
    before = typed(f"[[{A}]] k")
    _rename(client, A, C)
    post(_make(A), seen_seq=None)
    typed(f"[[{A}]]")
    synced = _head(seeded_config)
    _rename(client, A, B)
    _delete(client, B)
    typed(f"[[{C}]] k")
    _rename(client, C, B)
    assert post(_edit(f"[[{A}]] k", f"[[{A}]]"), seen_seq=before) == []
    assert _note_text(client) == f"[[{B}]]"
    assert post(_edit(f"[[{A}]]", f"[[{A}]] x"), seen_seq=synced) == []
    assert _note_text(client) == f"[[{B}]] x"
    assert _copies(client) == []


def test_with_no_seen_seq_a_link_gone_with_a_page_deleted_later_is_kept(
        client, post, typed):
    """The history before, from a device that cannot say when it synced. Its
    second edit is read as of the delete, not as of its own first text."""
    typed(f"[[{A}]] k")
    _rename(client, A, C)
    post(_make(A), seen_seq=None)
    typed(f"[[{A}]]")
    _rename(client, A, B)
    _delete(client, B)
    typed(f"[[{C}]] k")
    _rename(client, C, B)
    assert post(_edit(f"[[{A}]] k", f"[[{A}]]"), seen_seq=None) == []
    assert _note_text(client) == f"[[{B}]]"
    assert post(_edit(f"[[{A}]]", f"[[{A}]] x"), seen_seq=None) == []
    assert _note_text(client) == f"{B} x"
    assert _copies(client) == [f"[[{B}]]"]


def test_with_no_seen_seq_a_link_is_kept_though_its_page_is_deleted_too(
        client, post, typed):
    """The page the sender's link meant is gone as well, so the link that
    goes is to the page their own first edit made."""
    typed(f"[[{A}]] k")
    _rename(client, A, C)
    typed(f"[[{A}]]")
    _rename(client, A, B)
    _delete(client, B)
    typed(f"[[{C}]] k")
    _rename(client, C, B)
    typed("over")
    _delete(client, B)
    assert post(_edit(f"[[{A}]] k", f"[[{A}]]"), seen_seq=None) == []
    assert _note_text(client) == f"[[{B}]]"
    assert _copies(client) == ["over"]
    assert post(_edit(f"[[{A}]]", f"[[{A}]] x"), seen_seq=None) == []
    assert _note_text(client) == f"{B} x"
    assert sorted(_copies(client)) == sorted(["over", f"[[{B}]]"])


@pytest.mark.parametrize("between", [False, True],
                         ids=["at once", "a rename between"])
@pytest.mark.parametrize("gone", [False, True],
                         ids=["renamed back", "deleted"])
def test_with_no_seen_seq_a_rename_inside_a_queue_moves_its_link(
        client, post, typed, gone, between):
    """The first edit follows its page to the title the block links. What
    happened to the page after that counts only for an edit whose walk ends
    later, as the second's does once the block's own link is renamed."""
    typed(f"[[{A}]] k")
    _rename(client, A, B)
    if gone:
        typed("over")
        _delete(client, B)
    else:
        _rename(client, B, A)
    typed(f"[[{B}]] k")
    first = f"[[{A}]] k y"
    assert post(_edit(f"[[{A}]] k", first), seen_seq=None) == []
    assert _note_text(client) == f"[[{B}]] k y"
    if between:
        _rename(client, B, C)
    assert post(_edit(first, f"{first} z"), seen_seq=None) == []
    if between:
        assert _note_text(client) == f"{B if gone else f'[[{A}]]'} k y z"
        assert _copies(client) == [f"[[{C}]] k y"]
    else:
        assert _note_text(client) == f"[[{B}]] k y z"
        assert _copies(client) == []


@pytest.mark.parametrize("gone", [False, True],
                         ids=["their page renamed", "their page deleted"])
@pytest.mark.parametrize("by_user", [False, True],
                         ids=["the device alone", "a user's link there"])
def test_past_an_own_step_with_two_ages_a_users_link_is_kept(
        client, post, typed, gone, by_user):
    """The device's step has the age of a later page's rename, and its text
    meant an earlier page. The walk tells what became of the later one, so it
    cannot tell a link that a user typed since."""
    seen = typed(f"[[{A}]] k")
    _rename(client, A, C)
    typed(f"[[{A}]]")
    _rename(client, A, B)
    _delete(client, B)
    _rename(client, C, B)
    post(_edit(f"[[{A}]] k", f"[[{A}]]"), seen_seq=seen)
    assert _note_text(client) == f"[[{B}]]"
    assert _copies(client) == [B]
    if gone:
        _delete(client, B)
    else:
        _rename(client, B, "Meta")
    if by_user:
        typed(f"[[{B}]]")
    assert post(_edit(f"[[{A}]]", f"[[{A}]] x"), seen_seq=seen) == []
    assert _note_text(client) == (f"{B} x" if gone else "[[Meta]] x")
    assert _copies(client) == [B, *([f"[[{B}]]"] if by_user else [])]


def _drop(uid: BlockUid, *texts: tuple[BlockUid, str]) -> dict:
    """A delete of `uid` by a device that shows `texts` for it and every
    block under it."""
    return {"op": "delete", "uid": uid, "base_subtree_hash": subtree_hash(texts)}


DELETED = "[[conflict]] [[Papers]] — deleted while edited elsewhere"


def _type(post: Post, uid: BlockUid, base: str, text: str) -> None:
    """Another user, online, types over a line."""
    assert post({"op": "update_text", "uid": uid, "text": text,
                 "base_text_hash": text_hash(base)},
                seen_seq=None, device="other") == []


@pytest.mark.parametrize("gone", [False, True], ids=["renamed", "deleted"])
@pytest.mark.parametrize("history", ["made", "edited", "untouched"])
def test_a_guarded_delete_keeps_no_copy_where_the_server_moved_a_link(
        client, post, seeded_config, history, gone):
    first, sent = f"[[{A}]] a", f"[[{A}]] ab"
    if history == "made":
        queue = [_create(LINE, sent, "Papers")]
    else:
        post(_create(LINE, first, "Papers"), seen_seq=None, device="other")
        queue = [{"op": "update_text", "uid": LINE, "text": sent,
                  "base_text_hash": text_hash(first)}]
    if history == "untouched":
        queue, sent = [], first
    seen = _head(seeded_config)
    if gone:
        _delete(client, A)
    else:
        _rename(client, A, B)
    assert post(*queue, _drop(LINE, (LINE, sent)), seen_seq=seen) == []
    assert _texts(client, "Papers") == []
    assert _notes(client) == []
    assert _outline(client, A) is None


@pytest.fixture()
def family(post: Post) -> list[tuple[BlockUid, str]]:
    """A line and its child on Papers, each with a link, as every device
    shows them."""
    texts = [(LINE, f"[[{A}]] a"), (CHILD, f"[[{AI}]] b")]
    post(_create(LINE, texts[0][1], "Papers"),
         _create(CHILD, texts[1][1], "Papers", LINE),
         seen_seq=None, device="other")
    return texts


def test_a_delete_keeps_no_copy_where_only_a_child_was_changed(
        client, post, family, seeded_config):
    seen = _head(seeded_config)
    _rename(client, AI, C)
    assert post(_drop(LINE, *family), seen_seq=seen) == []
    assert (_texts(client, "Papers"), _notes(client)) == ([], [])


def test_a_delete_follows_each_block_back_through_its_own_renames(
        client, post, family, seeded_config):
    seen = _head(seeded_config)
    _rename(client, A, B)
    _rename(client, AI, C)
    _rename(client, B, "Meta")
    assert post(_drop(LINE, *family), seen_seq=seen) == []
    assert (_texts(client, "Papers"), _notes(client)) == ([], [])


def test_a_delete_finds_the_text_its_client_sent_before_it_synced(
        client, post, seen, seeded_config):
    """The line was made before the rename and was still unsent at the sync
    that told of it, so the device shows its text as typed."""
    _rename(client, A, B)
    synced = _head(seeded_config)
    assert post(_create(LINE, f"[[{A}]] a", "Papers"), seen_seq=seen) == []
    assert post(_drop(LINE, (LINE, f"[[{A}]] a")), seen_seq=synced) == []
    assert (_texts(client, "Papers"), _notes(client)) == ([], [])


@pytest.mark.parametrize("when", ["before", "after", "both sides"])
def test_a_delete_keeps_words_typed_since(
        client, post, family, seeded_config, when):
    seen, (line, child) = _head(seeded_config), family
    now = child[1]
    if when != "after":
        now += " more"
        _type(post, CHILD, child[1], now)
    _rename(client, AI, C)
    now = now.replace(AI, C)
    if when != "before":
        _type(post, CHILD, now, now + " and more")
        now += " and more"
    assert post(_drop(LINE, *family), seen_seq=seen) == []
    assert _outline(client, "Papers") == []
    assert _notes(client) == [(DELETED, [line[1]])]
    day = _outline(client, title_for_date(date.today()))
    assert day is not None and day[-1][1] == [(line[1], [(now, [])])]


@pytest.mark.parametrize("gone", [False, True], ids=["renamed", "deleted"])
def test_a_delete_keeps_a_link_typed_since_in_the_same_words(
        client, post, family, seeded_config, gone):
    """The hash matches, and the link is to a page made since."""
    seen, (line, _) = _head(seeded_config), family
    now = line[1].replace(f"[[{A}]]", A) if gone else line[1].replace(A, B)
    _delete(client, A) if gone else _rename(client, A, B)
    _type(post, LINE, now, line[1])
    assert post(_drop(LINE, *family), seen_seq=seen) == []
    assert _outline(client, "Papers") == []
    assert [header for header, _ in _notes(client)] == [DELETED]


def test_a_delete_keeps_no_copy_of_a_link_whose_page_has_its_title_again(
        client, post, family, seeded_config):
    seen = _head(seeded_config)
    _rename(client, A, B)
    _rename(client, B, A)
    assert post(_drop(LINE, *family), seen_seq=seen) == []
    assert _notes(client) == []


@pytest.mark.parametrize("since,allowance,kept", [
    ("nothing", 0, False), ("a rename", 1, False), ("a rename", 0, True)])
def test_a_delete_that_matches_is_charged_where_an_event_came_since(
        client, post, family, seeded_config, monkeypatch, since, allowance,
        kept):
    post({"op": "create_page", "page_title": C}, seen_seq=None)
    seen = _head(seeded_config)
    if since == "a rename":
        _rename(client, C, "Meta")
    texts = sum(len(text) for _, text in family)
    monkeypatch.setattr(ops_apply, "MAX_BATCH_HISTORY_WORK",
                        texts - 1 + allowance if since == "a rename" else 0)
    assert post(_drop(LINE, *family), seen_seq=seen) == []
    assert bool(_notes(client)) == kept


@pytest.mark.parametrize("then", ["nothing", "renamed"])
def test_a_delete_keeps_a_link_typed_back_since(
        client, post, family, seeded_config, then):
    """The child has the device's very words again, or the words a rename
    would have made of them, but its link is to a page made since."""
    seen, (line, child) = _head(seeded_config), family
    _rename(client, AI, C)
    _rename(client, A, B)
    _type(post, CHILD, child[1].replace(AI, C), child[1])
    if then == "renamed":
        _rename(client, AI, "Meta")
    assert post(_drop(LINE, *family), seen_seq=seen) == []
    assert _outline(client, "Papers") == []
    assert _notes(client) == [(DELETED, [line[1].replace(A, B)])]


def test_a_delete_keeps_the_words_a_page_delete_copied_in(
        client, post, seeded_config):
    """Someone typed in the block that the line refers to, and deleted its
    page. The line has the only copy of those words."""
    line = f"see (({OF_AI}))"
    post(_create(LINE, line, "Papers"), seen_seq=None, device="other")
    seen = _head(seeded_config)
    [was] = _texts(client, AI)
    _type(post, OF_AI, was, "typed since")
    _delete(client, AI)
    assert _texts(client, "Papers") == ["see typed since"]
    assert post(_drop(LINE, (LINE, line)), seen_seq=seen) == []
    assert _notes(client) == [(DELETED, ["see typed since"])]


def test_a_delete_does_not_take_another_clients_text_for_its_own(
        client, post, seen):
    """The device never showed the text it names, so nothing says that it
    saw what the line holds."""
    _rename(client, A, B)
    assert post(_create(LINE, f"[[{A}]] a", "Papers"), seen_seq=seen,
                device="other") == []
    assert post(_drop(LINE, (LINE, f"[[{A}]] a")), seen_seq=seen) == []
    assert _notes(client) == [(DELETED, [f"[[{B}]] a"])]


def test_a_delete_with_no_sync_position_keeps_a_copy(client, post, family):
    _rename(client, A, B)
    assert post(_drop(LINE, *family), seen_seq=None) == []
    assert _notes(client) == [(DELETED, [family[0][1].replace(A, B)])]


def test_a_delete_of_a_text_from_before_the_sync_keeps_a_copy(
        client, post, family, seeded_config):
    """The device has heard of the rename, and nothing of its own hid it: the
    hash is of no text that it can have shown."""
    _rename(client, A, B)
    assert post(_drop(LINE, *family), seen_seq=_head(seeded_config)) == []
    assert _notes(client) == [(DELETED, [family[0][1].replace(A, B)])]


@pytest.mark.parametrize("short", [0, 1, ROW_CHARS + 1])
def test_a_delete_past_the_history_budget_keeps_a_copy(
        client, post, family, seeded_config, monkeypatch, short):
    """Its one row and the texts it reads are charged: a character short, or
    with nothing for the texts, and the subtree is kept."""
    seen = _head(seeded_config)
    _rename(client, A, B)
    texts = family[0][1].replace(A, B) + family[1][1]
    monkeypatch.setattr(ops_apply, "MAX_BATCH_HISTORY_WORK",
                        ROW_CHARS + len(texts) - short)
    assert post(_drop(LINE, *family), seen_seq=seen) == []
    assert _notes(client) == (
        [(DELETED, [family[0][1].replace(A, B)])] if short else [])
