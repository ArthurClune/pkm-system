"""GET /api/todos: {{TODO}}-marker listing."""

from datetime import date

import pytest

from pkm.contracts.daily import title_for_date
from pkm.contracts.ops import subtree_hash
from pkm.database import connect
from pkm.test_data.ids import batch_id_of, uid_of


@pytest.fixture()
def todo_client(client):
    ops = [
        {"op": "create", "uid": "todo_a1", "page_title": "AI",
         "parent_uid": None, "order_idx": 1, "text": "{{TODO}} read survey"},
        {"op": "create", "uid": "todo_a2", "page_title": "AI",
         "parent_uid": None, "order_idx": 2,
         "text": "{{[[TODO]]}} bracketed variant"},
        {"op": "create", "uid": "todo_a3", "page_title": "AI",
         "parent_uid": None, "order_idx": 3, "text": "{{DONE}} finished"},
        {"op": "create", "uid": "todo_a4", "page_title": "AI",
         "parent_uid": None, "order_idx": 4,
         "text": "mentions TODO mid-text only"},
        {"op": "create", "uid": "todo_p1", "page_title": "Paper",
         "parent_uid": None, "order_idx": 0, "text": "> {{TODO}} quoted task"},
    ]
    r = client.post("/api/ops", json={"client_id": "t", "batch_id": "todo_batch", "ops": ops})
    assert r.status_code == 200
    return client


def test_todos_lists_only_todo_markers_grouped_by_page(todo_client):
    r = todo_client.get("/api/todos")
    assert r.status_code == 200
    body = r.json()
    assert body["total"] == 3
    by_page = {g["page_title"]: [i["uid"] for i in g["items"]]
               for g in body["groups"]}
    assert by_page == {"AI": ["todo_a1", "todo_a2"], "Paper": ["todo_p1"]}


def test_todos_page_filter(todo_client):
    r = todo_client.get("/api/todos", params={"page": "Paper"})
    body = r.json()
    assert body["total"] == 1
    assert body["groups"][0]["items"][0]["uid"] == "todo_p1"


def test_todos_unknown_page_is_empty_not_404(todo_client):
    body = todo_client.get("/api/todos", params={"page": "Nope"}).json()
    assert body == {"groups": [], "total": 0}


def test_todos_page_filter_canonicalizes_padded_title_when_active(
        todo_client, seeded_config):
    con = connect(seeded_config.db_path)
    con.execute(
        "UPDATE sync_meta SET value = '1'"
        " WHERE key = 'plain_space_title_canonicalization'"
    )
    con.commit()
    con.close()

    r = todo_client.get("/api/todos", params={"page": "  Paper  "})

    body = r.json()
    assert body["total"] == 1
    assert body["groups"][0]["items"][0]["uid"] == "todo_p1"


def test_todos_page_filter_canonicalizes_control_whitespace(todo_client):
    r = todo_client.get("/api/todos", params={"page": "\nPaper\t"})
    body = r.json()
    assert body["total"] == 1
    assert body["groups"][0]["items"][0]["uid"] == "todo_p1"


def test_todos_requires_auth(anon_client):
    assert anon_client.get("/api/todos").status_code == 401


def test_todos_lists_every_open_state_and_dated_markers(client):
    texts = ["{{DOING}} a", "{{WAITING}} b", "{{TODO | due: 2026-12-25}} c",
             "{{DONE | due: 2026-12-25}} d"]
    ops = [{"op": "create", "uid": f"state_{i}", "page_title": "States",
            "parent_uid": None, "order_idx": i, "text": text}
           for i, text in enumerate(texts)]
    r = client.post("/api/ops", json={
        "client_id": "t", "batch_id": "state_batch", "ops": ops})
    assert r.status_code == 200

    body = client.get("/api/todos", params={"page": "States"}).json()

    assert [i["uid"] for i in body["groups"][0]["items"]] == [
        "state_0", "state_1", "state_2"]
    assert body["total"] == 3


def test_todos_takes_a_quoted_dated_marker_and_no_other_braces(client):
    texts = ["> {{WAITING | due: 2026-12-25}} x", "{{query: {and: [[A]]}}}",
             "{{table}}", "x {{TODO}} mid-text"]
    ops = [{"op": "create", "uid": f"brace_{i}", "page_title": "Braces",
            "parent_uid": None, "order_idx": i, "text": text}
           for i, text in enumerate(texts)]
    r = client.post("/api/ops", json={
        "client_id": "t", "batch_id": "brace_batch", "ops": ops})
    assert r.status_code == 200

    body = client.get("/api/todos", params={"page": "Braces"}).json()

    assert [i["uid"] for g in body["groups"] for i in g["items"]] == [
        "brace_0"]
    assert body["total"] == 1


def _post(client, batch: str, *ops: dict[str, object]) -> None:
    r = client.post("/api/ops", json={
        "client_id": "t", "batch_id": batch_id_of(batch), "ops": list(ops)})
    assert r.status_code == 200


def _create(name: str, text: str, page: str = "Work",
            parent: str | None = None, idx: int = 0) -> dict[str, object]:
    return {"op": "create", "uid": uid_of(name), "page_title": page,
            "parent_uid": parent, "order_idx": idx, "text": text}


def _listed(client, **params: str) -> list[str]:
    """The uids listed; `total` must count them."""
    r = client.get("/api/todos", params=params)
    assert r.status_code == 200
    body = r.json()
    uids = [i["uid"] for g in body["groups"] for i in g["items"]]
    assert body["total"] == len(uids)
    return uids


def _today() -> str:
    return title_for_date(date.today())


@pytest.mark.parametrize("status, expected", [
    (None, ["st_todo", "st_doing", "st_wait"]),
    ("open", ["st_todo", "st_doing", "st_wait"]),
    ("todo", ["st_todo"]), ("doing", ["st_doing"]),
    ("waiting", ["st_wait"]), ("done", ["st_done"])])
def test_todos_lists_only_the_asked_status(client, status, expected):
    _post(client, "status_batch",
          _create("st_todo", "{{[[TODO]]}} a"),
          _create("st_doing", "{{DOING | due: 2026-12-25}} b", idx=1),
          _create("st_wait", "> {{WAITING}} c", idx=2),
          _create("st_done", "{{DONE}} d", idx=3),
          _create("st_plain", "e {{TODO}}", idx=4))
    params = {} if status is None else {"status": status}
    assert _listed(client, **params) == expected


@pytest.mark.parametrize("status", ["late", "", "OPEN"])
def test_todos_refuses_an_unknown_status(client, status):
    r = client.get("/api/todos", params={"status": status})
    assert r.status_code == 422


def test_todos_carry_when_they_were_written_and_edited(client, seeded_config):
    _post(client, "times_batch", _create("times_a", "{{TODO}} a"),
          _create("times_b", "{{TODO}} b", idx=1))
    con = connect(seeded_config.db_path)
    con.execute("UPDATE blocks SET created_at = 11, updated_at = 22"
                " WHERE uid = 'times_a'")
    con.execute("UPDATE blocks SET created_at = NULL, updated_at = NULL"
                " WHERE uid = 'times_b'")
    con.commit()
    con.close()
    body = client.get("/api/todos").json()
    assert body["groups"][0]["items"] == [
        {"uid": "times_a", "text": "{{TODO}} a",
         "created_at": 11, "updated_at": 22},
        {"uid": "times_b", "text": "{{TODO}} b",
         "created_at": None, "updated_at": None}]


def test_the_copy_a_conflict_saves_is_not_a_todo(client):
    _post(client, "live_batch1", _create("live_a", "{{TODO}} theirs"))
    _post(client, "live_batch2",
          {"op": "update_text", "uid": "live_a", "text": "{{TODO}} mine",
           "base_text_hash": "0" * 64},
          _create("beside_a", "{{TODO}} beside", page=_today(), idx=9))
    day = client.get(f"/api/page/{_today()}").json()
    [header] = [b for b in day["blocks"]
                if b["text"].startswith("[[conflict]] ")]
    assert [c["text"] for c in header["children"]] == ["{{TODO}} theirs"]

    assert sorted(_listed(client)) == ["beside_a", "live_a"]
    assert _listed(client, page=_today()) == ["beside_a"]


def test_no_copy_from_a_diverged_delete_is_a_todo_at_any_depth(client):
    _post(client, "deep_batch1",
          _create("deep_r", "{{TODO}} root"),
          _create("deep_1", "{{TODO}} one", parent="deep_r"),
          _create("deep_2", "plain", parent="deep_1"),
          _create("deep_3", "{{DONE}} three", parent="deep_2"),
          _create("deep_4", "{{TODO}} four", parent="deep_3"))
    _post(client, "deep_batch2",
          {"op": "delete", "uid": "deep_r",
           "base_subtree_hash": subtree_hash([("deep_r", "stale")])})
    day = client.get(f"/api/page/{_today()}").json()
    [header] = day["blocks"]
    texts = []
    level = header["children"]
    while level:
        texts.append(level[0]["text"])
        level = level[0]["children"]
    assert texts == ["{{TODO}} root", "{{TODO}} one", "plain",
                     "{{DONE}} three", "{{TODO}} four"]

    assert _listed(client) == []
    assert _listed(client, status="done") == []


def test_a_todo_is_kept_unless_it_is_below_a_conflict_header(client):
    header = "[[conflict]] [[Work]] \u2014 overwritten by ((gone))"
    _post(client, "near_batch1",
          _create("near_top", "{{TODO}} a header is below this"),
          _create("near_hdr", header, parent="near_top"),
          _create("near_copy", "{{TODO}} saved copy", parent="near_hdr"),
          _create("near_says", "{{TODO}} fix the [[conflict]] page", idx=1),
          _create("near_kid", "{{TODO}} step", parent="near_says"),
          _create("near_note", "about [[conflict]] headers", idx=2),
          _create("near_sub", "{{TODO}} write it up", parent="near_note"),
          _create("near_bare", "[[conflict]]", idx=3),
          _create("near_low", "{{TODO}} list them", parent="near_bare"))
    assert _listed(client) == ["near_top", "near_says", "near_kid",
                               "near_sub", "near_low"]


def test_a_parent_cycle_through_a_conflict_header_ends(client, seeded_config):
    _post(client, "cycle_batch",
          _create("cycle_h", "[[conflict]] [[Work]] \u2014 ((gone))"),
          _create("cycle_a", "{{TODO}} a", parent="cycle_h"),
          _create("cycle_b", "{{TODO}} b", parent="cycle_a"),
          _create("cycle_z", "{{TODO}} outside", idx=1))
    con = connect(seeded_config.db_path)
    con.execute("UPDATE blocks SET parent_uid = 'cycle_b'"
                " WHERE uid = 'cycle_h'")
    con.commit()
    con.close()
    assert _listed(client) == ["cycle_z"]


def test_todos_on_a_page_are_in_page_order_at_every_depth(client):
    # Uids and creation order both disagree with the positions.
    _post(client, "order_batch",
          _create("order_a", "{{TODO}} last", idx=2),
          _create("order_top", "plain", idx=0),
          _create("order_todo", "{{TODO}} parent todo", idx=1),
          _create("order_b", "{{TODO}} under the todo, second",
                  parent="order_todo", idx=1),
          _create("order_c", "{{TODO}} under the todo, first",
                  parent="order_todo", idx=0),
          _create("order_mid", "plain", parent="order_top", idx=1),
          _create("order_z", "{{TODO}} child of plain", parent="order_top", idx=0),
          _create("order_d", "{{TODO}} third level", parent="order_mid", idx=0))
    assert _listed(client) == [
        "order_z", "order_d", "order_todo", "order_c", "order_b", "order_a"]


def test_todo_siblings_in_the_same_position_are_ordered_by_uid(
        client, seeded_config):
    _post(client, "tie_batch", _create("tied_b", "{{TODO}} b"),
          _create("tied_a", "{{TODO}} a", idx=1),
          _create("tied_kid", "{{TODO}} under b", parent="tied_b"))
    con = connect(seeded_config.db_path)
    con.execute("UPDATE blocks SET order_idx = 0 WHERE uid LIKE 'tied_%'")
    con.commit()
    con.close()
    assert _listed(client) == ["tied_a", "tied_b", "tied_kid"]


def test_todos_in_a_parent_cycle_are_still_listed(client, seeded_config):
    _post(client, "loop_batch",
          _create("loop_a", "{{TODO}} a"),
          _create("loop_b", "{{TODO}} b", parent="loop_a"),
          _create("loop_c", "{{TODO}} below the loop", parent="loop_b"),
          _create("loop_d", "{{TODO}} rooted", idx=1))
    con = connect(seeded_config.db_path)
    con.execute("UPDATE blocks SET parent_uid = 'loop_b'"
                " WHERE uid = 'loop_a'")
    con.commit()
    con.close()
    assert _listed(client) == ["loop_d", "loop_a", "loop_b", "loop_c"]
    assert _nesting(client) == {
        "loop_d": {}, "loop_a": {"parent": "loop_b"},
        "loop_b": {"parent": "loop_a"}, "loop_c": {"parent": "loop_b"}}


def _nesting(client, **params: str) -> dict[str, dict[str, object]]:
    """Each listed todo's `section` and `parent` as the JSON has them."""
    body = client.get("/api/todos", params=params).json()
    return {i["uid"]: {key: i[key] for key in ("section", "parent") if key in i}
            for g in body["groups"] for i in g["items"]}


def test_each_todo_says_the_line_and_the_todo_it_is_under(client):
    line = {"uid": "under_line", "text": "[[Garden]] jobs"}
    _post(client, "under_batch1",
          _create("under_top", "{{TODO}} top level"),
          _create("under_line", "[[Garden]] jobs", idx=1),
          _create("under_a", "{{TODO}} under the line", parent="under_line"),
          _create("under_b", "{{WAITING}} under a todo", parent="under_a"),
          _create("under_note", "a note", parent="under_a", idx=1),
          _create("under_c", "{{TODO}} under a note under a todo",
                  parent="under_note"),
          _create("under_kid", "{{TODO}} under a top level todo",
                  parent="under_top"))
    _post(client, "under_batch2",
          _create("under_done", "{{DONE}} finished", parent="under_line",
                  idx=1),
          _create("under_d", "{{TODO}} under a done todo",
                  parent="under_done"),
          _create("under_deep", "{{TODO}} under two todos",
                  parent="under_d"))

    assert _nesting(client) == {
        "under_top": {},
        "under_kid": {"parent": "under_top"},
        "under_a": {"section": line},
        "under_b": {"section": line, "parent": "under_a"},
        "under_c": {"section": line, "parent": "under_a"},
        "under_d": {"section": line, "parent": "under_done"},
        "under_deep": {"section": line, "parent": "under_d"}}
    assert _nesting(client, status="done") == {
        "under_done": {"section": line}}


def test_a_section_is_the_line_directly_above_the_outermost_todo(client):
    _post(client, "line_batch",
          _create("line_wrap", "everything"),
          _create("line_near", "nearest", parent="line_wrap"),
          _create("line_todo", "{{TODO}} a", parent="line_near"))
    assert _nesting(client) == {
        "line_todo": {"section": {"uid": "line_near", "text": "nearest"}}}


def test_the_only_todo_on_a_page_has_its_section(client):
    _post(client, "only_batch", _create("only_line", "Garden"),
          _create("only_todo", "{{TODO}} a", parent="only_line"))
    assert _nesting(client, page="Work") == {
        "only_todo": {"section": {"uid": "only_line", "text": "Garden"}}}
