"""GET /api/todos: {{TODO}}-marker listing."""

import pytest
from pkm.database import connect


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
