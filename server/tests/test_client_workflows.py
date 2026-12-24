"""`pkm.client.workflows.apply_batch` fetches exactly the pages a delete
needs -- reusing a page the batch already fetched for `referenced_pages`,
and otherwise costing one `GET /api/block/{uid}` plus one page fetch per
page a delete's block turns out to live on, not one `get_block` per
deleted uid. These tests pin the fetch counts a raw `pkm batch` never
did: see `_delete_subtrees` in `pkm.client.workflows`. A `mark` costs one
`GET /api/block-refs` per 50 blocks marked."""
from collections.abc import Sequence
from datetime import date
from functools import partial

import pytest

from pkm.client.core import ApiError
from pkm.client import workflows
from pkm.batch import BatchItemError
from pkm.contracts.ops import (BatchId, BlockUid, DeleteOp, ExpectedBlock,
                               UpdateTextOp, subtree_hash, text_hash)
from pkm.contracts.responses import walk_blocks
from pkm.planning import BuildError
from pkm.server.db import open_db
from pkm.test_data.ids import (batch_id_of, malformed_uid, raw_title_of,
                               uid_of)
from pkm.todo import NO_DATE, NO_TOPIC, parse_when

_TODAY = date(2026, 12, 23)
apply_batch = partial(workflows.apply_batch, today=_TODAY)
edit_block = partial(workflows.edit_block, today=_TODAY)
save_blocks = partial(workflows.save_blocks, today=_TODAY)


def _spy(monkeypatch, pkm_client, name):
    """Wrap `pkm_client`'s `name` method with a call-recording proxy that
    still delegates to the real implementation."""
    calls: list = []
    real = getattr(pkm_client, name)

    def _wrapped(*args, **kwargs):
        calls.append(args)
        return real(*args, **kwargs)

    monkeypatch.setattr(pkm_client, name, _wrapped)
    return calls


def _seed_leaves(pkm_client, page: str, uids: Sequence[BlockUid], batch_id: BatchId):
    pkm_client.post_ops([
        {"op": "create", "uid": uid, "page_title": page, "parent_uid": None,
         "order_idx": i, "text": f"leaf text {uid}"}
        for i, uid in enumerate(uids)
    ], batch_id=batch_id)


def test_no_deletes_fetches_no_blocks(pkm_client, monkeypatch):
    get_block_calls = _spy(monkeypatch, pkm_client, "get_block")
    get_page_blocks_calls = _spy(monkeypatch, pkm_client, "get_page_blocks")

    ack = apply_batch(pkm_client, [
        {"command": "create", "params": {"page": "AI", "text": "hello"}},
    ])

    assert ack.skipped == []
    assert get_block_calls == []
    assert get_page_blocks_calls == [("AI",)]


def test_alias_only_deletes_fetch_nothing_extra(pkm_client, monkeypatch):
    get_block_calls = _spy(monkeypatch, pkm_client, "get_block")
    get_page_blocks_calls = _spy(monkeypatch, pkm_client, "get_page_blocks")

    ack = apply_batch(pkm_client, [
        {"command": "create",
         "params": {"page": "AI", "text": "parent", "as": "p"}},
        {"command": "delete", "params": {"uid": "{{p}}"}},
    ])

    assert ack.skipped == []
    assert get_block_calls == []
    assert get_page_blocks_calls == [("AI",)]


def test_n_deletes_on_one_unreferenced_page_cost_one_fetch_each(
        pkm_client, monkeypatch):
    uids = [uid_of(f"delfetch0{i}") for i in range(5)]
    _seed_leaves(pkm_client, "Delete Fetch Page", uids, batch_id_of("seed-fetch-page"))

    get_block_calls = _spy(monkeypatch, pkm_client, "get_block")
    get_page_blocks_calls = _spy(monkeypatch, pkm_client, "get_page_blocks")
    post_ops_calls = _spy(monkeypatch, pkm_client, "post_ops")

    ack = apply_batch(pkm_client, [
        {"command": "delete", "params": {"uid": uid}} for uid in uids
    ])

    assert ack.skipped == []
    assert len(get_block_calls) == 1
    assert len(get_page_blocks_calls) == 1

    [(sent_ops,)] = post_ops_calls
    deletes = {op.uid: op for op in sent_ops if isinstance(op, DeleteOp)}
    assert set(deletes) == set(uids)
    for uid in uids:
        expected = subtree_hash([(uid, f"leaf text {uid}")])
        assert deletes[uid].base_subtree_hash == expected


def test_deletes_on_a_page_the_batch_also_references_cost_nothing_extra(
        pkm_client, monkeypatch):
    # uid_b6 lives on the seeded "AI" page; a create on that same page
    # already fetches it for `referenced_pages`.
    get_block_calls = _spy(monkeypatch, pkm_client, "get_block")
    get_page_blocks_calls = _spy(monkeypatch, pkm_client, "get_page_blocks")

    ack = apply_batch(pkm_client, [
        {"command": "create", "params": {"page": "AI", "text": "companion"}},
        {"command": "delete", "params": {"uid": "uid_b6"}},
    ])

    assert ack.skipped == []
    assert get_block_calls == []
    assert get_page_blocks_calls == [("AI",)]


def test_a_404_uid_is_skipped_and_unhashed(pkm_client, monkeypatch):
    get_block_calls = _spy(monkeypatch, pkm_client, "get_block")

    ack = apply_batch(pkm_client, [
        {"command": "delete", "params": {"uid": "does-not-exist1"}},
    ])

    assert len(ack.skipped) == 1
    assert ack.skipped[0].uid == "does-not-exist1"
    assert len(get_block_calls) == 1


def test_a_non_404_get_block_error_propagates(pkm_client, monkeypatch):
    def _broken_get_block(uid: BlockUid):
        raise ApiError(503, "unavailable")

    monkeypatch.setattr(pkm_client, "get_block", _broken_get_block)

    with pytest.raises(ApiError) as exc:
        apply_batch(pkm_client, [
            {"command": "delete", "params": {"uid": "unreached-uid1"}},
        ])
    assert exc.value.status == 503


def _text_expect(uid: BlockUid, text: str) -> ExpectedBlock:
    return ExpectedBlock(uid=uid, kind="text", shown_hash=text_hash(text))


def test_edit_block_sends_expect_and_a_mismatch_writes_nothing(pkm_client):
    uid = uid_of("expect-edit")
    _seed_leaves(pkm_client, "Expect", [uid], batch_id_of("expect-seed"))
    stored = f"leaf text {uid}"
    with pytest.raises(ApiError) as exc:
        edit_block(pkm_client, uid, text="new",
                   expect=[_text_expect(uid, "something else")])
    assert exc.value.status == 412
    assert pkm_client.get_block(uid).block.text == stored
    edit_block(pkm_client, uid, text="new",
               expect=[_text_expect(uid, stored)])
    assert pkm_client.get_block(uid).block.text == "new"


def test_apply_batch_sends_expect(pkm_client):
    uid = uid_of("expect-batch")
    _seed_leaves(pkm_client, "ExpectB", [uid], batch_id_of("expect-bseed"))
    commands = [{"command": "create",
                 "params": {"page": "ExpectB", "text": "made"}}]
    with pytest.raises(ApiError) as exc:
        apply_batch(pkm_client, commands,
                    expect=[_text_expect(uid, "something else")])
    assert exc.value.status == 412
    blocks, _ = pkm_client.get_page_blocks("ExpectB")
    assert [b.text for b in blocks] == [f"leaf text {uid}"]
    apply_batch(pkm_client, commands,
                expect=[_text_expect(uid, f"leaf text {uid}")])
    blocks, _ = pkm_client.get_page_blocks("ExpectB")
    assert len(blocks) == 2


def test_edit_block_guards_a_status_and_date_change(pkm_client, monkeypatch):
    uid = uid_of("todo-guard1")
    _seed_leaves(pkm_client, "Todo Guard", [uid], batch_id_of("todo-guard"))
    sent = _spy(monkeypatch, pkm_client, "post_ops")
    edit_block(pkm_client, uid, mark="WAITING", due=date(2026, 12, 25))
    read = f"leaf text {uid}"
    assert sent == [([UpdateTextOp(
        op="update_text", uid=uid,
        text=f"{{{{WAITING | due: 2026-12-25}}}} {read}",
        base_text_hash=text_hash(read),
        page_title=raw_title_of("Todo Guard"))],)]


@pytest.mark.usefixtures("no_requests")
def test_a_date_with_nothing_to_date_is_refused_before_any_request(
        pkm_client):
    # clearing a date is a change too, so NO_DATE is refused as a date is
    for due in (date(2026, 12, 25), NO_DATE):
        with pytest.raises(ValueError, match="exactly one"):
            edit_block(pkm_client, uid_of("uid_b6"), text="x", due=due)
        with pytest.raises(ValueError, match="todo"):
            save_blocks(pkm_client, "x", due=due)


@pytest.mark.usefixtures("no_requests")
def test_a_topic_with_no_todo_to_hold_it_is_refused_before_any_request(
        pkm_client):
    for topic in ("Work", NO_TOPIC):
        with pytest.raises(ValueError, match="exactly one"):
            edit_block(pkm_client, uid_of("uid_b6"), text="x", topic=topic)
        with pytest.raises(ValueError, match="topic needs todo"):
            save_blocks(pkm_client, "x", topic=topic)


@pytest.mark.parametrize("status, page", [
    ("open", None), ("waiting", None), ("done", None), ("todo", "TODO")])
def test_a_todo_list_is_read_whole_and_filtered_here(
        pkm_client, monkeypatch, status, page):
    asked = []
    real = pkm_client.todos

    def _todos(**kw):
        asked.append(kw)
        return real(**kw)

    monkeypatch.setattr(pkm_client, "todos", _todos)
    workflows.list_todos(pkm_client, page=page, status=status)
    assert asked == [{"status": "open"}, {"status": "done"}]


def test_a_padded_page_title_is_read_as_the_server_reads_it(
        pkm_client, monkeypatch):
    _seed_leaves(pkm_client, "Shed Jobs", [uid_of("padded001")],
                 batch_id_of("padded-page"))
    edit_block(pkm_client, uid_of("padded001"), mark="TODO")
    for page in ("Shed Jobs", "Shed\t Jobs\n", " Shed Jobs", "Shed Jobs "):
        listed = workflows.list_todos(pkm_client, page=page)
        assert listed.payload == pkm_client.todos(page=page), page
        for plain_space in (True, False):
            monkeypatch.setattr(
                pkm_client, "plain_space_title_canonicalization",
                lambda answer=plain_space: answer)
            found = workflows.list_todos(pkm_client, page=page).payload.total
            assert found == (plain_space or page.strip(" ") == page), page
        monkeypatch.undo()


def test_a_todo_list_knows_the_topics_its_filters_would_lose(pkm_client):
    _seed_leaves(pkm_client, "TODO", [uid_of("topiclead1")],
                 batch_id_of("topic-lead"))
    edit_block(pkm_client, uid_of("topiclead1"), mark="TODO", topic="Home")
    pkm_client.post_ops([{
        "op": "create", "uid": "topicwait1", "page_title": "TODO",
        "parent_uid": "topiclead1", "order_idx": 0,
        "text": "{{WAITING}} x"}], batch_id="topic-wait")
    listed = workflows.list_todos(
        pkm_client, status="waiting", topic="home",
        when=parse_when("none", date(2026, 12, 23)))
    (group,) = listed.payload.groups
    assert [i.uid for i in group.items] == ["topicwait1"]
    assert listed.payload.total == 1
    assert listed.topics[uid_of("topicwait1")] == "Home"


def _seed_todos(pkm_client, rows: Sequence[tuple[str, str, str | None, str]],
                batch: str) -> None:
    """Todos as (page, uid, parent, text)."""
    pkm_client.post_ops([
        {"op": "create", "uid": uid, "page_title": page, "parent_uid": parent,
         "order_idx": i, "text": text}
        for i, (page, uid, parent, text) in enumerate(rows)],
        batch_id=batch_id_of(batch))


@pytest.mark.parametrize("status", ["open", "todo"])
def test_a_finished_todo_passes_a_topic_to_the_open_ones_under_it(
        pkm_client, status):
    _seed_todos(pkm_client, [
        ("TODO", "finished01", None, "{{DONE | topic: Garden}} dug"),
        ("TODO", "underdone1", "finished01", "{{TODO}} rake"),
        ("TODO", "openlead01", None, "{{TODO | topic: Home}} lead"),
        ("TODO", "finished02", "openlead01", "{{DONE}} did"),
        ("TODO", "underdone2", "finished02", "{{TODO}} loose"),
    ], "finished-parents")
    listed = workflows.list_todos(pkm_client, status=status)
    assert {i.uid: listed.topics[i.uid] for g in listed.payload.groups
            for i in g.items} == {
        "underdone1": "Garden", "openlead01": "Home", "underdone2": "Home"}
    garden = workflows.list_todos(pkm_client, status=status, topic="garden")
    assert [i.uid for g in garden.payload.groups for i in g.items] == [
        "underdone1"]


@pytest.mark.parametrize("status, tag", [
    ("open", "openspell1"), ("done", "donespell1")])
def test_a_topic_is_spelled_as_on_the_first_page_whatever_the_status(
        pkm_client, status, tag):
    _seed_todos(pkm_client, [
        ("Zoo Trips", "openspell1", None, "{{TODO | topic: work}} x"),
        ("Allotment", "donespell1", None, "{{DONE | topic: WORK}} x"),
    ], "spellings")
    listed = workflows.list_todos(pkm_client, status=status)
    assert listed.topics[uid_of(tag)] == "WORK"


def _requests(monkeypatch, pkm_client) -> list[tuple[str, str]]:
    """(method, path) of every request `pkm_client` sends from here on."""
    sent: list[tuple[str, str]] = []
    real = pkm_client._http.request

    def _wrapped(method, path, **kw):
        sent.append((method, path))
        return real(method, path, **kw)

    monkeypatch.setattr(pkm_client._http, "request", _wrapped)
    return sent


def _texts(pkm_client, page: str) -> list[str]:
    return [b.text for b in pkm_client.get_page_blocks(page)[0]]


def _conflicts(config) -> int:
    """How many conflict headers the server has made."""
    con = open_db(config.db_path)
    try:
        row = con.select_one("SELECT count(*) AS n FROM conflict_headers")
        assert row is not None
        return row["n"]
    finally:
        con.close()


@pytest.mark.parametrize("n, reads", [(3, 1), (50, 1), (51, 2)])
def test_marks_read_their_blocks_fifty_at_a_time(pkm_client, monkeypatch,
                                                 n, reads):
    uids = [uid_of(f"markme{i:04d}") for i in range(n)]
    _seed_leaves(pkm_client, "Marks", uids, batch_id_of("marks-seed"))
    posted = _spy(monkeypatch, pkm_client, "post_ops")
    sent = _requests(monkeypatch, pkm_client)

    ack = apply_batch(pkm_client, [
        {"command": "mark", "params": {"uid": uid, "mark": "DOING"}}
        for uid in uids])

    assert ack.skipped == []
    assert sent == [("GET", "/api/block-refs")] * reads + [
        ("POST", "/api/ops")]
    marked = [f"{{{{DOING | due: 2026-12-23}}}} leaf text {u}" for u in uids]
    assert posted == [([UpdateTextOp(
        op="update_text", uid=uid, text=text,
        base_text_hash=text_hash(f"leaf text {uid}"),
        page_title=raw_title_of("Marks"))
        for uid, text in zip(uids, marked)],)]
    assert _texts(pkm_client, "Marks") == marked


def test_a_mark_after_an_update_and_on_an_alias_leaves_no_conflict_copy(
        pkm_client, seeded_config, monkeypatch):
    uid = uid_of("markupd001")
    _seed_leaves(pkm_client, "Marks", [uid], batch_id_of("marks-seed"))
    reads = _spy(monkeypatch, pkm_client, "block_texts")
    ack = apply_batch(pkm_client, [
        {"command": "update", "params": {"uid": uid, "text": "# rewritten"}},
        {"command": "mark", "params": {"uid": uid, "mark": "WAITING",
                                       "due": "none"}},
        {"command": "todo", "params": {"page": "Marks", "text": "## fresh",
                                       "as": "a"}},
        {"command": "mark", "params": {"uid": "{{a}}", "due": "friday"}},
        {"command": "mark", "params": {"uid": "{{a}}", "mark": "DOING"}}])
    assert ack.skipped == []
    assert reads == [([uid],)]
    blocks, _ = pkm_client.get_page_blocks("Marks")
    assert [(b.text, b.heading) for b in blocks] == [
        ("{{WAITING}} rewritten", 1),
        ("{{DOING | due: 2026-12-25}} fresh", 2)]
    assert _conflicts(seeded_config) == 0


def test_an_alias_only_mark_reads_no_blocks(pkm_client, monkeypatch):
    sent = _requests(monkeypatch, pkm_client)
    apply_batch(pkm_client, [
        {"command": "create", "params": {"page": "AI", "text": "x",
                                         "as": "a"}},
        {"command": "mark", "params": {"uid": "{{a}}", "mark": "DONE"}}])
    assert [m for m, path in sent if "block-refs" in path] == []


def test_a_mark_on_no_block_writes_nothing(pkm_client, monkeypatch):
    posted = _spy(monkeypatch, pkm_client, "post_ops")
    with pytest.raises(BatchItemError) as caught:
        apply_batch(pkm_client, [
            {"command": "mark", "params": {"uid": "uid_b6", "mark": "DONE"}},
            {"command": "mark",
             "params": {"uid": "nosuchuid1", "mark": "DONE"}}])
    assert caught.value.index == 1
    assert caught.value.problem == 'params.uid: no block has uid "nosuchuid1"'
    assert posted == []


_BAD_UIDS = pytest.mark.parametrize(("bad", "problem"), [
    ("^uid_b6", 'malformed uid "^uid_b6": drop the ^'),
    ("uid_b6,uid_b5", 'malformed uid "uid_b6,uid_b5"'),
    ("^b6", 'malformed uid "^b6"')])


@_BAD_UIDS
@pytest.mark.parametrize("change", [{"text": "x"}, {"mark": "DONE"}])
@pytest.mark.usefixtures("no_requests")
def test_an_edit_of_a_malformed_uid_is_refused_before_any_request(
        pkm_client, change, bad, problem):
    with pytest.raises(BuildError) as caught:
        edit_block(pkm_client, malformed_uid(bad), **change)
    assert str(caught.value) == problem


@_BAD_UIDS
@pytest.mark.parametrize(("command", "params"), [
    ("mark", {"mark": "DONE"}), ("delete", {}), ("move", {"page": "AI"}),
    ("update", {"text": "x"})])
@pytest.mark.usefixtures("no_requests")
def test_a_batch_naming_a_malformed_uid_is_refused_before_any_request(
        pkm_client, command, params, bad, problem):
    with pytest.raises(BatchItemError) as caught:
        apply_batch(pkm_client, [
            {"command": "create", "params": {"page": "AI", "text": "x"}},
            {"command": command, "params": {"uid": bad, **params}},
            {"command": "delete", "params": {"uid": "uid_b6"}}])
    assert caught.value.index == 1
    assert caught.value.problem == f"params.uid: {problem}"


@pytest.mark.parametrize("change", [{}, {"mark": "LATER"}, {"due": "soon"}])
@pytest.mark.usefixtures("no_requests")
def test_a_malformed_mark_is_refused_before_any_request(pkm_client, change):
    with pytest.raises(BatchItemError):
        apply_batch(pkm_client, [
            {"command": "create", "params": {"page": "AI", "text": "x"}},
            {"command": "mark", "params": {"uid": "uid_b6", **change}}])


@pytest.mark.parametrize("last", [
    {"command": "mark", "params": {"uid": "markdel002", "mark": "DONE"}},
    {"command": "update", "params": {"uid": "markdel002",
                                     "text": "{{DONE}} child"}}],
    ids=["mark", "update"])
@pytest.mark.parametrize("deleted", ["markdel001", "markdel002"])
def test_a_mark_after_a_delete_is_skipped_as_an_update_is(
        pkm_client, deleted, last):
    # deleting the parent takes the child with it
    _seed_leaves(pkm_client, "Marks", [uid_of("markdel001")],
                 batch_id_of("marks-seed"))
    pkm_client.post_ops([
        {"op": "create", "uid": "markdel002", "page_title": "Marks",
         "parent_uid": "markdel001", "order_idx": 0, "text": "child"}],
        batch_id=batch_id_of("marks-child"))
    ack = apply_batch(pkm_client, [
        {"command": "delete", "params": {"uid": deleted}}, last])
    (text,) = [skip for skip in ack.skipped if skip.op == "update_text"]
    assert (text.uid, text.reason) == ("markdel002", "block_not_found")
    # what it would have written is kept, not lost
    assert text.note_page is not None
    notes = walk_blocks(pkm_client.get_page_blocks(text.note_page)[0])
    assert "{{DONE}} child" in [b.text for b in notes]


def _edit_between_reads(monkeypatch, pkm_client, uid: BlockUid,
                        text: str) -> list[str]:
    """Another device writes `text` to `uid` once, after the first of the
    marks read and the page read, whichever the batch makes first. Returns
    the paths requested, with "edit" where it landed."""
    log: list[str] = []
    real = pkm_client._http.request

    def _wrapped(method, path, **kw):
        response = real(method, path, **kw)
        log.append(path)
        if "edit" not in log and path.startswith(("/api/block-refs",
                                                  "/api/page/")):
            log.append("edit")
            r = real("POST", "/api/ops", headers=pkm_client._headers, json={
                "client_id": "other", "batch_id": "other-device",
                "ops": [{"op": "update_text", "uid": uid, "text": text}]})
            assert r.status_code == 200
        return response

    monkeypatch.setattr(pkm_client._http, "request", _wrapped)
    return log


def _under_a_conflict_header(config, text: str) -> bool:
    """Whether a block holding `text` sits somewhere under a conflict
    header."""
    con = open_db(config.db_path)
    try:
        for row in con.select("SELECT parent_uid FROM blocks WHERE text = ?",
                              (text,)):
            above = row["parent_uid"]
            while above is not None:
                parent = con.select_one(
                    "SELECT text, parent_uid FROM blocks WHERE uid = ?",
                    (above,))
                assert parent is not None
                if parent["text"].startswith("[[conflict]]"):
                    return True
                above = parent["parent_uid"]
        return False
    finally:
        con.close()


@pytest.mark.parametrize("first", ["mark", "delete"])
@pytest.mark.parametrize("deleted", ["markrace01", "markrace02"],
                         ids=["parent", "itself"])
@pytest.mark.parametrize("named", [True, False],
                         ids=["page-named", "page-fetched"])
def test_an_edit_between_a_batchs_reads_survives_its_mark_and_delete(
        pkm_client, seeded_config, monkeypatch, named, deleted, first):
    uid = uid_of("markrace02")
    pkm_client.post_ops([
        {"op": "create", "uid": "markrace01", "page_title": "Race",
         "parent_uid": None, "order_idx": 0, "text": "parent"},
        {"op": "create", "uid": uid, "page_title": "Race",
         "parent_uid": "markrace01", "order_idx": 0, "text": "child"}],
        batch_id=batch_id_of("race-seed"))
    both = [{"command": "mark", "params": {"uid": uid, "mark": "DONE"}},
            {"command": "delete", "params": {"uid": deleted}}]
    commands = both if first == "mark" else both[::-1]
    if named:
        commands = [{"command": "create", "params": {
            "page": "Race", "text": "companion"}}, *commands]
    log = _edit_between_reads(monkeypatch, pkm_client, uid,
                              "typed on the iPad")
    apply_batch(pkm_client, commands)
    # one read before the edit and the other after it, whatever their order
    at = log.index("edit")
    kinds = [path.split("/")[2] for path in log[:at] + log[at + 1:]
             if path != "/api/ops"]
    assert {"block-refs", "page"} <= set(kinds)
    assert _under_a_conflict_header(seeded_config, "typed on the iPad")


def _seed_two_trees(pkm_client) -> None:
    """On Moves: movehostX > movekidX1 > movelowX1, and movehostY >
    movekidY1. On Elsewhere: moveblockB > movekidB1. Each text is its
    uid."""
    pkm_client.post_ops([
        {"op": "create", "uid": uid, "page_title": page, "parent_uid": parent,
         "order_idx": i, "text": uid}
        for i, (uid, page, parent) in enumerate([
            ("movehostX", "Moves", None), ("movekidX1", "Moves", "movehostX"),
            ("movelowX1", "Moves", "movekidX1"),
            ("movehostY", "Moves", None), ("movekidY1", "Moves", "movehostY"),
            ("moveblockB", "Elsewhere", None),
            ("movekidB1", "Elsewhere", "moveblockB")])],
        batch_id=batch_id_of("two-trees"))


def _move(spec: str, parent: str | None = None) -> dict:
    return {"command": "move", "params": {"uid": spec, "page": "Moves",
                                          "parent": parent}}


def _delete(spec: str) -> dict:
    return {"command": "delete", "params": {"uid": spec}}


def _edit_before(monkeypatch, pkm_client, edited: str, text: str,
                 before: str, *also: dict) -> None:
    """Another device writes `text` to `edited` and sends the ops `also`, once,
    just before the batch's first request to a path starting with
    `before`."""
    done: list[str] = []
    real = pkm_client._http.request

    def _wrapped(method, path, **kw):
        if not done and path.startswith(before):
            done.append(path)
            r = real("POST", "/api/ops", headers=pkm_client._headers, json={
                "client_id": "other", "batch_id": "other-device",
                "ops": [{"op": "update_text", "uid": edited, "text": text},
                        *also]})
            assert r.status_code == 200
        return real(method, path, **kw)

    monkeypatch.setattr(pkm_client._http, "request", _wrapped)


_MARK_B = {"command": "mark", "params": {"uid": "moveblockB",
                                         "mark": "DONE"}}
_CREATE_A = {"command": "create", "params": {"page": "Moves", "text": "made",
                                             "as": "a"}}


@pytest.mark.parametrize("commands, edited, before", [
    ([_move("moveblockB", "((movehostX))"), _delete("movehostX"), _MARK_B],
     "moveblockB", "/api/page/"),
    ([_move("moveblockB", "((movehostX))"), _delete("movehostX"), _MARK_B],
     "moveblockB", "/api/ops"),
    ([_move("moveblockB", "((movehostX))"), _delete("movehostX")],
     "moveblockB", "/api/ops"),
    ([_move("moveblockB", "((movehostX))"), _delete("movehostX")],
     "movekidB1", "/api/ops"),
    ([_move("moveblockB", "((movehostX))"), _delete("movehostX")],
     "movekidX1", "/api/ops"),
    ([_CREATE_A, _move("moveblockB", "{{a}}"), _delete("{{a}}")],
     "movekidB1", "/api/ops"),
    ([_CREATE_A, _move("{{a}}", "((movehostX))"),
      _move("moveblockB", "{{a}}"), _delete("movehostX")],
     "movekidB1", "/api/ops"),
    ([_move("movehostX", "((movekidY1))"), _delete("movehostX"),
      _delete("movehostY")], "movekidX1", "/api/ops"),
], ids=["marked-between-reads", "marked", "moved-block", "its-child",
        "the-hosts-child", "into-a-created-block", "through-a-created-block",
        "moved-host"])
def test_an_edit_to_a_block_moved_into_a_deleted_one_survives(
        pkm_client, seeded_config, monkeypatch, commands, edited, before):
    _seed_two_trees(pkm_client)
    _edit_before(monkeypatch, pkm_client, edited, "typed on the iPad", before)
    apply_batch(pkm_client, commands)
    assert _under_a_conflict_header(seeded_config, "typed on the iPad")


def test_an_edit_to_a_block_rescued_from_a_deleted_parent_survives(
        pkm_client, seeded_config, monkeypatch):
    _seed_two_trees(pkm_client)
    _edit_before(monkeypatch, pkm_client, "movekidX1", "typed on the iPad",
                 "/api/ops", {"op": "move", "uid": "movekidX1",
                              "parent_uid": None, "order_idx": 9})
    ack = apply_batch(pkm_client, [_delete("movehostX"),
                                   _delete("movekidX1")])
    assert ack.skipped == []
    assert _under_a_conflict_header(seeded_config, "typed on the iPad")


# The create's parent goes with movehostX, so the server skips the create and
# the move under it, unless another device takes the parent out first.
_CREATE_UNDER_A_DELETED_PARENT = [
    _delete("movehostX"),
    {"command": "create", "params": {"page": "Moves", "text": "made",
                                     "parent": "((movekidX1))", "as": "a"}}]


def test_an_edit_to_a_block_moved_under_a_create_that_may_be_skipped_survives(
        pkm_client, seeded_config, monkeypatch):
    _seed_two_trees(pkm_client)
    _edit_before(monkeypatch, pkm_client, "moveblockB", "typed on the iPad",
                 "/api/ops", {"op": "move", "uid": "movekidX1",
                              "parent_uid": None, "order_idx": 9})
    ack = apply_batch(pkm_client, [*_CREATE_UNDER_A_DELETED_PARENT,
                                   _move("moveblockB", "{{a}}"),
                                   _delete("{{a}}")])
    assert ack.skipped == []
    assert _under_a_conflict_header(seeded_config, "typed on the iPad")


@pytest.mark.parametrize("commands, skipped", [
    ([_move("moveblockB", "((movehostX))"), _delete("movehostX")], []),
    # the server skips a move under the block itself or one below it
    ([_move("movehostX", "((movekidX1))"), _delete("movehostX")], ["cycle"]),
    ([_move("movekidX1", "((movelowX1))"), _delete("movelowX1"),
      _delete("movehostX")], ["cycle"]),
    # a parent the batch has deleted: the moved block stays where it was
    ([_delete("movekidY1"), _move("movekidX1", "((movekidY1))"),
      _delete("movehostX")], ["parent_not_found"]),
    ([_CREATE_A, _move("{{a}}", "((movehostX))"), _delete("movehostX")], []),
    ([_move("movekidY1", "((movekidX1))"), _delete("movekidX1"),
      _delete("movehostX"), _delete("movehostY")], []),
    ([_move("movekidX1", "((movehostY))"), _delete("movehostX"),
      _delete("movehostY")], []),
    # movekidY1 stays under movehostY, whose delete must still count it
    ([*_CREATE_UNDER_A_DELETED_PARENT, _move("movekidY1", "{{a}}"),
      _delete("{{a}}"), _delete("movehostY")],
     ["parent_not_found", "parent_not_found", "block_not_found"]),
], ids=["moved-in", "cycle", "cycle-below", "gone-parent",
        "created-then-moved-in", "overlapping", "moved-between-two",
        "under-a-skipped-create"])
def test_a_move_and_delete_nobody_raced_makes_no_copy(
        pkm_client, seeded_config, commands, skipped):
    _seed_two_trees(pkm_client)
    ack = apply_batch(pkm_client, commands)
    assert [skip.reason for skip in ack.skipped] == skipped
    con = open_db(seeded_config.db_path)
    try:
        copies = con.select("SELECT text FROM blocks WHERE text LIKE ?",
                            ("%deleted while edited elsewhere%",))
    finally:
        con.close()
    assert [row["text"] for row in copies] == []


def test_a_moved_uid_no_block_has_is_left_out_of_the_deletes_hash(
        pkm_client, seeded_config, monkeypatch):
    _seed_two_trees(pkm_client)
    posted = _spy(monkeypatch, pkm_client, "post_ops")
    ack = apply_batch(pkm_client, [_move("nosuchuid1", "((movehostX))"),
                                   _delete("movehostX")])
    assert [(skip.op, skip.reason) for skip in ack.skipped] == [
        ("move", "block_not_found")]
    [(ops,)] = posted
    assert ops[1] == DeleteOp(
        op="delete", uid=uid_of("movehostX"), base_subtree_hash=subtree_hash(
            [(uid, uid) for uid in ("movehostX", "movekidX1", "movelowX1")]))


@pytest.mark.parametrize("commands, reads", [
    # without a delete to hash, or with none after it, a move reads only
    # the page it names
    ([_move("moveblockB", "((movehostX))")], ["/api/page/Moves"]),
    ([_delete("movehostY"), _move("moveblockB", "((movehostX))")],
     ["/api/page/Moves"]),
    ([_move("movekidY1", "((movehostX))"), _delete("movehostX")],
     ["/api/page/Moves"]),
    ([_move("moveblockB", "((movehostX))"), _move("movekidB1"),
      _delete("movehostX")],
     ["/api/page/Moves", "/api/block/moveblockB", "/api/page/Elsewhere"]),
], ids=["no-delete", "delete-first", "page-named", "page-fetched"])
def test_a_move_costs_a_read_only_when_a_later_delete_needs_it(
        pkm_client, monkeypatch, commands, reads):
    _seed_two_trees(pkm_client)
    sent = _requests(monkeypatch, pkm_client)
    apply_batch(pkm_client, commands)
    assert [path for method, path in sent if method == "GET"] == reads


def test_block_texts_holds_only_the_blocks_asked_for(pkm_client):
    a, b = uid_of("reftext001"), uid_of("reftext002")
    pkm_client.post_ops([
        {"op": "create", "uid": a, "page_title": "Refs", "parent_uid": None,
         "order_idx": 0, "text": f"see (({b}))"},
        {"op": "create", "uid": b, "page_title": "Refs", "parent_uid": None,
         "order_idx": 1, "text": "the other"}],
        batch_id=batch_id_of("reftext-seed"))
    # the route also resolves the refs inside each text
    got = pkm_client.block_texts([a, a, uid_of("nosuchuid1")])
    assert {uid: (r.text, r.page_title) for uid, r in got.items()} == {
        a: (f"see (({b}))", "Refs")}
