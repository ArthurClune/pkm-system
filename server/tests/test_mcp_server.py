import asyncio
import json
from datetime import date, timedelta

import pytest
from mcp import types
from mcp.server.mcpserver import MCPServer
from mcp.server.mcpserver.exceptions import ToolError
from mcp.server.mcpserver.utilities.func_metadata import func_metadata

from pkm.planning import BuildError
from pkm.client.core import ApiError
from pkm.local_time import local_day, local_time
from pkm.mcp import server as mcp_server
from pkm.mcp import tools as mcp_tools
from pkm.mcp.names import READ_TOOL_NAMES
from pkm.contracts.ops import BatchId, BlockUid, text_hash
from pkm.contracts.titles import RawTitle
from pkm.render import RenderError, render_clusters
from pkm.todo import TodoWordError, topic_value
from pkm.todo_topics import topics_of
from pkm.test_data.ids import batch_id_of, raw_title_of, uid_of


@pytest.fixture()
def tools(pkm_client, monkeypatch):
    monkeypatch.setattr(mcp_tools, "_client_factory", lambda: pkm_client)
    monkeypatch.setattr(mcp_tools, "_cached_client", None)
    return mcp_tools


def test_tools_are_registered(tools):
    names = {t.name for t in mcp_server.build_server()._tool_manager.list_tools()}
    assert names == {"get_page", "get_block", "search", "query", "backlinks",
                     "todos", "changed_blocks", "current_work", "save_note",
                     "update_block", "batch", "upload_asset", "search_assets", "rename_page"}


def _listed(server) -> set[str]:
    return {t.name for t in server._tool_manager.list_tools()}


def test_build_server_registers_only_the_named_tools():
    server = mcp_server.build_server(["get_page", "save_note"])
    assert _listed(server) == {"get_page", "save_note"}


def test_build_server_rejects_an_unknown_name():
    with pytest.raises(ValueError, match="nope"):
        mcp_server.build_server(["nope"])


@pytest.mark.parametrize("arg", ["", "get_page,"])
def test_main_names_an_empty_tool_name(arg):
    with pytest.raises(ValueError, match="''"):
        mcp_server.main(["--tools", arg])


def test_main_passes_tools_through(monkeypatch):
    ran = []
    monkeypatch.setattr(MCPServer, "run", lambda self, *a, **k: ran.append(self))
    mcp_server.main(["--tools", "get_page,search"])
    mcp_server.main([])
    assert _listed(ran[0]) == {"get_page", "search"}
    assert _listed(ran[1]) == {fn.__name__ for fn in mcp_tools.TOOLS}


def test_get_page_markdown_includes_uids(tools):
    out = tools.get_page("Machine Learning")
    assert out.startswith("# Machine Learning\n")
    assert "^uid_b1" in out


def test_get_page_normalizes_control_whitespace_title(tools, pkm_client):
    pkm_client.post_ops([
        {"op": "create_page", "page_title": "Ctrl\tTitle"},
        {"op": "create", "uid": "mcpgetctrl01", "page_title": "Ctrl\tTitle",
         "parent_uid": None, "order_idx": 0, "text": "mcp body"},
    ], batch_id="mcp-get-ctrlws-0001")

    out = tools.get_page("Ctrl\tTitle")

    assert out.startswith("# Ctrl Title\n")
    assert "mcp body" in out


def _seed_big_page(pkm_client, title: RawTitle, parent_uid: BlockUid):
    ops = [{"op": "create_page", "page_title": title},
           {"op": "create", "uid": parent_uid, "page_title": title,
            "parent_uid": None, "order_idx": 0, "text": "outline parent"}]
    for i in range(3):
        ops.append({"op": "create", "uid": f"{parent_uid[:9]}c{i}",
                    "page_title": title, "parent_uid": parent_uid,
                    "order_idx": i, "text": f"child {i} " + "word " * 400})
    pkm_client.post_ops(ops, batch_id=f"{parent_uid}-batch-0001")


def test_get_page_outlines_over_the_budget(tools, pkm_client, monkeypatch):
    _seed_big_page(pkm_client, raw_title_of("Outline Big Page"), uid_of("mcpoutpg001"))
    monkeypatch.setattr(tools, "_max_chars", 3000)
    out = tools.get_page("Outline Big Page")
    assert "(Outline only:" in out
    assert "^mcpoutpg001" in out
    assert len(out) <= 3000


def test_get_block_outlines_over_the_budget(tools, pkm_client, monkeypatch):
    _seed_big_page(pkm_client, raw_title_of("Outline Big Block"), uid_of("mcpoutbk001"))
    monkeypatch.setattr(tools, "_max_chars", 3000)
    out = tools.get_block("mcpoutbk001")
    assert "(Outline only:" in out
    assert "^mcpoutbk001" in out
    assert len(out) <= 3000


def test_get_page_raises_when_even_the_outline_is_over_budget(
        tools, pkm_client, monkeypatch):
    _seed_big_page(pkm_client, raw_title_of("Outline Tiny Budget"), uid_of("mcpouttb001"))
    monkeypatch.setattr(tools, "_max_chars", 60)
    with pytest.raises(RenderError, match="use search"):
        tools.get_page("Outline Tiny Budget")


def test_get_block_refuses_a_block_whose_own_text_is_over_budget(
        tools, pkm_client, monkeypatch):
    _seed_big_page(pkm_client, raw_title_of("Outline Own Text"),
                   uid_of("mcpoutot001"))
    monkeypatch.setattr(tools, "_max_chars", 30)
    with pytest.raises(RenderError, match="cannot be split"):
        tools.get_block("mcpoutot001")


def test_the_assistant_reads_the_mcp_read_tools():
    from pkm.assistant import policy
    from pkm.mcp import names
    assert policy.READ_TOOLS is names.READ_TOOL_NAMES


def test_importing_the_mcp_server_builds_no_server():
    assert not hasattr(mcp_server, "mcp")


def test_every_read_tool_is_plain_text_with_the_declared_size():
    listed = {t.name: t
              for t in asyncio.run(mcp_server.build_server().list_tools())}
    for name in READ_TOOL_NAMES:
        assert listed[name].output_schema is None, name
        assert listed[name].meta == {
            "anthropic/maxResultSizeChars": mcp_tools.MAX_RESULT_CHARS}, name
    for name in set(listed) - set(READ_TOOL_NAMES):
        assert listed[name].meta is None, name


def _seed_many_referencing_blocks(pkm_client, title: RawTitle, stem: str):
    ops: list[dict[str, object]] = [{"op": "create_page", "page_title": title}]
    for i in range(12):
        ops.append({"op": "create", "uid": f"{stem}{i:02d}",
                    "page_title": title, "parent_uid": None, "order_idx": i,
                    "text": f"{{{{TODO}}}} [[{stem} Target]] "
                            + "word " * 200})
    pkm_client.post_ops(ops, batch_id=f"{stem}-batch-0001")


def _list_tool_outputs(tools, stem: str) -> dict[str, str]:
    return {
        "query": tools.query(f"{{and: [[{stem} Target]]}}"),
        "backlinks": tools.backlinks(raw_title_of(f"{stem} Target")),
        "todos": tools.todos(f"{stem} Source"),
        "changed_blocks": tools.changed_blocks(
            since="2000-01-01", page=f"{stem} Source"),
    }


def test_query_backlinks_todos_changed_cut_at_the_budget(
        tools, pkm_client, monkeypatch):
    _seed_many_referencing_blocks(
        pkm_client, raw_title_of("mcpcut Source"), "mcpcut")
    monkeypatch.setattr(tools, "_max_chars", 6000)
    for name, out in _list_tool_outputs(tools, "mcpcut").items():
        assert len(out) <= 6000, name
        assert "(Partial list:" in out, name


def test_list_tools_under_default_budget_are_unchanged(
        tools, pkm_client, monkeypatch):
    from pkm import render
    _seed_many_referencing_blocks(
        pkm_client, raw_title_of("mcpfit Source"), "mcpfit")
    target = raw_title_of("mcpfit Target")
    out = _list_tool_outputs(tools, "mcpfit")
    assert out["query"] == render.render_groups(
        pkm_client.run_query("{and: [[mcpfit Target]]}", expand=False))
    assert out["backlinks"] == render.render_backlinks(
        target, pkm_client.get_backlinks(target))
    listed = pkm_client.todos(page="mcpfit Source")
    assert out["todos"] == render.render_todos(
        listed, topics_of(listed), local_day)
    assert out["changed_blocks"] == render.render_changed(
        pkm_client.changed("2000-01-01", until=None, page="mcpfit Source",
                           limit=500),
        local_time)
    assert all("(Partial list:" not in o for o in out.values())


def test_get_page_through_mcpserver_has_no_structured_wrapper(tools):
    server = mcp_server.build_server(["get_page"])
    result = asyncio.run(server.call_tool(
        "get_page", {"title": "Machine Learning"}))
    assert isinstance(result, types.CallToolResult)
    assert result.structured_content is None
    [content] = result.content
    assert isinstance(content, types.TextContent)
    assert content.text == tools.get_page("Machine Learning")


def test_get_page_under_default_budget_is_unchanged(tools, pkm_client):
    from pkm.render import render_page
    assert tools.get_page("Machine Learning") == render_page(
        pkm_client.get_page("Machine Learning"), include_uids=True)


def test_main_passes_max_chars_through(monkeypatch):
    monkeypatch.setattr(MCPServer, "run", lambda self, *a, **k: None)
    monkeypatch.setattr(mcp_tools, "_max_chars", mcp_tools._max_chars)
    mcp_server.main(["--max-chars", "1234"])
    assert mcp_tools._max_chars == 1234


def test_main_rejects_a_non_positive_max_chars():
    with pytest.raises(SystemExit):
        mcp_server.main(["--max-chars", "0"])


def test_main_rejects_max_chars_over_the_declared_result_limit(monkeypatch):
    monkeypatch.setattr(MCPServer, "run", lambda self, *a, **k: None)
    monkeypatch.setattr(mcp_tools, "_max_chars", mcp_tools._max_chars)
    limit = mcp_tools.MAX_RESULT_CHARS
    mcp_server.main(["--max-chars", str(limit)])
    with pytest.raises(SystemExit):
        mcp_server.main(["--max-chars", str(limit + 1)])


def test_get_block(tools):
    assert tools.get_block("uid_b3").startswith(
        "(in: Machine Learning > Papers)")


def test_search_query_backlinks_todos(tools):
    assert "## Blocks" in tools.search("Papers")
    assert "(1 total)" in tools.query("{and: [[Paper]]}")
    assert tools.backlinks("Machine Learning").startswith("# Backlinks:")
    assert "(0 total)" in tools.todos()


def _seed_dated_todos(pkm_client) -> None:
    today = date.today()
    late = today - timedelta(days=1)
    texts = [f"{{{{TODO | due: {late}}}}} late",
             f"{{{{WAITING | due: {today}}}}} now", "{{TODO}} whenever",
             f"{{{{DONE | due: {late}}}}} did"]
    pkm_client.post_ops(
        [{"op": "create", "uid": f"mcptodo{i}", "page_title": "AI",
          "parent_uid": None, "order_idx": 60 + i, "text": text}
         for i, text in enumerate(texts)], batch_id="mcp-todos-dated-1")


def test_todos_filters_by_date_and_status(tools, pkm_client):
    _seed_dated_todos(pkm_client)

    def listed(**kw: str) -> tuple[list[str], str]:
        lines = tools.todos(**kw).splitlines()
        return ([ln.rpartition("  ^")[2].split()[0] for ln in lines
                 if ln.startswith("- ")], lines[-1])

    assert listed() == (["mcptodo0", "mcptodo1", "mcptodo2"], "(3 total)")
    assert listed(due="overdue") == (["mcptodo0"], "(1 total)")
    assert listed(due="none") == (["mcptodo2"], "(1 total)")
    assert listed(status="waiting") == (["mcptodo1"], "(1 total)")
    assert listed(due="overdue", status="done") == (["mcptodo3"], "(1 total)")
    assert listed(due="none", status="done") == ([], "(0 total)")
    assert listed(topic="ai") == (["mcptodo0", "mcptodo1", "mcptodo2"],
                                  "(3 total)")
    assert listed(topic="none") == ([], "(0 total)")


def test_a_status_filter_keeps_the_topic_a_parent_gives(tools, pkm_client):
    pkm_client.post_ops(
        [{"op": "create", "uid": uid, "page_title": "TODO",
          "parent_uid": parent, "order_idx": 0, "text": text}
         for uid, parent, text in (
             ("mcptopline", None, "[[Some Project]]"),
             ("mcptoplead", "mcptopline", "{{TODO | topic: Home}} lead"),
             ("mcptopwait", "mcptoplead",
              "{{WAITING | due: 2026-12-25}} wait"))],
        batch_id="mcp-todos-topics-1")
    assert tools.todos(status="waiting", topic="HOME") == (
        "## TODO\n- {{WAITING | due: 2026-12-25}} wait  ^mcptopwait"
        "  (topic Home)\n\n(1 total)\n")
    assert "(0 total)" in tools.todos(topic="Some Project")


def test_a_filtered_todo_list_is_cut_with_the_filtered_count(
        tools, pkm_client, monkeypatch):
    _seed_many_referencing_blocks(
        pkm_client, raw_title_of("mcpdue Source"), "mcpdue")
    _seed_dated_todos(pkm_client)
    monkeypatch.setattr(tools, "_max_chars", 6000)
    out = tools.todos(due="none")
    assert len(out) <= 6000
    assert "(Partial list:" in out
    assert "of 13 blocks" in out
    for name in ("page=", "topic=", "due=", "status="):
        assert name in out


@pytest.mark.usefixtures("summer_todo_read_in_winter")
def test_todos_written_day_follows_the_clock_change(tools):
    line = "- {{TODO}} swim  ^summertodo01  (topic AI)  (written 2026-07-10)"
    out = tools.todos()
    assert line in out.splitlines()


@pytest.mark.usefixtures("no_requests")
def test_todos_refuses_a_mistyped_date_before_any_request(tools):
    with pytest.raises(TodoWordError, match="overdue, today, week, none"):
        tools.todos(due="soon")
    with pytest.raises(TodoWordError, match="is not a topic: use a name or"):
        tools.todos(topic="")


@pytest.mark.usefixtures("no_requests")
def test_todos_refuses_an_unknown_status_before_any_request(tools):
    server = mcp_server.build_server(["todos"])
    with pytest.raises(ToolError, match="'open'"):
        asyncio.run(server.call_tool("todos", {"status": "late"}))


def test_changed_blocks_lists_a_freshly_created_block(tools, pkm_client):
    pkm_client.post_ops([
        {"op": "create", "uid": "mcpchanged1", "page_title": "AI",
         "parent_uid": None, "order_idx": 60, "text": "mcp changed test"},
    ], batch_id="mcp-changed-0001")
    out = tools.changed_blocks(since="2000-01-01")
    assert "mcpchanged1" in out
    assert "new" in out
    assert "(1 total)" in out


def test_current_work_lists_clusters_and_cuts_at_the_budget(
        tools, pkm_client, monkeypatch):
    for n in range(12):
        tools.save_note(f"see [[mcpwork {n + 1}]]", page=f"mcpwork {n}")
    # fewer pages than count as one bulk edit, so long lines fill the budget
    tools.save_note("[[mcpwork 3]] " + "x" * 600, page="July 8th, 2025")
    full = tools.current_work(days=7)
    assert "- [[mcpwork 3]]\n" in full
    assert full == render_clusters(pkm_client.work_clusters(7))
    monkeypatch.setattr(tools, "_max_chars", 500)
    cut = tools.current_work()
    assert len(cut) <= 500
    assert cut.startswith("(Partial list: showing ")
    assert "smaller days=" in cut


def test_changed_blocks_bad_window_raises(tools):
    with pytest.raises(ApiError):
        tools.changed_blocks(since="not-a-date")


def test_backlinks_normalizes_control_whitespace_title(tools, pkm_client):
    pkm_client.post_ops([
        {"op": "create_page", "page_title": "Ctrl\tTitle"},
        {"op": "create", "uid": "mcprefsctrl1", "page_title": "Ctrl Source",
         "parent_uid": None, "order_idx": 0, "text": "See [[Ctrl Title]]"},
    ], batch_id="mcp-refs-ctrlws-0001")

    out = tools.backlinks("Ctrl\tTitle")

    assert "## Ctrl Source" in out
    assert "See [[Ctrl Title]]" in out


def test_backlinks_returns_every_group_beyond_the_single_page_cap(
        tools, seed_backlinks):
    # Same pagination cap as the CLI's `pkm refs`: the MCP tool must not
    # silently drop groups past the route's 100-group limit.
    seed_backlinks(101)
    out = tools.backlinks("Machine Learning")
    assert out.startswith("# Backlinks: Machine Learning (102 pages)")
    assert "## BL Source 000" in out
    assert "## BL Source 100" in out


def test_search_exact_and_query_expand(tools):
    assert tools.search("machi", exact=True) == "no results\n"
    assert "uid_b4" in tools.query("{and: [[AI]]}", expand=True)


def test_save_note_returns_uids_and_writes(tools, pkm_client):
    out = tools.save_note("hello from mcp", page="AI")
    assert out.startswith("created ^")
    page = pkm_client.get_page("AI")
    assert any(n.text == "hello from mcp" for n in page.blocks)


def test_save_note_propagates_forbidden_page_title_server_error(
        tools, pkm_client):
    with pytest.raises(ApiError) as exc:
        tools.save_note("must not land", page="New #Old")

    assert str(exc.value) == (
        "400: op 0: unsupported page_title title syntax: 'New #Old'"
    )
    with pytest.raises(ApiError) as missing:
        pkm_client.get_page("New #Old")
    assert missing.value.status == 404


def test_missing_page_error_has_one_status_prefix(tools):
    with pytest.raises(ApiError) as exc:
        tools.get_page("No Such Page")
    assert str(exc.value) == "404: page not found"


def test_save_note_todo_and_outline(tools, pkm_client):
    tools.save_note("task\n  detail", page="AI", todo=True)
    assert pkm_client.todos(page="AI").total == 1


@pytest.mark.usefixtures("a_wednesday")
@pytest.mark.parametrize("due, stored", [
    (None, "{{TODO | due: 2026-12-23}} x"), ("none", "{{TODO}} x"),
    ("friday", "{{TODO | due: 2026-12-25}} x")])
def test_save_note_dates_a_todo(tools, pkm_client, due, stored):
    tools.save_note("x", page="New Todos", todo=True, due=due)
    assert [n.text for n in pkm_client.get_page("New Todos").blocks] == [
        stored]


@pytest.mark.usefixtures("a_wednesday")
@pytest.mark.parametrize("topic, stored", [
    ("Work", "{{TODO | due: 2026-12-23 | topic: Work}} x"),
    ("none", "{{TODO | due: 2026-12-23}} x")])
def test_save_note_gives_a_todo_a_topic(tools, pkm_client, topic, stored):
    tools.save_note("x", page="New Todos", todo=True, topic=topic)
    assert [n.text for n in pkm_client.get_page("New Todos").blocks] == [
        stored]


@pytest.mark.usefixtures("a_day_per_read")
def test_a_todo_with_no_page_goes_to_the_todo_page(tools, pkm_client):
    tools.save_note("x", todo=True, due="today")
    assert [n.text for n in pkm_client.get_page("TODO").blocks] == [
        "{{TODO | due: 2026-12-23}} x"]
    tools.save_note("a note")
    assert [n.text for n in pkm_client.get_page(
        "December 24th, 2026").blocks] == ["a note"]


@pytest.mark.usefixtures("no_requests")
def test_a_date_that_cannot_be_used_is_refused_before_any_request(tools):
    with pytest.raises(ValueError, match="todo"):
        tools.save_note("x", due="today")
    with pytest.raises(TodoWordError, match='"soon" is not a date'):
        tools.save_note("x", todo=True, due="soon")
    with pytest.raises(TodoWordError, match='"soon" is not a date'):
        tools.update_block("uid_b6", due="soon")
    with pytest.raises(BuildError, match=r'batch\[0\]: .*"soon"'):
        tools.batch([{"command": "todo", "params": {
            "page": "AI", "text": "x", "due": "soon"}}])


@pytest.mark.usefixtures("no_requests")
def test_a_topic_that_cannot_be_used_is_refused_before_any_request(tools):
    with pytest.raises(BuildError, match="topic needs todo"):
        tools.save_note("x", topic="Work")
    words = r'"\[\]" is not a topic: use a name or none'
    with pytest.raises(TodoWordError, match=words):
        tools.save_note("x", todo=True, topic="[]")
    with pytest.raises(TodoWordError, match=words):
        tools.update_block("uid_b6", topic="[]")
    with pytest.raises(BuildError, match=rf"batch\[0\]: params.topic: {words}"):
        tools.batch([{"command": "todo", "params": {
            "page": "AI", "text": "x", "topic": "[]"}}])


def test_save_note_twice_to_a_control_whitespace_titled_page_appends_and_reuses_the_heading(
        tools, pkm_client):
    """Mirrors the CLI regression: a title with control whitespace
    normalizes at creation, so a second save_note call using the same raw
    spelling must see the page's real blocks instead of a false-empty
    placeholder."""
    tools.save_note("first", page="Ctrl\tTitle", parent="## Notes")
    tools.save_note("second", page="Ctrl\tTitle", parent="## Notes")
    page = pkm_client.get_page("Ctrl Title")
    headings = [n for n in page.blocks if n.text == "Notes"]
    assert len(headings) == 1
    assert [c.text for c in headings[0].children] == ["first", "second"]


@pytest.mark.usefixtures("a_wednesday")
def test_update_block_text_and_mark(tools, pkm_client):
    tools.save_note("temp", page="AI")
    uid = next(n.uid for n in pkm_client.get_page("AI").blocks
               if n.text == "temp")
    assert tools.update_block(uid, text="edited") == f"updated ^{uid}"
    assert tools.update_block(uid, mark="TODO") == f"updated ^{uid}"
    assert pkm_client.get_block(uid).block.text == \
        "{{TODO | due: 2026-12-23}} edited"


@pytest.mark.usefixtures("a_wednesday")
def test_update_block_sets_status_and_date(tools, pkm_client):
    def after(**kw) -> str:
        tools.update_block("uid_b6", **kw)
        return pkm_client.get_block("uid_b6").block.text
    tools.update_block("uid_b6", text="x")
    assert after(due="tomorrow") == "{{TODO | due: 2026-12-24}} x"
    assert after(mark="DOING") == "{{DOING | due: 2026-12-24}} x"
    assert after(mark="WAITING", due="friday") == \
        "{{WAITING | due: 2026-12-25}} x"
    assert after(topic="Work") == \
        "{{WAITING | due: 2026-12-25 | topic: Work}} x"
    assert after(mark="DONE", due="none") == "{{DONE | topic: Work}} x"
    assert after(topic="none") == "{{DONE}} x"


def test_update_block_requires_exactly_one_change(tools):
    with pytest.raises(ValueError, match="exactly one"):
        tools.update_block("uid_b6")
    with pytest.raises(ValueError, match="exactly one"):
        tools.update_block("uid_b6", text="x", mark="DONE")
    with pytest.raises(ValueError, match="exactly one"):
        tools.update_block("uid_b6", text="x", due="today")
    with pytest.raises(ValueError, match="exactly one"):
        tools.update_block("uid_b6", text="x", topic="none")


@pytest.mark.usefixtures("no_requests")
def test_update_block_rejects_an_unknown_mark(tools):
    # Only the four states the todo syntax defines; anything else
    # would be written into the block text verbatim.
    with pytest.raises(ValueError, match="TODO, DOING, WAITING, DONE"):
        tools.update_block("uid_b6", mark="MAYBE")


def test_update_block_sends_page_hint(tools, pkm_client, monkeypatch):
    # edit_block fetches the block before editing it, so it already knows
    # the block's page -- confirm that fetched title rides along as the
    # update_text op's page_title hint, which matters most for the
    # server's edit-vs-delete rescue (ops_core.py): if this block is gone
    # by the time the op lands, the hint is all the server has left to
    # name the page the edit came from.
    tools.save_note("temp", page="AI")
    uid = next(n.uid for n in pkm_client.get_page("AI").blocks
               if n.text == "temp")
    stale = pkm_client.get_block(uid)
    assert stale.page.title == "AI"
    pkm_client.post_ops([{"op": "delete", "uid": uid}],
                        batch_id="mcp-page-hint-delete-0001")
    monkeypatch.setattr(pkm_client, "get_block", lambda u: stale)

    captured: list = []
    real_post_ops = pkm_client.post_ops

    def spy(ops, batch_id: BatchId, expect=()):
        captured.extend(ops)
        return real_post_ops(ops, batch_id=batch_id, expect=expect)

    monkeypatch.setattr(pkm_client, "post_ops", spy)

    tools.update_block(uid, text="edited after delete")

    [update_op] = [op for op in captured if op.op == "update_text"]
    assert update_op.page_title == "AI"


def test_batch(tools, pkm_client):
    out = tools.batch([
        {"command": "create", "params": {"page": "AI", "text": "b1"}},
        {"command": "create", "params": {"page": "AI", "text": "b2"}},
    ])
    assert out == "applied 2 ops"


def test_batch_flags_ops_skipped_for_a_missing_uid(tools, pkm_client):
    out = tools.batch([
        {"command": "delete", "params": {"uid": "uid_typo98"}},
        {"command": "create", "params": {"page": "AI", "text": "b1"}},
    ])
    assert out == ("warning: skipped 1 of 2 ops; the other 1 was applied\n"
                   "  delete ^uid_typo98: block not found; nothing written\n"
                   "the batch is committed: fix the skipped ops on their own, do not re-run it")


def test_batch_propagates_indexed_forbidden_reference_server_error(
        tools, pkm_client):
    commands = [
        {"command": "create", "params": {"page": "AI", "text": "first"}},
        {"command": "create",
         "params": {"page": "AI", "text": "[[New #Old]]"}},
    ]

    with pytest.raises(ApiError) as exc:
        tools.batch(commands)

    assert str(exc.value) == (
        "400: op 1: unsupported reference title syntax: 'New #Old'"
    )
    assert all(node.text != "first" for node in pkm_client.get_page("AI").blocks)


def test_update_block_propagates_the_nesting_refusal(tools, pkm_client):
    tools.save_note("temp", page="AI")
    uid = next(n.uid for n in pkm_client.get_page("AI").blocks
               if n.text == "temp")

    with pytest.raises(ApiError) as exc:
        tools.update_block(uid, text="[[a//" * 33 + "x" + "]]" * 33)

    assert str(exc.value) == (
        f"400: op 0: block {uid}: [[ nested 33 levels deep is over the"
        " limit of 32"
    )
    assert pkm_client.get_block(uid).block.text == "temp"


def test_save_note_empty_text_on_new_page_leaves_no_page_behind(tools, pkm_client):
    # plan_save rejects empty text after the page would already have been
    # fetched/created -- the page must not persist when the save as a
    # whole fails: page creation rides the same atomic batch.
    with pytest.raises(BuildError, match="empty"):
        tools.save_note("", page="Brand New Page")
    with pytest.raises(ApiError) as e:
        pkm_client.get_page("Brand New Page")
    assert e.value.status == 404


def test_batch_failure_after_new_page_leaves_no_page_or_blocks(tools, pkm_client):
    cmds = [
        {"command": "create",
         "params": {"page": "Brand New Page", "text": "hello"}},
        {"command": "zap", "params": {}},
    ]
    with pytest.raises(BuildError, match="unknown command"):
        tools.batch(cmds)
    with pytest.raises(ApiError) as e:
        pkm_client.get_page("Brand New Page")
    assert e.value.status == 404


def test_batch_non_object_item_raises(tools):
    with pytest.raises(BuildError, match=r"batch\[0\]"):
        tools.batch(["not a dict"])


def test_batch_missing_field_raises(tools):
    with pytest.raises(BuildError, match=r"batch\[0\].*page"):
        tools.batch([{"command": "create", "params": {"text": "x"}}])


def test_batch_wrong_typed_field_raises(tools):
    with pytest.raises(BuildError, match=r"batch\[0\].*text"):
        tools.batch([{"command": "create",
                     "params": {"page": "AI", "text": 123}}])


def test_batch_negative_index_raises(tools):
    with pytest.raises(BuildError, match=r"batch\[0\].*index"):
        tools.batch([{"command": "create",
                     "params": {"page": "AI", "text": "x", "index": -1}}])


def test_batch_unknown_alias_raises(tools):
    with pytest.raises(BuildError, match="unknown alias"):
        tools.batch([{"command": "create",
                     "params": {"page": "AI", "text": "x",
                                "parent": "{{nope}}"}}])


def test_batch_nested_but_empty_outline_items_raises(tools):
    # items=[[]] flattens to zero leaf strings -- must fail loudly, not
    # silently apply a zero-op batch.
    with pytest.raises(BuildError, match=r"batch\[0\].*items"):
        tools.batch([{"command": "outline",
                     "params": {"page": "AI", "items": [[]]}}])


def test_batch_schema_failure_leaves_no_page_or_blocks(tools, pkm_client):
    # A schema-invalid second command must fail the whole batch before the
    # first command's brand-new page is fetched/created at all: validation
    # runs before any page discovery or I/O.
    cmds = [
        {"command": "create",
         "params": {"page": "Brand New MCP Batch Page", "text": "hello"}},
        {"command": "create", "params": {"page": "AI", "text": 123}},
    ]
    with pytest.raises(BuildError, match=r"batch\[1\].*text"):
        tools.batch(cmds)
    with pytest.raises(ApiError) as e:
        pkm_client.get_page("Brand New MCP Batch Page")
    assert e.value.status == 404


def test_upload_asset(tools, pkm_client, tmp_path):
    f = tmp_path / "pic.png"
    f.write_bytes(b"\x89PNG\r\n\x1a\n" + b"0" * 50)
    out = tools.upload_asset(str(f), page="AI")
    assert "/assets/" in out and "created ^" in out


def test_upload_asset_missing_file(tools):
    with pytest.raises(ValueError, match="no such file"):
        tools.upload_asset("/nonexistent/x.png")


def test_upload_asset_invalid_parent_is_rejected_before_any_upload(
        tools, pkm_client, tmp_path):
    f = tmp_path / "pic.png"
    f.write_bytes(b"\x89PNG\r\n\x1a\n" + b"0" * 50)
    with pytest.raises(BuildError, match="not on page"):
        tools.upload_asset(str(f), page="AI", parent="((no-such-uid))")
    assert pkm_client.search_assets("pic.png").total == 0


def test_upload_asset_post_ops_failure_deletes_the_orphaned_asset(
        tools, pkm_client, tmp_path, monkeypatch):
    f = tmp_path / "pic.png"
    f.write_bytes(b"\x89PNG\r\n\x1a\n" + b"0" * 50)

    def _fail(ops, batch_id: BatchId):
        raise ApiError(500, "boom")

    monkeypatch.setattr(pkm_client, "post_ops", _fail)
    with pytest.raises(ApiError):
        tools.upload_asset(str(f), page="AI")
    assert pkm_client.search_assets("pic.png").total == 0


def test_upload_asset_post_ops_failure_does_not_delete_a_pre_existing_asset(
        tools, pkm_client, tmp_path, monkeypatch):
    f = tmp_path / "pic.png"
    f.write_bytes(b"\x89PNG\r\n\x1a\n" + b"0" * 50)
    tools.upload_asset(str(f), page="AI")  # lands for real -- now in use

    def _fail(ops, batch_id: BatchId):
        raise ApiError(500, "boom")

    monkeypatch.setattr(pkm_client, "post_ops", _fail)
    with pytest.raises(ApiError):
        tools.upload_asset(str(f), page="Machine Learning")
    assert pkm_client.search_assets("pic.png").total == 1


def test_search_assets(tools, tmp_path):
    f = tmp_path / "diagram.png"
    f.write_bytes(b"\x89PNG\r\n\x1a\n" + b"0" * 50)
    tools.upload_asset(str(f), page="AI")
    out = tools.search_assets("diagram")
    assert "diagram.png" in out
    assert "/assets/" in out
    assert tools.search_assets("nothing-matches-this") == "no assets found"


def test_get_page_resolve_refs(tools):
    out = tools.get_page("July 7th, 2026", resolve_refs=True)
    assert '"[[Attention Is All You Need]] is a [[Paper]]" ((uid_b3))' in out


def test_save_note_heading_levels(tools, pkm_client):
    tools.save_note("# Big", page="AI")
    page = pkm_client.get_page("AI")
    assert any(n.text == "Big" and n.heading == 1
               for n in page.blocks)


@pytest.mark.usefixtures("a_wednesday")
def test_update_block_sets_heading_and_mark_preserves_it(tools, pkm_client):
    tools.save_note("temp", page="AI")
    uid = next(n.uid for n in pkm_client.get_page("AI").blocks
               if n.text == "temp")
    tools.update_block(uid, text="### Section")
    block = pkm_client.get_block(uid).block
    assert (block.text, block.heading) == ("Section", 3)
    tools.update_block(uid, mark="TODO")
    block = pkm_client.get_block(uid).block
    assert (block.text, block.heading) == (
        "{{TODO | due: 2026-12-23}} Section", 3)


def test_rename_page_renames(tools, pkm_client):
    out = tools.rename_page("Paper", "Papers Renamed")
    assert out == 'renamed "Paper" -> "Papers Renamed"'
    assert pkm_client.get_page("Papers Renamed").page.title == "Papers Renamed"


def test_rename_page_merges_with_allow_merge(tools, pkm_client):
    out = tools.rename_page("AI", "Machine Learning", allow_merge=True)
    assert out == 'merged "AI" into "Machine Learning"'


def test_rename_page_collision_without_allow_merge_raises(tools):
    with pytest.raises(ApiError) as e:
        tools.rename_page("AI", "Machine Learning")
    assert e.value.status == 409


def test_rename_page_propagates_the_title_length_refusal(tools, pkm_client):
    with pytest.raises(ApiError) as e:
        tools.rename_page("AI", "t" * 1001)
    assert str(e.value) == (
        "422: title of 1001 characters is over the limit of 1000")
    assert pkm_client.get_page("AI").page.title == "AI"


def test_mcp_title_arguments_keep_their_names(tools):
    by_name = {t.name: t for t in mcp_server.build_server()._tool_manager.list_tools()}
    expected = {"get_page": ["title"], "backlinks": ["title"],
                "rename_page": ["title", "new_title"]}
    for tool, names in expected.items():
        props = by_name[tool].parameters["properties"]
        for name in names:
            assert props[name]["x-brand"] == "RawTitle", (tool, name)


def test_batch_reused_alias_raises(tools):
    cmd = {"command": "create",
           "params": {"page": "AI", "text": "x", "as": "n"}}
    with pytest.raises(BuildError, match="already names"):
        tools.batch([cmd, cmd])


@pytest.mark.parametrize("as_json", [False, True])
def test_update_block_expect_through_mcpserver(tools, pkm_client, as_json):
    uid = uid_of("expect-mcp")
    pkm_client.post_ops([{"op": "create", "uid": uid, "page_title": "ExpMcp",
                          "parent_uid": None, "order_idx": 0,
                          "text": "orig"}], batch_id=batch_id_of("expect-mcp-seed"))
    server = mcp_server.build_server(["update_block"])

    def call(shown: str):
        expect: object = [{"uid": uid, "kind": "text",
                           "shown_hash": text_hash(shown)}]
        if as_json:
            expect = json.dumps(expect)
        return asyncio.run(server.call_tool(
            "update_block", {"uid": uid, "text": "new", "expect": expect}))

    with pytest.raises(Exception,
                       match="changed after the approval card showed it"):
        call("stale")
    assert pkm_client.get_block(uid).block.text == "orig"
    call("orig")
    assert pkm_client.get_block(uid).block.text == "new"



def test_a_tool_error_keeps_its_text_for_the_model(monkeypatch):
    """MCPServer hides the text of any exception but ToolError; the tools'
    refusals and the server's rejections are what the model must read."""
    def refuse(name: str) -> str:
        """Always refuses."""
        raise ValueError(f"no page {name!r}")

    monkeypatch.setattr(mcp_server, "TOOLS", (refuse,))
    server = mcp_server.build_server()
    with pytest.raises(ToolError) as caught:
        asyncio.run(server.call_tool("refuse", {"name": "X"}))
    assert str(caught.value) == "Error executing tool refuse: no page 'X'"
    assert type(caught.value) is ToolError


def test_reported_refuses_an_async_tool():
    async def later() -> str:
        return ""

    with pytest.raises(TypeError, match="later: _reported wraps sync tools"):
        mcp_server._reported(later)  # pyrefly: ignore[bad-argument-type]


# -- the assistant's subprocess: a guarded write needs the card's expect ---

def test_main_require_expect_flag(monkeypatch):
    monkeypatch.setattr(MCPServer, "run", lambda self, *a, **k: None)
    monkeypatch.setattr(mcp_tools, "_require_expect", False)
    mcp_server.main(["--tools", "update_block"])
    assert mcp_tools._require_expect is False
    mcp_server.main(["--tools", "update_block", "--require-expect"])
    assert mcp_tools._require_expect is True


def _ops_posts(anon_client) -> list[object]:
    posts: list[object] = []
    anon_client.event_hooks["request"].append(
        lambda r: posts.append(r) if r.url.path == "/api/ops" else None)
    return posts


def test_require_expect_refuses_a_guarded_write_without_one(
        tools, pkm_client, anon_client, monkeypatch):
    monkeypatch.setattr(mcp_tools, "_require_expect", True)
    uid = uid_of("uid_b4")
    before = pkm_client.get_block(uid).block.text
    posts = _ops_posts(anon_client)
    with pytest.raises(ValueError, match="update_block: no expect argument"):
        tools.update_block(uid, text="Replaced.")
    with pytest.raises(ValueError, match="batch: no expect argument"):
        tools.batch([{"command": "update",
                      "params": {"uid": uid, "text": "Replaced."}}])
    with pytest.raises(ValueError, match="batch: no expect argument"):
        tools.batch([{"command": "create",
                      "params": {"page": "AI", "text": "Never."}}])
    assert posts == []
    assert pkm_client.get_block(uid).block.text == before
    assert "Never." not in tools.get_page("AI")


def test_require_expect_takes_an_empty_expect_for_a_batch_of_creates(
        tools, monkeypatch):
    # the card gives a batch that names no stored block `expect: []`
    monkeypatch.setattr(mcp_tools, "_require_expect", True)
    tools.batch([{"command": "create",
                  "params": {"page": "AI", "text": "Created."}}], expect=[])
    assert "Created." in tools.get_page("AI")


def test_without_require_expect_a_write_needs_no_expect(tools, pkm_client):
    # external pkm-mcp callers have no approval card
    assert mcp_tools._require_expect is False
    uid = uid_of("uid_b4")
    tools.update_block(uid, text="Replaced.")
    assert pkm_client.get_block(uid).block.text == "Replaced."
    tools.batch([{"command": "update",
                  "params": {"uid": uid, "text": "Again."}}])
    assert pkm_client.get_block(uid).block.text == "Again."


_JSON_LOOKING = ['{"a": 1}', '[1, "two"]', "null"]


def _admits_free_text(schema: dict[str, object]) -> bool:
    """Whether the published schema takes a string of the caller's choosing.
    An enum names its own values, and a list or object is meant to be
    decoded."""
    branches = schema.get("anyOf")
    if isinstance(branches, list):
        return any(_admits_free_text(b) for b in branches)
    return schema.get("type") == "string" and "enum" not in schema


def _free_text_arguments() -> list[tuple[str, str]]:
    return [(tool.name, name)
            for tool in asyncio.run(mcp_server.build_server().list_tools())
            for name, schema in tool.input_schema["properties"].items()
            if _admits_free_text(schema)]


def test_no_free_text_argument_is_read_as_json():
    """MCPServer decodes a JSON-looking string for every argument not
    annotated as plain str: `str | None` and a brand included."""
    arguments = _free_text_arguments()
    assert {("update_block", "text"), ("get_page", "title"),
            ("get_block", "uid")} <= set(arguments)
    decoded = []
    for short, name in arguments:
        meta = func_metadata(getattr(mcp_tools, short))
        for sent in _JSON_LOOKING:
            if meta.pre_parse_json({name: sent}) != {name: sent}:
                decoded.append((short, name, sent))
    assert decoded == [], "see _read_strings_as_sent (pkm.mcp.tools)"


@pytest.mark.parametrize(
    "title", [raw_title_of("null"), raw_title_of('{"a": 1}')])
def test_a_json_looking_title_is_read_and_renamed_through_mcpserver(
        tools, pkm_client, title: RawTitle):
    tools.save_note("kept here", page=title)
    server = mcp_server.build_server()

    def call(name: str, **args: object) -> str:
        result = asyncio.run(server.call_tool(name, args))
        assert isinstance(result, types.CallToolResult)
        [content] = result.content
        assert isinstance(content, types.TextContent)
        return content.text

    assert "kept here" in call("get_page", title=title)
    call("backlinks", title=title)
    call("rename_page", title=title, new_title="Renamed")
    assert "kept here" in call("get_page", title="Renamed")
    call("rename_page", title="Renamed", new_title=title)
    assert "kept here" in call("get_page", title=title)


@pytest.mark.parametrize(("name", "args"), [
    ("get_page", {"title": "[1]"}),
    ("rename_page", {"title": "[1]", "new_title": "Renamed"}),
    ("rename_page", {"title": "AI", "new_title": "[1]"}),
    *[("get_block", {"uid": sent}) for sent in _JSON_LOOKING + ["[1]"]],
    *[("update_block", {"uid": sent, "text": "t"})
      for sent in _JSON_LOOKING + ["[1]"]],
])
def test_a_json_looking_title_or_uid_nothing_has_is_refused_as_text(
        tools, name, args):
    server = mcp_server.build_server([name])
    with pytest.raises(ToolError) as caught:
        asyncio.run(server.call_tool(name, args))
    assert "validation error" not in str(caught.value)


@pytest.mark.parametrize("text", _JSON_LOOKING)
def test_update_block_through_mcpserver_saves_json_looking_text(
        tools, pkm_client, text):
    uid = tools.save_note("orig", page="AI").removeprefix("created ^")
    server = mcp_server.build_server(["update_block"])
    asyncio.run(server.call_tool("update_block", {"uid": uid, "text": text}))
    assert pkm_client.get_block(uid).block.text == text


@pytest.mark.parametrize("sent", _JSON_LOOKING)
def test_save_note_through_mcpserver_takes_json_looking_strings_as_sent(
        tools, pkm_client, sent):
    # no page title can hold "["
    page = "AI" if sent.startswith("[") else sent
    server = mcp_server.build_server(["save_note"])
    asyncio.run(server.call_tool(
        "save_note", {"text": sent, "page": page, "todo": True,
                      "topic": sent}))
    block = pkm_client.get_page(page).blocks[-1]
    assert block.text.endswith(f" {sent}")
    assert f"topic: {topic_value(sent)}" in block.text


def test_save_note_refuses_a_json_looking_parent_by_name(tools):
    server = mcp_server.build_server(["save_note"])
    with pytest.raises(ToolError, match="null"):
        asyncio.run(server.call_tool(
            "save_note", {"text": "t", "page": "AI", "parent": "null"}))
