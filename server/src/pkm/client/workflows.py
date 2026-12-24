# pattern: Imperative Shell
"""The write workflows the CLI and the MCP server both perform, in one
place: fetch what a plan needs, plan it, post it as one atomic batch. The
todo list, the one read that takes more than a request, is here too.

Each of these was duplicated line-for-line between `pkm.cli.main` and
`pkm.mcp.tools`, which is how a fix could land in one and not the other
(the ordering rules below are all bought by past bugs). What is
deliberately NOT here is presentation: the CLI prints, the MCP server
returns strings, and each shell keeps its own argument handling (stdin,
argparse exit codes, MCP's tool docstrings). These functions return
values -- created ops, an applied count -- for the shells to phrase.

The pure planners they call are `pkm.planning` and `pkm.batch`, which sit
outside every shell for the same reason this module does."""
from __future__ import annotations

import uuid
from collections.abc import Iterator, Mapping, Sequence
from dataclasses import dataclass
from datetime import date
from pathlib import Path

from pkm.batch import (BatchCommand, check_uids, mark_uids, page_keys,
                       plan_batch, referenced_pages, subtree_uids,
                       title_flag_needed, validate_batch)
from pkm.client.api import PkmClient
from pkm.client.core import ApiError
from pkm.contracts.titles import NormalizedTitle, RawTitle, as_raw_title
from pkm.contracts.ops import (BatchId, BlockOp, BlockUid, CreateOp,
                               ExpectedBlock, new_uid)
from pkm.contracts.responses import BlockNode, OpsAck, TodosPayload
from pkm.planning import (NewTodo, asset_block_text, check_edit,
                          check_new_todo, check_uid, create_page_ops,
                          default_page_title, find_block, plan_mark,
                          plan_save, plan_update, resolve_parent)
from pkm.refs import canonicalize_title, normalize_title
from pkm.todo import (Due, DueFilter, NoTopic, StatusFilter, TodoState,
                      Topic)
from pkm.todo_list import (filter_page, filter_status, filter_todos,
                           join_todos)
from pkm.todo_topics import filter_topic, topics_of


def _uids() -> Iterator[BlockUid]:
    return iter(new_uid, None)


def _batch_id() -> BatchId:
    return BatchId(uuid.uuid4().hex)


def raw_page(page: str | None) -> RawTitle | None:
    """A `--page` or tool `page` argument: typed text, so a raw title."""
    return None if page is None else as_raw_title(page)


@dataclass(frozen=True)
class TodoList:
    """The todos asked for, and the topic of every todo that was read."""
    payload: TodosPayload
    topics: Mapping[BlockUid, str | None]


def list_todos(client: PkmClient, page: str | None = None,
               status: StatusFilter = "open", when: DueFilter | None = None,
               topic: Topic | None = None) -> TodoList:
    """The todos that pass every filter given. The server is asked for every
    page's open todos, and the finished ones when those are wanted, since a
    todo's topic can come from one that a filter drops."""
    reads: list[StatusFilter] = ["open", "done"] if status == "done" else [
        "open"]
    everything = join_todos([client.todos(status=read) for read in reads])
    kept = everything
    if topic is not None:
        kept = filter_topic(
            kept, None if isinstance(topic, NoTopic) else topic)
    kept = filter_status(kept, status)
    if when is not None:
        kept = filter_todos(kept, when)
    if page is not None:
        kept = filter_page(kept, _stored_title(client, page))
    return TodoList(kept, topics_of(everything))


def _stored_title(client: PkmClient, page: str) -> NormalizedTitle:
    """`page` as the server spells it, asking for its plain-space flag only
    when boundary spaces make that matter."""
    title = normalize_title(page)
    return canonicalize_title(title, plain_space=(
        title != title.strip(" ")
        and client.plain_space_title_canonicalization()))


@dataclass(frozen=True)
class LinkedUpload:
    """An asset that landed AND is linked from a block."""
    url: str
    uid: BlockUid


def save_blocks(client: PkmClient, text: str, page: RawTitle | None = None,
                parent: str | None = None, todo: bool = False,
                due: Due | None = None, topic: Topic | None = None, *,
                today: date) -> list[CreateOp]:
    """Create the block(s) `text` outlines, returning the create ops that
    were applied so the caller can report their uids. `todo` makes the
    top-level ones todos, with `due` and `topic` or, where one is None, as
    `NewTodo` says. `today` must be the reading `due` was worked out from:
    it also dates a todo with no `due` and names a note's default page, and
    a second reading could be the next day's.

    A missing page is created by an op *inside* the same batch rather than
    by a separate request, so a plan that fails validation later leaves no
    empty page behind."""
    check_new_todo(todo, due, topic)
    title = default_page_title(page, today, todo=todo)
    blocks, missing = client.get_page_blocks(title)
    save_ops = plan_save(blocks, title, parent, text,
                         NewTodo(due, today, topic) if todo else None,
                         uids=_uids())
    ops: list[BlockOp] = [*(create_page_ops([title]) if missing else []),
                          *save_ops]
    client.post_ops(ops, batch_id=_batch_id())
    return save_ops


def edit_block(client: PkmClient, uid: BlockUid, text: str | None = None,
               mark: TodoState | None = None, due: Due | None = None,
               topic: Topic | None = None,
               expect: Sequence[ExpectedBlock] = (), *, today: date) -> None:
    """Replace a block's text, or change it as a todo: any of its status
    (`mark`), date (`due`) and `topic`. A block that is not a todo becomes
    one.

    Both paths read the block first, and must: a text edit rides a
    `base_text_hash` guard computed from what was actually stored, and
    passes the block's current heading level so an unchanged level emits
    no `set_heading` (which, on a block deleted meanwhile, would add a
    "heading change skipped" note beside the rescued text -- see
    `plan_update`). A todo change goes through
    `plan_mark` precisely so it does NOT re-derive the heading from text
    the API already returned bare. The same fetch also hands both paths
    the block's page title, which rides along as the `update_text` op's
    conflict-label hint (`page_title`) for the edit-vs-delete race."""
    check_edit(text, mark, due, topic)
    uid = check_uid(uid)
    fetched = client.get_block(uid)
    block = fetched.block
    page_title = fetched.page.title
    if text is None:
        ops: list[BlockOp] = list(plan_mark(uid, block.text, mark, due,
                                            today, page_title=page_title,
                                            topic=topic))
    else:
        ops = plan_update(uid, text, block.text, block.heading,
                          page_title=page_title)
    client.post_ops(ops, batch_id=_batch_id(), expect=expect)


def apply_batch(client: PkmClient, commands: object,
                expect: Sequence[ExpectedBlock] = (), *,
                today: date) -> OpsAck:
    """Apply a `{command, params}` batch atomically; returns the server's
    ack. Its `skipped` list names ops whose uid no longer exists, creates
    and moves whose parent no longer exists, and moves that would make a
    cycle: the server skips those (noting them on today's daily page)
    rather than failing the batch, and update/move uids are sent
    without a lookup, so the shells must report it.

    Validation runs before any page is fetched or created, so a malformed
    batch triggers no I/O at all. The text of every block a `mark` names is
    read next, since the op carries the whole new text; one whose block is
    not found fails the batch before anything is sent. Two spellings of one
    page are then joined under one key (`page_keys`), asking the server for
    its plain-space flag only when boundary spaces alone tell them apart.
    Then every page the batch names is fetched once up front -- planning
    needs each page's existing blocks to compute append positions -- and so
    is the subtree of every block a `delete` names, and of every block moved
    before one, which the move may carry into it. The planner hashes what
    each delete removes, so the server can keep the texts if another device
    edited them since. A delete whose block is not found (404) goes unhashed
    and is skipped and reported like any other missing uid.

    Delete subtrees are cut from those same fetched pages wherever
    possible, so fetch count scales with the pages a batch touches, not
    with how many blocks it deletes -- see `_delete_subtrees`.

    `expect` is the approval card's guard, passed through to the server."""
    parsed = validate_batch(commands, today)
    check_uids(parsed)
    # Before the pages, which the delete subtrees are cut from. Read after
    # them, a mark would hash text another device wrote in between and hide
    # it from the delete's hash, and a batch that marks and deletes the block
    # would lose that text without a conflict copy.
    marked = client.block_texts(mark_uids(parsed))
    spellings = referenced_pages(parsed)
    plain_space = (client.plain_space_title_canonicalization()
                   if title_flag_needed(spellings) else None)
    keys = page_keys(spellings, plain_space)
    fetched = {title: client.get_page_blocks(title)
               for title in dict.fromkeys(keys.values())}
    pages: dict[str, list[BlockNode]] = {
        title: blocks for title, (blocks, _) in fetched.items()}
    missing = [title for title, (_, is_missing) in fetched.items()
               if is_missing]
    subtrees = _delete_subtrees(client, parsed, pages)
    ops: list[BlockOp] = [*create_page_ops(missing),
                          *plan_batch(parsed, pages, uids=_uids(),
                                      subtrees=subtrees, keys=keys,
                                      marked=marked, today=today)]
    return client.post_ops(ops, batch_id=_batch_id(), expect=expect)


def _delete_subtrees(
    client: PkmClient, parsed: Sequence[BatchCommand],
    pages: dict[str, list[BlockNode]],
) -> dict[str, BlockNode | None]:
    """The subtree for every uid `subtree_uids` names: the blocks the batch
    deletes, and those it moves before a delete.

    Pages the batch already fetched (for its `create`/`outline`/`move`
    targets) are searched first, at no extra cost. A uid not on any of
    those is looked up once with `get_block`, which names its page; that
    page is then fetched with `get_page_blocks` and cached, so every later
    uid that turns out to live on it is found without another request --
    one `get_page_blocks` per page these blocks live on, not one `get_block`
    per block. A 404 from `get_block` maps the uid to None
    (unchanged: skipped and reported like any other missing uid); any
    other `ApiError` propagates and fails the batch closed.

    The uid can, rarely, be missing from that freshly fetched page too --
    it moved or was deleted between the `get_block` and the
    `get_page_blocks` calls -- in which case the `get_block` payload's own
    subtree is used instead."""
    cached: dict[str, Sequence[BlockNode]] = dict(pages)
    subtrees: dict[str, BlockNode | None] = {}
    for uid in subtree_uids(parsed):
        found: BlockNode | None = None
        for blocks in cached.values():
            found = find_block(blocks, uid)
            if found is not None:
                break
        if found is not None:
            subtrees[uid] = found
            continue
        try:
            fetched_block = client.get_block(uid)
        except ApiError as e:
            if e.status != 404:
                raise
            subtrees[uid] = None
            continue
        title = fetched_block.page.title
        if title not in cached:
            blocks, _missing = client.get_page_blocks(title)
            cached[title] = blocks
        refound = find_block(cached[title], uid)
        subtrees[uid] = refound if refound is not None else fetched_block.block
    return subtrees


def upload_and_link(client: PkmClient, path: Path, page: RawTitle | None = None,
                    parent: str | None = None) -> LinkedUpload:
    """Upload `path` and link it from a block, as one outcome: either both
    happened or neither did.

    The destination is resolved BEFORE the upload, so an invalid parent
    can't leave an unreferenced asset on the server; and if the linking
    batch fails afterwards, the asset is deleted again -- but only when
    this call is what created it, since the same bytes may already be
    referenced by an older block."""
    title = default_page_title(page, date.today(), todo=False)
    blocks, missing = client.get_page_blocks(title)
    resolve_parent(blocks, parent)
    asset = client.upload(path)
    text = asset_block_text(asset.filename, asset.mime, asset.url)
    save_ops = plan_save(blocks, title, parent, text, todo=None,
                         uids=_uids())
    ops: list[BlockOp] = [*(create_page_ops([title]) if missing else []),
                          *save_ops]
    try:
        client.post_ops(ops, batch_id=_batch_id())
    except ApiError:
        if not asset.existing:
            client.delete_asset(asset.sha256)
        raise
    return LinkedUpload(url=asset.url, uid=save_ops[0].uid)
