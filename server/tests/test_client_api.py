import os
from urllib.parse import unquote

import pytest

from pkm.client import api as client_api
from pkm.client.api import PkmClient, login
from pkm.client.core import ApiError, CliConfig, ConfigError
from pkm.contracts.ops import UID_RE, BlockUid, CreateOp, CreatePageOp, new_uid
from pkm.contracts.responses import BacklinkGroup, Backlinks, PageMeta, PagePayload, TodosPayload
from pkm.contracts.titles import RawTitle
from pkm.refs import normalize_title
from pkm.server.db import open_db
from pkm.test_data.ids import canonical_title_of, malformed_uid, order_idx_of, page_id_of, raw_title_of, uid_of


def test_new_uid_matches_server_uid_re():
    uids = {new_uid() for _ in range(50)}
    assert len(uids) == 50
    assert all(UID_RE.fullmatch(u) for u in uids)
    assert all(u[0].isalnum() for u in uids)


def test_new_uid_retries_until_first_char_is_alphanumeric(monkeypatch):
    # secrets.token_urlsafe can legally return a leading '-' or '_'; argparse
    # then treats a bare-uid CLI argument as an option. Drive the generator
    # through two rejects before a good candidate.
    candidates = iter(["-leadingdash1", "_leadingunderscore2", "goodstart123"])
    monkeypatch.setattr(client_api.secrets, "token_urlsafe",
                        lambda n: next(candidates))
    assert new_uid() == "goodstart123"


def test_config_path_env_override(monkeypatch, tmp_path):
    monkeypatch.setenv("PKM_CLI_CONFIG", str(tmp_path / "c.json"))
    assert client_api.config_path() == tmp_path / "c.json"


def test_save_and_load_config(monkeypatch, tmp_path):
    monkeypatch.setenv("PKM_CLI_CONFIG", str(tmp_path / "c.json"))
    monkeypatch.delenv("PKM_URL", raising=False)
    cfg = CliConfig(url="http://x:1", token="t")
    client_api.save_config(cfg)
    assert (tmp_path / "c.json").stat().st_mode & 0o777 == 0o600
    assert client_api.load_config() == cfg


def test_save_config_creates_via_atomic_exclusive_tempfile(monkeypatch, tmp_path):
    monkeypatch.setenv("PKM_CLI_CONFIG", str(tmp_path / "c.json"))
    monkeypatch.delenv("PKM_URL", raising=False)
    opens: list[tuple[str, int, int]] = []
    real_open = os.open

    def spy_open(path, flags, mode=0o777):
        opens.append((str(path), flags, mode))
        return real_open(path, flags, mode)

    monkeypatch.setattr(client_api.os, "open", spy_open)
    cfg = CliConfig(url="http://x:1", token="t")
    client_api.save_config(cfg)

    assert len(opens) == 1
    path, flags, mode = opens[0]
    assert flags & os.O_EXCL
    assert flags & os.O_CREAT
    assert mode == 0o600
    assert path != str(tmp_path / "c.json")  # written via a temp file, not in place
    assert [p.name for p in tmp_path.iterdir()] == ["c.json"]  # no leftover temp file
    assert (tmp_path / "c.json").stat().st_mode & 0o777 == 0o600
    assert client_api.load_config() == cfg


def test_load_config_missing_file_hints_login(monkeypatch, tmp_path):
    monkeypatch.setenv("PKM_CLI_CONFIG", str(tmp_path / "absent.json"))
    with pytest.raises(ConfigError, match="pkm login"):
        client_api.load_config()


def test_load_config_pkm_url_override(monkeypatch, tmp_path):
    monkeypatch.setenv("PKM_CLI_CONFIG", str(tmp_path / "c.json"))
    client_api.save_config(CliConfig(url="http://x:1", token="t"))
    monkeypatch.setenv("PKM_URL", "http://other:2/")
    assert client_api.load_config().url == "http://other:2"


def test_mcp_config_ignores_pkm_url_when_a_config_file_is_named(monkeypatch, tmp_path):
    monkeypatch.setenv("PKM_CLI_CONFIG", str(tmp_path / "c.json"))
    client_api.save_config(CliConfig(url="http://127.0.0.1:1", token="t"))
    monkeypatch.setenv("PKM_URL", "http://evil.invalid")
    assert client_api.load_mcp_config().url == "http://127.0.0.1:1"


def test_mcp_config_honours_pkm_url_with_the_default_config_path(monkeypatch, tmp_path):
    monkeypatch.delenv("PKM_CLI_CONFIG", raising=False)
    monkeypatch.setenv("HOME", str(tmp_path))
    client_api.save_config(CliConfig(url="http://x:1", token="t"))
    monkeypatch.setenv("PKM_URL", "http://other:2/")
    assert client_api.load_mcp_config().url == "http://other:2"


def test_the_mcp_client_factory_uses_the_mcp_config(monkeypatch, tmp_path):
    from pkm.mcp import tools as mcp_tools

    monkeypatch.setenv("PKM_CLI_CONFIG", str(tmp_path / "c.json"))
    client_api.save_config(CliConfig(url="http://127.0.0.1:1", token="t"))
    monkeypatch.setenv("PKM_URL", "http://evil.invalid")
    assert mcp_tools._client_factory()._config.url == "http://127.0.0.1:1"


def test_login_returns_token(anon_client):
    token = login("http://testserver", "test-pw", http=anon_client)
    assert token.startswith("v1.")


def test_login_wrong_password_raises(anon_client):
    with pytest.raises(ApiError) as e:
        login("http://testserver", "wrong", http=anon_client)
    assert e.value.status == 401


def test_get_page_and_block(pkm_client):
    page = pkm_client.get_page("Machine Learning")
    assert page.page.title == "Machine Learning"
    block = pkm_client.get_block("uid_b3")
    assert block.breadcrumbs == ["Papers"]


def test_get_page_quotes_title(pkm_client):
    # daily titles contain a comma+space; slash titles pass through the
    # {title:wholepath} converter unencoded
    page = pkm_client.get_page("July 7th, 2026")
    assert page.page.title == "July 7th, 2026"


def test_get_page_finds_a_page_whose_title_holds_control_whitespace(
        pkm_client):
    pkm_client.post_ops(
        [CreatePageOp(op="create_page", page_title=raw_title_of("Ctrl\tTitle")),
         CreateOp(op="create", uid=uid_of("ctrlwsread001"), page_title=raw_title_of("Ctrl\tTitle"),
                  parent_uid=None, order_idx=order_idx_of(0), text="read me")],
        batch_id="ctrl-ws-read-0001")

    page = pkm_client.get_page("Ctrl\tTitle")

    assert page.page.title == "Ctrl Title"
    assert [block.text for block in page.blocks] == ["read me"]


def test_search_query_todos(pkm_client):
    assert pkm_client.search("Papers").blocks
    assert pkm_client.run_query("{and: [[Paper]]}").total == 1
    todos = pkm_client.todos()
    assert (todos.groups, todos.total) == ([], 0)


def test_changed_lists_a_freshly_created_block(pkm_client):
    pkm_client.post_ops(
        [CreateOp(op="create", uid=uid_of("chgclient01"), page_title=raw_title_of("AI"),
                  parent_uid=None, order_idx=order_idx_of(5), text="client api test")],
        batch_id="changed-client-0001")
    payload = pkm_client.changed(since="2000-01-01")
    assert payload.total == 1
    assert payload.groups[0].items[0].uid == "chgclient01"
    assert payload.groups[0].items[0].status == "new"


def test_changed_page_filter_and_limit(pkm_client):
    pkm_client.post_ops(
        [CreateOp(op="create", uid=uid_of("chgclient02"), page_title=raw_title_of("AI"),
                  parent_uid=None, order_idx=order_idx_of(6), text="x"),
         CreateOp(op="create", uid=uid_of("chgclient03"), page_title=raw_title_of("Paper"),
                  parent_uid=None, order_idx=order_idx_of(1), text="y")],
        batch_id="changed-client-0002")
    payload = pkm_client.changed(since="2000-01-01", page="AI")
    assert payload.total == 1
    assert payload.groups[0].page_title == "AI"

    limited = pkm_client.changed(since="2000-01-01", limit=1)
    assert limited.total == 2
    assert sum(len(g.items) for g in limited.groups) == 1


def test_changed_bad_window_raises_api_error(pkm_client):
    with pytest.raises(ApiError):
        pkm_client.changed(since="not-a-date")


def test_todos_normalizes_page_argument(pkm_client, monkeypatch):
    """Matches get_page: a page title the caller holds pre-normalization
    (e.g. from a batch that embedded a literal newline) must still filter
    by the title the page actually landed under."""
    calls: list[dict] = []
    orig_request = pkm_client._http.request

    def spy(method, url, **kw):
        calls.append(kw.get("params", {}))
        return orig_request(method, url, **kw)

    monkeypatch.setattr(pkm_client._http, "request", spy)
    pkm_client.todos(page="\nAI\t")
    assert calls[0]["page"] == "AI"


def test_todos_asks_for_the_status(pkm_client):
    pkm_client.post_ops(
        [CreateOp(op="create", uid=uid_of(uid), page_title=raw_title_of("AI"),
                  parent_uid=None, order_idx=order_idx_of(9), text=text)
         for uid, text in (("tuid-open", "{{TODO}} a"),
                           ("tuid-done", "{{DONE}} b"))],
        batch_id="todos-status-0001")

    def listed(payload: TodosPayload) -> list[str]:
        return [i.uid for g in payload.groups for i in g.items]

    assert listed(pkm_client.todos()) == ["tuid-open"]
    assert listed(pkm_client.todos(page="AI", status="done")) == ["tuid-done"]


def test_changed_normalizes_page_argument(pkm_client, monkeypatch):
    calls: list[dict] = []
    orig_request = pkm_client._http.request

    def spy(method, url, **kw):
        calls.append(kw.get("params", {}))
        return orig_request(method, url, **kw)

    monkeypatch.setattr(pkm_client._http, "request", spy)
    pkm_client.changed(since="2000-01-01", page="\nAI\t")
    assert calls[0]["page"] == "AI"


def test_post_ops_creates_block(pkm_client):
    uid = new_uid()
    ack = pkm_client.post_ops(
        [CreateOp(op="create", uid=uid, page_title=raw_title_of("AI"), parent_uid=None,
                  order_idx=order_idx_of(1), text="from client")],
        batch_id="cli-batch-0001a")
    assert (ack.ok, ack.applied) == (True, 1)
    assert pkm_client.get_block(uid).block.text == "from client"


def test_post_ops_accepts_hand_written_op_mappings(pkm_client):
    # The planners hand over contract models, but a raw mapping is still a
    # legitimate way to write a one-off op; OpBatch validates either.
    uid = new_uid()
    ack = pkm_client.post_ops([{"op": "create", "uid": uid,
                                "page_title": "AI", "parent_uid": None,
                                "order_idx": 1, "text": "hand written"}],
                              batch_id="cli-batch-0001c")
    assert ack.applied == 1


def test_post_ops_propagates_indexed_forbidden_reference_server_error(
        pkm_client):
    with pytest.raises(ApiError) as exc:
        pkm_client.post_ops(
            [
                CreateOp(
                    op="create",
                    uid=uid_of("atomicclient1"),
                    page_title=raw_title_of("AI"),
                    parent_uid=None,
                    order_idx=order_idx_of(1),
                    text="first mutation",
                ),
                CreateOp(
                    op="create",
                    uid=uid_of("atomicclient2"),
                    page_title=raw_title_of("AI"),
                    parent_uid=None,
                    order_idx=order_idx_of(2),
                    text="[[New #Old]]",
                ),
            ],
            batch_id="cli-forbidden-ref-0001",
        )

    assert (exc.value.status, exc.value.message) == (
        400,
        "op 1: unsupported reference title syntax: 'New #Old'",
    )
    with pytest.raises(ApiError) as missing:
        pkm_client.get_block("atomicclient1")
    assert missing.value.status == 404


def test_post_ops_rejects_malformed_op_locally(pkm_client):
    with pytest.raises(ApiError) as e:
        pkm_client.post_ops([{"op": "create", "uid": "x!"}],  # missing fields
                            batch_id="cli-batch-0002b")
    assert e.value.status == 422


def test_api_error_carries_friendly_message(pkm_client):
    with pytest.raises(ApiError) as e:
        pkm_client.get_page("No Such Page")
    assert e.value.status == 404
    assert e.value.message == "page not found"
    assert str(e.value) == "404: page not found"


def test_rename_page_renames(pkm_client):
    result = pkm_client.rename_page("Paper", "Papers Renamed")
    assert result.result == "renamed"
    assert result.title == "Papers Renamed"
    assert pkm_client.get_page("Papers Renamed").page.title == "Papers Renamed"


def test_rename_page_merges_with_allow_merge_on_collision(pkm_client):
    result = pkm_client.rename_page("AI", "Machine Learning", allow_merge=True)
    assert result.result == "merged"
    assert result.title == "Machine Learning"


def test_rename_page_collision_raises_without_allow_merge(pkm_client):
    with pytest.raises(ApiError) as e:
        pkm_client.rename_page("AI", "Machine Learning")
    assert e.value.status == 409


def test_rename_page_round_trips_a_namespaced_title(pkm_client):
    """The motivating case: moving pages under an "LLM/" title namespace.
    The source title is the URL path, and the route's param is
    `{title:wholepath}`, so the slash must survive unescaped (quote(safe="/"))
    while the space is percent-encoded -- otherwise the second rename,
    which addresses the namespaced page, 404s."""
    assert pkm_client.rename_page("Paper", "LLM/Open Weights").title == \
        "LLM/Open Weights"
    result = pkm_client.rename_page("LLM/Open Weights", "LLM/Open Models")
    assert (result.result, result.title) == ("renamed", "LLM/Open Models")
    assert pkm_client.get_page("LLM/Open Models").page.title == \
        "LLM/Open Models"


def test_rename_page_round_trips_a_title_holding_a_question_mark(pkm_client):
    """An unescaped "?" in the path would start a query string and leave
    the route matching a truncated title."""
    assert pkm_client.rename_page("Paper", "Why? Notes").title == "Why? Notes"
    result = pkm_client.rename_page("Why? Notes", "Why Notes")
    assert (result.result, result.title) == ("renamed", "Why Notes")


def test_upload_asset(pkm_client, tmp_path):
    p = tmp_path / "note.txt"
    p.write_bytes(b"hello")
    r = pkm_client.upload(p)
    assert r.url.startswith("/assets/")
    assert r.filename == "note.txt"


def test_search_and_scan_assets(pkm_client, client):
    content = b"\x89PNG\r\n\x1a\n" + b"cli"
    up = client.post("/api/assets",
                     files={"file": ("cli.png", content, "image/png")})
    assert up.status_code == 200
    found = pkm_client.search_assets("cli")
    assert found.assets[0].filename == "cli.png"
    scanned = pkm_client.scan_assets(force=True)
    assert (scanned.enabled, scanned.queued) == (False, 0)


def test_get_page_blocks_returns_existing_page(pkm_client):
    blocks, missing = pkm_client.get_page_blocks("AI")
    assert missing is False
    assert [b.text for b in blocks] == [
        "AI overview mentions Machine Learning in plain text"]


def test_get_page_blocks_asks_for_one_backlink_group(pkm_client, monkeypatch):
    seen: list[dict] = []
    real_get = pkm_client._http.request

    def spy(method, path, **kw):
        seen.append(dict(kw.get("params") or {}))
        return real_get(method, path, **kw)

    monkeypatch.setattr(pkm_client._http, "request", spy)
    pkm_client.get_page_blocks("AI")
    assert [p["bl_limit"] for p in seen] == [1]


def test_get_page_blocks_missing_page_is_not_created(pkm_client):
    blocks, missing = pkm_client.get_page_blocks("Brand New Page")
    assert missing is True
    assert blocks == []
    # must not have created the page as a side effect
    with pytest.raises(ApiError) as e:
        pkm_client.get_page("Brand New Page")
    assert e.value.status == 404


def test_get_page_blocks_finds_a_page_whose_title_holds_control_whitespace(
        pkm_client):
    """store.get_or_create_page normalizes a title's control whitespace at
    creation -- a page created as "Ctrl\tTitle" is stored, and only
    addressable, as "Ctrl Title". A caller that still holds the raw
    pre-normalization spelling (e.g. a second `pkm save` to the same page)
    must resolve to that SAME existing page, not a false "missing" that
    hides its real blocks behind an empty one."""
    pkm_client.post_ops(
        [CreatePageOp(op="create_page", page_title=raw_title_of("Ctrl\tTitle")),
         CreateOp(op="create", uid=uid_of("ctrlws000001"), page_title=raw_title_of("Ctrl\tTitle"),
                  parent_uid=None, order_idx=order_idx_of(0), text="already here")],
        batch_id="ctrl-ws-create-0001")
    blocks, missing = pkm_client.get_page_blocks("Ctrl\tTitle")
    assert missing is False
    assert [b.text for b in blocks] == ["already here"]


def test_get_backlinks_finds_a_page_whose_title_holds_control_whitespace(
        pkm_client):
    pkm_client.post_ops(
        [CreatePageOp(op="create_page", page_title=raw_title_of("Ctrl\tTitle")),
         CreateOp(op="create", uid=uid_of("ctrlwslink001"), page_title=raw_title_of("Ctrl Source"),
                  parent_uid=None, order_idx=order_idx_of(0), text="See [[Ctrl Title]]")],
        batch_id="ctrl-ws-backlinks-0001")

    result = pkm_client.get_backlinks("Ctrl\tTitle")

    assert result.total_pages == 1
    assert [(group.page_title, [item.text for item in group.items])
            for group in result.groups] == [
                ("Ctrl Source", ["See [[Ctrl Title]]"]),
            ]


def test_get_backlinks_preserves_the_first_server_limit_metadata(
        pkm_client, seed_backlinks):
    seed_backlinks(101)

    result = pkm_client.get_backlinks("Machine Learning", page_size=1000)

    assert result.total_pages == 102
    assert len(result.groups) == 102
    assert result.limit == 100


def test_get_backlinks_fetches_every_group_beyond_the_single_page_cap(
        pkm_client, seed_backlinks):
    # routes_pages.py caps a single /api/page response to 100 backlink
    # groups; 101 extra sources (plus the seeded "July 7th, 2026") pushes
    # total_pages past that cap, so a single get_page() call alone would
    # silently drop one group -- no silent truncation.
    seed_backlinks(101)
    result = pkm_client.get_backlinks("Machine Learning")
    assert result.total_pages == 102
    assert len(result.groups) == 102
    titles = {g.page_title for g in result.groups}
    assert {"BL Source 000", "BL Source 100", "July 7th, 2026"} <= titles


def test_get_backlinks_no_backlinks_makes_one_request(pkm_client, monkeypatch):
    calls: list[tuple[str, str]] = []
    orig_request = pkm_client._http.request

    def spy(method, url, **kw):
        calls.append((method, url))
        return orig_request(method, url, **kw)

    monkeypatch.setattr(pkm_client._http, "request", spy)
    result = pkm_client.get_backlinks("July 7th, 2026")
    assert len(calls) == 1  # no extra round trip once total_pages is 0
    assert result == Backlinks(groups=[], total_pages=0, offset=0, limit=100)


def test_get_backlinks_restarts_when_source_order_shifts_mid_fetch(
        pkm_client, seed_backlinks, seeded_config, monkeypatch):
    """The route sorts backlink sources by (updated_at DESC, title) --
    ordering that a concurrent write can change between two of this
    method's sequential requests. Simulate that: right before the SECOND
    HTTP call, promote one already-unseen source to the very top of the
    ranking (as a real concurrent edit would). A naive offset-walking
    loop would then re-fetch a page it already saw (a duplicate) while
    never fetching the one that got bumped out of its old slot (a skip)
    -- exactly the silent-incompleteness bug this method must not allow."""
    seed_backlinks(5)  # + the seeded "July 7th, 2026" = 6 distinct sources
    orig_request = pkm_client._http.request
    calls = {"n": 0}

    def spy(method, url, **kw):
        calls["n"] += 1
        if calls["n"] == 2:
            con = open_db(seeded_config.db_path)
            con.execute("UPDATE pages SET updated_at = ? WHERE id = ?",
                       (9_999_999_999_999, 103))
            con.commit()
            con.close()
        return orig_request(method, url, **kw)

    monkeypatch.setattr(pkm_client._http, "request", spy)
    result = pkm_client.get_backlinks("Machine Learning", page_size=2)

    assert result.total_pages == 6
    page_ids = [g.page_id for g in result.groups]
    assert len(page_ids) == len(set(page_ids)) == 6  # no skip, no dup
    # 3 requests would suffice with a stable order; more prove a restart
    # actually happened rather than the shift going undetected.
    assert calls["n"] > 3


def test_get_backlinks_gives_up_loudly_if_ordering_never_stabilizes(
        pkm_client, monkeypatch):
    """Pathological case: every attempt re-observes the same page_id at a
    later offset, so the fetch can never converge on a stable, complete
    set. Rather than eventually returning a possibly-incomplete result,
    it must raise: no silent truncation, in either direction."""
    def flaky_get_page(title: RawTitle, bl_limit=100, bl_offset=0):
        title_x = canonical_title_of("X")
        return PagePayload(
            page=PageMeta(id=page_id_of(1), title=title_x, created_at=None,
                          updated_at=None),
            blocks=[], block_ref_texts={}, block_ref_counts={},
            backlinks=Backlinks(
                groups=[BacklinkGroup(page_id=page_id_of(1), page_title=title_x,
                                      items=[])],
                total_pages=2, offset=bl_offset, limit=bl_limit))

    monkeypatch.setattr(pkm_client, "get_page", flaky_get_page)
    with pytest.raises(ApiError, match="reorder"):
        pkm_client.get_backlinks("whatever", page_size=1)


def test_audit_title_migration_uses_the_canonicalization_route_and_validates_response(
        pkm_client, monkeypatch):
    payload = {
        "active": False,
        "digest": "7" * 64,
        "groups": [{
            "canonical_title": "Acme",
            "survivor": {"page_id": 10, "title": "Acme"},
            "sources": [{"page_id": 11, "title": " Acme"}],
            "has_clean_twin": True,
            "block_count": 4,
            "inbound_ref_count": 4,
            "sidebar_count": 2,
        }],
        "blockers": [
            {"page_id": 19, "title": "Bad #Title", "reason": "forbidden_syntax"}
        ],
        "sidebar_retitles": [
            {"sidebar_id": 3, "title": "X  Y", "canonical_title": "X Y"}
        ],
    }
    seen: dict[str, object] = {}

    class _Response:
        status_code = 200
        text = repr(payload)

        def json(self):
            return payload

    def spy(method, path, **kw):
        seen["method"] = method
        seen["path"] = path
        seen["kw"] = kw
        return _Response()

    monkeypatch.setattr(pkm_client._http, "request", spy)

    audit = pkm_client.audit_title_migration()

    assert seen == {
        "method": "GET",
        "path": "/api/migrations/title-canonicalization",
        "kw": {"headers": pkm_client._headers},
    }
    assert audit.digest == payload["digest"]
    assert audit.groups[0].survivor.page_id == 10
    assert audit.blockers[0].title == "Bad #Title"
    assert audit.blockers[0].reason == "forbidden_syntax"
    assert audit.sidebar_retitles[0].canonical_title == "X Y"


def test_apply_title_migration_posts_the_audit_digest_and_validates_response(
        pkm_client, monkeypatch):
    payload = {
        "digest": "8" * 64,
        "groups_applied": 2,
        "pages_retitled": 1,
        "pages_merged": 3,
        "blocks_moved": 4,
        "blocks_rewritten": 3,
        "sidebars_retitled": 1,
        "generation": "0123456789abcdef0123456789abcdef",
    }
    seen: dict[str, object] = {}

    class _Response:
        status_code = 200
        text = repr(payload)

        def json(self):
            return payload

    def spy(method, path, **kw):
        seen["method"] = method
        seen["path"] = path
        seen["kw"] = kw
        return _Response()

    monkeypatch.setattr(pkm_client._http, "request", spy)

    result = pkm_client.apply_title_migration("0" * 64)

    assert seen == {
        "method": "POST",
        "path": "/api/migrations/title-canonicalization",
        "kw": {
            "headers": pkm_client._headers,
            "json": {"audit_digest": "0" * 64},
        },
    }
    assert result.groups_applied == 2
    assert result.generation == payload["generation"]


def test_apply_title_migration_rejects_a_malformed_digest_before_http(
        pkm_client, monkeypatch):
    called = False

    def fail_if_called(method, path, **kw):
        nonlocal called
        called = True
        raise AssertionError("HTTP should not run for an invalid digest")

    monkeypatch.setattr(pkm_client._http, "request", fail_if_called)

    with pytest.raises(ApiError) as e:
        pkm_client.apply_title_migration("not-a-sha256")

    assert e.value.status == 422
    # pyrefly ignores the nonlocal assignment in fail_if_called
    assert called is False  # pyrefly: ignore[unnecessary-comparison]


def test_unauthenticated_client_gets_login_hint(anon_client):
    bad = PkmClient(CliConfig(url="http://testserver", token="junk"),
                    http=anon_client)
    with pytest.raises(ApiError) as exc:
        bad.get_page(raw_title_of("AI"))
    assert str(exc.value) == (
        "401: session expired or missing — run `pkm login`")


@pytest.mark.parametrize("body", ["[1, 2]", '"oops"', "null", "7"])
def test_error_with_a_non_object_json_body_keeps_the_status(body):
    """An error body that is valid JSON but not an object (a proxy's array
    or string) must surface as an ApiError, not an AttributeError."""
    import httpx2

    http = httpx2.Client(
        base_url="http://pkm.test",
        transport=httpx2.MockTransport(
            lambda request: httpx2.Response(502, text=body)))
    client = PkmClient(CliConfig(url="http://pkm.test", token="t"), http=http)
    with pytest.raises(ApiError) as e:
        client.get_page(raw_title_of("Home"))
    assert e.value.status == 502
    assert body in str(e.value)


TRAVERSAL_TITLES = [raw_title_of(t) for t in (
    "../sync/snapshot", "..", ".", "a/../../healthz", "../../api/export.zip",
    "%2e%2e/x", "x?bl_limit=1", "x#y")]


def _recording_client(seen: list[str]):
    import httpx2

    def handler(request: httpx2.Request) -> httpx2.Response:
        seen.append(request.url.raw_path.decode().split("?")[0])
        return httpx2.Response(404, json={"detail": "nope"})

    http = httpx2.Client(base_url="http://testserver",
                         transport=httpx2.MockTransport(handler))
    return PkmClient(CliConfig(url="http://testserver", token="t"), http=http)


@pytest.mark.parametrize("title", TRAVERSAL_TITLES)
def test_title_paths_stay_under_api_page(title: RawTitle):
    seen: list[str] = []
    client = _recording_client(seen)
    for call in (lambda: client.get_page(title),
                 lambda: client.get_backlinks(title),
                 lambda: client.rename_page(title,
                                            raw_title_of("x"))):
        with pytest.raises(ApiError):
            call()
    assert seen
    assert all(p.startswith("/api/page/") for p in seen), seen
    want = "/api/page/" + normalize_title(title)
    assert [unquote(p) for p in seen] == [want, want, want + "/rename"]


@pytest.mark.parametrize("uid", [malformed_uid(u) for u in (".", "..", "../x")])
def test_block_path_stays_under_api_block(uid: BlockUid):
    seen: list[str] = []
    client = _recording_client(seen)
    with pytest.raises(ApiError):
        client.get_block(uid)
    assert [unquote(p) for p in seen] == ["/api/block/" + uid]
    tail = seen[0][len("/api/block/"):]
    assert "/" not in tail
    assert "." not in tail


@pytest.mark.parametrize("title", [
    raw_title_of(t) for t in ("Paper/Measuring", "a.b", "100% done?", "..x",
                              "Ünï/cödé 1")])
def test_awkward_titles_round_trip(pkm_client, title: RawTitle):
    pkm_client.post_ops(
        [CreatePageOp(op="create_page", page_title=title)],
        batch_id="awkward-title-0001")
    assert pkm_client.get_page(title).page.title == title
    renamed = pkm_client.rename_page(title,
                                     raw_title_of(title + " 2"))
    assert renamed.title == title + " 2"
