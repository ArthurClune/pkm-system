# pattern: Imperative Shell
"""Read SQLite into per-kind op contexts and execute planned effects.
Runs inside the caller's transaction; never commits or rolls back."""
from __future__ import annotations

import dataclasses
from collections.abc import Callable, Collection, Sequence
from datetime import datetime
from typing import Union

from pkm.contracts.daily import title_for_date
from pkm.contracts.ops import (MAX_OUTLINE_DEPTH, BlockOp, BlockUid,
                               ClientId, CreateOp, CreatePageOp,
                               DeleteOp, ExpectedBlock, MoveOp,
                               PageId, SetCollapsedOp, SetHeadingOp,
                               SetViewTypeOp, Sha256Hex, SyncSeq, UpdateTextOp,
                               NO_SEQ, new_uid, subtree_hash, subtree_hash_of,
                               text_hash)
from pkm.contracts.responses import SkippedOp
from pkm.database import Db
from pkm.contracts.titles import UNTITLED_PAGE_TITLE, RawTitle
from pkm.refs import CanonicalTitle, canonical_daily_title, is_blank_title
from pkm.rows import Row
from pkm.server.block_authors import Authors, Held, are_all_from
from pkm.server.ops_core import (HASHED_EDIT_CONTEXTS, SKIPPED_CONTEXTS,
                                 STUCK_MOVE_KINDS,
                                 BlockContext, BlockInfo,
                                 ConflictLanding, CreateContext,
                                 DeleteBlocks, DeleteConflictContext,
                                 DeleteContext, Effect,
                                 ExistingHeader, FreshHeader,
                                 HashedEditContext, InsertBlock,
                                 JournalBlock, LandedSkipContext, MoveContext,
                                 JudgedBatch, OpContext, PageContext,
                                 PlainEditContext,
                                 RecordConflictHeader, RecordRewrite,
                                 ReindexRefs, SetAuthors,
                                 SetCollapsed, SetHeading, SetPageId,
                                 SetParent, SetViewType, ShiftSiblings, Skip,
                                 SkipContext, SkippedContext,
                                 StuckMoveContext,
                                 SubtreeRow,
                                 TextOverLimitContext,
                                 TextConflictContext,
                                 TextEditContext, TouchPage, UpdateText,
                                 author_effects, classify_skip,
                                 delete_diverged, placed_on,
                                 placing_title, plan_op,
                                 skip_report, rewrite_effects, with_text)
from pkm.server.link_moves import plain_links, titles_linked
from pkm.server.page_events import (END_OF_JOURNAL, Fate, PageEvents,
                                    Window)
from pkm.server.rewrite_log import (load_events, load_older_events,
                                    rewrites_of_blocks, rewrites_within,
                                    write_steps)
from pkm.server.stale_text import (MAX_BATCH_HISTORY_WORK, ROW_CHARS,
                                   BlockRewrite, RewriteHistory, RewriteStep,
                                   TextAge, Walk, age_as_synced,
                                   classify_text_edit,
                                   in_place_of, land_text,
                                   may_be_typed_since, steps_back, text_age)
from pkm.server.store import (BlankTitleError, fetch_page,
                              get_or_create_page, reindex_refs_for_text,
                              set_block_authors)
from pkm.server.sync_meta import title_reader

# Every op that addresses a block by uid: BlockOp minus create_page.
_AddressedOp = Union[CreateOp, UpdateTextOp, MoveOp, DeleteOp,
                     SetCollapsedOp, SetHeadingOp, SetViewTypeOp]

# The batch's one title reader (`sync_meta.title_reader`), which every
# title the batch resolves goes through.
_Canonical = Callable[[str], CanonicalTitle]


def _resolve_page(db: Db, title: RawTitle, now_ms: int, *,
                  canonical: _Canonical) -> Row:
    """get_or_create_page for op page_title fields: falls back to
    UNTITLED_PAGE_TITLE rather than propagating BlankTitleError.

    A page_title that normalizes to "" (a whitespace-only string passes
    pydantic's min_length=1) must never reject a batch: an offline client
    drops a rejected one, with every other edit in it. Get-or-create
    semantics put every blank title on the same page rather than minting
    one each."""
    try:
        return get_or_create_page(db, title, now_ms, canonical=canonical)
    except BlankTitleError:
        return get_or_create_page(db, UNTITLED_PAGE_TITLE, now_ms,
                                  canonical=canonical)


def _page_key(title: RawTitle, canonical: _Canonical) -> CanonicalTitle:
    """The stored title of the page `_resolve_page` returns for `title`."""
    stored = canonical(title)
    return (canonical(UNTITLED_PAGE_TITLE) if is_blank_title(stored)
            else stored)


def _page_fate(title: RawTitle, past: BatchHistory,
               canonical: _Canonical) -> Fate | None:
    """What became of the page that had `title` when the batch's device last
    synced; None for a batch that does not say when that was."""
    if past.seen is None or past.head is None:
        return None
    return past.events.follow(_page_key(title, canonical),
                              Window(((past.seen, past.head),)))


def _hinted_page(db: Db, title: RawTitle, past: BatchHistory,
                 canonical: _Canonical) -> Row | None:
    """The page a skipped op's page_title means, or None when it is gone or
    never was. A page made since under a deleted one's title is another."""
    fate = _page_fate(title, past, canonical)
    if fate is None or fate.kind in ("same", "unnamed"):
        return fetch_page(db, canonical(title))
    return None if fate.kind == "gone" else fetch_page(db, fate.title)


def _hint_page(db: Db, page_title: RawTitle | None, past: BatchHistory,
               canonical: _Canonical) -> CanonicalTitle | None:
    """The stored title of the page an orphan edit's page_title hint means
    (`_hinted_page`), or None."""
    if page_title is None:
        return None
    page = _hinted_page(db, page_title, past, canonical)
    return page["title"] if page is not None else None


def _block_info(db: Db, uid: BlockUid) -> BlockInfo | None:
    row = db.select_one(
        "SELECT uid, page_id, parent_uid FROM blocks WHERE uid = ?",
        (uid,))
    if row is None:
        return None
    return BlockInfo(row["uid"], row["page_id"], row["parent_uid"])


def _uid_record(db: Db, uid: BlockUid) -> tuple[bool, Authors | None]:
    """Whether a block has the uid now, and the uid's authors, None for one
    that never was a block. Of the rows read, the block's has `n` 1."""
    rows = db.select(
        "SELECT made_by, placed_by, 0 AS n FROM block_authors"
        " WHERE uid = :uid"
        " UNION ALL SELECT NULL, NULL, 1 FROM blocks WHERE uid = :uid",
        {"uid": uid})
    authors = next((_authors_of(r) for r in rows if r["n"] == 0), None)
    return any(r["n"] for r in rows), authors


def _authors_of(row: Row) -> Authors:
    return Authors(row["made_by"], row["placed_by"])


@dataclasses.dataclass(frozen=True)
class _EditedBlock:
    """What an update_text reads of its block."""
    info: BlockInfo
    held: Held
    page_title: CanonicalTitle


def _edited_block(db: Db, uid: BlockUid) -> _EditedBlock | None:
    row = db.select_one(
        "SELECT b.uid, b.page_id, b.parent_uid, b.text, p.title,"
        " a.made_by, a.placed_by FROM blocks b"
        " JOIN pages p ON p.id = b.page_id"
        " LEFT JOIN block_authors a ON a.uid = b.uid WHERE b.uid = ?",
        (uid,))
    if row is None:
        return None
    return _EditedBlock(
        BlockInfo(row["uid"], row["page_id"], row["parent_uid"]),
        Held(row["text"], _authors_of(row)), row["title"])


def _unvisited(path_col: str, uid_col: str) -> str:
    """The recursive walks' guard, as SQL text over two column expressions:
    the uid is not yet on the comma-delimited path. Exact as a membership
    test because UID_RE admits no comma."""
    return f"instr({path_col}, ',' || {uid_col} || ',') = 0"


def _block_with_depth(db: Db,
                      uid: BlockUid) -> tuple[BlockInfo | None, int]:
    """The block and the level it sits at (1 at top level), in one query;
    (None, 0) when it is gone. The level counts parent_chain's walk, under
    the same visited-path guard, and comes back as `n`."""
    row = db.select_one(
        f"""WITH RECURSIVE chain(uid, parent_uid, path) AS (
              SELECT uid, parent_uid, ',' || uid || ',' FROM blocks
               WHERE uid = ?
              UNION ALL
              SELECT b.uid, b.parent_uid, c.path || b.uid || ','
                FROM chain c JOIN blocks b ON b.uid = c.parent_uid
               WHERE {_unvisited('c.path', 'b.uid')}
            ) SELECT b.uid, b.page_id, b.parent_uid,
                     (SELECT COUNT(*) FROM chain) AS n
                FROM blocks b WHERE b.uid = ?""", (uid, uid))
    if row is None:
        return None, 0
    return BlockInfo(row["uid"], row["page_id"], row["parent_uid"]), row["n"]


def parent_chain(db: Db, uid: BlockUid) -> tuple[BlockUid, ...]:
    """uid, then each ancestor above it nearest first, root last. Callers
    rely on that order: the assistant card's ancestors are this less uid,
    and `write_preview._ends_under` walks them up and stops at the first
    it knows. The query has no ORDER BY: SQLite's recursive CTE runs its
    queue first-in first-out, so a single path comes out in walk order,
    and a test pins it.

    Each block has exactly one parent, so this is a single path -- but a
    corrupted DB could already contain a cycle, so recursion is guarded by
    a visited-path check (`path`) rather than a depth cap: it stops the
    instant a uid reappears, however deep the real hierarchy runs, instead
    of silently truncating it. The comma-delimited path only works as a
    membership test because UID_RE (ops_core.py) bars commas from ever
    appearing in a uid."""
    rows = db.select(
        f"""WITH RECURSIVE chain(uid, parent_uid, path) AS (
              SELECT uid, parent_uid, ',' || uid || ',' FROM blocks
               WHERE uid = ?
              UNION ALL
              SELECT b.uid, b.parent_uid, c.path || b.uid || ','
                FROM chain c JOIN blocks b ON b.uid = c.parent_uid
               WHERE {_unvisited('c.path', 'b.uid')}
            ) SELECT uid FROM chain""", (uid,))
    return tuple(r["uid"] for r in rows)


def _subtree_with_height(db: Db, uid: BlockUid
                         ) -> tuple[tuple[BlockUid, ...], int]:
    """uid and every descendant, deepest first (children before parents, as
    DeleteBlocks and SetPageId both require), and the subtree's height: how
    many levels its deepest block sits below uid, 0 for a leaf. Same
    visited-path guard as parent_chain: a proper tree can't revisit a uid,
    so the guard only ever fires on already-corrupted data, and otherwise
    traverses to full depth. Each row's depth comes back as `n`."""
    rows = db.select(
        f"""WITH RECURSIVE sub(uid, path, depth) AS (
              SELECT uid, ',' || uid || ',', 0 FROM blocks WHERE uid = ?
              UNION ALL
              SELECT b.uid, s.path || b.uid || ',', s.depth + 1
                FROM sub s JOIN blocks b ON b.parent_uid = s.uid
               WHERE {_unvisited('s.path', 'b.uid')}
            ) SELECT uid, depth AS n FROM sub ORDER BY depth DESC""", (uid,))
    return tuple(r["uid"] for r in rows), rows[0]["n"] if rows else 0


def _subtree_deepest_first(db: Db,
                           uid: BlockUid) -> tuple[BlockUid, ...]:
    """uid and every descendant, deepest first (_subtree_with_height)."""
    return _subtree_with_height(db, uid)[0]


# A block and its descendants, `depth` levels down. A query reading it adds
# its own SELECT.
_SUBTREE = f"""WITH RECURSIVE sub(uid, parent_uid, order_idx, text, path,
                                  depth) AS (
              SELECT uid, parent_uid, order_idx, text, ',' || uid || ',', 0
                FROM blocks WHERE uid = ?
              UNION ALL
              SELECT b.uid, b.parent_uid, b.order_idx, b.text,
                     s.path || b.uid || ',', s.depth + 1
                FROM sub s JOIN blocks b ON b.parent_uid = s.uid
               WHERE {_unvisited('s.path', 'b.uid')}
            )"""


def _subtree_rows_of(rows: Sequence[Row]) -> tuple[SubtreeRow, ...]:
    return tuple(SubtreeRow(r["uid"], r["parent_uid"], r["order_idx"],
                            r["text"]) for r in rows)


def subtree_rows(db: Db,
                 uid: BlockUid) -> tuple[SubtreeRow, ...]:
    """uid and every descendant with its parent, position and text, deepest
    first -- what a guarded delete hashes and, on a divergence, copies. The
    same recursive CTE and visited-path guard as _subtree_deepest_first, so
    each row appears once and is reached from uid by construction: the
    walk only ever follows parent -> child links out of rows it already
    holds, and the guard refuses a uid already on the path. Every row
    DeleteBlocks removes is therefore one the copies can reach."""
    return _subtree_rows_of(db.select(
        f"{_SUBTREE} SELECT uid, parent_uid, order_idx, text FROM sub"
        " ORDER BY depth DESC", (uid,)))


def _subtree_with_authors(
        db: Db, uid: BlockUid,
) -> tuple[tuple[SubtreeRow, ...], tuple[Authors, ...]]:
    """`subtree_rows`, and whose words each block holds."""
    rows = db.select(
        f"{_SUBTREE} SELECT s.uid, s.parent_uid, s.order_idx, s.text,"
        " a.made_by, a.placed_by FROM sub s"
        " LEFT JOIN block_authors a ON a.uid = s.uid"
        " ORDER BY s.depth DESC", (uid,))
    return _subtree_rows_of(rows), tuple(_authors_of(r) for r in rows)


def _conflict_header(db: Db, target_uid: BlockUid, day: str,
                     daily_page_id: PageId) -> ExistingHeader | None:
    """Today's conflict header for target_uid, with the next child order_idx
    under it and its level, or None when there is none or the user has
    deleted it (or moved it off the daily page) since it was recorded. The
    level is parent_chain's walk counted, under the same visited-path
    guard, in the query that finds the header (`n`)."""
    row = db.select_one(
        f"""WITH RECURSIVE chain(uid, parent_uid, path, header_uid) AS (
              SELECT b.uid, b.parent_uid, ',' || b.uid || ',', b.uid
                FROM conflict_headers h JOIN blocks b ON b.uid = h.header_uid
               WHERE h.target_uid = ? AND h.day = ? AND b.page_id = ?
              UNION ALL
              SELECT b.uid, b.parent_uid, c.path || b.uid || ',',
                     c.header_uid
                FROM chain c JOIN blocks b ON b.uid = c.parent_uid
               WHERE {_unvisited('c.path', 'b.uid')}
            ) SELECT header_uid, COUNT(*) AS n FROM chain
               GROUP BY header_uid""",
        (target_uid, day, daily_page_id))
    if row is None:
        return None
    next_idx = db.select_one(
        "SELECT COALESCE(MAX(order_idx) + 1, 0) AS next_order_idx"
        " FROM blocks WHERE parent_uid = ?", (row["header_uid"],))
    assert next_idx is not None  # an aggregate always yields a row
    return ExistingHeader(row["header_uid"], next_idx["next_order_idx"],
                          row["n"])


def _conflict_landing(db: Db, target_uid: BlockUid,
                      now_ms: int,
                      exclude: Collection[str] = (), *,
                      canonical: _Canonical) -> ConflictLanding:
    """Where text that could not apply to target_uid lands: today's daily
    page, under its existing header for the block or at a fresh top-level
    slot. The day key is the local date (server timezone) of the batch's own
    now_ms, never a fresh clock read, so it agrees with the batch's applied_at.

    An existing header whose uid is in `exclude` is passed over for a fresh
    one: a delete passes the subtree it removes, and a header inside that
    subtree would take the copies down with it. So is one at
    MAX_OUTLINE_DEPTH or deeper, whose entry would land past the cap: a
    client can move an emptied header to exactly the cap, and only a
    legacy row sits deeper. The fresh header is then recorded in its
    place."""
    local_day = datetime.fromtimestamp(now_ms / 1000).date()
    day = title_for_date(local_day)
    daily_title = canonical_daily_title(local_day)
    daily = get_or_create_page(db, daily_title, now_ms, canonical=canonical)
    daily_page_id = daily["page_id"]
    next_top = db.select_one(
        "SELECT COALESCE(MAX(order_idx) + 1, 0) AS next_order_idx"
        " FROM blocks WHERE page_id = ? AND parent_uid IS NULL",
        (daily_page_id,))
    assert next_top is not None  # an aggregate always yields a row
    idx = next_top["next_order_idx"]
    existing = _conflict_header(db, target_uid, day, daily_page_id)
    if existing is not None and (existing.uid in exclude
                                 or existing.level >= MAX_OUTLINE_DEPTH):
        existing = None
    # A fresh header uid is minted only when there's no existing header to
    # append under: minting one anyway would be a uid neither this apply nor
    # any later one ever uses. It is minted before the entry uid.
    header = FreshHeader(new_uid(), idx) if existing is None else existing
    return ConflictLanding(daily_page_id=daily_page_id, daily_title=daily_title,
                           entry_uid=new_uid(), header=header)


def _existing_page_id(db: Db, title: RawTitle,
                      canonical: _Canonical) -> PageId | None:
    """The page `_resolve_page` would return for title, if it exists
    already; never creates one."""
    page = fetch_page(db, _page_key(title, canonical))
    return page["page_id"] if page is not None else None


def _deleted_block_page(db: Db, uid: BlockUid) -> PageId | None:
    """The page a gone block was on, from its latest page-bearing tombstone
    in the journal: its delete row (schema.BLOCKS_CHG_AD_TRIGGER), or a
    diverted create's tombstone. A newest-first scan: the tombstone a skip
    races is recent, and only a uid with none reads the whole journal."""
    row = db.select_one(
        "SELECT page_id AS change_page_id FROM changes WHERE entity_id = ?"
        " AND page_id IS NOT NULL ORDER BY seq DESC LIMIT 1",
        (uid,))
    return row["change_page_id"] if row is not None else None


def _orphan_move_siblings(db: Db, op: MoveOp, parent_exists: bool,
                          canonical: _Canonical) -> tuple[BlockUid, ...]:
    """The live blocks of the destination sibling group of a gone block's
    move, where the client's local apply placed the block (placement.ts):
    only these journal rows would re-ship them. The other skipped creates
    and moves journal no siblings. A gone parent (diverted_create,
    move_parent_missing) has no live children, and a move_cycle's group,
    the target's children, lies inside the subtree its StuckMoveContext
    journals.

    The group is the children of a live parent_uid, or the top level of
    the page a top-level move's page_title names. With no page_title the
    move targets the block's own page, the one its tombstone in the
    journal recorded (`_deleted_block_page`). A uid with no page-bearing
    tombstone has none."""
    if op.parent_uid is not None:
        if not parent_exists:
            return ()
        rows = db.select(
            "SELECT uid FROM blocks WHERE parent_uid = ?"
            " ORDER BY order_idx, uid", (op.parent_uid,))
    else:
        page_id = (_existing_page_id(db, op.page_title, canonical)
                   if op.page_title is not None
                   else _deleted_block_page(db, op.uid))
        if page_id is None:
            return ()
        rows = db.select(
            "SELECT uid FROM blocks WHERE page_id = ? AND parent_uid IS NULL"
            " ORDER BY order_idx, uid", (page_id,))
    return tuple(r["uid"] for r in rows)


def _diverted_create_page(db: Db, op: CreateOp, past: BatchHistory,
                          canonical: _Canonical
                          ) -> tuple[CanonicalTitle | None, PageId | None]:
    """(the stored title of the page op.page_title means, the page the
    client placed the diverted block on). The client placed it on its
    parent's page (placement.ts), and page_title is the page its outline
    showed that parent on, so that page comes first (`_hinted_page`). A
    title that means none (a deleted page's, or blank) falls back to the
    page the parent's own delete row recorded; None when neither is
    known."""
    hint = _hinted_page(db, op.page_title, past, canonical)
    if hint is not None:
        return hint["title"], hint["page_id"]
    assert op.parent_uid is not None  # a diverted create names its parent
    return None, _deleted_block_page(db, op.parent_uid)


def _skip_context(db: Db, op: _AddressedOp, skip: Skip,
                  block: BlockInfo | None, parent_exists: bool,
                  now_ms: int, *, past: BatchHistory,
                  canonical: _Canonical) -> SkippedContext:
    """Context for an op classify_skip flagged. Resolves no op page_title
    (get_or_create would create a page for an op that isn't applied), and
    pays for today's daily page only when an entry lands."""
    hint_page: CanonicalTitle | None = None
    ghost_page: PageId | None = None
    if skip.kind == "diverted_create" and isinstance(op, CreateOp):
        hint_page, ghost_page = _diverted_create_page(db, op, past,
                                                      canonical)
    if skip.landing_uid is None:
        return SkipContext(skip, ghost_page)
    if skip.kind == "orphan_edit":
        # a stale_create reads no hint: its header names the deleted page as
        # a code span even when a newer batch has re-created it since
        assert isinstance(op, UpdateTextOp)
        hint_page = _hint_page(db, op.page_title, past, canonical)
    landing = _conflict_landing(db, skip.landing_uid, now_ms,
                                canonical=canonical)
    if skip.kind in STUCK_MOVE_KINDS:
        assert block is not None  # the block exists; its target does not fit
        return StuckMoveContext(skip, landing,
                                _require_page_title(db, block.page_id),
                                _subtree_deepest_first(db, op.uid))
    siblings: tuple[BlockUid, ...] = ()
    if skip.kind == "orphan_structural" and isinstance(op, MoveOp):
        siblings = _orphan_move_siblings(db, op, parent_exists, canonical)
    return LandedSkipContext(skip, landing, hint_page, siblings, ghost_page)


@dataclasses.dataclass
class BatchHistory:
    """What one batch's ops share as it applies:
    - `allowance`, what bringing its texts up to date may still spend
      (`stale_text.MAX_BATCH_HISTORY_WORK`), the rows its walks read
      included;
    - `events`, the renames, merges and deletes after `seen`, the journal
      position the batch was made against, up to `head`, where the journal
      stood as it began (`rewrite_log.load_events`). Both are None for a
      batch that does not say what it had seen, and it then has no events;
    - `histories`, each block's rewrite steps, read one base hash at a
      time as a walk reaches it (`walk`) and kept as the batch records
      more (`record`). A block can hold millions of rows, and many ops
      can edit one block, so each op reads only the hashes its walk
      reaches, and pays for them."""
    allowance: int
    events: PageEvents = dataclasses.field(
        default_factory=lambda: PageEvents(()))
    seen: SyncSeq | None = None
    head: SyncSeq | None = None
    histories: dict[BlockUid, RewriteHistory] = dataclasses.field(
        default_factory=dict)
    # `events` holds every one past this position
    _held_from: SyncSeq = dataclasses.field(init=False)

    def __post_init__(self) -> None:
        self._held_from = END_OF_JOURNAL if self.seen is None else self.seen

    def events_from(self, db: Db, low: SyncSeq,
                    copied: SyncSeq | None = None) -> PageEvents:
        """`events`, with every one past `low`, and from `copied` on, the
        position of a copy: the delete that made it counts too. The older
        ones load at most once, at the first edit that reaches behind the
        batch: most batches have none. Without them a title that went before
        `seen` would read as one that never moved."""
        if low < self._held_from or (copied is not None
                                     and copied <= self._held_from):
            self.events = self.events.with_older(
                load_older_events(db, self._held_from))
            self._held_from = NO_SEQ
        return self.events

    def history(self, uid: BlockUid) -> RewriteHistory:
        return self.histories.setdefault(uid, RewriteHistory())

    def walk(self, db: Db, uid: BlockUid, base_hash: Sha256Hex,
             current: Sha256Hex) -> Walk:
        """The walk from `base_hash` to `current`, the hash of the block's
        text, with every hash it takes a step from read, or marked too
        costly to read."""
        history = self.history(uid)
        while (unread := history.next_unread(base_hash, current)) is not None:
            self._read(db, uid, history, unread)
        return history.walk_to(base_hash, current)

    def _read(self, db: Db, uid: BlockUid, history: RewriteHistory,
              base_hash: Sha256Hex) -> None:
        """Read the rows from `base_hash`, charged (`rewrites_within`).
        Past what is left the hash is marked too costly and the read spends
        the rest, as a text's landing past the budget does."""
        read = rewrites_within(db, uid, base_hash, self.allowance)
        if read is None:
            self.charge(self.allowance)
            history.add_too_costly(base_hash)
            return
        rows, cost = read
        self.charge(cost)
        history.add_read(base_hash, rows)

    def charge(self, reads: int) -> None:
        """The one place `allowance` falls."""
        self.allowance -= reads

    def record(self, db: Db, uid: BlockUid, rows: Sequence[BlockRewrite],
               now_ms: int) -> None:
        """Write an op's step, `rows`, all between the same two texts, and
        keep it in the block's history as written. It replaces the block's
        older step between them (`in_place_of`), whose rows are read, and so
        charged, first. Rows too costly to read stay in the table beside it:
        the new ones are written all the same, since the client's next edit
        needs them."""
        history = self.history(uid)
        [(base_hash, after_hash)] = {(r.base_hash, r.after_hash) for r in rows}
        if history.needs_read(base_hash):
            self._read(db, uid, history, base_hash)
        older = history.step_to(base_hash, after_hash)
        if older is not None:
            rows = in_place_of(older, rows)
        write_steps(db, [(uid, rows)], now_ms, replace=older is not None)
        history.record(rows)


def _hashed_edit_context(
        db: Db, op: UpdateTextOp, base_hash: Sha256Hex, edited: _EditedBlock,
        now_ms: int, client_id: ClientId, past: BatchHistory,
        canonical: _Canonical) -> HashedEditContext:
    """Context for an edit of a live block made on the text `base_hash` is
    the hash of (`classify_text_edit`)."""
    block, held = edited.info, edited.held
    walk = past.walk(db, op.uid, base_hash, text_hash(held.text))
    # proptest/sync_server.py replaces text_age through this module global, so
    # call it by its bare name.
    age = text_age(past.seen, walk.steps, past.history(op.uid), client_id)
    events = (past.events if age is None else past.events_from(
        db, age.since, min((step.oldest_copy for step in walk.steps
                            if step.oldest_copy is not None), default=None)))
    outcome = classify_text_edit(op.text, walk, age, events, held.text,
                                 canonical, client_id, past.allowance)
    if outcome.kind in ("identical", "clean"):
        return TextEditContext(block, held, outcome)
    # only an edit that lands an entry pays for today's daily page and its
    # extra queries
    landing = _conflict_landing(db, op.uid, now_ms, canonical=canonical)
    if outcome.kind == "over_limit":
        return TextOverLimitContext(block, edited.page_title, landing,
                                    outcome)
    return TextConflictContext(block, held, edited.page_title, landing,
                               outcome)


def _device_showed(
        db: Db, base_subtree_hash: Sha256Hex, rows: Sequence[SubtreeRow],
        client_id: ClientId, past: BatchHistory,
        canonical: _Canonical) -> bool:
    """Whether the deleting device showed all that goes with this subtree,
    but for what renames and page deletes made of its links. Where the hash
    differs, each block is taken back to one text (`steps_back`), since the
    hash does not say which of them do. A link can have been typed since in
    either case (`may_be_typed_since`). The rows, and the texts read for
    their links, are charged."""
    same = not delete_diverged(base_subtree_hash, rows)
    if past.seen is None or same and not past.events.any_after(past.seen):
        return same
    left = past.allowance - sum(len(row.text) for row in rows)
    found: dict[BlockUid, list[BlockRewrite]] | None = {}
    if not same or left < 0:
        found = rewrites_of_blocks(db, [row.uid for row in rows],
                                   left // ROW_CHARS)
    if found is None:
        past.charge(past.allowance)
        return False
    past.charge(past.allowance - left + ROW_CHARS * sum(
        map(len, found.values())))
    back = {row.uid: steps_back(row.text, found.get(row.uid, ()), past.seen,
                                client_id) for row in rows}
    shown = ((row.uid, back[row.uid][0].base_hash if back[row.uid]
              else text_hash(row.text)) for row in rows)
    if subtree_hash_of(shown) != base_subtree_hash:
        return False
    since = {uid: min([past.seen, *(step.base_seq for step in steps)])
             for uid, steps in back.items()}
    events = past.events_from(db, min(since.values()))
    return not any(may_be_typed_since(
        titles_linked(row.text, canonical), back[row.uid],
        TextAge(since[row.uid], past.seen, END_OF_JOURNAL), events)
        for row in rows)


def _brought_up_to_date(op: CreateOp | UpdateTextOp, past: BatchHistory,
                        canonical: _Canonical) -> CreateOp | UpdateTextOp:
    """`op`, a create, an edit with no hash or one whose text is parked, with
    its links moved by the events since the batch's `seen_seq`, charged. Past
    a text limit or the budget, each link that would have moved is plain: the
    user's text is never refused or parked for a rename they did not make."""
    landed = land_text(op.text, (), age_as_synced(past.seen), past.events,
                       canonical, past.allowance)
    past.charge(landed.reads)
    text = (landed.text if landed.text is not None
            else plain_links(op.text, landed.lost, canonical))
    return op if text == op.text else with_text(op, text)


def _context_for(db: Db, op: BlockOp, now_ms: int,
                 page_stale: bool = False, *,
                 client_id: ClientId, past: BatchHistory,
                 canonical: _Canonical) -> OpContext:
    """Read what `op` needs, classify it once (classify_skip, then
    classify_text_edit for a hashed edit), and return the context type
    that classification calls for. `page_stale`: the page a top-level
    create or move goes on was deleted after the batch's `seen_seq`.
    `client_id` is the batch's, `past` what its ops share
    (`BatchHistory`), `canonical` the batch's title reader. `op` names the
    page as it is titled now, and its text is as sent."""
    if isinstance(op, CreatePageOp):
        page = _resolve_page(db, op.page_title, now_ms, canonical=canonical)
        return PageContext(page["page_id"])
    # each kind's first read of its uid brings the authors it needs too
    edited: _EditedBlock | None = None
    block: BlockInfo | None = None
    taken, authors = False, None
    if isinstance(op, CreateOp):
        taken, authors = _uid_record(db, op.uid)
    elif isinstance(op, UpdateTextOp):
        edited = _edited_block(db, op.uid)
        block = None if edited is None else edited.info
    else:
        block = _block_info(db, op.uid)
    parent_uid = (op.parent_uid if isinstance(op, (CreateOp, MoveOp))
                  else None)
    if isinstance(op, CreateOp) and parent_uid:
        # a create reads its parent's level in the query that reads the
        # parent, so the depth cap costs it no extra query
        parent, parent_depth = _block_with_depth(db, parent_uid)
    else:
        parent = _block_info(db, parent_uid) if parent_uid else None
        parent_depth = 0
    # a move's target chain: what classify_skip's cycle test reads
    chain = (parent_chain(db, parent.uid)
             if isinstance(op, MoveOp) and block is not None
             and parent is not None else ())
    skip = classify_skip(op, taken or block is not None, parent is not None,
                         chain, page_stale)
    if skip is not None:
        return _skip_context(db, op, skip, block, parent is not None,
                             now_ms, past=past, canonical=canonical)
    if isinstance(op, CreateOp):
        # Under a live parent the block lands on the parent's page, so the
        # op's page_title is never resolved: a title gone stale since
        # another device moved the parent would get_or_create an empty
        # page. It places only a top-level create.
        page_id = (parent.page_id if parent is not None
                   else _resolve_page(db, op.page_title, now_ms,
                                      canonical=canonical)["page_id"])
        return CreateContext(uid_taken=taken, page_id=page_id,
                             depth=parent_depth + 1, authors=authors)
    assert block is not None  # classify_skip covered its absence
    if isinstance(op, MoveOp):
        # same rule as create: page_title places only a top-level move
        page_id = (_resolve_page(db, op.page_title, now_ms,
                                 canonical=canonical)["page_id"]
                   if op.page_title is not None and parent is None
                   else None)
        subtree, height = _subtree_with_height(db, op.uid)
        # the target chain runs from the parent up, so its length is the
        # parent's level; a top-level move's is empty
        return MoveContext(block, parent, page_id, subtree,
                           deepest=len(chain) + 1 + height)
    if isinstance(op, DeleteOp):
        if op.copy_unless is not None:
            rows, held_by = _subtree_with_authors(db, op.uid)
            keeps_copy = not are_all_from(op.copy_unless, held_by, client_id)
        elif op.base_subtree_hash is not None:
            rows = subtree_rows(db, op.uid)
            keeps_copy = not _device_showed(db, op.base_subtree_hash, rows,
                                            client_id, past, canonical)
        else:
            return DeleteContext(block, _subtree_deepest_first(db, op.uid))
        if not keeps_copy:
            return DeleteContext(block, tuple(r.uid for r in rows))
        # only a copy pays for today's daily page: the landing mints
        # the header then the root's entry, and each other row's copy uid
        # follows in `rows` order. The copies never land under a header
        # inside the subtree being deleted (a block on today's daily page
        # can hold its own earlier header): that header gets a fresh one.
        landing = _conflict_landing(db, op.uid, now_ms,
                                    exclude={r.uid for r in rows},
                                    canonical=canonical)
        copy_uids = {r.uid: new_uid() for r in rows if r.uid != op.uid}
        return DeleteConflictContext(
            block, rows, _require_page_title(db, block.page_id), landing,
            copy_uids)
    if isinstance(op, UpdateTextOp):
        assert edited is not None  # classify_skip covered its absence
        if op.base_text_hash is None:
            return PlainEditContext(block, edited.held)
        return _hashed_edit_context(
            db, op, op.base_text_hash, edited, now_ms, client_id, past,
            canonical)
    return BlockContext(block)


def _execute(db: Db, eff: Effect, now_ms: int, *,
             canonical: _Canonical) -> None:
    if isinstance(eff, ShiftSiblings):
        db.execute(
            "UPDATE blocks SET order_idx = order_idx + 1"
            " WHERE page_id = ? AND parent_uid IS ? AND order_idx >= ?",
            (eff.page_id, eff.parent_uid, eff.from_order_idx))
    elif isinstance(eff, InsertBlock):
        db.execute(
            "INSERT INTO blocks(uid, page_id, parent_uid, order_idx, text,"
            " heading, collapsed, created_at, updated_at, view_type)"
            " VALUES (?,?,?,?,?,?,0,?,?,?)",
            (eff.uid, eff.page_id, eff.parent_uid, eff.order_idx, eff.text,
             eff.heading, now_ms, now_ms, eff.view_type))
    elif isinstance(eff, UpdateText):
        db.execute("UPDATE blocks SET text = ?, updated_at = ? WHERE uid = ?",
                   (eff.text, now_ms, eff.uid))
    elif isinstance(eff, SetParent):
        db.execute(
            "UPDATE blocks SET parent_uid = ?, order_idx = ?, updated_at = ?"
            " WHERE uid = ?",
            (eff.parent_uid, eff.order_idx, now_ms, eff.uid))
    elif isinstance(eff, DeleteBlocks):
        db.executemany("DELETE FROM blocks WHERE uid = ?",
                       [(u,) for u in eff.uids])
    elif isinstance(eff, SetCollapsed):
        # collapse/expand is UI state, not a real change -- no
        # updated_at bump (contrast every other branch here).
        db.execute(
            "UPDATE blocks SET collapsed = ? WHERE uid = ?",
            (int(eff.collapsed), eff.uid))
    elif isinstance(eff, SetHeading):
        db.execute(
            "UPDATE blocks SET heading = ?, updated_at = ? WHERE uid = ?",
            (eff.heading, now_ms, eff.uid))
    elif isinstance(eff, SetViewType):
        db.execute(
            "UPDATE blocks SET view_type = ?, updated_at = ? WHERE uid = ?",
            (eff.view_type, now_ms, eff.uid))
    elif isinstance(eff, ReindexRefs):
        reindex_refs_for_text(db, eff.uid, eff.text, now_ms,
                              canonical=canonical)
    elif isinstance(eff, TouchPage):
        db.execute("UPDATE pages SET updated_at = ? WHERE id = ?",
                   (now_ms, eff.page_id))
    elif isinstance(eff, SetPageId):
        db.executemany(
            "UPDATE blocks SET page_id = ?, updated_at = ? WHERE uid = ?",
            [(eff.page_id, now_ms, u) for u in eff.uids])
    elif isinstance(eff, RecordConflictHeader):
        db.execute("DELETE FROM conflict_headers WHERE day <> ?", (eff.day,))
        db.execute(
            "INSERT OR REPLACE INTO conflict_headers(target_uid, day,"
            " header_uid) VALUES (?,?,?)",
            (eff.target_uid, eff.day, eff.header_uid))
    elif isinstance(eff, SetAuthors):
        set_block_authors(db, eff.uid, eff.authors)
    elif isinstance(eff, JournalBlock):
        # the same row the blocks triggers write (schema.py SERVER_DDL)
        db.execute(
            "INSERT INTO changes(kind, entity_id, deleted, page_id)"
            " VALUES ('block', ?, ?, ?)",
            (eff.uid, int(eff.deleted), eff.page_id))
    else:
        raise AssertionError(f"unhandled effect: {eff!r}")


def _require_page_title(db: Db, page_id: PageId) -> CanonicalTitle:
    """The stored title of a page the op was applied to, for its broadcast
    or a header that names it: never a caller's spelling."""
    row = db.select_one("SELECT title FROM pages WHERE id = ?", (page_id,))
    if row is None:
        raise AssertionError(
            f"authoritative page title missing: page_id={page_id}")
    return row["title"]


def _broadcast_page_title(db: Db, op: BlockOp,
                          ctx: OpContext) -> str | None:
    if isinstance(ctx, (CreateContext, PageContext)):
        return _require_page_title(db, ctx.page_id)
    if not isinstance(ctx, MoveContext):
        return None
    assert isinstance(op, MoveOp)
    row = db.select_one("SELECT page_id FROM blocks WHERE uid = ?",
                        (op.uid,))
    if row is None:
        raise AssertionError(
            f"applied move block missing before broadcast: uid={op.uid}"
        )
    if op.page_title is None and row["page_id"] == ctx.block.page_id:
        return None
    return _require_page_title(db, row["page_id"])


def _broadcast_op(db: Db, op: BlockOp,
                  ctx: OpContext) -> dict[str, object]:
    """The op as broadcast to remote clients.

    For create/create_page and any move that lands on a different page, the
    broadcast page_title comes from the authoritative stored page row the op
    actually applied to, not from the caller's spelling. The text is the one
    the block holds, not the one sent."""
    d = op.model_dump()
    if isinstance(ctx, (TextEditContext, TextConflictContext)):
        d["text"] = ctx.outcome.text
    title = _broadcast_page_title(db, op, ctx)
    if title is not None:
        d["page_title"] = title
    return d


@dataclasses.dataclass(frozen=True)
class BatchEffects:
    """What apply_batch did: the applied ops as they should be broadcast
    (see _broadcast_op), and one `ops_core.skip_report` per op the shell
    classified as skipped. A skipped op is not echoed as if it were applied; its
    daily-note entry and journal rows reach other clients through the
    feed."""
    broadcast_ops: list[dict[str, object]]
    skipped: list[SkippedOp]


def expected_now(db: Db, expect: Sequence[ExpectedBlock]
                 ) -> dict[BlockUid, Sha256Hex | None]:
    """The hash of each expectation's own kind as stored now, None when no
    block has the uid: the text hash for text and absent, the subtree hash
    (through subtree_rows, the walk the card's reader shares) for subtree."""
    now: dict[BlockUid, Sha256Hex | None] = {}
    for e in expect:
        if e.kind == "subtree":
            rows = subtree_rows(db, e.uid)
            now[e.uid] = (subtree_hash((r.uid, r.text) for r in rows)
                          if rows else None)
        else:
            row = db.select_one("SELECT text FROM blocks WHERE uid = ?",
                                (e.uid,))
            now[e.uid] = None if row is None else text_hash(row["text"])
    return now


def _step_effects(original: BlockOp, op: BlockOp, ctx: OpContext,
                  past: BatchHistory, client_id: ClientId
                  ) -> tuple[Effect, ...]:
    """The step an op leaves when its own block holds another text than the
    one sent: `original` is the op as sent, `op` as applied. It ends at
    `head`, where the journal stood as the batch began, since no rename or
    delete can come inside a batch; an edit with no `seen_seq` was brought
    only as far as its age says (`stale_text.op_step`)."""
    if not isinstance(original, (CreateOp, UpdateTextOp)):
        return ()
    steps: tuple[RewriteStep, ...] = ()
    if isinstance(ctx, (TextEditContext, TextConflictContext)):
        age, steps = ctx.outcome.age, ctx.outcome.steps
        written = ctx.outcome.text
    elif isinstance(ctx, (CreateContext, PlainEditContext)):
        assert isinstance(op, (CreateOp, UpdateTextOp))
        age, written = age_as_synced(past.seen), op.text
    else:
        return ()
    if age is None:
        return ()
    # proptest/sync_server.py replaces rewrite_effects through this module
    # global, so call it by its bare name.
    return rewrite_effects(
        original.uid, original.text, written, age.since,
        age.until if past.head is None else past.head, steps, client_id)


def apply_batch(db: Db, judged: JudgedBatch,
                now_ms: int) -> BatchEffects:
    """Apply a batch inside the caller's transaction. The text and title
    judges have run already (`ops_core.judge_batch`), before the caller
    took the write lock; nothing here judges them again. Planning can
    still raise `OpError` (an invalid, taken or impossible uid, a depth
    cap)."""
    batch = judged.batch
    broadcast_ops: list[dict[str, object]] = []
    skipped: list[SkippedOp] = []
    # One reader for the whole batch, for every title it resolves.
    canonical = title_reader(db)
    past = BatchHistory(MAX_BATCH_HISTORY_WORK)
    if batch.seen_seq is not None:
        # proptest/sync_server.py replaces this through this module global,
        # so call it by its bare name.
        seen = load_events(db, batch.seen_seq)
        past = BatchHistory(MAX_BATCH_HISTORY_WORK, PageEvents(seen.events),
                            seen.since, seen.head)
    for index, original in enumerate(batch.ops):
        placed_by = placing_title(original)
        fate = (None if placed_by is None
                else _page_fate(placed_by, past, canonical))
        page_stale = fate is not None and fate.kind == "gone"
        if page_stale and isinstance(original, CreatePageOp):
            # the replica's local page goes through dropStrandedLocalPages
            continue
        op = (placed_on(original, fate.title)
              if fate is not None and fate.kind == "moved" else original)
        ctx = _context_for(db, op, now_ms, page_stale,
                           client_id=batch.client_id, past=past,
                           canonical=canonical)
        if isinstance(ctx, HASHED_EDIT_CONTEXTS):
            past.charge(ctx.outcome.reads)
        elif isinstance(op, (CreateOp, UpdateTextOp)):
            op = _brought_up_to_date(op, past, canonical)
        # proptest/sync_server.py replaces this through this module global,
        # so call it by its bare name.
        effects = plan_op(index, op, ctx)
        recorded = author_effects(op, ctx, effects, batch.client_id)
        effects += _step_effects(original, op, ctx, past, batch.client_id)
        for eff in (*effects, *recorded):
            if isinstance(eff, RecordRewrite):
                past.record(db, eff.uid, eff.rewrites, now_ms)
            else:
                _execute(db, eff, now_ms, canonical=canonical)
        if isinstance(ctx, (*SKIPPED_CONTEXTS, TextOverLimitContext)):
            skipped.append(skip_report(index, op, ctx))
        else:
            broadcast_ops.append(_broadcast_op(db, op, ctx))
    return BatchEffects(broadcast_ops, skipped)
