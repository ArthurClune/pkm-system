# pattern: Functional Core
"""What the approval card shows before an assistant write runs.

The card is the only thing between a prompt-injected model and a write
to the user's notes, so it previews what the tool will receive, not what
the model sent: each write tool's own MCPServer argument model parses the
input first (MCPServer JSON-decodes every non-`str` argument, so
`page: "null"` arrives as None and `allow_merge: "yes"` as True), and a
batch's commands go through the same schema `apply_batch` applies. Input
neither accepts is refused rather than previewed, and so is a key the
argument model does not declare: the tool drops it, so a card row for it
could only be a decoy beside the real target.

`check_write` makes that check once per call. Everything after it takes
the `CheckedWrite` it returns, so the uids the shell reads, the card and
the input Allow runs all come from the one validated call.

A write that replaces, moves or deletes an existing block also shows that
block's current text and page, which the shell reads for the uids
`target_uids` names with CURRENT_TEXT_ENTRIES and passes in: a uid alone
does not tell the user what they are approving away. A delete removes the
block's subtree too, so for the uids it names with SUBTREE_DELETE_ENTRIES
the shell also counts the blocks under it and hashes the subtree.

That count is of the store as read, so a batch delete must not take a
block an earlier write of the same batch moved under it: the count would
leave that block and its subtree out. Such a batch is refused, and so is
one where the card cannot tell where such a move lands; for that the shell
reads the ancestors of the `((uid))` parents `ancestor_uids` names. The
CLI's batch is not checked: its user wrote the batch.

A todo's date is settled when the card is made (`_settle`): a word such as
"friday" becomes its ISO date, and so does the default of today, in the
card and in the input Allow runs alike. So does the page a save goes to
when none is given. An Allow pressed after midnight then writes the
date, on the page, that the card showed. A topic is settled too, as the
name the marker will hold. The tool reads what was settled afresh, so it is
checked to come out as the card shows it. A write that changes a todo also
shows, as `becomes`, the whole text the block will have, which is what the
tool's own planner makes of the text read.

Allow runs the write only while every block the card showed stands as
shown: `approved_input` adds an `expect` entry per such block (its full
text's hash, its subtree's for a delete, or that no block had the uid),
and the server checks them in the write's own transaction. The hashes go
from the shell's read to the tool and never through the browser or the
model.

The tool functions come from `pkm.mcp.tools`, never `pkm.mcp.server`:
constructing the server's `MCPServer` configures the root logger, and the
web server imports this module."""
from __future__ import annotations

import copy
import json
import logging
from collections.abc import Mapping, Sequence
from dataclasses import dataclass, replace
from datetime import date
from typing import Any, Literal

from mcp.server.mcpserver.utilities.func_metadata import (FuncMetadata,
                                                        func_metadata)
from pydantic import ValidationError

from pkm.assistant.policy import (CURRENT_TEXT_ENTRIES, GATE_FIELDS,
                                  GUARDED_TOOLS, SUBTREE_DELETE_ENTRIES,
                                  WRITE_PREVIEW_FIELDS, WRITE_TOOLS)
from pkm.batch import (BatchCommand, BatchItemError, NestedItem, alias_name,
                       batch_aliases, mark_changes, nested_items,
                       todo_word_problem, validate_batch)
from pkm.contracts.ops import (MAX_OPS_PER_BATCH, BlockUid, ExpectedBlock,
                               ExpectKind, Sha256Hex, text_hash)
from pkm.contracts.responses import BlockRefText
from pkm.contracts.text import well_formed
from pkm.contracts.titles import CanonicalTitle
from pkm.echo import echo, loc_text
from pkm.mcp import tools as mcp_tools
from pkm.planning import (BuildError, NewTodo, check_edit, check_new_todo,
                          created_text, default_page_title, parse_outline,
                          parse_uid_spec, plan_mark, split_heading)
from pkm.refs import parse_block_uid
from pkm.todo import (Due, NoDate, NoTopic, Topic, given_due, given_topic,
                      parse_marker, settled_due)

# The card sends every content value whole, so [show] can reveal all of
# it; a longer one is refused rather than approved partly unseen.
CONTENT_LIMIT_CHARS = 50_000
# A target is a uid, title, path or parent spec. The card shows it before
# the server judges it, and a page stored before MAX_PAGE_TITLE_CHARS may
# carry a longer title, so the card bounds every target itself: a
# multi-MB value would freeze the tab the user must approve from.
TARGET_LIMIT_CHARS = 1000
# The current text is context for the target, not something the write
# sends, so the card shows its start and says how long the whole is.
CURRENT_EXCERPT_CHARS = 200
# Everything the card holds at once: a batch of many content-sized writes
# would otherwise be a card the tab cannot render for the user to approve.
PREVIEW_LIMIT_CHARS = 250_000
# A batch with more commands than one batch can carry is refused before any
# row is built.
MAX_PREVIEW_OPS = MAX_OPS_PER_BATCH
# A refusal quotes the model's input, so the message the model reads back
# (and the log line) is cut, saying how long it was.
REFUSAL_LIMIT_CHARS = 500

logger = logging.getLogger(__name__)


@dataclass(frozen=True)
class StoredBlock:
    """What the shell read for one uid."""
    page_title: CanonicalTitle
    text: str
    # How many blocks sit under it: counted only for a delete target,
    # else None.
    descendants: int | None = None
    # The blocks above it, its parent first: read only for a uid
    # `ancestor_uids` names, else None.
    ancestors: tuple[BlockUid, ...] | None = None
    # `subtree_hash` of it and every block under it, walked as the server's
    # check walks them: read with `descendants`, else None.
    subtree_hash: Sha256Hex | None = None


@dataclass(frozen=True)
class FoundBlock:
    page_title: CanonicalTitle
    # The first CURRENT_EXCERPT_CHARS code points of the text.
    excerpt: str
    # The whole text's length in code points.
    text_length: int
    # The blocks under it that a delete removes with it; None for a write
    # that leaves them where they are.
    descendants: int | None = None
    state: Literal["found"] = "found"


@dataclass(frozen=True)
class MissingBlock:
    state: Literal["missing"] = "missing"


@dataclass(frozen=True)
class CreatedInBatch:
    """A batch op on the block an earlier write of the batch creates."""
    # 1-based, as the card numbers the writes.
    write: int
    alias: str
    state: Literal["created"] = "created"


CurrentBlock = FoundBlock | MissingBlock | CreatedInBatch


@dataclass(frozen=True)
class PreviewOp:
    action: str
    # JSON values, never clipped.
    targets: list[tuple[str, object]]
    # (key, text, its length in code points)
    content: list[tuple[str, str, int]]
    warnings: list[str]
    # None: the op touches no existing block.
    current: CurrentBlock | None


@dataclass(frozen=True)
class WritePreview:
    ops: list[PreviewOp]
    # One line for logs and transcripts.
    summary: str
    # Another write, of this turn or of a stopped one, was awaiting its
    # answer or running while the blocks were read, so it may land after
    # the read and the current text may be stale. The engine stamps it;
    # until then it is True, so an unstamped card errs towards saying so.
    writes_in_flight: bool = True


@dataclass(frozen=True)
class Refusal:
    message: str


@dataclass(frozen=True)
class Approval:
    preview: WritePreview
    # What the tool runs with on Allow: the input the card was built from,
    # plus `expect` for a tool in GUARDED_TOOLS.
    tool_input: dict[str, object]


@dataclass(frozen=True)
class CheckedWrite:
    """A call write tool `short` accepts; only `check_write` makes one, so
    none exists for input the tool would refuse. `tool_input` is a deep
    copy of the input as passed, which Allow runs, so a caller's later
    change to its own input never reaches it; `ops` holds each op's
    `WRITE_PREVIEW_FIELDS` key with its params as validated, in order;
    `aliases` maps each batch alias to the index of the op that creates it,
    and `commands` holds the parsed batch (both empty outside a batch).
    `today` is the day its date words and default dates are read by."""
    short: str
    tool_input: dict[str, object]
    ops: list[tuple[str, dict[str, Any]]]
    aliases: dict[str, int]
    commands: list[BatchCommand]
    today: date


_ARG_MODELS: dict[str, FuncMetadata] = {
    name: func_metadata(getattr(mcp_tools, name)) for name in WRITE_TOOLS}


def _outline_text(items: list[NestedItem]) -> str:
    """One line per item, two spaces per level. A newline inside an item
    shows as `\\n`, so an item cannot draw what looks like a child, and a
    backslash as `\\\\`, so a literal backslash-n cannot pass for one."""
    return "\n".join(
        "  " * depth + text.replace("\\", "\\\\").replace("\n", "\\n")
        for depth, text in nested_items(items))


def _content_text(key: str, value: object) -> str:
    if key == "items" and isinstance(value, list):
        return _outline_text(value)
    return value if isinstance(value, str) else json.dumps(value)


def _quoted(value: object) -> str:
    """A value inside prose, JSON-quoted so it cannot close the quote and
    write the rest of the sentence."""
    return json.dumps(value, ensure_ascii=False)


def _merge_warning(validated: Mapping[str, Any]) -> list[str]:
    if validated.get("allow_merge") is not True:
        return []
    return [f'allow_merge is on: if {_quoted(validated["new_title"])} '
            f'exists, {_quoted(validated["title"])} is merged into it '
            '(irreversible)']


def _parent_warning(entry: str, parent: object,
                    aliases: Mapping[str, int]) -> list[str]:
    """Where a `((uid))` or `{{alias}}` parent puts the write, as
    `plan_save` and `plan_batch` decide it. A `((uid))` must be on the
    fetched page, or planning fails before anything is sent. An alias
    resolves to a block created earlier in the batch, and the create or
    move then goes under it, so the op's own `page` does not place it."""
    if not isinstance(parent, str):
        return []
    alias = alias_name(parent)
    if alias is not None and not entry.startswith("batch:"):
        return [f"parent {_quoted(parent)} is an alias, which only batch "
                "knows: nothing is written"]
    if alias is not None:
        return [f"parent {_quoted(parent)} is the block write "
                f"{aliases[alias] + 1} creates as {_quoted(alias)}: this "
                "lands under it, on that block's page, whatever the page "
                "row says"]
    if parse_uid_spec(parent) is not None:
        return [f"parent {_quoted(parent)} must be a block on the page "
                "shown, or nothing is written"]
    return []


def _missing_uid_warning(entry: str, spec: object,
                         text: object) -> list[str]:
    """A batch update or move sends its uid unchecked; the server skips
    one that names no block (`ops_core.classify_skip`) and lands the text,
    or a note, on today's daily note. A batch update plans an
    `update_text` of the text less its heading hashes, whose text lands
    only when that body is not blank (orphan_edit), and always a
    `set_heading`, whose note lands either way (orphan_structural). An
    alias names a block this batch creates, so it exists."""
    if not isinstance(spec, str) or alias_name(spec) is not None:
        return []
    if entry != "batch:update":
        return [f"if no block has uid {_quoted(spec)}, nothing moves and a "
                "note saying so is added to today's daily note"]
    if isinstance(text, str) and split_heading(text)[0].strip():
        return [f"if no block has uid {_quoted(spec)}, nothing is updated "
                "and the text is added to today's daily note instead"]
    return [f"if no block has uid {_quoted(spec)}, nothing is updated and a "
            "note saying so is added to today's daily note"]


def _warnings(entry: str, validated: Mapping[str, Any],
              aliases: Mapping[str, int],
              deletes: Mapping[str, int]) -> list[str]:
    """Fixed text around JSON-quoted values, so no value can write the
    rest of a sentence."""
    out = _merge_warning(validated) if entry == "rename_page" else []
    out += _parent_warning(entry, validated.get("parent"), aliases)
    if entry in ("batch:update", "batch:move"):
        out += _missing_uid_warning(entry, validated.get("uid"),
                                    validated.get("text"))
    if entry == "batch:mark" and deletes:
        write = deletes.get(validated["uid"])
        if write is not None:
            out.append(f"write {write + 1} deletes this block first, so "
                       "nothing is marked and the text, with this change, is "
                       "added to today's daily note instead")
        else:
            # A deleted block may be one above this one, which the card has
            # not read, so it cannot say whether this is the case.
            out.append("if an earlier write here deletes this block, or the "
                       "one it was to be created under, nothing is marked "
                       "and the text is added to today's daily note instead")
    return out


def _target_uid(entry: str, validated: Mapping[str, Any]
                ) -> BlockUid | None:
    """The existing block op `entry` replaces, moves or deletes, or None.
    An `{{alias}}` or malformed spec is never a uid: braces are outside
    the uid alphabet, so no read can be steered by one."""
    spec = validated.get("uid")
    if entry not in CURRENT_TEXT_ENTRIES or not isinstance(spec, str):
        return None
    return parse_block_uid(spec)


def _current(entry: str, validated: Mapping[str, Any],
             aliases: Mapping[str, int],
             blocks: Mapping[BlockUid, StoredBlock]) -> CurrentBlock | None:
    """The block op `entry` acts on as it stands now. Only batch knows
    aliases, so `update_block`'s `{{x}}` names no block: missing."""
    if entry not in CURRENT_TEXT_ENTRIES:
        return None
    spec = validated.get("uid")
    alias = (alias_name(spec) if entry.startswith("batch:")
             and isinstance(spec, str) else None)
    if alias is not None:
        return CreatedInBatch(write=aliases[alias] + 1, alias=alias)
    uid = _target_uid(entry, validated)
    stored = blocks.get(uid) if uid is not None else None
    if stored is None:
        return MissingBlock()
    return FoundBlock(page_title=stored.page_title,
                      excerpt=stored.text[:CURRENT_EXCERPT_CHARS],
                      text_length=len(stored.text),
                      descendants=(stored.descendants
                                   if entry in SUBTREE_DELETE_ENTRIES
                                   else None))


def _op(entry: str, validated: Mapping[str, Any],
        aliases: Mapping[str, int],
        blocks: Mapping[BlockUid, StoredBlock],
        deletes: Mapping[str, int]) -> PreviewOp:
    """One card entry: the table's targets, then any field the argument
    model declares and the table does not name (fail safe: a new field
    shows rather than vanishes), then the content, every value as
    validated. A content value of None is an absent argument and is left
    out. `deletes` maps the uid spec of each block an earlier write of the
    batch deletes to that write's index."""
    label, target_keys, content_keys = WRITE_PREVIEW_FIELDS[entry]
    named = set(target_keys) | set(content_keys)
    targets: list[tuple[str, object]] = [
        (k, validated.get(k)) for k in target_keys]
    targets += [(k, v) for k, v in validated.items() if k not in named]
    content: list[tuple[str, str, int]] = []
    for key in content_keys:
        value = validated.get(key)
        if value is None:
            continue
        text = _content_text(key, value)
        content.append((key, text, len(text)))
    return PreviewOp(action=label, targets=targets, content=content,
                     warnings=_warnings(entry, validated, aliases, deletes),
                     current=_current(entry, validated, aliases, blocks))


@dataclass(frozen=True)
class _Existing:
    """A block the store holds, by uid."""
    uid: BlockUid


@dataclass(frozen=True)
class _Made:
    """The block a batch create makes, by its `as` name."""
    alias: str


_Node = _Existing | _Made
# Where a `parent` spec puts a block: under a node, at its page's top
# level, or somewhere the card cannot place.
_Place = _Node | Literal["top", "unplaced"]
_CREATES = ("batch:create", "batch:todo")


def _node(spec: object) -> _Node | None:
    """The block a batch `uid` spec names; None for a malformed uid,
    which names no block, so the write moves or deletes nothing."""
    if not isinstance(spec, str):
        return None
    alias = alias_name(spec)
    if alias is not None:
        return _Made(alias)
    uid = parse_block_uid(spec)
    return _Existing(uid) if uid is not None else None


def _place(parent: str | None) -> _Place:
    """Where a create's or move's `parent` spec puts the block. A
    "## Heading" resolves against the fetched page, and a malformed
    `((uid))` fails planning: the card can place neither."""
    if parent is None:
        return "top"
    alias = alias_name(parent)
    if alias is not None:
        return _Made(alias)
    inner = parse_uid_spec(parent)
    uid = parse_block_uid(inner) if inner is not None else None
    return _Existing(uid) if uid is not None else "unplaced"


def _ends_under(start: _Node, target: _Node,
                parents: Mapping[_Node, _Place],
                blocks: Mapping[BlockUid, StoredBlock]) -> bool | None:
    """Whether `start` sits under `target` once the writes recorded in
    `parents` have run. A block a create or move placed follows
    `parents`; one left where it is follows its stored ancestors, read
    for each `((uid))` parent `ancestor_uids` names. None: the card cannot
    tell (an unplaced parent, an unread block, a cycle)."""
    seen: set[_Node] = {start}
    place = parents[start]
    while True:
        if place == "top":
            return False
        if place == "unplaced":
            return None
        if place == target:
            return True
        if place in seen:
            return None
        seen.add(place)
        if place in parents:
            place = parents[place]
            continue
        stored = (blocks.get(place.uid) if isinstance(place, _Existing)
                  else None)
        if stored is None or stored.ancestors is None:
            return None
        for ancestor in stored.ancestors:
            node = _Existing(ancestor)
            if node == target:
                return True
            if node in parents:
                place = node
                break
        else:
            return False


def _moved_into_delete(ops: Sequence[tuple[str, Mapping[str, Any]]],
                       blocks: Mapping[BlockUid, StoredBlock]
                       ) -> Refusal | None:
    """Why a batch delete would take an existing block an earlier write
    moved under it, or None. The delete's count is of the store as read,
    so that block and everything under it would go uncounted. Refused
    rather than warned: moving a block where the same batch then deletes
    it is never needed, so the batch can be split."""
    parents: dict[_Node, _Place] = {}
    moved: dict[_Existing, int] = {}
    for i, (entry, params) in enumerate(ops):
        if entry in _CREATES and params.get("as"):
            parents[_Made(params["as"])] = _place(params.get("parent"))
            continue
        node = _node(params.get("uid"))
        if node is None:
            continue
        if entry == "batch:move":
            parents[node] = _place(params.get("parent"))
            if isinstance(node, _Existing):
                moved[node] = i
        elif entry == "batch:delete":
            for block, write in moved.items():
                under = (False if block == node
                         else _ends_under(block, node, parents, blocks))
                if under is False:
                    continue
                deleted = (f"batch: write {i + 1} deletes "
                           f"{echo(params['uid'])} and every block under "
                           "it, and ")
                if under:
                    return Refusal(
                        f"{deleted}write {write + 1} moves an existing "
                        "block there first, so it would be deleted too; "
                        "move it elsewhere or split the batch")
                return Refusal(
                    f"{deleted}the card cannot tell whether write "
                    f"{write + 1} moves an existing block there first; "
                    "split the batch")
    return None


def _target_problem(key: str, value: object) -> str | None:
    if isinstance(value, str) and len(value) > TARGET_LIMIT_CHARS:
        return (f"{key} is {len(value)} characters; a target is at most "
                f"{TARGET_LIMIT_CHARS}")
    return None


def _where(checked: CheckedWrite, index: int) -> str:
    """What a refusal of op `index` calls it."""
    return (f"batch item {index}" if checked.short == "batch"
            else checked.short)


def _limit_problem(op: PreviewOp) -> str | None:
    """Why `op` is too large to preview, or None."""
    for key, value in op.targets:
        problem = _target_problem(key, value)
        if problem is not None:
            return problem
    current = op.current
    if isinstance(current, FoundBlock) \
            and len(current.page_title) > TARGET_LIMIT_CHARS:
        return (f"the block's page title is {len(current.page_title)} "
                f"characters; a target is at most {TARGET_LIMIT_CHARS}")
    for key, _, total in op.content:
        if total > CONTENT_LIMIT_CHARS:
            return (f"{key} is {total} characters; split the write into "
                    f"parts under {CONTENT_LIMIT_CHARS}")
    return None


def _card_size(op: PreviewOp) -> int:
    """The characters `op` puts on the card: every string target, every
    content text, every warning and the current block's text, names and
    count."""
    size = sum(len(v) for _, v in op.targets if isinstance(v, str))
    size += sum(total for _, _, total in op.content)
    size += sum(len(w) for w in op.warnings)
    current = op.current
    if isinstance(current, FoundBlock):
        size += len(current.page_title) + len(current.excerpt)
        if current.descendants is not None:
            size += len(str(current.descendants))
    elif isinstance(current, CreatedInBatch):
        size += len(current.alias)
    return size


def _first_error(exc: ValidationError) -> str:
    first = exc.errors()[0]
    path = loc_text(first["loc"])
    return f"{path}: {first['msg']}" if path else first["msg"]


def _unknown_key(meta: FuncMetadata, tool_input: Mapping[str, object]
                 ) -> str | None:
    """The first key of `tool_input` the argument model neither names nor
    aliases. MCPServer's model ignores such a key, so the tool never sees
    it."""
    declared = {name for name in meta.arg_model.model_fields}
    declared |= {f.alias for f in meta.arg_model.model_fields.values()
                 if f.alias}
    return next((k for k in tool_input if k not in declared), None)


def check_write(short: str, tool_input: Mapping[str, object],
                today: date) -> CheckedWrite | Refusal:
    """`tool_input` as write tool `short` receives it on `today`, or why the
    tool would not run it as sent. An input the check cannot handle (an
    outline nested past pydantic's depth limit, say) is refused too: raised
    out of `can_use_tool`, it would reach the SDK as a control error instead
    of a reason the model can act on. Never raises."""
    try:
        checked = _validate(short, copy.deepcopy(dict(tool_input)), today)
    except Exception as exc:  # noqa: BLE001 - documented never-raises boundary
        # The type only: the message can quote the attacker's input.
        logger.warning("checking the input of %s failed: %s", short,
                       type(exc).__name__)
        return Refusal(f"{short}: input could not be previewed")
    return _bounded(checked) if isinstance(checked, Refusal) else checked


def _bounded(refusal: Refusal) -> Refusal:
    if len(refusal.message) <= REFUSAL_LIMIT_CHARS:
        return refusal
    return Refusal(refusal.message[:REFUSAL_LIMIT_CHARS]
                   + f"… ({len(refusal.message):,} characters)")


def target_uids(checked: CheckedWrite, entries: frozenset[str]
                ) -> list[BlockUid]:
    """The existing blocks the ops in `entries` name, first-seen and
    deduped, for the shell to read before `build_write_preview`: with
    CURRENT_TEXT_ENTRIES, every block the card shows; with
    SUBTREE_DELETE_ENTRIES, those the call deletes, each with the blocks
    under it, for the shell to count and hash."""
    uids = (_target_uid(entry, validated) for entry, validated in checked.ops
            if entry in entries)
    return list(dict.fromkeys(uid for uid in uids if uid is not None))


def ancestor_uids(checked: CheckedWrite) -> list[BlockUid]:
    """The `((uid))` parents of a batch's moves and aliased creates, when
    a move comes before a delete, for the shell to read their ancestors:
    without them the card cannot tell whether the move lands inside the
    deleted subtree."""
    entries = [entry for entry, _ in checked.ops]
    if "batch:move" not in entries or "batch:delete" not in entries[
            entries.index("batch:move"):]:
        return []
    places = (_place(params.get("parent")) for entry, params in checked.ops
              if entry == "batch:move"
              or (entry in _CREATES and params.get("as")))
    return list(dict.fromkeys(place.uid for place in places
                              if isinstance(place, _Existing)))


def shown_blocks(checked: CheckedWrite,
                 blocks: Mapping[BlockUid, StoredBlock]
                 ) -> list[ExpectedBlock]:
    """One expectation per existing block the card for this call shows,
    first-seen, from the `blocks` its card was built from: the hash of the
    block's whole text (never the excerpt the card displays, so an edit
    past it still refuses), of its subtree when the call deletes it (that
    covers its own text too), or `absent` for a uid no block had. An alias
    or malformed spec names no stored block, so it expects nothing.

    Raises ValueError rather than return a weaker guard for a delete
    target read without its subtree hash."""
    kinds: dict[BlockUid, ExpectKind] = {}
    for entry, validated in checked.ops:
        uid = _target_uid(entry, validated)
        if uid is None:
            continue
        if entry in SUBTREE_DELETE_ENTRIES:
            kinds[uid] = "subtree"
        else:
            kinds.setdefault(uid, "text")
    out: list[ExpectedBlock] = []
    for uid, kind in kinds.items():
        stored = blocks.get(uid)
        if stored is None:
            out.append(ExpectedBlock(uid=uid, kind="absent"))
        elif kind == "subtree":
            if stored.subtree_hash is None:
                raise ValueError("a delete target was read without its "
                                 "subtree hash")
            out.append(ExpectedBlock(uid=uid, kind="subtree",
                                     shown_hash=stored.subtree_hash))
        else:
            out.append(ExpectedBlock(uid=uid, kind="text",
                                     shown_hash=text_hash(stored.text)))
    return out


def approved_input(checked: CheckedWrite,
                   blocks: Mapping[BlockUid, StoredBlock]
                   ) -> dict[str, object]:
    """The input the write tool runs with once the user allows the card
    built from `checked` and `blocks`: `checked.tool_input` with its dates
    and topics settled as the card shows them, and for a tool in
    GUARDED_TOOLS the `shown_blocks` as its `expect`, `[]` when the call
    names no stored block (the tool then knows the card set it). Raises as
    `shown_blocks` does, and ValueError for a call `build_write_preview`
    refuses to settle."""
    settled = _settle(checked, blocks)
    if isinstance(settled, Refusal):
        raise ValueError(settled.message)
    tool_input = settled.checked.tool_input
    if checked.short not in GUARDED_TOOLS:
        return dict(tool_input)
    return {**tool_input,
            "expect": [e.model_dump(mode="json")
                       for e in shown_blocks(checked, blocks)]}


def build_write_preview(checked: CheckedWrite,
                        blocks: Mapping[BlockUid, StoredBlock]
                        ) -> WritePreview | Refusal:
    """The card for `checked`, given the `blocks` the shell read for
    `target_uids` and `ancestor_uids`, or why the call must be refused
    instead. A call the builder cannot handle is refused, as in
    `check_write`."""
    try:
        out = _build(checked, blocks)
    except Exception as exc:  # noqa: BLE001 - documented never-raises boundary
        # The type only: the message can quote the attacker's input.
        logger.warning("write preview of %s failed: %s", checked.short,
                       type(exc).__name__)
        return Refusal(f"{checked.short}: input could not be previewed")
    return _bounded(out) if isinstance(out, Refusal) else out


def _todo_params(due: Due | None, topic: Topic | None) -> dict[str, str]:
    """`due` and `topic` as tool arguments that read the same on every day,
    without those not given."""
    params: dict[str, str] = {}
    if due is not None:
        params["due"] = (due.value if isinstance(due, NoDate)
                         else due.isoformat())
    if topic is not None:
        params["topic"] = topic.value if isinstance(topic, NoTopic) else topic
    return params


def _given_topic(word: str | None) -> Topic | None:
    """`given_topic`, with lone surrogates as the write op stores them."""
    topic = given_topic(word)
    return well_formed(topic) if isinstance(topic, str) else topic


def _stored_items(items: Sequence[tuple[int, str]],
                  todo: NewTodo) -> list[tuple[int, str]]:
    """`items` as a create that makes the depth-0 ones todos stores them,
    spelled with their heading hashes."""
    stored: list[tuple[int, str]] = []
    for depth, text in items:
        if depth == 0:
            body, level = created_text(text, todo)
            text = f"{'#' * level} {body}" if level else body
        stored.append((depth, text))
    return stored


def _settled_todo(items: Sequence[tuple[int, str]], due: Due | None,
                  topic: Topic | None, today: date) -> dict[str, str]:
    """The arguments of a create that makes the depth-0 `items` todos, with
    its dates and topic settled. Plain items share one date, so `due`
    carries it. When one is a todo already, its own marker can keep a date
    the others do not get, so `text` spells each item as it is stored
    instead; storing that again changes nothing."""
    tops = [split_heading(text)[0] for depth, text in items if depth == 0]
    if any(parse_marker(body) is not None for body in tops):
        stored = _stored_items(items, NewTodo(due, today, topic))
        return {"text": "\n".join("  " * depth + text
                                  for depth, text in stored),
                **_todo_params(due, topic)}
    if tops:
        due = settled_due(tops[0], "TODO", due, today)
    return _todo_params(due, topic)


@dataclass(frozen=True)
class _Settled:
    """`checked` with its dates and topics settled, and by op index the text
    each todo change leaves its block with."""
    checked: CheckedWrite
    becomes: dict[int, str]


def _settle(checked: CheckedWrite, blocks: Mapping[BlockUid, StoredBlock]
            ) -> _Settled | Refusal:
    """`checked` with every date word, and every date left to the default,
    as the ISO date it means on `checked.today`, every topic as the marker
    will hold it, and a save with no page given its default page by title. A
    default date depends on the text of the block marked, so it waits for
    `blocks`. Refused when a batch marks a block that does not exist, over
    which the tool fails the whole batch, or when a text it would leave is
    too long for the card, or when the tool would not read the settled input
    as the card shows it."""
    today = checked.today
    topics: list[Topic | None] = []
    for i, (_, params) in enumerate(checked.ops):
        topic = _given_topic(params.get("topic"))
        # each item of a note repeats it, so this cannot wait for the card
        problem = _target_problem("topic", topic)
        if problem is not None:
            return Refusal(f"{_where(checked, i)}: {problem}")
        topics.append(topic)
    changed: dict[int, dict[str, str]] = {}
    becomes: dict[int, str] = {}

    def mark(i: int, before: str, after: str, due: Due | None
             ) -> str | None:
        """Record one todo change, or say why the card cannot show it."""
        if len(after) > CONTENT_LIMIT_CHARS:
            return (f"the block's new text is {len(after)} characters, more "
                    "than the card can show, so the assistant cannot mark it")
        becomes[i] = after
        changed[i] = _todo_params(settled_due(
            before, checked.ops[i][1]["mark"], due, today), topics[i])
        return None

    for i, (entry, params) in enumerate(checked.ops):
        if entry == "save_note":
            if params["todo"]:
                items = parse_outline(params["text"])
                due = given_due(params["due"], today)
                changed[i] = _settled_todo(items, due, topics[i], today)
                text = changed[i].get("text")
                if text is not None and parse_outline(text) != _stored_items(
                        items, NewTodo(due, today, topics[i])):
                    return Refusal(f"{entry}: the text would be split into "
                                   "other blocks than the card shows")
            if params["page"] is None:
                changed[i] = {**changed.get(i, {}),
                              "page": default_page_title(
                                  None, today, todo=params["todo"])}
        elif entry == "batch:todo":
            changed[i] = _settled_todo([(0, params["text"])],
                                       given_due(params["due"], today),
                                       topics[i], today)
        elif entry == "update_block" and params["text"] is None:
            due = given_due(params["due"], today)
            uid = _target_uid(entry, params)
            stored = blocks.get(uid) if uid is not None else None
            if uid is None or stored is None:
                changed[i] = _todo_params(due, topics[i])
                continue
            (op,) = plan_mark(uid, stored.text, params["mark"], due, today,
                              topic=topics[i])
            problem = mark(i, stored.text, op.text, due)
            if problem is not None:
                return Refusal(f"{entry}: {problem}")
    try:
        for change in mark_changes(
                checked.commands,
                {uid: BlockRefText(text=b.text, page_title=b.page_title)
                 for uid, b in blocks.items()}, today):
            params = checked.ops[change.index][1]
            problem = mark(change.index, change.before, change.after,
                           given_due(params["due"], today))
            if problem is not None:
                return Refusal(f"batch item {change.index}: {problem}")
    except BatchItemError as exc:
        return Refusal(f"batch item {exc.index}: {exc.problem}")
    settled = _with_params(checked, changed)
    problem = _received_problem(settled)
    if problem is not None:
        return Refusal(problem)
    return _Settled(settled, becomes)


def _with_params(checked: CheckedWrite,
                 changed: Mapping[int, Mapping[str, str]]) -> CheckedWrite:
    """`checked` with the arguments in `changed`, by op index, replaced in
    both the ops the card shows and the input Allow runs."""
    ops = [(entry, {**params, **changed.get(i, {})})
           for i, (entry, params) in enumerate(checked.ops)]
    tool_input = checked.tool_input
    if checked.short != "batch":
        return replace(checked, ops=ops,
                       tool_input={**tool_input, **changed.get(0, {})})
    commands = tool_input["commands"]
    assert isinstance(commands, list)
    return replace(checked, ops=ops, tool_input={**tool_input, "commands": [
        {**raw, "params": {**raw["params"], **changed.get(i, {})}}
        for i, raw in enumerate(commands)]})


def _arguments(short: str, tool_input: Mapping[str, object]
               ) -> dict[str, Any]:
    """The arguments write tool `short` receives for `tool_input`, less
    those only the card sets. MCPServer first reads a string argument that is
    JSON, such as "null", as the value it spells."""
    meta = _ARG_MODELS[short]
    model = meta.arg_model.model_validate(
        meta.pre_parse_json(dict(tool_input)))
    return {k: v for k, v in model.model_dump(
        mode="json", by_alias=True).items() if k not in GATE_FIELDS}


def _received_problem(settled: CheckedWrite) -> str | None:
    """Why the tool would run something other than the ops the card shows,
    or None. Settling writes arguments the check of the call never saw."""
    received = _arguments(settled.short, settled.tool_input)
    if settled.short == "batch":
        ops = _batch_ops(validate_batch(received["commands"], settled.today))
    else:
        ops = [(settled.short, received)]
    for i, ((_, shown), (_, got)) in enumerate(
            zip(settled.ops, ops, strict=True)):
        for key, value in shown.items():
            if got[key] != value:
                return (f"{_where(settled, i)}: {key} {_quoted(value)} would "
                        "not reach the tool as the card shows it; use "
                        "another value")
    return None


def _batch_ops(commands: Sequence[BatchCommand]
               ) -> list[tuple[str, dict[str, Any]]]:
    return [(f"batch:{c.command}", c.params.model_dump(
        mode="json", by_alias=True)) for c in commands]


def _argument_problem(short: str, validated: Mapping[str, Any],
                      today: date) -> str | None:
    """Why the tool would refuse arguments its model accepts, or None: a
    date or topic word that names nothing, or todo arguments that do not go
    together."""
    if short not in ("save_note", "update_block"):
        return None
    problem = todo_word_problem(validated["due"], validated["topic"], today)
    if problem is not None:
        return problem
    due = given_due(validated["due"], today)
    topic = given_topic(validated["topic"])
    try:
        if short == "save_note":
            check_new_todo(validated["todo"], due, topic)
        else:
            check_edit(validated["text"], validated["mark"], due, topic)
    except BuildError as exc:
        return str(exc)
    return None


def _validate(short: str, tool_input: Mapping[str, object],
              today: date) -> CheckedWrite | Refusal:
    """`check_write`'s check, which may raise."""
    meta = _ARG_MODELS.get(short)
    if meta is None:
        return Refusal(f"{short} is not a write tool")
    gated = next((k for k in tool_input if k in GATE_FIELDS), None)
    if gated is not None:
        return Refusal(f"{short}: {gated} is set by the approval card, "
                       "never by the caller")
    unknown = _unknown_key(meta, tool_input)
    if unknown is not None:
        return Refusal(f"{short}: unknown argument {echo(unknown)}")
    try:
        validated = _arguments(short, tool_input)
    except ValidationError as exc:
        return Refusal(f"{short}: {_first_error(exc)}")
    problem = _argument_problem(short, validated, today)
    if problem is not None:
        return Refusal(f"{short}: {problem}")
    if short != "batch":
        return CheckedWrite(short=short, tool_input=dict(tool_input),
                            ops=[(short, validated)], aliases={},
                            commands=[], today=today)
    commands = validated["commands"]
    if not commands:
        return Refusal("batch: no commands to apply")
    if len(commands) > MAX_PREVIEW_OPS:
        return Refusal(f"batch: {len(commands)} commands; at most "
                       f"{MAX_PREVIEW_OPS} fit one batch, so split it")
    try:
        parsed = validate_batch(commands, today)
        aliases = batch_aliases(parsed)
    except BatchItemError as exc:
        return Refusal(f"batch item {exc.index}: {exc.problem}")
    return CheckedWrite(
        short=short,
        # decoded, when the model sent them as a JSON string
        tool_input={**tool_input, "commands": commands},
        ops=_batch_ops(parsed),
        aliases=aliases, commands=parsed, today=today)


def _build(checked: CheckedWrite,
           blocks: Mapping[BlockUid, StoredBlock]) -> WritePreview | Refusal:
    short = checked.short
    moved_in = _moved_into_delete(checked.ops, blocks)
    if moved_in is not None:
        return moved_in
    settled = _settle(checked, blocks)
    if isinstance(settled, Refusal):
        return settled
    ops: list[PreviewOp] = []
    deletes: dict[str, int] = {}
    for i, (entry, validated) in enumerate(settled.checked.ops):
        # a block already deleted never holds the text a mark would leave
        if i in settled.becomes and validated["uid"] not in deletes:
            validated = {**validated, "becomes": settled.becomes[i]}
        ops.append(_op(entry, validated, checked.aliases, blocks, deletes))
        if entry == "batch:delete":
            deletes.setdefault(validated["uid"], i)
    for i, op in enumerate(ops):
        problem = _limit_problem(op)
        if problem is not None:
            return Refusal(f"{_where(checked, i)}: {problem}")
    size = sum(_card_size(op) for op in ops)
    if size > PREVIEW_LIMIT_CHARS:
        return Refusal(f"{short}: the card would hold {size:,} characters; "
                       "split the write into parts under "
                       f"{PREVIEW_LIMIT_CHARS:,}")
    if short == "batch":
        names = ", ".join(entry.removeprefix("batch:")
                          for entry, _ in checked.ops)
        return WritePreview(ops=ops,
                            summary=f"batch: {len(ops)} ops ({names})")
    (op,) = ops
    # Values ASCII-escaped: U+2028 and friends break lines in log viewers.
    shown = ", ".join(f"{json.dumps(k)}={json.dumps(v)}"
                      for k, v in op.targets)
    return WritePreview(ops=[op], summary=f"{short}: {shown}")
