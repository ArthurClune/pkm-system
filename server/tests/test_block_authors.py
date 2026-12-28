"""Whose words a block holds, and the copy an undo's or redo's delete keeps
of another client's (docs/architecture/contracts/write-path.md § Block
authors). Tab A undoes and redoes; device B is any other client."""
import json
from datetime import date
from pathlib import Path

import pytest

from pkm.contracts.daily import title_for_date
from pkm.contracts.ops import BlockUid, ClientId, subtree_hash, text_hash
from pkm.contracts.titles import RawTitle
from pkm.server.db import init_db, open_db
from pkm.test_data.ids import (batch_id_of, client_id_of, raw_title_of,
                               uid_of)

A, B = client_id_of("tab-a"), client_id_of("device-b")
HOME, AWAY, FAR = (raw_title_of(t) for t in ("Shopping", "Elsewhere", "Far"))
N, TEA, MILK = uid_of("new_line"), uid_of("tea_line"), uid_of("milk_line")
DELETED = f"[[conflict]] [[{HOME}]] — deleted while edited elsewhere"


@pytest.fixture()
def post(client):
    sent = 0

    def post(by: ClientId, *ops, status=200):
        nonlocal sent
        sent += 1
        r = client.post("/api/ops", json={
            "client_id": by, "batch_id": batch_id_of(f"batch_{sent:08d}"),
            "ops": list(ops)})
        assert r.status_code == status, r.text
        return r.json()
    return post


@pytest.fixture()
def authors(seeded_config):
    """(made_by, placed_by) of a block, or None when it has no row."""
    def read(uid: BlockUid):
        con = open_db(seeded_config.db_path)
        try:
            row = con.select_one(
                "SELECT made_by, placed_by FROM block_authors"
                " WHERE uid = ?", (uid,))
        finally:
            con.close()
        return row and (row["made_by"], row["placed_by"])
    return read


def _create(uid: BlockUid, text, parent=None, page=HOME, idx=0):
    return {"op": "create", "uid": uid, "page_title": page,
            "parent_uid": parent, "order_idx": idx, "text": text}


def _write(uid: BlockUid, text, base=None):
    return {"op": "update_text", "uid": uid, "text": text,
            **({} if base is None else {"base_text_hash": text_hash(base)})}


def _delete(uid: BlockUid, unless=None):
    return {"op": "delete", "uid": uid,
            **({} if unless is None else {"copy_unless": unless})}


def _trees(blocks):
    return [(b["text"], _trees(b["children"])) for b in blocks]


def _page(client, title: RawTitle = HOME):
    r = client.get(f"/api/page/{title}")
    return [] if r.status_code == 404 else _trees(r.json()["blocks"])


def _copies(client):
    return [(text, kids) for text, kids
            in _page(client, raw_title_of(title_for_date(date.today())))
            if text.startswith("[[conflict]]")]


def test_a_redo_keeps_a_copy_of_a_line_that_moved_away_with_others_words(
        client, post):
    post(A, _create(N, "list"))
    post(B, _create(TEA, "tea", N))
    post(A, {**_delete(TEA), "base_subtree_hash": subtree_hash(
        [(TEA, "tea")])})
    post(A, _create(TEA, "tea", N))                          # its undo
    post(B, _create(MILK, "milk", TEA))
    # the undo of N is on its way while the other device moves "tea"
    post(B, {"op": "move", "uid": TEA, "parent_uid": None, "order_idx": 0,
             "page_title": AWAY})
    post(A, _delete(N, "made_here"))
    # the redo of N puts back what the undo found under it: refused whole
    post(A, _create(N, "list"), _create(TEA, "tea", N),
         _create(MILK, "milk", TEA), status=400)
    assert _page(client, AWAY) == [("tea", [("milk", [])])]
    assert _copies(client) == []
    post(A, _delete(TEA, "placed_here"))
    assert _page(client, AWAY) == []
    assert _copies(client) == [
        (f"[[conflict]] [[{AWAY}]] — deleted while edited elsewhere",
         [("tea", [("milk", [])])])]


# --- the cases that the web's undo property applies too ---------------------

SHARED_CASES = json.loads((
    Path(__file__).parents[2] / "shared" / "fixtures" / "block_authors.json"
).read_text())["cases"]
UIDS = {"top": N, "low": TEA}


@pytest.fixture()
def play(client, post):
    """Does a shared case's event. Its writes carry no hash, and only
    `write` changes what the block says from the last."""
    texts: dict[BlockUid, list[str]] = {}

    def play(event):
        by, uid = client_id_of(event["by"]), UIDS[event["block"]]
        said = texts.setdefault(uid, [event["block"]])
        match event["does"]:
            case "create":
                post(by, _create(uid, said[-1], UIDS.get(event.get("under"))))
            case "delete":
                post(by, _delete(uid))
            case "move":
                post(by, {"op": "move", "uid": uid, "parent_uid": None,
                          "order_idx": 0, "page_title": AWAY})
            case "write":
                said.append(f"{said[-1]} {len(said)}")
                post(by, _write(uid, said[-1]))
            case "write_same":
                post(by, _write(uid, said[-1]))
            case "write_back":
                said.append(said[-2])
                post(by, _write(uid, said[-1]))
            case "copied_in":
                post(by, _create(MILK, "milk", page=FAR),
                     _write(uid, f"(({MILK}))"))
                assert client.delete(f"/api/page/{FAR}").status_code == 200
            case other:
                raise AssertionError(other)
    return play


@pytest.mark.parametrize("case", SHARED_CASES, ids=lambda c: c["name"])
def test_the_record_of_a_shared_case(post, authors, play, case):
    for event in case["events"]:
        play(event)
    assert {block: authors(UIDS[block]) for block in case["authors"]} == {
        block: (row["made_by"], row["placed_by"])
        for block, row in case["authors"].items()}


@pytest.mark.parametrize("case, delete", [
    pytest.param(case, delete, id="{}: {} by {}".format(
        case["name"], delete["copy_unless"], delete["by"]))
    for case in SHARED_CASES for delete in case["deletes"]])
def test_the_copy_of_a_shared_cases_delete(client, post, play, case, delete):
    for event in case["events"]:
        play(event)
    assert _copies(client) == []
    post(client_id_of(delete["by"]), _delete(N, delete["copy_unless"]))
    assert bool(_copies(client)) == delete["keeps_copy"]


# --- the record, a row of its table each ------------------------------------


def test_a_new_block_is_its_makers(post, authors):
    post(A, _create(N, "list"))
    assert authors(N) == (A, A)


@pytest.mark.parametrize("by, now", [(A, (A, A)), (B, (None, B))])
def test_a_block_put_back_is_placed_by_who_did(post, authors, by, now):
    post(A, _create(N, "list"))
    post(A, _delete(N))
    post(by, _create(N, "list"))
    assert authors(N) == now


@pytest.mark.parametrize("base", [None, "list"], ids=["hashless", "hashed"])
def test_a_write_by_another_client_makes_the_block_shared(
        post, authors, base):
    post(A, _create(N, "list"))
    post(A, _write(N, "list a", base))
    assert authors(N) == (A, A)
    post(B, _write(N, "list b", base and "list a"))
    assert authors(N) == (None, None)
    post(A, _write(N, "list a", base and "list b"))
    assert authors(N) == (None, None)


def test_a_write_that_conflicts_makes_the_block_shared(post, authors):
    post(A, _create(N, "list"))
    post(B, _write(N, "list b", "an older text"))
    assert authors(N) == (None, None)


def test_a_write_keeps_who_placed_the_block(post, authors):
    post(B, _create(N, "list"))
    post(B, _delete(N))
    post(A, _create(N, "list"))
    post(A, _write(N, "list a", "list"))
    assert authors(N) == (None, A)


@pytest.mark.parametrize("base", [None, "list", "an older text"],
                         ids=["hashless", "hashed", "stale"])
def test_a_write_of_the_same_text_changes_nothing(post, authors, base):
    post(A, _create(N, "list"))
    post(B, _write(N, "list", base))
    assert authors(N) == (A, A)


@pytest.mark.parametrize("op", [
    {"op": "move", "uid": N, "parent_uid": None, "order_idx": 3,
     "page_title": AWAY},
    {"op": "set_heading", "uid": N, "heading": 2},
    {"op": "set_view_type", "uid": N, "view_type": "numbered"},
    {"op": "set_collapsed", "uid": N, "collapsed": True},
], ids=lambda op: op["op"])
def test_what_leaves_the_text_leaves_the_record(post, authors, op):
    post(A, _create(N, "list"))
    post(B, op)
    assert authors(N) == (A, A)


def test_a_rename_and_a_page_delete_that_unlinks_leave_the_record(
        client, post, authors):
    post(A, _create(N, "see [[Oat]] and [[Far]]"))
    r = client.post("/api/page/Oat/rename", json={"new_title": "Oats"})
    assert r.status_code == 200, r.text
    assert client.delete("/api/page/Far").status_code == 200
    assert _page(client) == [("see [[Oats]] and Far", [])]
    assert authors(N) == (A, A)


def test_an_asset_delete_leaves_the_record(client, post, authors):
    r = client.post("/api/assets", files={
        "file": ("notes.txt", b"hello", "text/plain")})
    assert r.status_code == 200, r.text
    url = r.json()["url"]
    post(A, _create(N, f"list [notes.txt]({url}) here"))
    assert client.delete(f"/api/assets/{url.split('/')[2]}").status_code == 200
    assert url not in _page(client)[0][0]
    assert authors(N) == (A, A)


def test_text_that_a_page_delete_copies_in_makes_the_block_shared(
        client, post, authors):
    post(B, _create(MILK, "their words", page=FAR))
    post(A, _create(N, f"see (({MILK}))"), _create(TEA, "tea", idx=1))
    assert client.delete(f"/api/page/{FAR}").status_code == 200
    assert _page(client) == [("see their words", []), ("tea", [])]
    assert authors(N) == (None, None)
    assert authors(TEA) == (A, A)
    # their own block is gone, so this is the last of them
    post(A, _delete(N, "made_here"))
    assert _copies(client) == [(DELETED, [("see their words", [])])]


def test_an_edit_that_copies_a_deleted_blocks_text_in_makes_it_shared(
        client, post, authors):
    ref = f"see (({MILK}))"
    post(B, _create(MILK, "their words", page=FAR))
    post(A, _create(N, ref))
    assert client.delete(f"/api/page/{FAR}").status_code == 200
    # put back by a tab that has not heard of the page's delete
    post(A, _delete(N))
    post(A, _create(N, ref), _write(N, "typed"))
    assert authors(N) == (None, A)
    post(A, _write(N, f"{ref} again", ref))
    assert _page(client) == [("see their words again", [])]
    assert authors(N) == (None, None)


@pytest.mark.parametrize("route", ["op", "parent", "page"])
def test_a_deleted_block_keeps_its_row_and_an_older_one_gets_one(
        client, post, authors, seeded_config, route):
    con = open_db(seeded_config.db_path)
    try:
        con.execute("INSERT INTO pages(title) VALUES (?)", (HOME,))
        con.execute(
            "INSERT INTO blocks(uid, page_id, parent_uid, order_idx, text)"
            " SELECT ?, id, NULL, 0, 'older' FROM pages WHERE title = ?",
            (TEA, HOME))
        con.commit()
    finally:
        con.close()
    post(A, _create(N, "list", TEA))
    assert (authors(TEA), authors(N)) == (None, (A, A))
    if route == "page":
        assert client.delete(f"/api/page/{HOME}").status_code == 200
    else:
        if route == "op":
            post(A, _delete(N))
        post(A, _delete(TEA))
    assert (authors(TEA), authors(N)) == ((None, None), (A, A))
    # so an undo that puts it back does not look like making it
    post(A, _create(TEA, "older"))
    assert authors(TEA) == (None, A)


def test_an_op_that_is_skipped_changes_nothing(post, authors):
    post(A, _create(N, "list"))
    post(A, _delete(N))
    ack = post(B, _write(N, "list b"), _create(TEA, "tea", MILK),
               _delete(N, "placed_here"))
    assert [s["index"] for s in ack["skipped"]] == [0, 1, 2]
    assert authors(N) == (A, A)
    assert authors(TEA) is None


def test_a_refused_batch_changes_nothing(post, authors):
    post(A, _create(N, "list"))
    post(B, _write(N, "list b"), _create(TEA, "tea"), _delete(N),
         _create(TEA, "again"), status=400)
    assert authors(N) == (A, A)
    assert authors(TEA) is None


# --- the delete --------------------------------------------------------------


@pytest.mark.parametrize("unless", ["made_here", "placed_here"])
def test_a_replayed_delete_of_ones_own_words_keeps_no_copy(
        client, post, unless):
    post(A, _create(N, "list"), _create(TEA, "tea", N))
    post(A, _write(TEA, "green tea", "tea"))
    post(A, _delete(N, unless))
    assert _page(client) == [] and _copies(client) == []


@pytest.mark.parametrize("theirs, kept", [
    (_create(MILK, "milk", TEA), ("list", [("tea", [("milk", [])])])),
    (_write(TEA, "their tea", "tea"), ("list", [("their tea", [])])),
    (_write(N, "their list"), ("their list", [("tea", [])])),
], ids=["child", "text below", "text"])
@pytest.mark.parametrize("unless", ["made_here", "placed_here"])
def test_a_replayed_delete_keeps_a_copy_of_all_when_any_is_anothers(
        client, post, unless, theirs, kept):
    post(A, _create(N, "list"), _create(TEA, "tea", N))
    post(B, theirs)
    post(A, _delete(N, unless))
    assert _page(client) == []
    assert _copies(client) == [(DELETED, [kept])]


def test_made_here_asks_who_made_it_and_placed_here_who_put_it_back(
        client, post):
    post(B, _create(N, "their list"))
    post(A, _delete(N))
    post(A, _create(N, "their list"))
    post(A, _delete(N, "placed_here"))
    assert _copies(client) == []
    post(A, _create(N, "their list"))
    post(A, _delete(N, "made_here"))
    assert _copies(client) == [(DELETED, [("their list", [])])]


def test_a_block_older_than_the_record_is_nobodys(client, post):
    post(A, _delete(uid_of("uid_b2"), "placed_here"))
    assert _copies(client) == [
        ("[[conflict]] [[Machine Learning]] — deleted while edited elsewhere",
         [("Papers", [("[[Attention Is All You Need]] is a [[Paper]]",
                       [])])])]


def test_a_hash_beside_it_is_not_read(client, post):
    post(A, _create(N, "list"))
    post(A, {**_delete(N, "made_here"),
             "base_subtree_hash": text_hash("anything")})
    assert _copies(client) == []
    post(B, _create(N, "list"))
    post(A, {**_delete(N, "made_here"),
             "base_subtree_hash": subtree_hash([(N, "list")])})
    assert _copies(client) == [(DELETED, [("list", [])])]


def test_a_database_from_before_the_record_gets_it(seeded_config):
    con = open_db(seeded_config.db_path)
    try:
        con.execute("DROP TRIGGER blocks_authors_ad")
        con.execute("DROP TABLE block_authors")
        con.commit()
    finally:
        con.close()
    init_db(seeded_config.db_path)
    con = open_db(seeded_config.db_path)
    try:
        assert con.select("SELECT uid FROM block_authors") == []
        con.execute("DELETE FROM blocks WHERE uid = 'uid_b1'")
        assert con.select("SELECT * FROM block_authors") == [
            {"uid": "uid_b1", "made_by": None, "placed_by": None}]
    finally:
        con.close()
