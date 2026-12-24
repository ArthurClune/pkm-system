"""Allow on the approval card applies a write only while every block the
card showed is still as the card showed it.

Each test parks a real card through `ClaudeConversation.can_use_tool`,
lets an editor write land while the card waits on the user, then allows
it and runs the real MCP tool with the input the SDK would send the CLI.
"""
import asyncio
import json
from collections.abc import Callable, Sequence
from datetime import date
from typing import Self

import pytest
from claude_agent_sdk import PermissionResultAllow, PermissionResultDeny
from fake_sdk_client import FakeSDKClient, make_engine, make_result
from tool_runner import run_tool, sdk_tool_input

from pkm.assistant import target_reader
from pkm.assistant.events import ConfirmRequest
from pkm.assistant.policy import SYSTEM_PROMPT
from pkm.assistant.write_preview import CURRENT_EXCERPT_CHARS
from pkm.assistant.target_reader import db_block_reader
from pkm.batch import BatchItemError
from pkm.client.core import ApiError
from pkm.contracts.ops import BlockUid, text_hash
from pkm.contracts.responses import BlockNode
from pkm.contracts.titles import RawTitle
from pkm.mcp import tools as mcp_tools
from pkm.refs import canonical_daily_title
from pkm.test_data.ids import batch_id_of, raw_title_of, uid_of

_B2 = uid_of("uid_b2")
_B3 = uid_of("uid_b3")
_B4 = uid_of("uid_b4")
_B4_TEXT = "Studying [[Machine Learning]] today"
_EDITED = "Edited in the editor."



@pytest.fixture()
def tools(pkm_client, monkeypatch):
    """The MCP tools as the assistant's `pkm-mcp --require-expect` runs
    them."""
    monkeypatch.setattr(mcp_tools, "_client_factory", lambda: pkm_client)
    monkeypatch.setattr(mcp_tools, "_cached_client", None)
    monkeypatch.setattr(mcp_tools, "_require_expect", True)
    return mcp_tools


@pytest.fixture()
def posted_ops(anon_client) -> list[dict[str, object]]:
    """Every `/api/ops` body the in-process client sends, as sent."""
    bodies: list[dict[str, object]] = []

    def record(request) -> None:
        if request.method == "POST" and request.url.path == "/api/ops":
            bodies.append(json.loads(request.content))

    anon_client.event_hooks["request"].append(record)
    return bodies


def _allow(tmp_path, db_path, short: str, tool_input: dict[str, object],
           meanwhile: Callable[[], object] = lambda: None,
           cards: list[ConfirmRequest] | None = None) -> dict[str, object]:
    """Park the card for `short`, add it to `cards`, run `meanwhile` while
    it waits on the user, then Allow it: the input the SDK would send the
    CLI."""
    engine = make_engine(tmp_path, read_blocks=db_block_reader(db_path))

    async def scenario():
        conv = await engine.create_conversation(SYSTEM_PROMPT, "sonnet")
        client = FakeSDKClient.instances[0]

        async def model_turn():
            decision = await conv.can_use_tool(
                f"mcp__pkm__{short}", tool_input, None)
            client.feed(make_result())
            return decision

        task = asyncio.create_task(model_turn())
        stream = conv.send("go")
        card = await asyncio.wait_for(anext(stream), timeout=5)
        assert isinstance(card, ConfirmRequest)
        if cards is not None:
            cards.append(card)
        await asyncio.to_thread(meanwhile)
        conv.resolve_confirm(card.confirm_id, True)
        decision = await asyncio.wait_for(task, timeout=5)
        _ = [ev async for ev in stream]
        await conv.close()
        return decision

    decision = asyncio.run(scenario())
    assert isinstance(decision, PermissionResultAllow)
    return sdk_tool_input(tool_input, decision)


def _edit(pkm_client, uid: BlockUid, old: str, new: str) -> None:
    """An editor's text edit, based on the text it last saw, as the web
    sends it."""
    pkm_client.post_ops([
        {"op": "update_text", "uid": uid, "text": new,
         "base_text_hash": text_hash(old)},
    ], batch_id=batch_id_of(f"editor-edit-{uid}"))


def _batch(*commands: tuple[str, dict[str, object]]) -> dict[str, object]:
    return {"commands": [{"command": c, "params": p} for c, p in commands]}


def _texts(blocks: Sequence[BlockNode]) -> list[str]:
    return [t for b in blocks for t in [b.text, *_texts(b.children)]]


def _page_texts(pkm_client, title: RawTitle) -> list[str]:
    blocks, _ = pkm_client.get_page_blocks(title)
    return _texts(blocks)


def test_allow_refuses_an_update_whose_block_was_edited_after_the_card(
        tmp_path, seeded_config, pkm_client, tools):
    sent = _allow(tmp_path, seeded_config.db_path, "update_block",
                  {"uid": _B4, "text": "Replaced."},
                  lambda: _edit(pkm_client, _B4, _B4_TEXT, _EDITED))

    with pytest.raises(ApiError) as caught:
        run_tool("update_block", sent)
    assert caught.value.status == 412
    assert "changed after the approval card showed it" in caught.value.message
    assert pkm_client.get_block(_B4).block.text == _EDITED


def test_allow_refuses_a_batch_update_whose_block_was_edited(
        tmp_path, seeded_config, pkm_client, tools):
    sent = _allow(tmp_path, seeded_config.db_path, "batch",
                  _batch(("update", {"uid": _B4, "text": "Replaced."})),
                  lambda: _edit(pkm_client, _B4, _B4_TEXT, _EDITED))

    with pytest.raises(ApiError) as caught:
        run_tool("batch", sent)
    assert caught.value.status == 412
    assert "changed after the approval card showed it" in caught.value.message
    assert pkm_client.get_block(_B4).block.text == _EDITED


def test_allow_refuses_a_move_of_a_block_whose_text_changed(
        tmp_path, seeded_config, pkm_client, tools):
    sent = _allow(tmp_path, seeded_config.db_path, "batch",
                  _batch(("move", {"uid": _B4, "page": "AI"})),
                  lambda: _edit(pkm_client, _B4, _B4_TEXT, _EDITED))

    with pytest.raises(ApiError) as caught:
        run_tool("batch", sent)
    assert caught.value.status == 412
    assert "changed after the approval card showed it" in caught.value.message
    after = pkm_client.get_block(_B4)
    assert after.page.title == "July 7th, 2026"
    assert after.block.text == _EDITED


@pytest.mark.parametrize("then", [
    (),
    (("update", {"uid": _B2, "text": "Replaced."}),),
    (("move", {"uid": _B2, "page": "AI"}),),
], ids=["delete", "delete-then-update", "delete-then-move"])
def test_allow_refuses_a_delete_after_a_child_was_added(
        tmp_path, seeded_config, pkm_client, tools, then):
    # a later update or move of the deleted block must not narrow its
    # subtree guard to its own text
    child = uid_of("addedUnderB2")

    def add_child() -> None:
        pkm_client.post_ops([
            {"op": "create", "uid": child, "page_title": "Machine Learning",
             "parent_uid": _B2, "order_idx": 1, "text": "Added meanwhile."},
        ], batch_id=batch_id_of("editor-add-child"))

    sent = _allow(tmp_path, seeded_config.db_path, "batch",
                  _batch(("delete", {"uid": _B2}), *then), add_child)

    with pytest.raises(ApiError) as caught:
        run_tool("batch", sent)
    assert caught.value.status == 412
    assert "or a block under it changed" in caught.value.message
    for uid in (_B2, _B3, child):
        assert pkm_client.get_block(uid).block.uid == uid


def test_allow_refuses_a_write_to_a_block_deleted_after_the_card(
        tmp_path, seeded_config, pkm_client, tools):
    def delete_it() -> None:
        pkm_client.post_ops([{"op": "delete", "uid": _B4}],
                            batch_id=batch_id_of("editor-delete-b4"))

    sent = _allow(tmp_path, seeded_config.db_path, "batch",
                  _batch(("update", {"uid": _B4, "text": "Replaced."})),
                  delete_it)

    with pytest.raises(ApiError) as caught:
        run_tool("batch", sent)
    assert caught.value.status == 412
    assert "was deleted after" in caught.value.message
    today = raw_title_of(canonical_daily_title(date.today()))
    assert not any("Replaced." in t for t in _page_texts(pkm_client, today))


def test_allow_refuses_a_block_that_appeared_after_the_card_said_none(
        tmp_path, seeded_config, pkm_client, tools):
    later = uid_of("appearsLater01")

    def create_it() -> None:
        pkm_client.post_ops([
            {"op": "create", "uid": later, "page_title": "AI",
             "parent_uid": None, "order_idx": 1, "text": "Made offline."},
        ], batch_id=batch_id_of("editor-create-later"))

    sent = _allow(tmp_path, seeded_config.db_path, "batch",
                  _batch(("update", {"uid": later, "text": "Replaced."})),
                  create_it)

    with pytest.raises(ApiError) as caught:
        run_tool("batch", sent)
    assert caught.value.status == 412
    assert "did not exist when" in caught.value.message
    assert pkm_client.get_block(later).block.text == "Made offline."


def test_allow_applies_when_nothing_changed(
        tmp_path, seeded_config, pkm_client, tools):
    sent = _allow(tmp_path, seeded_config.db_path, "update_block",
                  {"uid": _B4, "text": "Replaced."})

    run_tool("update_block", sent)
    assert pkm_client.get_block(_B4).block.text == "Replaced."


_LONG_UID = uid_of("longBlock001")
# Longer than the excerpt the card displays; the lone surrogate is stored
# as U+FFFD, and both the card and the check must hash what is stored.
_LONG_TEXTS = ["x" * (CURRENT_EXCERPT_CHARS + 100),
               "\ud800" + "x" * (CURRENT_EXCERPT_CHARS + 100)]


def _create_long(pkm_client, text: str) -> str:
    """Create the long block on AI; its text as stored."""
    pkm_client.post_ops([
        {"op": "create", "uid": _LONG_UID, "page_title": "AI",
         "parent_uid": None, "order_idx": 1, "text": text},
    ], batch_id=batch_id_of("create-long-block"))
    stored = pkm_client.get_block(_LONG_UID).block.text
    assert len(stored) > CURRENT_EXCERPT_CHARS
    return stored


@pytest.mark.parametrize("text", _LONG_TEXTS, ids=["long", "lone-surrogate"])
def test_allow_applies_to_an_unchanged_long_block(
        tmp_path, seeded_config, pkm_client, tools, text):
    # the card's hash of what it read equals the check's of the store
    _create_long(pkm_client, text)
    sent = _allow(tmp_path, seeded_config.db_path, "update_block",
                  {"uid": _LONG_UID, "text": "Replaced."})

    run_tool("update_block", sent)
    assert pkm_client.get_block(_LONG_UID).block.text == "Replaced."


@pytest.mark.parametrize("text", _LONG_TEXTS, ids=["long", "lone-surrogate"])
def test_allow_refuses_an_edit_past_the_excerpt(
        tmp_path, seeded_config, pkm_client, tools, text):
    # the excerpt the card displays is unchanged, but the block is not
    stored = _create_long(pkm_client, text)
    cut = CURRENT_EXCERPT_CHARS + 50
    edited = stored[:cut] + "EDIT" + stored[cut:]
    sent = _allow(tmp_path, seeded_config.db_path, "update_block",
                  {"uid": _LONG_UID, "text": "Replaced."},
                  lambda: _edit(pkm_client, _LONG_UID, stored, edited))

    with pytest.raises(ApiError) as caught:
        run_tool("update_block", sent)
    assert caught.value.status == 412
    assert pkm_client.get_block(_LONG_UID).block.text == edited


def test_an_alias_target_needs_no_expectation(
        tmp_path, seeded_config, pkm_client, tools):
    sent = _allow(tmp_path, seeded_config.db_path, "batch", _batch(
        ("create", {"page": "AI", "text": "Draft.", "as": "a"}),
        ("update", {"uid": "{{a}}", "text": "Replaced."})))

    run_tool("batch", sent)
    texts = _page_texts(pkm_client, raw_title_of("AI"))
    assert "Replaced." in texts
    assert "Draft." not in texts


@pytest.mark.parametrize("short,tool_input,shown", [
    ("update_block", {"uid": _B4, "text": "Replaced."}, [(_B4, "text")]),
    ("batch", _batch(("update", {"uid": _B4, "text": "Replaced."})),
     [(_B4, "text")]),
    ("batch", _batch(("move", {"uid": _B4, "page": "AI"})), [(_B4, "text")]),
    ("batch", _batch(("mark", {"uid": _B4, "mark": "DONE"})),
     [(_B4, "text")]),
    ("batch", _batch(("delete", {"uid": _B2})), [(_B2, "subtree")]),
    ("batch", _batch(("update", {"uid": _B4, "text": "Replaced."}),
                     ("delete", {"uid": _B2})),
     [(_B4, "text"), (_B2, "subtree")]),
])
def test_every_allowed_guarded_write_posts_its_expectations(
        tmp_path, seeded_config, pkm_client, tools, posted_ops,
        short, tool_input, shown):
    # OpBatch ignores a key it does not know, so a guard under any other
    # name, or none, would apply unchecked: read the body actually sent
    sent = _allow(tmp_path, seeded_config.db_path, short, tool_input)
    posted_ops.clear()

    run_tool(short, sent)
    (body,) = posted_ops
    expect = body["expect"]
    assert isinstance(expect, list) and expect
    assert expect == sent["expect"]
    assert [(e["uid"], e["kind"]) for e in expect] == shown
    assert all(e["shown_hash"] for e in expect)


@pytest.mark.parametrize("spec", ["((uid_b4))", " uid_b4", "uid_b4 "])
def test_a_uid_spelling_the_card_does_not_read_writes_nothing(
        tmp_path, seeded_config, pkm_client, tools, spec):
    # the card guards no stored block for it, so the write must not reach
    # one: the tool refuses the uid no block can have
    sent = _allow(tmp_path, seeded_config.db_path, "batch",
                  _batch(("update", {"uid": spec, "text": "Replaced."})),
                  lambda: _edit(pkm_client, _B4, _B4_TEXT, _EDITED))

    assert sent["expect"] == []
    with pytest.raises(BatchItemError, match="malformed uid"):
        run_tool("batch", sent)
    assert pkm_client.get_block(_B4).block.text == _EDITED
    today = raw_title_of(canonical_daily_title(date.today()))
    assert not any("Replaced." in t for t in _page_texts(pkm_client, today))


# -- a todo's status and date are written as the card showed them ----------

_CARD_DAY = date(2026, 12, 23)
_ALLOW_DAY = date(2026, 12, 24)


def _calendar(monkeypatch, day: date) -> None:
    """Make `day` today for the card's reader and for the tools."""
    class Calendar(date):
        @classmethod
        def today(cls) -> Self:
            return cls(day.year, day.month, day.day)
    monkeypatch.setattr(target_reader, "date", Calendar)
    monkeypatch.setattr(mcp_tools, "date", Calendar)


@pytest.fixture()
def overnight(tmp_path, seeded_config, tools, monkeypatch):
    """Run a write whose card was made the day before it was allowed: what
    the card showed as each block's new text."""
    def run(short: str, tool_input: dict[str, object]) -> list[str]:
        cards: list[ConfirmRequest] = []
        _calendar(monkeypatch, _CARD_DAY)
        sent = _allow(tmp_path, seeded_config.db_path, short, tool_input,
                      lambda: _calendar(monkeypatch, _ALLOW_DAY), cards)
        run_tool(short, sent)
        (card,) = cards
        assert card.preview is not None
        return [text for op in card.preview.ops
                for key, text, _ in op.content if key == "becomes"]
    return run


_B4_TODAY = "{{DOING | due: 2026-12-23}} " + _B4_TEXT


@pytest.mark.parametrize(("short", "tool_input"), [
    ("update_block", {"uid": _B4, "mark": "DOING"}),
    ("update_block", {"uid": _B4, "mark": "DOING", "due": "today"}),
    ("batch", _batch(("mark", {"uid": _B4, "mark": "DOING"}))),
    ("batch", _batch(("mark", {"uid": _B4, "mark": "DOING",
                               "due": "Today"}))),
])
def test_a_mark_allowed_after_midnight_has_the_cards_date(
        overnight, pkm_client, short, tool_input):
    assert overnight(short, tool_input) == [_B4_TODAY]
    assert pkm_client.get_block(_B4).block.text == _B4_TODAY


def test_a_weekday_allowed_after_midnight_is_the_cards(overnight,
                                                       pkm_client):
    # 24 December 2026 is a Thursday: read again that day, "thursday" would
    # be a week later
    shown = overnight("update_block", {"uid": _B4, "due": "thursday"})
    stored = "{{TODO | due: 2026-12-24}} " + _B4_TEXT
    assert shown == [stored]
    assert pkm_client.get_block(_B4).block.text == stored


@pytest.mark.parametrize(("short", "tool_input", "stored"), [
    ("save_note", {"text": "milk\neggs", "page": "AI", "todo": True},
     ["{{TODO | due: 2026-12-23}} milk", "{{TODO | due: 2026-12-23}} eggs"]),
    ("save_note", {"text": "milk\n{{DONE}} eggs", "page": "AI",
                   "todo": True},
     ["{{TODO | due: 2026-12-23}} milk", "{{TODO}} eggs"]),
    ("save_note", {"text": "milk", "page": "AI", "todo": True,
                   "due": "none"}, ["{{TODO}} milk"]),
    ("batch", _batch(("todo", {"page": "AI", "text": "milk"})),
     ["{{TODO | due: 2026-12-23}} milk"]),
    ("batch", _batch(("todo", {"page": "AI", "text": "{{TODO}} milk"})),
     ["{{TODO}} milk"]),
    ("save_note", {"text": "milk\n{{DONE}} eggs", "page": "AI",
                   "todo": True, "topic": "[[Work]]"},
     ["{{TODO | due: 2026-12-23 | topic: Work}} milk",
      "{{TODO | topic: Work}} eggs"]),
    *(("save_note", {"text": "milk\n{{TODO}} eggs", "page": "AI",
                     "todo": True, "topic": f"Home{ch}Garden"},
       ["{{TODO | due: 2026-12-23 | topic: Home Garden}} milk",
        "{{TODO | topic: Home Garden}} eggs"])
      for ch in "\r\x0b\x0c\x1c\x1d\x1e\x85\u2028\u2029"),
    *(("save_note", {"text": "milk", "page": "AI", "todo": True,
                     "topic": topic},
       [f"{{{{TODO | due: 2026-12-23 | topic: {topic}}}}} milk"])
      for topic in ("2027", "true", '"Work"')),
])
def test_a_new_todo_allowed_after_midnight_has_the_cards_date(
        overnight, pkm_client, short, tool_input, stored):
    before = _page_texts(pkm_client, raw_title_of("AI"))
    overnight(short, tool_input)
    after = _page_texts(pkm_client, raw_title_of("AI"))
    assert after == [*before, *stored]


@pytest.mark.parametrize("topic", ["2027", "true", '"Work"', "a\x85b"])
def test_a_topic_mark_writes_what_the_card_showed(overnight, pkm_client,
                                                  topic):
    shown = overnight("update_block", {"uid": _B4, "mark": "DONE",
                                       "topic": topic})
    kept = topic.replace("\x85", " ")
    assert shown == [f"{{{{DONE | topic: {kept}}}}} {_B4_TEXT}"]
    assert [pkm_client.get_block(_B4).block.text] == shown


@pytest.mark.parametrize(("short", "tool_input"), [
    ("save_note", {"text": "milk", "page": "AI", "todo": True,
                   "topic": "[null"}),
    ("update_block", {"uid": _B4, "mark": "DONE", "topic": "[null"}),
])
def test_a_topic_the_tool_would_drop_is_denied_with_no_card(
        tmp_path, seeded_config, short, tool_input):
    engine = make_engine(tmp_path,
                         read_blocks=db_block_reader(seeded_config.db_path))

    async def scenario():
        conv = await engine.create_conversation(SYSTEM_PROMPT, "sonnet")

        async def model_turn():
            decision = await conv.can_use_tool(
                f"mcp__pkm__{short}", tool_input, None)
            FakeSDKClient.instances[0].feed(make_result())
            return decision

        task = asyncio.create_task(model_turn())
        events = []
        async for ev in conv.send("go"):
            events.append(ev)
            if isinstance(ev, ConfirmRequest):
                conv.resolve_confirm(ev.confirm_id, False)
        decision = await asyncio.wait_for(task, timeout=5)
        await conv.close()
        return events, decision

    events, decision = asyncio.run(scenario())
    assert not any(isinstance(ev, ConfirmRequest) for ev in events)
    assert isinstance(decision, PermissionResultDeny)
    assert "would not reach the tool" in decision.message


@pytest.mark.parametrize("page", [{}, {"page": None}])
def test_a_note_with_no_page_allowed_after_midnight_is_on_the_cards_day(
        overnight, pkm_client, page):
    overnight("save_note", {"text": "milk", **page})
    card_day, allow_day = (raw_title_of(canonical_daily_title(day))
                           for day in (_CARD_DAY, _ALLOW_DAY))
    assert _page_texts(pkm_client, card_day) == ["milk"]
    assert _page_texts(pkm_client, allow_day) == []


@pytest.mark.parametrize("page", [{}, {"page": None}])
def test_a_todo_with_no_page_is_on_the_todo_page_with_the_cards_date(
        overnight, pkm_client, page):
    overnight("save_note", {"text": "milk", "todo": True, **page})
    assert _page_texts(pkm_client, raw_title_of("TODO")) == [
        "{{TODO | due: 2026-12-23}} milk"]


@pytest.mark.parametrize("before", [
    [("delete", {"uid": _B4})],
    [("delete", {"uid": _B2}),
     ("create", {"page": "Machine Learning", "parent": f"(({_B2}))",
                 "text": "new", "as": "x"})],
], ids=["deleted", "created under a deleted block"])
def test_a_mark_the_server_skips_puts_its_text_on_a_daily_note(
        overnight, pkm_client, before):
    # what the card's warnings say of these two batches
    spec = _B4 if len(before) == 1 else "{{x}}"
    text = _B4_TEXT if len(before) == 1 else "new"
    overnight("batch", _batch(*before, ("mark", {"uid": spec,
                                                 "mark": "DOING"})))
    today = raw_title_of(canonical_daily_title(date.today()))
    assert "{{DOING | due: 2026-12-23}} " + text in _page_texts(
        pkm_client, today)


@pytest.mark.parametrize("commands", [
    [("update", {"uid": _B4, "text": "## Errands"}),
     ("mark", {"uid": _B4, "mark": "DOING"}),
     ("mark", {"uid": _B4, "mark": "WAITING", "due": "none"}),
     ("mark", {"uid": _B4, "topic": "R&D [core] | ops"})],
    [("mark", {"uid": _B4, "due": "friday"}),
     ("update", {"uid": _B4, "text": "{{DONE}} plain"}),
     ("mark", {"uid": _B4, "mark": "TODO"})],
    [("create", {"page": "AI", "text": "# Shop", "as": "s"}),
     ("mark", {"uid": "{{s}}", "mark": "TODO"}),
     ("todo", {"page": "Machine Learning", "text": "{{WAITING}} milk",
               "parent": "{{s}}", "index": 0, "as": "m"}),
     ("mark", {"uid": "{{m}}", "mark": "DOING"}),
     ("move", {"uid": _B4, "page": "AI", "parent": "{{m}}"}),
     ("mark", {"uid": _B4, "mark": "DONE"})],
    [("outline", {"page": "AI", "items": ["a", ["b"]]}),
     ("mark", {"uid": _B4, "mark": "TODO"}),
     ("mark", {"uid": _B2, "due": "tomorrow"}),
     ("delete", {"uid": _B2})],
], ids=["updated", "marked-updated", "created-moved", "deleted"])
def test_the_new_texts_on_the_card_are_the_ones_sent(
        overnight, posted_ops, commands):
    shown = overnight("batch", _batch(*commands))
    (body,) = [b for b in posted_ops if b["expect"]]
    ops = body["ops"]
    assert isinstance(ops, list)
    # of a batch's updates, only a mark carries a hash
    assert shown == [op["text"] for op in ops
                     if op["op"] == "update_text" and op["base_text_hash"]]
    assert len(shown) == sum(command == "mark" for command, _ in commands)


@pytest.mark.parametrize(("short", "tool_input"), [
    ("update_block", {"uid": _B4, "due": "friday"}),
    ("batch", _batch(("mark", {"uid": _B4, "due": "friday"}))),
    ("batch", _batch(("create", {"page": "AI", "text": "new"}),
                     ("mark", {"uid": _B4, "mark": "DONE"}))),
])
def test_allow_refuses_a_mark_whose_block_was_edited_after_the_card(
        tmp_path, seeded_config, pkm_client, tools, short, tool_input):
    sent = _allow(tmp_path, seeded_config.db_path, short, tool_input,
                  lambda: _edit(pkm_client, _B4, _B4_TEXT, _EDITED))

    with pytest.raises(ApiError) as caught:
        run_tool(short, sent)
    assert caught.value.status == 412
    assert "changed after the approval card showed it" in caught.value.message
    assert pkm_client.get_block(_B4).block.text == _EDITED
    assert "new" not in _page_texts(pkm_client, raw_title_of("AI"))
