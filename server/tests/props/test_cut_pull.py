"""A page is deleted, renamed or merged, and a device's pull of that stops at
any of its journal rows, since a window is cut by its row limit. The device
then makes a page of the old title and writes on it.

If the feed has told it that the title was free, the page is made and holds
the line. If not, the device meant the page it knew, and none is made. What
the feed told is read from its answer, with no model. Its edit of a block
that only the change rewrote lands. `OpsMachine` compares the server with the
model as well."""
from __future__ import annotations

import pytest
from hypothesis import given, settings, strategies as st

from hostile import event
from pkm.contracts.ops import BlockUid, PageId, SyncSeq, text_hash
from pkm.contracts.titles import RawTitle
from pkm.test_data.ids import order_idx_of, raw_title_of, seq_of
from props.harness import FreshApp, examples, merge_floors, read_db
from props.model import MBlock
from props.strategies import PAGES, TITLES
from props.test_ops_state import UIDS, OpsMachine, _head, _page_id

pytestmark = pytest.mark.proptest

LINKS, LINE, NEW_LINE = UIDS[0], UIDS[1], UIDS[2]


def _told(window: dict, page_id: PageId, old: RawTitle) -> bool:
    """A window of the feed says that the page is gone, or has another
    title."""
    return (any(t["kind"] == "page" and int(t["entity_id"]) == page_id
                for t in window["tombstones"])
            or any(p["id"] == page_id and p["title"] != old
                   for p in window["pages"]))


def who_was_told_makes_the_page(app: FreshApp, old: RawTitle,
                                told: bool) -> None:
    with read_db(app.config.db_path) as con:
        made = con.select_one(
            "SELECT id AS page_id FROM pages WHERE title = ?",
            (old,)) is not None
        line = con.select_one(
            "SELECT p.title FROM blocks b JOIN pages p ON p.id = b.page_id"
            " WHERE b.uid = ?", (NEW_LINE,))
    assert made == told
    assert (line is not None and line["title"] == old) == told


def own_edit_lands(app: FreshApp) -> None:
    with read_db(app.config.db_path) as con:
        [row] = con.select("SELECT text FROM blocks WHERE uid = ?", (LINKS,))
    assert row["text"].endswith("river apple")


def cut_pull(data: st.DataObject) -> None:
    change = data.draw(st.sampled_from(("delete", "delete", "rename",
                                        "merge")), label="change")
    old, new = (raw_title_of(t) for t in data.draw(st.permutations(
        [t for t in TITLES if t != PAGES[0]]), label="titles")[:2])
    shown = f"[[{old}]] river" if data.draw(
        st.booleans(), label="linked") else "river"

    def block(uid: BlockUid, page: str, text: str) -> MBlock:
        return MBlock(uid=uid, page=page, parent=None,
                      order_idx=order_idx_of(0), text=text, heading=None,
                      collapsed=False, view_type=None)

    def make(title: RawTitle) -> dict:
        return {"op": "create_page", "page_title": title}

    def write(uid: BlockUid) -> dict:
        return {"op": "create", "uid": uid, "page_title": old,
                "parent_uid": None, "order_idx": 0, "text": "apple"}

    machine = OpsMachine()
    try:
        machine.seed([block(LINKS, PAGES[0], shown)])
        assert machine.app is not None
        app = machine.app
        machine._send([
            make(old), *([make(new)] if change == "merge" else []),
            *([write(LINE)] if data.draw(st.booleans(), label="a line")
              else [])], None)
        pinned = data.draw(st.booleans(), label="pinned")
        if pinned:
            r = app.client.post("/api/sidebar", json={"title": old})
            assert r.status_code == 200, r.text
            machine._note_head()
        page_id = _page_id(app, old)
        assert page_id is not None
        before = _head(app)
        assert 200 == (
            machine._delete_page(old) if change == "delete" else
            machine._rename_page(old, new, merge=change == "merge"))
        rows = _head(app) - before
        # twice as often one short of the last, where a pin's row follows
        got = data.draw(st.sampled_from((rows - 1, *range(rows + 1))),
                        label="rows pulled")
        seen: SyncSeq = before
        told = False
        if got:
            window = app.client.get("/api/sync/changes", params={
                "since": before, "limit": got}).json()
            seen, told = seq_of(window["next_since"]), _told(
                window, page_id, old)
            shown = next((b["text"] for b in window["blocks"]
                          if b["uid"] == LINKS), shown)
        ops = [make(old), write(NEW_LINE)]
        edits = data.draw(st.booleans(), label="edits")
        if edits:
            ops.append({"op": "update_text", "uid": LINKS,
                        "text": f"{shown} apple",
                        "base_text_hash": text_hash(shown)})
        machine._send(ops, seen)
        who_was_told_makes_the_page(app, old, told)
        if edits:
            own_edit_lands(app)
        for check in (machine.model_agrees, machine.deletes_agree,
                      machine.authors_agree, machine.no_text_lost,
                      machine.refs_derived_from_text):
            check()
        event(f"cut pull: {change}, {'told' if told else 'not told'},"
              f" {'all' if got == rows else 'some' if got else 'no'} rows")
        if change == "delete" and got and rows - got == 1:
            event("cut pull: one row short of a delete's last,"
                  f" {'pinned' if pinned else 'not pinned'}")
    finally:
        machine.teardown()


def scenario(count: int) -> None:
    settings(max_examples=count)(given(st.data())(cut_pull))()


# Floors: half the lowest share over 36 unseeded merge runs, 2027-01-02. No
# floor, under ten events in some run:
#   "cut pull: delete, told, all rows"
#   "cut pull: merge, not told, no rows"
#   "cut pull: merge, told, all rows"
#   "cut pull: merge, told, some rows"
#   "cut pull: rename, not told, no rows"
#   "cut pull: rename, told, all rows"
@merge_floors({
    "batch: records a rewrite": 0.065,
    "batch: stale": 0.22,
    "create: on a page renamed since": 0.057,
    "cut pull: delete, not told, no rows": 0.065,
    "cut pull: delete, not told, some rows": 0.035,
    "cut pull: delete, told, some rows": 0.037,
    "cut pull: merge, not told, some rows": 0.035,
    "cut pull: one row short of a delete's last, not pinned": 0.027,
    "cut pull: one row short of a delete's last, pinned": 0.037,
    "cut pull: rename, told, some rows": 0.025,
    "kept texts": 0.127,
    "update_text brought up to date: clean, edit rewritten": 0.065,
}, "example")
def test_cut_pull() -> None:
    scenario(examples("cut_pull"))
