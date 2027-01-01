# pattern: Functional Core
"""The pure op planner: each op + a context snapshot in, effect values
out. The shell (ops_apply) reads SQLite, sorts each op once with the
classifiers here (`classify_skip`, `classify_text_edit`), and hands the
planner the per-kind context that sorting calls for; planning itself does
no I/O and never re-classifies.

The op models themselves live in `pkm.contracts.ops` -- they are the wire
contract every client builds against, so they must not sit behind
`pkm.server`."""
from __future__ import annotations

from collections.abc import Iterator, Mapping, Sequence
from dataclasses import dataclass
from typing import Final, Literal, Union

from pkm.contracts.ops import (MAX_OUTLINE_DEPTH,
                               BlockOp, BlockUid, ClientId,
                               CreateOp, CreatePageOp, DeleteOp, MoveOp,
                               OpBatch, OrderIdx, PageId,
                               SetCollapsedOp, SetHeadingOp,
                               SetViewTypeOp, Sha256Hex, SyncSeq, UID_RE,
                               UpdateTextOp, ViewType, subtree_hash)
from pkm.contracts.responses import SkipReason, SkippedOp
from pkm.contracts.titles import RawTitle
from pkm.refs import (CanonicalTitle, TitleRefusal, describe_title_length,
                      extract, title_length_over, title_refusal)
from pkm.server.block_authors import (NOBODY, Authors, Held, when_created,
                                      when_written)
from pkm.server.conflict_notes import (MOVE_CYCLE_NOTE, block_missing_note,
                                       deleted_header_text,
                                       live_block_header_text,
                                       move_parent_missing_note,
                                       orphan_header_text,
                                       overwritten_header_text,
                                       stale_page_move_note)
from pkm.server.replay_core import (BlockRewrite, RewriteStep,
                                    TextEditOutcome, op_step)
from pkm.text_limits import (TextLimitViolation,
                              describe_text_limit, text_limit_violation)


class OpError(ValueError):
    def __init__(self, index: int, reason: str) -> None:
        super().__init__(f"op {index}: {reason}")
        self.index = index
        self.reason = reason


@dataclass(frozen=True)
class OpTitleViolation:
    op_index: int
    source: Literal["page_title", "reference"]
    title: RawTitle
    reason: TitleRefusal


def find_op_title_violation(
    ops: Sequence[BlockOp],
) -> OpTitleViolation | None:
    """The first title an op names that may not be a page title: each op's
    `page_title` (create, create_page, move), then every ref its text
    holds. `update_text`'s `page_title` is only a conflict-header hint,
    never judged: refusing it would refuse an edit to a block on a page
    stored before a rule, and discard an offline client's batch."""
    for op_index, op in enumerate(ops):
        page_title: RawTitle | None = None
        if isinstance(op, (CreateOp, CreatePageOp)):
            page_title = op.page_title
        elif isinstance(op, MoveOp):
            page_title = op.page_title
        if page_title is not None:
            reason = title_refusal(page_title)
            if reason is not None:
                return OpTitleViolation(
                    op_index, "page_title", page_title, reason
                )
        if isinstance(op, (CreateOp, UpdateTextOp)):
            for ref in extract(op.text).refs:
                reason = title_refusal(ref.title)
                if reason is not None:
                    return OpTitleViolation(
                        op_index, "reference", ref.title, reason
                    )
    return None


def describe_op_title_violation(violation: OpTitleViolation) -> str:
    """The reason a batch is refused for `violation`. A title over the cap
    is named by its length, never echoed."""
    if violation.reason == "too_long":
        measured = title_length_over(violation.title)
        assert measured is not None  # title_refusal measured it so
        return f"{violation.source} {describe_title_length(measured)}"
    return (f"unsupported {violation.source} title syntax:"
            f" {violation.title!r}")


@dataclass(frozen=True)
class OpTextLimitViolation:
    op_index: int
    uid: BlockUid
    violation: TextLimitViolation


def find_op_text_limit_violation(
    ops: Sequence[BlockOp],
) -> OpTextLimitViolation | None:
    """The first create or text edit whose text a write may not store.

    Only the text an op sends is judged: a move, heading change or delete
    of a row already over a limit goes through, and so does an edit that
    brings one back under it."""
    for op_index, op in enumerate(ops):
        if isinstance(op, (CreateOp, UpdateTextOp)):
            violation = text_limit_violation(op.text)
            if violation is not None:
                return OpTextLimitViolation(op_index, op.uid, violation)
    return None


@dataclass(frozen=True)
class JudgedBatch:
    """A batch whose every op passed the text-limit and title judges, so
    it may be applied. `apply_batch` takes only this, and only
    `judge_batch` makes one: a convention, since nothing stops a caller
    constructing it."""
    batch: OpBatch


def judge_batch(batch: OpBatch) -> JudgedBatch:
    """Judge every op's text and titles, a skipped one included, or raise
    `OpError` naming the first refused op. Pure, so the route runs it off
    the write lock and the event loop. Limits first, over the whole batch:
    the title pass runs `extract` over every text, which must never read
    one past the caps."""
    # proptest/sync_server.py and props/test_teeth.py replace this through
    # this module global, so call it by its bare name.
    limit = find_op_text_limit_violation(batch.ops)
    if limit is not None:
        raise OpError(
            limit.op_index,
            f"block {limit.uid}: {describe_text_limit(limit.violation)}",
        )
    violation = find_op_title_violation(batch.ops)
    if violation is not None:
        raise OpError(violation.op_index,
                      describe_op_title_violation(violation))
    return JudgedBatch(batch)


def placing_title(op: BlockOp) -> RawTitle | None:
    """The title that says which page `op` makes or puts a block on; None
    for an op that names none. A child goes on its parent's page, whatever
    its page_title says."""
    if isinstance(op, CreatePageOp):
        return op.page_title
    if isinstance(op, (CreateOp, MoveOp)) and op.parent_uid is None:
        return op.page_title
    return None


def placed_on(op: BlockOp, title: CanonicalTitle) -> BlockOp:
    """`op`, one `placing_title` gives a title for, naming `title`."""
    if isinstance(op, CreatePageOp):
        return CreatePageOp(op=op.op, page_title=title)
    if isinstance(op, MoveOp):
        return MoveOp(op=op.op, uid=op.uid, parent_uid=op.parent_uid,
                      order_idx=op.order_idx, page_title=title)
    assert isinstance(op, CreateOp)
    return CreateOp(op=op.op, uid=op.uid, page_title=title,
                    parent_uid=op.parent_uid, order_idx=op.order_idx,
                    text=op.text, heading=op.heading, view_type=op.view_type)


def with_text(op: CreateOp | UpdateTextOp,
              text: str) -> CreateOp | UpdateTextOp:
    """`op` with `text` in place of its own."""
    if isinstance(op, CreateOp):
        return CreateOp(op=op.op, uid=op.uid, page_title=op.page_title,
                        parent_uid=op.parent_uid, order_idx=op.order_idx,
                        text=text, heading=op.heading, view_type=op.view_type)
    return UpdateTextOp(op=op.op, uid=op.uid, text=text,
                        base_text_hash=op.base_text_hash,
                        page_title=op.page_title)


SkipKind = Literal["noop", "orphan_structural", "orphan_edit",
                   "diverted_create", "move_parent_missing", "move_cycle",
                   "stale_create", "stale_move"]


@dataclass(frozen=True)
class Skip:
    """An op the server does not apply as sent, and what it does instead of
    failing its batch: the ops the ack lists under `skipped`. A batch is
    atomic and offline clients replay it as-is, so a 400 here would discard
    every other op in it and block the queue behind it.

    - noop: set_collapsed / delete of a missing block
    - orphan_structural: move / set_heading / set_view_type of a missing
      block; a note says what was skipped
    - orphan_edit: update_text of a missing block, hashed or not;
      its text lands unless blank
    - diverted_create: create under a missing parent; the block is not
      created and its text lands instead
    - move_parent_missing: the block exists but its move target doesn't;
      it stays put and a note says why
    - move_cycle: block and target both exist, but the target is the block
      or one of its descendants (two devices moved blocks under each other
      concurrently); it stays put and a note says why
    - stale_create: a top-level create whose page was deleted, renamed
      first or not, before the sending device saw the delete
      (`page_stale`); it is not applied and its text lands
    - stale_move: a top-level move to such a page; the block stays put and
      a note says why

    `landing_uid` is the uid today's daily-note entry groups under (its
    conflict_headers key), or None when nothing lands.
    `ops_apply._context_for` classifies once and the Skip rides to the
    planner in one of the SkippedContext types, so the shell pays for the
    daily page only when an entry lands on it."""
    kind: SkipKind
    landing_uid: BlockUid | None


# the skipped moves of a live block, which stays where it is
STUCK_MOVE_KINDS: Final[frozenset[SkipKind]] = frozenset(
    {"move_parent_missing", "move_cycle", "stale_move"})


def classify_skip(
    op: BlockOp, block_exists: bool, parent_exists: bool,
    parent_chain: tuple[str, ...] = (), page_stale: bool = False,
) -> Skip | None:
    """None when the op's targets exist and it plans normally.
    `block_exists` is whether op.uid names a block; `parent_exists` whether
    a create/move's parent_uid does (ignored when parent_uid is None);
    `parent_chain` a move's target parent and its ancestors (read only for
    a move whose block and parent both exist); `page_stale` whether the
    page that had the page_title of a top-level create / move (parent_uid
    None) at the batch's `seen_seq` has been deleted since."""
    if isinstance(op, CreatePageOp):
        return None
    if isinstance(op, CreateOp):
        if block_exists:
            return None
        if op.parent_uid is None:
            if not page_stale:
                return None
            return Skip("stale_create", op.uid if op.text.strip() else None)
        if parent_exists:
            return None
        # a blank create has lost nothing worth landing
        landing = op.parent_uid if op.text.strip() else None
        return Skip("diverted_create", landing)
    if block_exists:
        if isinstance(op, MoveOp) and op.parent_uid is None and page_stale:
            return Skip("stale_move", op.uid)
        if isinstance(op, MoveOp) and op.parent_uid is not None:
            if not parent_exists:
                return Skip("move_parent_missing", op.uid)
            if op.uid in parent_chain:
                return Skip("move_cycle", op.uid)
        return None
    if isinstance(op, (SetCollapsedOp, DeleteOp)):
        return Skip("noop", None)
    if isinstance(op, UpdateTextOp):
        return Skip("orphan_edit", op.uid if op.text.strip() else None)
    return Skip("orphan_structural", op.uid)


@dataclass(frozen=True)
class BlockInfo:
    uid: BlockUid
    page_id: PageId
    parent_uid: BlockUid | None


# --- where lost text lands -------------------------------------------------


@dataclass(frozen=True)
class ExistingHeader:
    """Today's live conflict header for the target block, the next child
    order_idx under it, and the level it sits at. The shell reuses one only
    while it sits shallower than MAX_OUTLINE_DEPTH, so its entry lands at
    the cap at most."""
    uid: BlockUid
    next_idx: OrderIdx
    level: int


@dataclass(frozen=True)
class FreshHeader:
    """A header to create at the next top-level slot of today's daily
    page, minted only when there is no ExistingHeader to append under."""
    uid: BlockUid
    append_idx: OrderIdx


@dataclass(frozen=True)
class ConflictLanding:
    """Where text an op could not apply lands (docs/architecture/
    contracts/write-path.md § Conflicts): the entry `entry_uid` under the batch
    day's header for the target block, or under a fresh one. `daily_title` is
    the day key conflict_headers records."""
    daily_page_id: PageId
    daily_title: CanonicalTitle
    entry_uid: BlockUid
    header: ExistingHeader | FreshHeader

    @property
    def entry_level(self) -> int:
        """The level the entry lands at: under a fresh top-level header, 2."""
        if isinstance(self.header, ExistingHeader):
            return self.header.level + 1
        return 2


# --- per-kind contexts -----------------------------------------------------
#
# One context type per way an op can plan, each holding exactly what that
# planning reads. The shell picks the type from its one classification, so
# the planner re-derives nothing. No field has a default, so every caller
# says what each holds.


@dataclass(frozen=True)
class PageContext:
    """create_page: the page context assembly resolved (and created)."""
    page_id: PageId


@dataclass(frozen=True)
class CreateContext:
    """A create whose parent, if it names one, exists. `page_id` is where
    the block lands: its live parent's page, or op.page_title's for a
    top-level create; `depth` is the level it lands at, 1 at top level;
    `authors` what the uid's record holds, None when it has none."""
    uid_taken: bool
    page_id: PageId
    depth: int
    authors: Authors | None


@dataclass(frozen=True)
class MoveContext:
    """A move of a live block to a live parent, or to top level, that makes
    no cycle. `page_id` is op.page_title resolved, set only for a top-level
    move that names one; `subtree` is the block and its descendants,
    deepest first; `deepest` is the level the subtree's deepest block
    lands at."""
    block: BlockInfo
    parent: BlockInfo | None
    page_id: PageId | None
    subtree: tuple[BlockUid, ...]
    deepest: int


@dataclass(frozen=True)
class DeleteContext:
    """A delete of a live block; `subtree` deepest first."""
    block: BlockInfo
    subtree: tuple[BlockUid, ...]


@dataclass(frozen=True)
class SubtreeRow:
    uid: BlockUid
    parent_uid: BlockUid | None
    order_idx: OrderIdx
    text: str


@dataclass(frozen=True)
class DeleteConflictContext:
    """A guarded delete of what the client did not know of, going by its
    hash or by the blocks' authors: the delete still wins, and
    `rows` (deepest first) land as copies under a header naming
    `page_title`, the block's own page. `landing.entry_uid` is the root's
    copy; `copy_uids` maps every other row's uid to its copy's uid."""
    block: BlockInfo
    rows: tuple[SubtreeRow, ...]
    page_title: CanonicalTitle
    landing: ConflictLanding
    copy_uids: Mapping[BlockUid, BlockUid]


def delete_diverged(base_subtree_hash: Sha256Hex, rows: Sequence[SubtreeRow]) -> bool:
    """Whether the subtree's current (uid, text) pairs no longer hash to what
    the deleting device last saw -- the canonical hash of docs/architecture/
    sync-and-offline.md § Conflicts at push time, order-independent so a
    reorder or re-parenting inside the subtree never diverges it."""
    return subtree_hash((row.uid, row.text) for row in rows) != base_subtree_hash


def descendant_copy_effects(
    rows: Sequence[SubtreeRow], root_uid: BlockUid,
    copy_uids: Mapping[BlockUid, BlockUid], landing: ConflictLanding,
) -> tuple[Effect, ...]:
    """InsertBlock + ReindexRefs for every row but the root (the root's copy
    is `landing.entry_uid`, through `conflict_entry_effects`), walked from
    `root_uid` in pre-order so a parent's copy always lands before its
    children's, and renumbered 0..n per parent by `(order_idx, uid)` --
    fresh uids nested as the subtree was, text only
    (docs/architecture/contracts/write-path.md § Conflicts). The root is
    left out of the child map: a corrupted tree whose root's parent lies
    inside the subtree must not lead the walk back into its start.

    No copy lands past MAX_OUTLINE_DEPTH: a copy at the level above the cap
    takes its whole copied subtree as children at the cap, in pre-order,
    so only nesting below the cap is lost. Each diverged delete copies one
    level deeper than it deletes, so without the bound deleting each new
    header in turn would stack the copies a level per batch. When the root's
    copy itself sits at the cap (under a reused header just above it), its
    descendants follow it under the header."""
    children: dict[BlockUid | None, list[SubtreeRow]] = {}
    for row in rows:
        if row.uid != root_uid:
            children.setdefault(row.parent_uid, []).append(row)
    for siblings in children.values():
        siblings.sort(key=lambda row: (row.order_idx, row.uid))

    effects: list[Effect] = []

    def place(row: SubtreeRow, copy_parent_uid: BlockUid, idx: int) -> None:
        copy_uid = copy_uids[row.uid]
        effects.append(InsertBlock(
            uid=copy_uid, page_id=landing.daily_page_id,
            parent_uid=copy_parent_uid, order_idx=OrderIdx(idx),
            text=row.text, heading=None))
        effects.append(ReindexRefs(copy_uid, row.text))

    def preorder(orig_uid: BlockUid) -> Iterator[SubtreeRow]:
        for row in children.get(orig_uid, ()):
            yield row
            yield from preorder(row.uid)

    def walk(orig_parent_uid: BlockUid, copy_parent_uid: BlockUid,
             level: int) -> None:
        if level + 1 >= MAX_OUTLINE_DEPTH:
            # the children land at the cap: everything below them does too
            for idx, row in enumerate(preorder(orig_parent_uid)):
                place(row, copy_parent_uid, idx)
            return
        for idx, row in enumerate(children.get(orig_parent_uid, ())):
            # The deliberate dense->order-key renumber: idx is the copy's
            # position among its new siblings, 0..n, which IS its order_idx
            # since the copy starts the parent's child list from scratch.
            place(row, copy_parent_uid, idx)
            walk(row.uid, copy_uids[row.uid], level + 1)

    header = landing.header
    if (isinstance(header, ExistingHeader)
            and landing.entry_level >= MAX_OUTLINE_DEPTH):
        # the entry took header.next_idx; its descendants follow it
        for idx, row in enumerate(preorder(root_uid),
                                  start=header.next_idx + 1):
            place(row, header.uid, idx)
    else:
        walk(root_uid, landing.entry_uid, landing.entry_level)
    return tuple(effects)


@dataclass(frozen=True)
class BlockContext:
    """set_collapsed, set_heading or set_view_type of a live block."""
    block: BlockInfo


@dataclass(frozen=True)
class PlainEditContext:
    """A hashless update_text on a live block."""
    block: BlockInfo
    held: Held


@dataclass(frozen=True)
class TextEditContext:
    """A hashed update_text on a live block that `classify_text_edit` found
    identical or clean."""
    block: BlockInfo
    held: Held
    outcome: TextEditOutcome


@dataclass(frozen=True)
class TextConflictContext:
    """A hashed update_text on a live block that `classify_text_edit` found
    a conflict: `outcome.text`, the edit brought up to date, wins, and
    `held.text` lands under a header naming `page_title`, the block's own
    page."""
    block: BlockInfo
    held: Held
    page_title: CanonicalTitle
    landing: ConflictLanding
    outcome: TextEditOutcome


@dataclass(frozen=True)
class ReplayOverLimitContext:
    """A hashed update_text on a live block that `classify_text_edit` found
    `over_limit`: the block keeps its text, and `outcome.text` lands under a
    header naming `page_title`, the block's own page."""
    block: BlockInfo
    page_title: CanonicalTitle
    landing: ConflictLanding
    outcome: TextEditOutcome


HashedEditContext = Union[TextEditContext, TextConflictContext,
                          ReplayOverLimitContext]
# HashedEditContext's members as a tuple, for isinstance: spelled out so
# type checkers narrow on it, as SKIPPED_CONTEXTS is; a test pins it
HASHED_EDIT_CONTEXTS = (TextEditContext, TextConflictContext,
                        ReplayOverLimitContext)


@dataclass(frozen=True)
class SkipContext:
    """A skipped op that lands nothing (`skip.landing_uid` is None): a
    noop, or a blank orphan_edit / diverted_create. `ghost_page`: see
    LandedSkipContext."""
    skip: Skip
    ghost_page: PageId | None


@dataclass(frozen=True)
class LandedSkipContext:
    """An orphan_edit, diverted_create, stale_create or orphan_structural
    with an entry to land. `hint_page` is the stored title of the page
    op.page_title, the client's hint, means, whatever it is titled now, or
    None; it picks the header's link-vs-code-span label
    (`conflict_notes.conflict_label`).

    `siblings`: the live blocks of an orphan move's destination sibling
    group, which the client's optimistic apply shifted and the server did
    not (`ops_apply._orphan_move_siblings`); empty for every other op.

    `ghost_page` (here and on SkipContext): for a diverted_create, the page
    the client placed the block on, if the server can tell. Its tombstone
    records it, so a later skip of the same uid can name the page as it
    would a deleted block's."""
    skip: Skip
    landing: ConflictLanding
    hint_page: CanonicalTitle | None
    siblings: tuple[BlockUid, ...]
    ghost_page: PageId | None


@dataclass(frozen=True)
class StuckMoveContext:
    """One of `STUCK_MOVE_KINDS`: the live block stays put, its note lands
    under a header naming `page_title` (the block's own page), and
    `subtree` (deepest first) is re-journalled."""
    skip: Skip
    landing: ConflictLanding
    page_title: CanonicalTitle
    subtree: tuple[BlockUid, ...]


SkippedContext = Union[SkipContext, LandedSkipContext, StuckMoveContext]
# SkippedContext's members as a tuple, for isinstance: spelled out so type
# checkers narrow on it (a get_args() tuple narrows to Unknown); a test pins
# it to the Union
SKIPPED_CONTEXTS = (SkipContext, LandedSkipContext, StuckMoveContext)
OpContext = Union[PageContext, CreateContext, MoveContext, DeleteContext,
                  DeleteConflictContext, BlockContext, PlainEditContext,
                  TextEditContext, TextConflictContext, ReplayOverLimitContext, SkipContext,
                  LandedSkipContext, StuckMoveContext]


def skip_report(index: int, op: BlockOp,
                ctx: SkippedContext | ReplayOverLimitContext) -> SkippedOp:
    """The ack's `skipped` entry for an op `classify_skip` flagged, or an
    edit that was over a limit once brought up to date: which op, which uid,
    why, and the daily page its entry landed on (None when nothing landed).
    It is the only signal a caller that sends uids unchecked (`pkm batch`)
    gets for a mistyped one."""
    assert not isinstance(op, CreatePageOp)  # never classified skipped
    if isinstance(ctx, ReplayOverLimitContext):
        return SkippedOp(index=index, op=op.op, uid=op.uid,
                         reason="text_limit",
                         note_page=ctx.landing.daily_title)
    kind = ctx.skip.kind
    reason: SkipReason = (
        "cycle" if kind == "move_cycle" else
        "page_deleted" if kind in ("stale_create", "stale_move") else
        "parent_not_found" if kind in ("diverted_create",
                                       "move_parent_missing")
        else "block_not_found")
    return SkippedOp(
        index=index, op=op.op, uid=op.uid, reason=reason,
        note_page=(None if isinstance(ctx, SkipContext)
                   else ctx.landing.daily_title))


@dataclass(frozen=True)
class ShiftSiblings:
    page_id: PageId
    parent_uid: BlockUid | None
    from_order_idx: OrderIdx


@dataclass(frozen=True, kw_only=True)
class InsertBlock:
    """kw_only: two BlockUid fields (uid, parent_uid) and three ints
    (page_id, order_idx, heading) make a positional call silently
    transposable, with nothing in the types to catch it."""
    uid: BlockUid
    page_id: PageId
    parent_uid: BlockUid | None
    order_idx: OrderIdx
    text: str
    heading: int | None
    view_type: ViewType | None = None


@dataclass(frozen=True)
class UpdateText:
    uid: BlockUid
    text: str


@dataclass(frozen=True)
class SetParent:
    uid: BlockUid
    parent_uid: BlockUid | None
    order_idx: OrderIdx


@dataclass(frozen=True)
class DeleteBlocks:
    uids: tuple[BlockUid, ...]  # deepest first: children always before parents


@dataclass(frozen=True)
class SetCollapsed:
    uid: BlockUid
    collapsed: bool


@dataclass(frozen=True)
class SetHeading:
    uid: BlockUid
    heading: int | None


@dataclass(frozen=True)
class SetViewType:
    uid: BlockUid
    view_type: ViewType


@dataclass(frozen=True)
class ReindexRefs:
    uid: BlockUid
    text: str


@dataclass(frozen=True)
class TouchPage:
    page_id: PageId


@dataclass(frozen=True)
class SetPageId:
    uids: tuple[BlockUid, ...]
    page_id: PageId


@dataclass(frozen=True)
class RecordConflictHeader:
    """A fresh conflict header was created for target_uid on day: later
    conflicts on the same block that land the same day append under it
    instead of creating another header."""
    target_uid: BlockUid
    day: str
    header_uid: BlockUid


@dataclass(frozen=True)
class RecordRewrite:
    """`block_rewrites` rows for a rewrite of uid's text the client has not
    seen: one step from the text as the client sent it to the text written
    (`replay_core.op_step`), so the client's next hashed edit walks on to the
    written text instead of conflicting."""
    uid: BlockUid
    rewrites: tuple[BlockRewrite, ...]


@dataclass(frozen=True)
class SetAuthors:
    uid: BlockUid
    authors: Authors


@dataclass(frozen=True)
class JournalBlock:
    """A changes-journal row for uid without writing the block. The feed
    hydrates each journalled uid from current state, so a live uid ships as
    its real row, and a uid with no block row journalled `deleted` ships as
    a tombstone: this is how a replica drops the ghost of an op the server
    skipped (a block it never created, or a move it never made) without an
    authoritative repair. `deleted` must be true exactly when the uid has no
    block row: the feed ships a block tombstone only from a delete row
    (sync_core.tombstone_entities). `page_id`, on a tombstone, is the page
    the uid's block was on, as the delete trigger records it
    (schema.BLOCKS_CHG_AD_TRIGGER); for a diverted create it is the page the
    client placed the block on (the create's `page_title` page, else its
    parent's last page). The feed never ships it."""
    uid: BlockUid
    deleted: bool
    page_id: PageId | None = None


Effect = Union[ShiftSiblings, InsertBlock, UpdateText, SetParent,
               DeleteBlocks, SetCollapsed, SetHeading, SetViewType,
               ReindexRefs, TouchPage, SetPageId, RecordConflictHeader,
               RecordRewrite, SetAuthors, JournalBlock]

def conflict_entry_effects(
    target_uid: BlockUid, lost_text: str, header_text: str,
    landing: ConflictLanding,
) -> tuple[Effect, ...]:
    """Lost text landing in the batch day's daily note: appended under that
    day's existing header for this target if there is one,
    otherwise a fresh header is created and recorded so later conflicts on
    the same block land under it too."""
    header = landing.header
    if isinstance(header, ExistingHeader):
        return (
            InsertBlock(uid=landing.entry_uid, page_id=landing.daily_page_id,
                        parent_uid=header.uid, order_idx=header.next_idx,
                        text=lost_text, heading=None),
            ReindexRefs(landing.entry_uid, lost_text),
            TouchPage(landing.daily_page_id),
        )
    return (
        InsertBlock(uid=header.uid, page_id=landing.daily_page_id,
                    parent_uid=None, order_idx=header.append_idx,
                    text=header_text, heading=None),
        ReindexRefs(header.uid, header_text),
        InsertBlock(uid=landing.entry_uid, page_id=landing.daily_page_id,
                    parent_uid=header.uid, order_idx=OrderIdx(0),
                    text=lost_text, heading=None),
        ReindexRefs(landing.entry_uid, lost_text),
        RecordConflictHeader(target_uid, landing.daily_title, header.uid),
        TouchPage(landing.daily_page_id),
    )


def _plan_skip(op: BlockOp, ctx: SkippedContext) -> tuple[Effect, ...]:
    """Effects for an op `classify_skip` flagged: a daily-note entry when it
    has a landing, plus JournalBlock for every uid a replica may hold a
    ghost of, so the feed corrects it, and for every destination sibling
    (`LandedSkipContext.siblings`) the replica's optimistic apply shifted.
    Journalling a sibling writes no column: the feed re-ships its row as it
    stands.

    Tombstones (uids with no row) always lead, live rows always trail: a
    ghost's tombstone cascades its whole local subtree away on a replica,
    and a window boundary between the two must never put it after the live
    rows that bring the survivors back."""
    effects = _plan_skip_own(op, ctx)
    journalled = {e.uid for e in effects if isinstance(e, JournalBlock)}
    siblings = ctx.siblings if isinstance(ctx, LandedSkipContext) else ()
    return (*effects, *(JournalBlock(u, False) for u in siblings
                        if u not in journalled))


def _plan_skip_own(op: BlockOp, ctx: SkippedContext) -> tuple[Effect, ...]:
    """`_plan_skip` less the destination siblings."""
    assert not isinstance(op, CreatePageOp)  # never classified skipped
    skip = ctx.skip
    # the context type must fit the skip kind, not just the op: planned
    # anyway, a mismatch drops a note or tombstones a live block
    assert isinstance(ctx, SkipContext) == (skip.landing_uid is None)
    assert isinstance(ctx, StuckMoveContext) == (
        skip.kind in STUCK_MOVE_KINDS)
    if isinstance(ctx, StuckMoveContext):
        assert isinstance(op, MoveOp)
        # the whole moved subtree, root first. move_parent_missing: a
        # replica that applied the move loses all of it to the parent's
        # tombstone cascade. move_cycle: nothing is gone, and the block's
        # own row already reaches the replica with the other device's move
        # (the block is that move's ancestor, so the feed's parent closure
        # ships it). What the optimistic move also touched still needs
        # re-shipping: descendants a cross-page move re-paged, and the
        # target's children it shifted. Both lie inside this subtree.
        live = tuple(JournalBlock(u, False) for u in reversed(ctx.subtree))
        tombstones: tuple[Effect, ...] = ()
        if skip.kind == "stale_move":
            # nothing is gone: the block stays on its page
            assert op.page_title is not None
            lost_text = stale_page_move_note(op.page_title)
        elif skip.kind == "move_parent_missing":
            assert op.parent_uid is not None
            tombstones = (JournalBlock(op.parent_uid, True),)
            lost_text = move_parent_missing_note(op.parent_uid)
        else:
            lost_text = MOVE_CYCLE_NOTE
        header_text = live_block_header_text(ctx.page_title, op.uid)
        return (*tombstones,
                *conflict_entry_effects(op.uid, lost_text, header_text,
                                        ctx.landing),
                *live)
    if skip.kind == "noop":
        # a replica that just collapsed a block the server lacks holds a
        # ghost of it; one that deleted it already dropped its copy
        return ((JournalBlock(op.uid, True),)
                if isinstance(op, SetCollapsedOp) else ())
    if skip.kind == "stale_create":
        # a top-level create: no parent to tombstone, no ghost page
        tombstones = (JournalBlock(op.uid, True),)
    elif isinstance(op, CreateOp):                   # diverted_create
        assert op.parent_uid is not None
        tombstones = (JournalBlock(op.uid, True, ctx.ghost_page),
                      JournalBlock(op.parent_uid, True))
    else:
        # orphan_edit: edit-vs-delete race, uid+text is all we
        # have, the deleted row's page/parent are gone -> conflict entry
        # appended under today's daily-note header naming the hint, rather
        # than dropping the edit.
        # orphan_structural: the op's note lands the same way.
        tombstones = (JournalBlock(op.uid, True),)
    if isinstance(ctx, SkipContext):                 # blank text: nothing lost
        return tombstones
    if isinstance(op, (CreateOp, UpdateTextOp)):
        lost_text = op.text
        header_text = orphan_header_text(op.page_title, ctx.hint_page)
    else:
        # a structural op carries no page hint worth naming: a move's
        # page_title is where it was going, not where the block was
        assert isinstance(op, (MoveOp, SetHeadingOp, SetViewTypeOp))
        lost_text = block_missing_note(op)
        header_text = orphan_header_text(None, None)
    assert skip.landing_uid is not None
    return (*tombstones,
            *conflict_entry_effects(skip.landing_uid, lost_text, header_text,
                                    ctx.landing))


def rewrite_effects(
    uid: BlockUid, sent: str, written: str, base_seq: SyncSeq,
    after_seq: SyncSeq, steps: Sequence[RewriteStep], client_id: ClientId,
) -> tuple[Effect, ...]:
    """The step for a create / update_text that left the text `written` in
    block `uid`, where the client sent `sent`, and whose walk took `steps`
    (`replay_core.op_step` says what the positions are). Not for text that
    was parked rather than written, whose block the client's next edit does
    not walk from."""
    rows = op_step(sent, written, base_seq, after_seq, steps, client_id)
    return (RecordRewrite(uid, rows),) if rows else ()


def author_effects(op: BlockOp, ctx: OpContext, planned: tuple[Effect, ...],
                   client_id: ClientId) -> tuple[Effect, ...]:
    """The change to the record of whose words op.uid holds, from `planned`,
    the effects of the op as applied; none when the record stays as it is.
    An op that writes no text to its own uid (a skip, an `over_limit` edit)
    changes none. An edit whose walk holds a copy of a deleted block's text
    leaves the block nobody's, as the page's delete did."""
    if isinstance(ctx, CreateContext):
        assert isinstance(op, CreateOp)
        before, after = ctx.authors, when_created(ctx.authors, client_id)
    elif isinstance(ctx, (PlainEditContext, TextEditContext,
                          TextConflictContext)):
        assert isinstance(op, UpdateTextOp)
        if not any(isinstance(e, UpdateText) and e.uid == op.uid
                   and e.text != ctx.held.text for e in planned):
            return ()
        before = ctx.held.authors
        copies_in = (not isinstance(ctx, PlainEditContext)
                     and any(step.copies for step in ctx.outcome.steps))
        after = NOBODY if copies_in else when_written(before, client_id)
    else:
        return ()
    return () if after == before else (SetAuthors(op.uid, after),)


def impossible_uid_reason(op: BlockOp, skip: Skip) -> str | None:
    """The 400 a skipped op still gets when the uid it would journal or
    land under could never have been minted (fails UID_RE). Clients only
    mint valid uids, so this never costs one a batch; it keeps arbitrary
    strings out of the journal and conflict_headers."""
    assert not isinstance(op, CreatePageOp)  # never classified skipped
    if not isinstance(op, CreateOp) and not UID_RE.fullmatch(op.uid):
        return f"block not found: {op.uid}"
    if (skip.kind in ("diverted_create", "move_parent_missing")
            and isinstance(op, (CreateOp, MoveOp))
            and op.parent_uid is not None
            and not UID_RE.fullmatch(op.parent_uid)):
        return f"parent not found: {op.parent_uid}"
    return None


def _check_depth(index: int, uid: BlockUid, depth: int) -> None:
    """Refuse the batch when the client's create or move would put a block
    past MAX_OUTLINE_DEPTH (`depth` is the deepest level it places any
    block at). A 400 rather than a skip: a skip would need its own note
    and replica mirror, and only an outline near the cap can reach it.
    Server-made landings (conflict entries, a diverged delete's copies)
    are never judged: the client did not place them. They are bounded
    where they are placed instead, in ops_apply's _conflict_landing and
    in descendant_copy_effects."""
    if depth > MAX_OUTLINE_DEPTH:
        raise OpError(index, f"block {uid} would sit {depth} levels deep;"
                             f" the limit is {MAX_OUTLINE_DEPTH}")


def plan_op(index: int, op: BlockOp, ctx: OpContext) -> tuple[Effect, ...]:
    """The effects of one op, from the context the shell's classification
    chose. A context that does not fit the op is a shell bug and fails as
    an AssertionError, never as an OpError: a 400 would poison the client's
    queue over something the client did not do."""
    if isinstance(op, CreateOp) and not UID_RE.fullmatch(op.uid):
        raise OpError(index, f"invalid uid: {op.uid!r}")
    if isinstance(ctx, SKIPPED_CONTEXTS):
        reason = impossible_uid_reason(op, ctx.skip)
        if reason is not None:
            raise OpError(index, reason)
        return _plan_skip(op, ctx)
    if isinstance(ctx, PageContext):
        assert isinstance(op, CreatePageOp)
        # creation happened in context assembly (get_or_create, same as
        # CreateOp); the journal trigger recorded it. Nothing to execute.
        return ()
    if isinstance(ctx, CreateContext):
        assert isinstance(op, CreateOp)
        if ctx.uid_taken:
            raise OpError(index, f"uid already exists: {op.uid}")
        _check_depth(index, op.uid, ctx.depth)
        return (ShiftSiblings(ctx.page_id, op.parent_uid, op.order_idx),
                InsertBlock(uid=op.uid, page_id=ctx.page_id,
                            parent_uid=op.parent_uid, order_idx=op.order_idx,
                            text=op.text, heading=op.heading,
                            view_type=op.view_type),
                ReindexRefs(op.uid, op.text),
                TouchPage(ctx.page_id))
    if isinstance(ctx, TextEditContext):
        assert isinstance(op, UpdateTextOp) and op.base_text_hash is not None
        # a conflict is a TextConflictContext, over_limit a
        # ReplayOverLimitContext
        assert ctx.outcome.kind in ("identical", "clean")
        if ctx.outcome.kind == "identical":
            return ()                                # identical
        return (UpdateText(op.uid, ctx.outcome.text),  # clean apply
                ReindexRefs(op.uid, ctx.outcome.text),
                TouchPage(ctx.block.page_id))
    if isinstance(ctx, TextConflictContext):
        # conflict: concurrent edit -- incoming wins, loser preserved under
        # today's daily-note conflict header naming the block's page
        assert isinstance(op, UpdateTextOp) and op.base_text_hash is not None
        assert ctx.outcome.kind == "conflict"
        header_text = overwritten_header_text(ctx.page_title, op.uid)
        return (*conflict_entry_effects(op.uid, ctx.held.text,
                                        header_text, ctx.landing),
                UpdateText(op.uid, ctx.outcome.text),
                ReindexRefs(op.uid, ctx.outcome.text),
                TouchPage(ctx.block.page_id))
    if isinstance(ctx, ReplayOverLimitContext):
        # the block keeps its text, and is journalled so a replica that
        # applied the edit gets its row back
        assert isinstance(op, UpdateTextOp) and op.base_text_hash is not None
        assert ctx.outcome.kind == "over_limit"
        header_text = live_block_header_text(ctx.page_title, op.uid)
        return (*conflict_entry_effects(op.uid, ctx.outcome.text,
                                        header_text, ctx.landing),
                JournalBlock(op.uid, False))
    if isinstance(ctx, MoveContext):
        assert isinstance(op, MoveOp)
        _check_depth(index, op.uid, ctx.deepest)
        if op.parent_uid is not None:
            assert ctx.parent is not None
            # under a parent the block follows it, whatever page_title
            # says: another device may have moved the parent
            target_page = ctx.parent.page_id
        else:
            target_page = (ctx.page_id if ctx.page_id is not None
                           else ctx.block.page_id)
        effects: list[Effect] = [
            ShiftSiblings(target_page, op.parent_uid, op.order_idx),
            SetParent(op.uid, op.parent_uid, op.order_idx)]
        if target_page != ctx.block.page_id:
            effects.append(SetPageId(ctx.subtree, target_page))
            effects.append(TouchPage(ctx.block.page_id))
        effects.append(TouchPage(target_page))
        return tuple(effects)
    if isinstance(ctx, DeleteConflictContext):
        assert isinstance(op, DeleteOp)
        # the subtree diverged since the deleting device last saw it: the
        # delete still wins, but the server's texts land first, nested
        # under today's conflict header, so a stale stamp only ever costs
        # an extra copy, never lost text
        root = next(row for row in ctx.rows if row.uid == op.uid)
        return (
            *conflict_entry_effects(
                op.uid, root.text, deleted_header_text(ctx.page_title),
                ctx.landing),
            *descendant_copy_effects(
                ctx.rows, op.uid, ctx.copy_uids, ctx.landing),
            DeleteBlocks(tuple(row.uid for row in ctx.rows)),
            TouchPage(ctx.block.page_id),
        )
    if isinstance(ctx, DeleteContext):
        assert isinstance(op, DeleteOp)
        return (DeleteBlocks(ctx.subtree), TouchPage(ctx.block.page_id))
    if isinstance(ctx, PlainEditContext):
        assert isinstance(op, UpdateTextOp) and op.base_text_hash is None
        return (UpdateText(op.uid, op.text),
                ReindexRefs(op.uid, op.text),
                TouchPage(ctx.block.page_id))
    if isinstance(op, SetCollapsedOp):
        # collapse/expand is UI state, not a real change -- no TouchPage,
        # so it doesn't bump the page's updated_at and pollute "last
        # changed" (unlike every other op planned here).
        return (SetCollapsed(op.uid, op.collapsed),)
    if isinstance(op, SetHeadingOp):
        return (SetHeading(op.uid, op.heading), TouchPage(ctx.block.page_id))
    assert isinstance(op, SetViewTypeOp)
    return (SetViewType(op.uid, op.view_type), TouchPage(ctx.block.page_id))
