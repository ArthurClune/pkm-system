# pattern: Functional Core
"""The `pkm batch` command language: the schema a batch item must satisfy,
and the dispatch that turns a validated batch into one op list.

Transport-neutral like the planners it calls -- `pkm batch` and the MCP
`batch` tool are two front doors onto this module, and neither owns it.
What comes in is decoded JSON plus the pages the shell fetched; what goes
out is `pkm.contracts.ops` models for `POST /api/ops` to apply as one
atomic transaction.

Positioning blocks is `pkm.planning`'s job. What lives here is everything
a single command's planner cannot know: the shape of a command, `{{alias}}`
bookkeeping across commands, and which uids exist only inside this batch."""
from __future__ import annotations

import re
from collections.abc import Iterable, Iterator, Mapping, Sequence
from dataclasses import dataclass, field, replace
from datetime import date
from itertools import count
from typing import Annotated, Literal, Union

from pydantic import ConfigDict, Field, TypeAdapter, ValidationError, model_validator
from pkm.contracts.text import WellFormedModel

from pkm.contracts.ops import (BlockOp, BlockUid, CreateOp, DeleteOp, MoveOp,
                               Sha256Hex, UpdateTextOp, subtree_hash)
from pkm.contracts.responses import BlockNode, BlockRefText, walk_blocks
from pkm.contracts.titles import UNTITLED_PAGE_TITLE, RawTitle
from pkm.echo import echo, loc_text
from pkm.refs import canonicalize_title, is_blank_title, normalize_title
from pkm.planning import (BuildError, NewTodo, Planner, check_uid,
                          parse_uid_spec, plan_mark, plan_update,
                          resolve_parent)
from pkm.todo import TodoState, TodoWordError, given_due, given_topic

_ALIAS_SPEC = re.compile(r"^\{\{(.+)\}\}\Z")


def nested_items(items: Sequence[NestedItem], depth: int = 0) -> list[tuple[int, str]]:
    """Flatten a validated `outline` item list (`NestedItem`: a leaf string,
    or a list one level deeper) into (depth, text) pairs, depth-first. Shape
    is guaranteed by `OutlineParams.items` before this ever runs, so unlike
    the pre-schema version this never rejects a malformed item itself."""
    out: list[tuple[int, str]] = []
    for item in items:
        if isinstance(item, str):
            out.append((depth, item))
        else:
            out.extend(nested_items(item, depth + 1))
    return out


def alias_name(spec: str) -> str | None:
    """The name inside an `{{alias}}` spec, or None for any other spec."""
    m = _ALIAS_SPEC.match(spec)
    return m.group(1) if m else None


def _resolve_alias(spec: str | None, aliases: dict[str, BlockUid]) -> str | None:
    if isinstance(spec, str):
        m = _ALIAS_SPEC.match(spec)
        if m:
            alias = m.group(1)
            if alias not in aliases:
                raise BuildError(f"unknown alias: {echo(alias)}")
            return f"(({aliases[alias]}))"
    return spec


def _alias_uid(spec: str, aliases: dict[str, BlockUid]) -> BlockUid:
    """The one place a command's uid-or-`{{alias}}` becomes a BlockUid."""
    m = _ALIAS_SPEC.match(spec)
    if m:
        if m.group(1) not in aliases:
            raise BuildError(f"unknown alias: {echo(m.group(1))}")
        return aliases[m.group(1)]
    return BlockUid(spec)


def _in_batch_uid(spec: str | None, created: set[BlockUid]) -> BlockUid | None:
    """The uid of a `((uid))` spec naming a block created earlier in this
    batch, else None. Those uids are on none of the fetched pages, so
    `resolve_parent` would reject the spec and `Planner` could not seed its
    children's order keys from a fetched page -- both consult the fetched
    blocks, which predate the batch."""
    uid = parse_uid_spec(spec)
    return uid if uid is not None and uid in created else None


# -- Batch command schema -----------------------------------------------
#
# One discriminated model per `command` value, all rejecting unknown keys
# so a typo'd param is a validation error rather than a silent no-op. This
# is the FULL structural contract for a batch item: object shape, field
# presence/types, index range. What it deliberately does NOT check --
# whether a `page` was fetched, whether a "## Heading" move target exists --
# is inherently stateful (depends on fetched pages) and stays in each
# command's planner below, raising the same `BuildError` it always has.
# Alias order across items is `batch_aliases`' job, run right after the
# parse.

# Recursive alias for `outline`'s nested item lists: a leaf string, or a
# list of items one level deeper, e.g. ["Groceries", ["Milk", "Eggs"]].
type NestedItem = str | list[NestedItem]


class _Strict(WellFormedModel):
    """Base for every command/params model: unknown keys are a validation
    error, not a silent no-op, and a lone surrogate in a title or text is
    U+FFFD before any page is fetched, as the ops it plans would make it."""
    model_config = ConfigDict(extra="forbid")


class CreateParams(_Strict):
    page: RawTitle = Field(min_length=1)
    text: str
    parent: str | None = None
    # A 0-based position among the parent's current children (past the
    # end appends); the planner turns it into an order_idx. Plain int, not
    # OrderIdx -- this is a position, never itself an order key.
    index: int | None = Field(default=None, ge=0)
    as_: str | None = Field(default=None, alias="as")


class TodoParams(CreateParams):
    # a date word (`parse_due`); None is no date given, "none" is undated
    due: str | None = None
    # a name (`given_topic`); None is no topic given, "none" clears it
    topic: str | None = None


class OutlineParams(_Strict):
    page: RawTitle = Field(min_length=1)
    parent: str | None = None
    items: list[NestedItem] = Field(min_length=1)

    @model_validator(mode="after")
    def _require_a_leaf_item(self) -> OutlineParams:
        # `Field(min_length=1)` only bounds the top-level list -- items=[[]]
        # (or any all-empty nesting) satisfies it but flattens to zero leaf
        # strings via `nested_items`, which would otherwise plan zero ops
        # for what looks like a non-empty outline command.
        if not nested_items(self.items):
            raise ValueError("items: must contain at least one item")
        return self


class UpdateParams(_Strict):
    # A uid or an `{{alias}}` placeholder; `_alias_uid` resolves it.
    uid_spec: str = Field(alias="uid", min_length=1)
    text: str


class MarkParams(_Strict):
    # A uid or an `{{alias}}` placeholder; `_alias_uid` resolves it.
    uid_spec: str = Field(alias="uid", min_length=1)
    mark: TodoState | None = None
    # a date word (`parse_due`); None is no date given, "none" clears it
    due: str | None = None
    # a name (`given_topic`); None is no topic given, "none" clears it
    topic: str | None = None

    @model_validator(mode="after")
    def _require_a_change(self) -> MarkParams:
        if self.mark is None and self.due is None and self.topic is None:
            raise ValueError("give at least one of mark, due and topic")
        return self


class MoveParams(_Strict):
    # A uid or an `{{alias}}` placeholder; `_alias_uid` resolves it.
    uid_spec: str = Field(alias="uid", min_length=1)
    page: RawTitle = Field(min_length=1)
    parent: str | None = None
    # See CreateParams.index -- same position, not order_idx, reasoning.
    # position counts the destination's children without the moving
    # block; see `Planner.move`.
    index: int | None = Field(default=None, ge=0)


class DeleteParams(_Strict):
    # A uid or an `{{alias}}` placeholder; `_alias_uid` resolves it.
    uid_spec: str = Field(alias="uid", min_length=1)


class CreateCommand(_Strict):
    command: Literal["create"]
    params: CreateParams


class TodoCommand(_Strict):
    command: Literal["todo"]
    params: TodoParams


class OutlineCommand(_Strict):
    command: Literal["outline"]
    params: OutlineParams


class UpdateCommand(_Strict):
    command: Literal["update"]
    params: UpdateParams


class MarkCommand(_Strict):
    command: Literal["mark"]
    params: MarkParams


class MoveCommand(_Strict):
    command: Literal["move"]
    params: MoveParams


class DeleteCommand(_Strict):
    command: Literal["delete"]
    params: DeleteParams


BatchCommand = Annotated[
    Union[CreateCommand, TodoCommand, OutlineCommand, UpdateCommand,
         MarkCommand, MoveCommand, DeleteCommand],
    Field(discriminator="command")]

BATCH_COMMAND_ADAPTER: TypeAdapter[BatchCommand] = TypeAdapter(BatchCommand)


def _command_problem(exc: ValidationError) -> str:
    """Render the first of `exc`'s errors as one problem line -- a
    malformed batch fails with a clear per-item error naming the problem,
    not a pydantic error dump. The three discriminator-level error kinds
    (`model_attributes_type` for a non-object item,
    `union_tag_not_found`/`union_tag_invalid` for a missing/unrecognized
    `command`) have no useful `loc`, so they get bespoke messages; anything
    else is a `params`-shape problem, reported as its field path (with the
    discriminator's matched tag dropped from `loc` -- it's redundant with
    the message) plus pydantic's own `msg`."""
    first = exc.errors()[0]
    kind = first["type"]
    if kind == "model_attributes_type":
        return "expected an object"
    if kind == "union_tag_not_found":
        return "missing 'command'"
    if kind == "union_tag_invalid":
        return f"unknown command: {echo(str(first['ctx']['tag']))}"
    path = loc_text(first["loc"][1:])
    return f"{path}: {first['msg']}" if path else first["msg"]


def todo_word_problem(due: str | None, topic: str | None,
                      today: date) -> str | None:
    """Why the date or topic word a write is given names nothing, after the
    argument's name, or None. The batch and the approval card both ask
    here."""
    try:
        given_due(due, today)
    except TodoWordError as exc:
        return f"due: {exc}"
    try:
        given_topic(topic)
    except TodoWordError as exc:
        return f"topic: {exc}"
    return None


class BatchItemError(BuildError):
    """A batch item that fails the command schema, as a `batch[i]:
    problem` message; `index` and `problem` stay readable apart for a
    caller that phrases them its own way."""

    def __init__(self, index: int, problem: str) -> None:
        super().__init__(f"batch[{index}]: {problem}")
        self.index = index
        self.problem = problem


def _parse_command(raw: object, index: int, today: date) -> BatchCommand:
    try:
        cmd = BATCH_COMMAND_ADAPTER.validate_python(raw)
    except ValidationError as exc:
        raise BatchItemError(index, _command_problem(exc)) from None
    if isinstance(cmd, TodoCommand | MarkCommand):
        problem = todo_word_problem(cmd.params.due, cmd.params.topic, today)
        if problem is not None:
            raise BatchItemError(index, f"params.{problem}")
    return cmd


def validate_batch(commands: object, today: date) -> list[BatchCommand]:
    """Validate a full batch envelope against the command schema before any
    page discovery or I/O -- the CLI/MCP shells call this first, right
    after decoding the request body, so a malformed batch never triggers a
    page fetch or asset upload. `plan_batch` runs the same per-item parse
    as its own first step (see `_parse_command`), so a batch fails with an
    identical message whether caught here or by calling `plan_batch`
    directly -- one stable error contract regardless of which caller
    validates first. `today` is the caller's day, which the date words are
    read against."""
    if not isinstance(commands, list):
        raise BuildError("batch input must be a JSON array")
    parsed = [_parse_command(cmd, i, today)
              for i, cmd in enumerate(commands)]
    batch_aliases(parsed)
    return parsed


def _alias_refs(cmd: BatchCommand) -> list[str]:
    """The alias names a command reads: its `parent` and `uid` specs."""
    p = cmd.params
    specs = [getattr(p, "parent", None), getattr(p, "uid_spec", None)]
    return [n for s in specs
            if isinstance(s, str) and (n := alias_name(s)) is not None]


def batch_aliases(commands: Sequence[BatchCommand]) -> dict[str, int]:
    """Each `as` name mapped to the index of the item that creates it.
    Walks the items in order: an item's references are checked before its
    own `as` is recorded, so a name used before its command, or by the
    command that makes it, is unknown. A second `as` of one name is
    refused, because the later items would silently follow the newer
    block. An empty `as` is no alias, as in `_batch_create`."""
    made: dict[str, int] = {}
    for i, cmd in enumerate(commands):
        for name in _alias_refs(cmd):
            if name not in made:
                raise BatchItemError(i, f"unknown alias: {echo(name)}")
        if isinstance(cmd, CreateCommand | TodoCommand) and cmd.params.as_:
            name = cmd.params.as_
            if name in made:
                raise BatchItemError(
                    i, f"as {echo(name)} already names the block item "
                       f"{made[name]} creates")
            made[name] = i
    return made


def _named_uid(index: int, cmd: BatchCommand) -> BlockUid | None:
    """The stored block an item names, or None for one that names none or
    an `{{alias}}`. Raises `BatchItemError` for a malformed uid."""
    spec = getattr(cmd.params, "uid_spec", None)
    if spec is None or alias_name(spec) is not None:
        return None
    try:
        return check_uid(spec)
    except BuildError as exc:
        raise BatchItemError(index, f"params.uid: {exc}") from None


def check_uids(commands: Sequence[BatchCommand]) -> None:
    """Refuse a malformed uid, naming its item, for the shell to call before
    any request. The server refuses the whole batch over one, but names an
    op number at best."""
    for i, cmd in enumerate(commands):
        _named_uid(i, cmd)


def referenced_pages(commands: Sequence[BatchCommand]) -> list[RawTitle]:
    """Page titles a batch's commands need fetched (in first-seen order),
    so the shell knows what to fetch/create before planning. Reads the
    validated commands rather than the raw JSON: `update`, `mark` and
    `delete` address a block by uid and name no page, and those are exactly
    the params models without a `page` field."""
    seen: list[RawTitle] = []
    for cmd in commands:
        params = cmd.params
        if isinstance(params, CreateParams | OutlineParams | MoveParams) \
                and params.page not in seen:
            seen.append(params.page)
    return seen


def title_flag_needed(spellings: Sequence[RawTitle]) -> bool:
    """Do two of these page spellings differ only in boundary U+0020 once
    normalized? Only the server's plain-space flag says whether they name
    one page, so the shell asks for it then, and only then."""
    normalized = {normalize_title(s) for s in spellings}
    return len({n.strip(" ") for n in normalized}) < len(normalized)


def page_keys(spellings: Sequence[RawTitle],
              plain_space: bool | None) -> dict[RawTitle, RawTitle]:
    """Each page spelling a batch names -> the one spelling its page is
    fetched and planned under, so two spellings of one page share one copy
    of it. Planned apart, each would append from the same fetched blocks,
    and a later command's block would take an earlier one's slot.

    `plain_space` is the server's flag; None when `title_flag_needed` said
    the spellings do not depend on it, and then the flag-free fold
    (`normalize_title`) already joins every pair that names one page. A
    blank spelling takes the key of Untitled, where the server files it."""
    def key(page: RawTitle) -> RawTitle:
        folded = (normalize_title(page) if plain_space is None
                  else canonicalize_title(page, plain_space=plain_space))
        return UNTITLED_PAGE_TITLE if is_blank_title(folded) else folded
    return {s: key(s) for s in spellings}


def _stored_uids(specs: Iterable[str]) -> list[BlockUid]:
    """The uids among `specs`, first-seen, without the `{{alias}}` ones,
    which name blocks this batch creates."""
    return list(dict.fromkeys(_alias_uid(spec, {}) for spec in specs
                              if alias_name(spec) is None))


def subtree_uids(commands: Sequence[BatchCommand]) -> list[BlockUid]:
    """The uids whose subtrees the shell must fetch before planning, so that
    each `delete` can hash what it removes (first-seen order): every block a
    `delete` names, and every block a `move` before one of them names, since
    the move may carry it into the deleted block. None without a delete. An
    `{{alias}}` is left out: the batch itself knows that block."""
    last = max((i for i, cmd in enumerate(commands)
                if isinstance(cmd, DeleteCommand)), default=-1)
    return _stored_uids(cmd.params.uid_spec for cmd in commands[:last + 1]
                        if isinstance(cmd, DeleteCommand | MoveCommand))


def mark_uids(commands: Sequence[BatchCommand]) -> list[BlockUid]:
    """The uids a batch's `mark` commands name (first-seen order), so the
    shell knows whose text to fetch before planning. An `{{alias}}` is left
    out: the batch itself holds that block's text."""
    return _stored_uids(cmd.params.uid_spec for cmd in commands
                        if isinstance(cmd, MarkCommand))


PageBlocks = Mapping[str, Sequence[BlockNode]]


@dataclass
class _TreeModel:
    """The stored blocks the shell fetched for this batch's deletes, and the
    blocks the batch created, as uid -> parent and text, advanced through
    the batch's ops in order. A `delete` hashes the blocks under its own as
    they will be when it applies, whatever was moved in or out by then.

    It leaves alone what the server skips: an op on a block that is not
    there or is gone, a move under the block itself or one below it, and a
    move or create under a block that is gone. A parent it does not hold
    and that is not gone is a stored block outside every tree a delete or a
    move names.

    A deleted block keeps the subtree it had, and a create under one is
    held as gone too. Another device may have moved the block out of a
    deleted parent by the time the batch lands, and then a later `delete` of
    either is no skip and still needs a hash. A move under a gone block
    stays unapplied: if the server does apply it, the hash is stale and the
    texts are kept."""
    parents: dict[BlockUid, BlockUid | None] = field(default_factory=dict)
    texts: dict[BlockUid, str] = field(default_factory=dict)
    kids: dict[BlockUid, set[BlockUid]] = field(default_factory=dict)
    gone: set[BlockUid] = field(default_factory=set)

    @classmethod
    def of(cls, roots: Iterable[BlockNode],
           marked: Mapping[BlockUid, BlockRefText]) -> _TreeModel:
        """The subtrees of `roots`, which may overlap, with the text of each
        block in `marked` as read there. That read is the older one, so an
        edit between the two leaves the delete's hash stale and the server
        keeps the edit; hashed from the page, the delete would take it
        unseen."""
        model = cls()

        def add(n: BlockNode, parent: BlockUid | None) -> None:
            model._place(n.uid, parent)
            model.texts[n.uid] = (marked[n.uid].text if n.uid in marked
                                  else n.text)

        for root in roots:
            # another root's subtree may have given it a parent already
            add(root, model.parents.get(root.uid))
            for n in walk_blocks([root]):
                for c in n.children:
                    add(c, n.uid)
        return model

    def _place(self, uid: BlockUid, parent: BlockUid | None) -> None:
        old = self.parents.get(uid)
        if old is not None:
            self.kids[old].discard(uid)
        self.parents[uid] = parent
        if parent is not None:
            self.kids.setdefault(parent, set()).add(uid)

    def _subtree(self, uid: BlockUid) -> list[BlockUid]:
        """`uid` and every block below it, each once: pages read either
        side of another device's moves can put two blocks under each
        other."""
        found = [uid]
        seen = {uid}
        for u in found:
            below = self.kids.get(u, set()) - seen
            seen |= below
            found.extend(below)
        return found

    def apply(self, op: BlockOp) -> None:
        if isinstance(op, CreateOp):
            self._place(op.uid, op.parent_uid)
            self.texts[op.uid] = op.text
            if op.parent_uid in self.gone:
                self.gone.add(op.uid)
            return
        if (not isinstance(op, UpdateTextOp | MoveOp | DeleteOp)
                or op.uid not in self.parents or op.uid in self.gone):
            return
        if isinstance(op, UpdateTextOp):
            self.texts[op.uid] = op.text
        elif isinstance(op, DeleteOp):
            self.gone.update(self._subtree(op.uid))
            self._place(op.uid, None)
        elif (op.parent_uid not in self.gone
                and op.parent_uid not in self._subtree(op.uid)):
            self._place(op.uid, op.parent_uid)

    def hash(self, uid: BlockUid) -> Sha256Hex | None:
        """The hash of `uid`'s subtree, or None for a block never held: the
        batch did not create it and the fetch found none."""
        if uid not in self.parents:
            return None
        return subtree_hash((u, self.texts[u]) for u in self._subtree(uid))


@dataclass(frozen=True)
class _HeldText:
    text: str
    page: RawTitle


@dataclass
class _TextModel:
    """The text of every block the shell fetched for a `mark` or the batch
    created, advanced through the batch's ops in order, so a `mark` changes
    and hashes the text the server will hold when it applies. Read from the
    ops, not the commands: planning splits heading hashes off and adds
    markers.

    An update never adds a block: the server skips one whose uid names
    none. A delete leaves the text here: a later `mark` of the block is
    sent, as a later `update` is, for the server to skip and keep its
    text."""
    held: dict[BlockUid, _HeldText]

    @classmethod
    def of(cls, marked: Mapping[BlockUid, BlockRefText]) -> _TextModel:
        return cls({uid: _HeldText(ref.text, ref.page_title)
                    for uid, ref in marked.items()})

    def apply(self, op: BlockOp) -> None:
        if isinstance(op, CreateOp):
            self.held[op.uid] = _HeldText(op.text, op.page_title)
        elif isinstance(op, UpdateTextOp) and op.uid in self.held:
            self.held[op.uid] = replace(self.held[op.uid], text=op.text)


@dataclass
class _BatchCtx:
    """The state `plan_batch` threads through its per-command planners: the
    one `Planner` they share (sibling model and heading memo), the pages
    the shell fetched, the `{{alias}}` -> uid map that `as` params fill in,
    and the uids created so far in this batch -- which are on none of those
    fetched pages; and, as the batch has changed them so far, the tree a
    `delete` hashes and the texts a `mark` can change."""
    planner: Planner
    pages: PageBlocks
    today: date
    texts: _TextModel
    tree: _TreeModel
    keys: Mapping[RawTitle, RawTitle] = field(default_factory=dict)
    aliases: dict[str, BlockUid] = field(default_factory=dict)
    created: set[BlockUid] = field(default_factory=set)

    def page(self, title: RawTitle) -> RawTitle:
        """The spelling `title`'s page is fetched and planned under
        (`page_keys`)."""
        return self.keys.get(title, title)

    def blocks(self, title: RawTitle) -> Sequence[BlockNode]:
        if title not in self.pages:
            raise BuildError(f"page not fetched: {title}")
        return self.pages[title]

    def record(self, ops: Sequence[BlockOp]) -> None:
        """Remember the uids `ops` create, so a later command's `((uid))`
        parent or move target resolves against them, and advance the
        texts and the tree through `ops`, so a later mark or delete hashes
        what the server will hold by then."""
        self.created.update(o.uid for o in ops if isinstance(o, CreateOp))
        for op in ops:
            self.texts.apply(op)
            self.tree.apply(op)

    def resolve_parent(
        self, blocks: Sequence[BlockNode], page: RawTitle, spec: str | None
    ) -> tuple[BlockUid | None, bool, list[CreateOp]]:
        """A create/outline command's parent spec resolved to
        (parent uid, whether it is off-page, ops creating a missing
        heading). Three cases, in precedence order: a `((uid))` from earlier
        in this batch, which `resolve_parent` cannot see; a spec that
        resolves on the fetched page; a "## Heading" that isn't there yet,
        which the planner creates or reuses from its memo -- off-page either
        way, since the fetched blocks predate this batch."""
        in_batch = _in_batch_uid(spec, self.created)
        if in_batch is not None:
            return in_batch, True, []
        parent, missing = resolve_parent(blocks, spec)
        if missing is None:
            return parent, False, []
        uid, ops = self.planner.heading(blocks, page, *missing)
        return uid, True, ops


def _new_todo(cmd: CreateCommand | TodoCommand, today: date
              ) -> NewTodo | None:
    return (NewTodo(given_due(cmd.params.due, today), today,
                    given_topic(cmd.params.topic))
            if isinstance(cmd, TodoCommand) else None)


def _batch_create(cmd: CreateCommand | TodoCommand,
                  ctx: _BatchCtx) -> list[CreateOp]:
    p = cmd.params
    page = ctx.page(p.page)
    blocks = ctx.blocks(page)
    spec = _resolve_alias(p.parent, ctx.aliases)
    parent, off_page, ops = ctx.resolve_parent(blocks, page, spec)
    todo = _new_todo(cmd, ctx.today)
    if p.index is None:
        ops = [*ops, *ctx.planner.creates(blocks, page, parent,
                                          [(0, p.text)], todo, off_page)]
    else:
        ops = [*ops, ctx.planner.create_at(blocks, page, parent, p.index,
                                           p.text, todo, off_page)]
    if p.as_:
        # The content block, never a heading this command had to create
        # first: the alias names what the caller asked for.
        ctx.aliases[p.as_] = ops[-1].uid
    return ops


def _batch_outline(cmd: OutlineCommand, ctx: _BatchCtx) -> list[CreateOp]:
    p = cmd.params
    page = ctx.page(p.page)
    blocks = ctx.blocks(page)
    spec = _resolve_alias(p.parent, ctx.aliases)
    parent, off_page, ops = ctx.resolve_parent(blocks, page, spec)
    return [*ops, *ctx.planner.creates(blocks, page, parent,
                                       nested_items(p.items), todo=None,
                                       parent_off_page=off_page)]


def _batch_update(cmd: UpdateCommand, ctx: _BatchCtx) -> list[BlockOp]:
    p = cmd.params
    return plan_update(_alias_uid(p.uid_spec, ctx.aliases), p.text)


def _require_marked(commands: Sequence[BatchCommand],
                    marked: Mapping[BlockUid, BlockRefText]) -> None:
    """Refuse a `mark` of a stored block the shell found no text for: the
    op carries the whole new text, so there is nothing to write."""
    for i, cmd in enumerate(commands):
        if not isinstance(cmd, MarkCommand):
            continue
        uid = _named_uid(i, cmd)
        if uid is not None and uid not in marked:
            raise BatchItemError(
                i, f"params.uid: no block has uid {echo(uid)}")


def _batch_mark(cmd: MarkCommand, ctx: _BatchCtx) -> list[UpdateTextOp]:
    p = cmd.params
    uid = _alias_uid(p.uid_spec, ctx.aliases)
    held = ctx.texts.held[uid]
    return plan_mark(uid, held.text, p.mark, given_due(p.due, ctx.today),
                     ctx.today, page_title=held.page,
                     topic=given_topic(p.topic))


def _batch_move(cmd: MoveCommand, ctx: _BatchCtx) -> list[MoveOp]:
    p = cmd.params
    page = ctx.page(p.page)
    blocks = ctx.blocks(page)
    uid = _alias_uid(p.uid_spec, ctx.aliases)
    spec = _resolve_alias(p.parent, ctx.aliases)
    # Not `ctx.resolve_parent`: `move` never creates its target. A missing
    # heading here means the caller named a section that doesn't exist,
    # which is a mistake rather than an instruction.
    in_batch = _in_batch_uid(spec, ctx.created)
    if in_batch is not None:
        parent, off_page = in_batch, True
    else:
        parent, missing = resolve_parent(blocks, spec)
        if missing is not None:
            raise BuildError("move target heading does not exist")
        off_page = False
    idx = ctx.planner.move(blocks, page, parent, uid, p.index, off_page)
    return [MoveOp(op="move", uid=uid, parent_uid=parent,
                   order_idx=idx,
                   page_title=None if parent else page)]


def _batch_delete(cmd: DeleteCommand, ctx: _BatchCtx) -> list[DeleteOp]:
    uid = _alias_uid(cmd.params.uid_spec, ctx.aliases)
    ctx.planner.delete(uid)
    return [DeleteOp(op="delete", uid=uid,
                     base_subtree_hash=ctx.tree.hash(uid))]


@dataclass(frozen=True)
class MarkChange:
    """What one `mark` of a batch does: the item's index, the text it finds
    and the text it leaves."""
    index: int
    before: str
    after: str


def mark_changes(commands: Sequence[BatchCommand],
                 marked: Mapping[BlockUid, BlockRefText],
                 today: date) -> Iterator[MarkChange]:
    """Each `mark`'s change as `plan_batch` plans it, for the approval card,
    which has read the marked blocks (`marked`) but no page. The same
    planners run, with each create put on an empty page: where a block sits
    changes no text. Moves, deletes and outlines are passed over, since they
    change no text a `mark` can name. Raises `BatchItemError` for a `mark`
    whose uid is malformed or not in `marked`."""
    _require_marked(commands, marked)
    # A created block's stand-in uid must be none that a command names, or
    # an update of that uid would change the created block's text here.
    named = {*marked, *(getattr(cmd.params, "uid_spec", None)
                        for cmd in commands)}
    uids = (uid for n in count()
            if (uid := BlockUid(f"new-block-{n}")) not in named)
    ctx = _BatchCtx(planner=Planner(uids), pages={}, today=today,
                    texts=_TextModel.of(marked), tree=_TreeModel())
    for i, cmd in enumerate(commands):
        new: Sequence[BlockOp]
        if isinstance(cmd, CreateCommand | TodoCommand):
            p = cmd.params
            (made,) = new = ctx.planner.creates(
                [], p.page, None, [(0, p.text)], _new_todo(cmd, today))
            if p.as_:
                ctx.aliases[p.as_] = made.uid
        elif isinstance(cmd, UpdateCommand):
            new = _batch_update(cmd, ctx)
        elif isinstance(cmd, MarkCommand):
            before = ctx.texts.held[
                _alias_uid(cmd.params.uid_spec, ctx.aliases)].text
            (op,) = new = _batch_mark(cmd, ctx)
            yield MarkChange(i, before, op.text)
        else:
            continue
        ctx.record(new)


def plan_batch(commands: Sequence[object], pages: PageBlocks,
               uids: Iterator[BlockUid],
               subtrees: Mapping[str, BlockNode | None] | None = None,
               keys: Mapping[RawTitle, RawTitle] | None = None,
               *, marked: Mapping[BlockUid, BlockRefText] | None = None,
               today: date) -> list[BlockOp]:
    """Translate a batch of `{command, params}` items into one op list.

    The first step parses every item against the command schema (see
    `validate_batch`), so a malformed item -- non-object, unknown/missing
    `command`, missing/wrong-typed/extra params -- raises `BuildError`
    naming its index here too, not just when the shell validates upfront.

    `create`/`todo` accept an `as` alias so later commands in the same
    batch can reference the block just created via `parent: "{{alias}}"`.
    Those in-batch uids live in `_BatchCtx.created`, since they don't exist
    on the fetched pages that `resolve_parent`/`Planner.seed_page` consult.

    `subtrees` maps each uid of `subtree_uids` to that block's subtree, or
    None when the fetch found no block. A delete of a block fetched there,
    or created by the batch (even where the server may skip the create),
    carries `base_subtree_hash`, so the server keeps the texts as a conflict
    copy if another device edited them since the fetch. Only one that names
    no block the batch knows of is a plain delete: a uid the fetch found
    nothing for, or any stored block when `subtrees` is omitted. A moved
    block left out of `subtrees` is taken to be missing.

    `marked` maps each `mark` uid the shell fetched (see `mark_uids`) to
    that block's text and page. A `mark` applies to the text the batch has
    left by then, and carries its hash. One whose uid is not in `marked`
    fails the batch. It must be read before `pages` and `subtrees`: read
    after them, a marked and deleted block's edit in between is lost.

    `today` is the caller's day: a `todo` with no `due`, and a plain block
    a `mark` opens as a todo, are dated by it, and date words are read
    against it.

    Every fetched page is seeded into the planner's sibling model up
    front, before any command plans -- `delete` and an off-page `move`
    target carry no `blocks` of their own to seed from, so a page only
    some OTHER command in the batch references still has to be in the
    model by the time a `delete`/`move` earlier in the batch needs it.
    """
    parsed = [_parse_command(cmd, i, today)
              for i, cmd in enumerate(commands)]
    batch_aliases(parsed)
    stored = marked or {}
    _require_marked(parsed, stored)
    planner = Planner(uids)
    for title, blocks in pages.items():
        planner.seed_page(title, blocks)
    ctx = _BatchCtx(planner=planner, pages=pages, today=today,
                    texts=_TextModel.of(stored),
                    tree=_TreeModel.of(
                        [node for node in (subtrees or {}).values()
                         if node is not None], stored),
                    keys=keys or {})
    ops: list[BlockOp] = []

    for cmd in parsed:
        new: Sequence[BlockOp]
        if isinstance(cmd, CreateCommand | TodoCommand):
            new = _batch_create(cmd, ctx)
        elif isinstance(cmd, OutlineCommand):
            new = _batch_outline(cmd, ctx)
        elif isinstance(cmd, UpdateCommand):
            new = _batch_update(cmd, ctx)
        elif isinstance(cmd, MarkCommand):
            new = _batch_mark(cmd, ctx)
        elif isinstance(cmd, MoveCommand):
            new = _batch_move(cmd, ctx)
        else:
            new = _batch_delete(cmd, ctx)
        ops.extend(new)
        ctx.record(new)
    return ops


__all__ = [
    "NestedItem", "BatchCommand", "PageBlocks", "validate_batch", "alias_name",
    "batch_aliases", "check_uids",
    "referenced_pages", "subtree_uids", "mark_uids", "MarkChange",
    "mark_changes", "plan_batch", "todo_word_problem",
]
