import re
from urllib.parse import unquote

import pytest

from pkm.local_docs import local_href
from pkm.assistant.policy import (
    MCP_ONLY_TOOLS,
    SYSTEM_PROMPT,
    READ_TOOLS,
    WRITE_PREVIEW_FIELDS,
    WRITE_TOOLS,
    available_models,
    classify_tool,
    default_model,
    mcp_tool_name,
    read_tool_names,
    resolve_model,
    short_tool_name,
    tool_summary,
)


def test_tool_names_namespaced():
    assert mcp_tool_name("search") == "mcp__pkm__search"
    assert set(read_tool_names()) == {
        "mcp__pkm__get_page", "mcp__pkm__get_block", "mcp__pkm__search",
        "mcp__pkm__query", "mcp__pkm__backlinks", "mcp__pkm__todos",
        "mcp__pkm__changed_blocks", "mcp__pkm__current_work",
        "mcp__pkm__search_assets",
    }


def test_classify_tool():
    assert classify_tool("mcp__pkm__search") == "read"
    assert classify_tool("mcp__pkm__batch") == "write"
    assert classify_tool("Bash") == "unknown"
    assert classify_tool("mcp__other__search") == "unknown"
    assert classify_tool("mcp__pkm__made_up") == "unknown"


def test_search_assets_is_a_read_tool():
    assert classify_tool(mcp_tool_name("search_assets")) == "read"


def test_rename_page_is_a_write_tool():
    assert classify_tool(mcp_tool_name("rename_page")) == "write"


def test_upload_asset_is_not_an_assistant_tool():
    assert classify_tool(mcp_tool_name("upload_asset")) == "unknown"
    assert "upload_asset" not in WRITE_PREVIEW_FIELDS
    assert "upload_asset" not in SYSTEM_PROMPT


def test_system_prompt_names_every_write_verb():
    """The prompt enumerates the write verbs by name, so a tool added to
    WRITE_TOOLS without a matching mention leaves the assistant unaware it
    exists: this fails until the prompt names it."""
    for tool in WRITE_TOOLS:
        assert tool in SYSTEM_PROMPT, f"SYSTEM_PROMPT omits {tool!r}"


def test_short_tool_name():
    assert short_tool_name("mcp__pkm__get_page") == "get_page"
    assert short_tool_name("Bash") == "Bash"


def test_resolve_model():
    assert resolve_model("sonnet") == "sonnet"
    assert resolve_model("opus") == "opus"
    assert resolve_model("haiku") == "haiku"
    assert resolve_model("fable") == "fable"
    assert resolve_model("glm") == "glm"
    with pytest.raises(ValueError):
        resolve_model("gpt-4o")
    with pytest.raises(ValueError):
        resolve_model("")


def test_default_model_prefers_glm_when_offered():
    # glm is the preferred default, but it is only servable when a z.ai
    # key is configured -- a keyless deployment must default to sonnet
    # rather than 400 every default create.
    assert default_model(available_models(zai_configured=True)) == "glm"
    assert default_model(available_models(zai_configured=False)) == "sonnet"


def test_available_models_includes_glm_only_when_zai_configured():
    with_key = available_models(zai_configured=True)
    without_key = available_models(zai_configured=False)
    assert "glm" in with_key
    assert "glm" not in without_key
    # the Claude models and the default are offered either way
    for models in (with_key, without_key):
        assert default_model(models) in models
        assert {"sonnet", "opus", "haiku", "fable"} <= set(models)


def test_tool_summary():
    assert tool_summary("search", {"q": "quarterly review"}) == 'searching "quarterly review"'
    assert tool_summary("get_page", {"title": "Projects"}) == 'reading page "Projects"'
    assert tool_summary("backlinks", {"title": "Alice"}) == 'backlinks for "Alice"'
    assert tool_summary("todos", {}) == "listing TODOs"
    # unknown keys fall back to the verb name
    assert tool_summary("get_block", {}) == "get_block"


def test_tool_summary_still_clips_at_120_for_the_running_indicator():
    # tool_summary feeds the transient "…searching ..." line next to a
    # running tool, not the write-approval preview -- keep it short.
    out = tool_summary("search", {"q": "x" * 500})
    assert len(out) < 200


def test_system_prompt_mentions_tools_and_confirm():
    assert "search" in SYSTEM_PROMPT
    assert "backlinks" in SYSTEM_PROMPT
    assert "confirm" in SYSTEM_PROMPT.lower()


def test_system_prompt_tells_model_to_cite_clickable_links():
    # The web panel renders bare /assets/<sha>/<filename> URLs and
    # ((uid)) block refs as clickable links, but only if the model emits
    # them in its FIRST answer -- the prompt must say so explicitly.
    assert "/assets/" in SYSTEM_PROMPT
    assert "((" in SYSTEM_PROMPT


def test_system_prompt_warns_against_caret_in_block_ref_citations():
    # Tool output shows blocks with trailing ^uid markers; a model can copy
    # the marker verbatim, citing ((^uid)), which the web grammar rejects.
    # The prompt must show the wrong form explicitly.
    assert "((^" in SYSTEM_PROMPT


def test_system_prompt_has_no_tool_count_to_drift():
    # The prompt once said "ten PKM verbs" while listing eleven tools; a
    # count-free sentence can't drift when tools are added.
    assert re.search(r"\b(ten|eleven|twelve)\b", SYSTEM_PROMPT.lower()) is None


def test_every_mcp_tool_is_classified():
    """Every verb `pkm-mcp` registers is named exactly once: READ_TOOLS and
    WRITE_TOOLS are what the in-app assistant gets, MCP_ONLY_TOOLS what it
    is deliberately denied. A verb added to the MCP server without an entry
    in one of them is invisible to the assistant by accident rather than
    by decision."""
    from pkm.mcp import server as mcp_server
    registered = {t.name for t in mcp_server.build_server()._tool_manager.list_tools()}
    read, write, only = set(READ_TOOLS), set(WRITE_TOOLS), set(MCP_ONLY_TOOLS)
    assert registered == read | write | only
    assert not (read & write or read & only or write & only)


def test_current_work_summary():
    assert tool_summary("current_work", {"days": 7}) == "listing recent work"


def test_changed_blocks_summary():
    assert tool_summary("changed_blocks", {"since": "2026-09-24"}) == \
        "listing changes since 2026-09-24"
    assert tool_summary("changed_blocks", {}) == "changed_blocks"


def test_prompt_local_copy_example_matches_local_href():
    example = "Papers/Machine Learning/complex paper.pdf"
    target = re.search(
        r"Local copy:: \[complex paper\.pdf\]\((/api/local/\S+?)\)\s*$",
        SYSTEM_PROMPT, re.MULTILINE)
    assert target is not None
    assert target.group(1) == local_href(example)


def test_local_href_encodes_every_character_the_prompt_names():
    href = local_href("A/it's (x) & #1 100% café.pdf")
    path = href.removeprefix("/api/local/")
    for raw in "' ()&#é":
        assert raw not in path
    assert "100%25" in path
    assert path.count("/") == 1
    assert unquote(path) == "A/it's (x) & #1 100% café.pdf"


def test_reading_todos_needs_no_card():
    assert classify_tool(mcp_tool_name("todos")) == "read"
    assert "todos" not in WRITE_PREVIEW_FIELDS


def test_every_todo_marker_in_the_prompt_is_one():
    from pkm.todo import parse_marker

    section = SYSTEM_PROMPT.split("\nTodos:\n")[1].split("\n\n")[0]
    markers = re.findall(r"\{\{.*?\}\}", section)
    assert markers
    for marker in markers:
        assert parse_marker(marker) is not None, marker
    assert any("due:" in marker for marker in markers)


def test_the_prompt_says_what_a_todo_read_and_write_take():
    section = SYSTEM_PROMPT.split("\nTodos:\n")[1].split("\n\n")[0]
    for word in ("todos", "due", "status", "overdue", "mark", "batch",
                 "none"):
        assert word in section, word
