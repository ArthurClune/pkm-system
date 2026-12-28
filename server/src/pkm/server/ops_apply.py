# pattern: Imperative Shell
"""Read SQLite into per-kind op contexts and execute planned effects.
Runs inside the caller's transaction; never commits or rolls back."""
from __future__ import annotations

import dataclasses
from collections.abc import Callable, Collection, Mapping, Sequence
from collections.abc import Set as AbstractSet
from datetime import datetime
from typing import Union

from pkm.contracts.daily import title_for_date
from pkm.contracts.ops import (MAX_OUTLINE_DEPTH, BlockOp, BlockUid,
                               ClientId, CreateOp, CreatePageOp,
                               DeleteOp, ExpectedBlock, MoveOp,
                               PageId, SetCollapsedOp, SetHeadingOp,
                               SetViewTypeOp, Sha256Hex, UpdateTextOp,
                               new_uid, subtree_hash, text_hash)
from pkm.contracts.responses import SkippedOp
from pkm.database import Db
from pkm.contracts.titles import UNTITLED_PAGE_TITLE, RawTitle
from pkm.refs import (CanonicalTitle, canonical_daily_title, is_blank_title,
                      normalize_title)
from pkm.rows import Row
from pkm.server.block_authors import Authors, Held, are_all_from
from pkm.server.ops_core import (HASHED_EDIT_CONTEXTS, SKIPPED_CONTEXTS,
                                 BlockContext, BlockInfo,
                                 ConflictLanding, CreateContext,
                                 DeleteBlocks, DeleteConflictContext,
                                 DeleteContext, Effect,
                                 ExistingHeader, FreshHeader, InsertBlock,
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
                                 ReplayOverLimitContext,
                                 TextConflictContext,
                                 TextEditContext, TouchPage, UpdateText,
                                 author_effects, classify_skip,
                                 delete_diverged, plan_op,
                                 skip_report, rewrite_effects)
from pkm.server.replay_core import (MAX_BATCH_REPLAY_WORK, ROW_CHARS,
                                    BlockRewrite, RewriteHistory, RewriteStep,
                                    StaleLinks, StepKey, TextEditOutcome,
                                    classify_text_edit, followed_titles,
                                    stale_titles_linked, stale_unlink_titles,
                                    unlink_stale_text)
from pkm.server.store import (BlankTitleError, fetch_page,
                              get_or_create_page, insert_block_rewrites,
                              live_titles, older_pages,
                              reindex_refs_for_text, set_block_authors,
                              stale_titles)
from pkm.server.sync_meta import title_reader
from pkm.unlink import TitleMatch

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
    replays queued batches, and a rejected one wedges its queue
    permanently. Get-or-create semantics put every blank title on the same
    page rather than minting one each."""
    try:
        return get_or_create_page(db, title, now_ms, canonical=canonical)
    except BlankTitleError:
        return get_or_create_page(db, UNTITLED_PAGE_TITLE, now_ms,
                                  canonical=canonical)


def _hint_page(db: Db, page_title: RawTitle | None,
               canonical: _Canonical) -> CanonicalTitle | None:
    """The stored title of the page an orphan edit's page_title hint names
    now, or None. Canonicalized the way get_or_create_page looks pages up.
    A hint whose page was renamed or deleted since the client saw it simply
    names none: block_rewrites can't map it to the new title, being keyed by
    referencing block, with rows only where some block referenced the page."""
    if page_title is None:
        return None
    page = fetch_page(db, canonical(page_title))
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


def _rewrites_of(rows: Sequence[Row]) -> tuple[BlockRewrite, ...]:
    return tuple(BlockRewrite(row["base_hash"], row["after_hash"],
                              row["rewrite_old_text"], row["rewrite_new_text"],
                              row["rewrite_kind"])
                 for row in rows)


# One statement both charges and reads a base hash's rows. `spent` is
# what reading them costs: each row's titles in bytes and `ROW_CHARS`, as
# writing it is, summed over at most the rows `allowance` could pay for,
# by rowid through `idx_block_rewrites_uid`, so a hash holding millions of
# rows costs what the budget does. `octet_length` takes a title's size
# from the row's record header and reads none of its text, overflow pages
# included; `length(CAST(.. AS BLOB))` would load every measured title.
# The titles load only when the sum fits: past it the join's seek key is
# NULL and finds none. With no rows joined, one row of placeholders
# carries `n` alone. Newest first, by rowid: the order
# `replay_core.replay` walks the chain in, and a row a batch
# writes is always newest, as its history keeps it
# (`RewriteHistory.record`), even after the clock steps back.
_CHARGED_REWRITES = """
    SELECT COALESCE(r.base_hash, :base_hash) AS base_hash,
           COALESCE(r.after_hash, :base_hash) AS after_hash,
           COALESCE(r.kind, 'retitle') AS rewrite_kind,
           COALESCE(r.old_title, '') AS rewrite_old_text,
           COALESCE(r.new_title, '') AS rewrite_new_text,
           spent.n
      FROM (SELECT COALESCE(SUM(size), 0) AS n
              FROM (SELECT :row_chars + octet_length(old_title)
                             + octet_length(new_title) AS size
                      FROM block_rewrites
                     WHERE uid = :uid AND base_hash = :base_hash
                     ORDER BY rowid DESC LIMIT :rows)) AS spent
      LEFT JOIN block_rewrites AS r
        ON r.uid = :uid
       AND r.base_hash = CASE WHEN spent.n <= :allowance
                              THEN :base_hash END
     ORDER BY r.rowid DESC"""


def _charge_params(uid: BlockUid, base_hash: Sha256Hex,
                   allowance: int) -> dict[str, object]:
    """`_CHARGED_REWRITES`' parameters: `rows` is how many rows the
    allowance could pay for, and one more, to see past it. Never below
    one, since SQLite reads a negative LIMIT as no limit."""
    return {"uid": uid, "base_hash": base_hash, "allowance": allowance,
            "row_chars": ROW_CHARS,
            "rows": max(0, allowance) // ROW_CHARS + 1}


def _rewrites_within(
        db: Db, uid: BlockUid, base_hash: Sha256Hex,
        allowance: int) -> tuple[tuple[BlockRewrite, ...], int] | None:
    """The rows of this block's rewrites from `base_hash`, newest first,
    and what reading them is charged (`_CHARGED_REWRITES`); None when
    that is past `allowance`. A row costs more than nothing, so a charge
    of 0 is a hash with no rows."""
    rows = db.select(_CHARGED_REWRITES,
                     _charge_params(uid, base_hash, allowance))
    cost = rows[0]["n"]
    if cost > allowance:
        return None
    return (_rewrites_of(rows) if cost else ()), cost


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
    stored = canonical(title)
    if is_blank_title(stored):
        stored = canonical(UNTITLED_PAGE_TITLE)
    page = fetch_page(db, stored)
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


def _destination_siblings(db: Db, op: _AddressedOp, skip: Skip,
                          parent_exists: bool,
                          canonical: _Canonical) -> tuple[BlockUid, ...]:
    """The live blocks of a skipped create's or move's destination sibling
    group, where the client's local apply placed the op (placement.ts),
    when only these journal rows would re-ship them: the orphan move of a
    gone block. The other skipped creates and moves read nothing. A gone
    parent (diverted_create, move_parent_missing) has no live children,
    and a move_cycle's group, the target's children, lies inside the
    subtree its StuckMoveContext journals.

    The group is the children of a live parent_uid, or the top level of
    the page a top-level move's page_title names. With no page_title the
    move targets the block's own page, the one its tombstone in the
    journal recorded (`_deleted_block_page`). A uid with no page-bearing
    tombstone has none."""
    if skip.kind != "orphan_structural" or not isinstance(op, MoveOp):
        return ()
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


def _diverted_create_page(db: Db, op: CreateOp, canonical: _Canonical
                          ) -> tuple[CanonicalTitle | None, PageId | None]:
    """(the stored title of the page op.page_title names now, the page the
    client placed the diverted block on). The client placed it on its
    parent's page (placement.ts), and page_title is the page its outline
    showed that parent on, so an existing page by that title comes first.
    A title that names no page (renamed since, or blank) falls back to the
    page the parent's own delete row recorded; None when neither is
    known."""
    hint = fetch_page(db, canonical(op.page_title))
    if hint is not None:
        return hint["title"], hint["page_id"]
    assert op.parent_uid is not None  # a diverted create names its parent
    return None, _deleted_block_page(db, op.parent_uid)


def _skip_context(db: Db, op: _AddressedOp, skip: Skip,
                  block: BlockInfo | None, parent_exists: bool,
                  now_ms: int, *, canonical: _Canonical) -> SkippedContext:
    """Context for an op classify_skip flagged. Resolves no op page_title
    (get_or_create would create a page for an op that isn't applied), and
    pays for today's daily page only when an entry lands."""
    hint_page: CanonicalTitle | None = None
    ghost_page: PageId | None = None
    if skip.kind == "diverted_create" and isinstance(op, CreateOp):
        hint_page, ghost_page = _diverted_create_page(db, op, canonical)
    if skip.landing_uid is None:
        return SkipContext(skip, ghost_page)
    if isinstance(op, UpdateTextOp):
        hint_page = _hint_page(db, op.page_title, canonical)
    if skip.kind == "stale_page" and isinstance(op, CreateOp):
        # the header names the deleted page as a code span even when a
        # newer batch has re-created it since
        return LandedSkipContext(
            skip,
            _conflict_landing(db, skip.landing_uid, now_ms,
                              canonical=canonical),
            None,
            _destination_siblings(db, op, skip, parent_exists, canonical),
            ghost_page)
    if skip.kind in ("move_parent_missing", "move_cycle", "stale_page"):
        assert block is not None  # the block exists; its target does not fit
        page_title = _require_page_title(db, block.page_id)
        subtree = _subtree_deepest_first(db, op.uid)
        return StuckMoveContext(
            skip,
            _conflict_landing(db, skip.landing_uid, now_ms,
                              canonical=canonical),
            page_title, subtree)
    return LandedSkipContext(
        skip,
        _conflict_landing(db, skip.landing_uid, now_ms, canonical=canonical),
        hint_page,
        _destination_siblings(db, op, skip, parent_exists, canonical),
        ghost_page)


@dataclasses.dataclass
class BatchReplay:
    """What one batch's hashed edits share as it applies:
    - `allowance`, what its replays may still spend
      (`replay_core.MAX_BATCH_REPLAY_WORK`), the rows they read included;
    - `histories`, each block's rewrite steps, read one base hash at a
      time as a walk reaches it (`walk`) and kept as the batch records
      more (`recorded`). A block can hold millions of rows, and many ops
      can edit one block, so each op reads only the hashes its walk
      reaches, and pays for them."""
    allowance: int
    histories: dict[BlockUid, RewriteHistory] = dataclasses.field(
        default_factory=dict)

    def history(self, uid: BlockUid) -> RewriteHistory:
        return self.histories.setdefault(uid, RewriteHistory.lazy())

    def walk(self, db: Db, uid: BlockUid, base_hash: Sha256Hex,
             current: Sha256Hex) -> RewriteHistory:
        """The block's history, with every hash a walk from `base_hash` to
        `current`, the hash of the block's text, takes a step from read, or
        marked too costly to read."""
        history = self.history(uid)
        while (unread := history.next_unread(base_hash, current)) is not None:
            self._read(db, uid, history, unread)
        return history

    def _read(self, db: Db, uid: BlockUid, history: RewriteHistory,
              base_hash: Sha256Hex) -> None:
        """Read the rows from `base_hash`, charged (`_rewrites_within`).
        Past what is left the hash is marked unread and the read spends the
        rest, as a replay step past the budget does."""
        read = _rewrites_within(db, uid, base_hash, self.allowance)
        if read is None:
            self._spend(self.allowance)
            history.add_unread(base_hash)
            return
        rows, cost = read
        self._spend(cost)
        history.add_read(base_hash, rows)

    def charge(self, outcome: TextEditOutcome) -> None:
        """Debit what a hashed edit's replay spent (`outcome.reads`), once
        it is planned and before its effects record anything."""
        self._spend(outcome.reads)

    def _spend(self, cost: int) -> None:
        """The one place `allowance` falls."""
        self.allowance -= cost

    def recorded(self, db: Db, uid: BlockUid,
                 rows: Sequence[BlockRewrite]) -> tuple[BlockRewrite, ...]:
        """Of rows the batch would write for `uid`, those not stored
        already, kept in the block's history as written. The same stale
        edit posted again records the same rows, which would otherwise
        multiply a hash's rows without bound. A stored row counts only
        while its step is the newest from its hash: a walk takes the newest,
        so behind a later rewrite of the same text the row is written
        again, or the client's next edit would follow that rewrite
        instead. Each hash's stored rows are read to compare, charged; one
        too costly to read is not compared, and its rows are all written,
        since a row the client's next edit needs must never be dropped."""
        history = self.history(uid)
        # a chain can pass one text twice: its last step from there is the
        # one the next walk takes
        last = {row.base_hash: row.after_hash for row in rows}
        fresh: list[BlockRewrite] = []
        for row in rows:
            base = row.base_hash
            if not history.is_read(base) and not history.is_unread(base):
                self._read(db, uid, history, base)
            newest = history.newest(base, frozenset())
            hidden = (row.after_hash == last[base] and newest is not None
                      and newest.after_hash != row.after_hash)
            if (history.is_read(base) and not hidden
                    and (row.after_hash, row.kind, row.old_text, row.new_text)
                    in history.stored(base)):
                continue
            fresh.append(row)
        history.record(fresh)
        return tuple(fresh)


def _context_for(db: Db, op: BlockOp, now_ms: int,
                 is_stale: TitleMatch | None = None, *,
                 client_id: ClientId, replay: BatchReplay,
                 canonical: _Canonical,
                 stale_links: StaleLinks | None = None,
                 ) -> OpContext:
    """Read what `op` needs, classify it once (classify_skip, then
    classify_text_edit for a hashed edit), and return the context type
    that classification calls for. `is_stale` matches the titles of pages
    deleted after the batch's `seen_seq`; None when there are none.
    `client_id` is the batch's, `replay` what its hashed edits share
    (`BatchReplay`),
    `canonical` the batch's title reader. `op` is as `unlink_stale_text`
    left it, and `stale_links` what that made plain in a hashed edit."""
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
    # only a top-level create / move places by page_title
    page_stale = (is_stale is not None
                  and isinstance(op, (CreateOp, MoveOp))
                  and op.parent_uid is None and op.page_title is not None
                  and is_stale(op.page_title))
    skip = classify_skip(op, taken or block is not None, parent is not None,
                         chain, page_stale)
    if skip is not None:
        return _skip_context(db, op, skip, block, parent is not None,
                             now_ms, canonical=canonical)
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
            keeps_copy = delete_diverged(op.base_subtree_hash, rows)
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
        held = edited.held
        if op.base_text_hash is None:
            return PlainEditContext(block, held)
        base = op.base_text_hash
        history = replay.walk(db, op.uid, base, text_hash(held.text))
        unlinked: frozenset[CanonicalTitle] = frozenset()
        sent: str | None = None
        if stale_links is not None:
            current = text_hash(held.text)
            steps = [at.step for at in history.walk(base, current)
                     if at.step is not None]
            reached = steps[-1].after_hash if steps else base
            followed = followed_titles(stale_links.titles, steps, canonical)
            unlinked = stale_unlink_titles(
                stale_links, followed, held.text, reached == current,
                live_titles(db, {now for title, now in followed.items()
                                 if now is not None and now != title}),
                canonical)
            if unlinked != stale_links.titles:
                sent = stale_links.sent
        # a replay matches titles the way the rename or delete did: under
        # plain-space titles `[[ Old ]]` is the page Old, and left linked
        # it re-creates the page
        outcome = classify_text_edit(
            op.text, op.base_text_hash, held.text, history, canonical,
            replay.allowance, unlinked, sent)
        if outcome.kind == "over_limit":
            return ReplayOverLimitContext(
                block, edited.page_title,
                _conflict_landing(db, op.uid, now_ms, canonical=canonical),
                outcome)
        if outcome.kind != "conflict":
            return TextEditContext(block, held, outcome)
        # only a real conflict pays for today's daily page and its extra
        # queries
        return TextConflictContext(
            block, held, edited.page_title,
            _conflict_landing(db, op.uid, now_ms, canonical=canonical),
            outcome)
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
    elif isinstance(eff, RecordRewrite):
        insert_block_rewrites(db, eff.uid, eff.rewrites, now_ms)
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


def _page_title(db: Db, page_id: PageId) -> CanonicalTitle | None:
    row = db.select_one("SELECT title FROM pages WHERE id = ?",
                        (page_id,))
    return row["title"] if row is not None else None


def _require_page_title(db: Db, page_id: PageId) -> CanonicalTitle:
    title = _page_title(db, page_id)
    if title is None:
        raise AssertionError(
            f"authoritative page title missing after applied op: page_id={page_id}"
        )
    return title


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
    actually applied to, not from the caller's spelling."""
    d = op.model_dump()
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
    # One reader for the whole batch: every title it resolves, and every
    # step a replay derives (`replay_core.StepTitles`), uses this function.
    canonical = title_reader(db)
    # proptest/sync_server.py replaces this through this module global, so
    # call it by its bare name.
    stale = stale_titles(db, batch.seen_seq)
    is_stale: TitleMatch | None = None
    if stale:

        def is_stale(raw: str) -> bool:
            return canonical(normalize_title(raw)) in stale
    replay = BatchReplay(MAX_BATCH_REPLAY_WORK)
    # read at the first edit that links a deleted title: most batches have none
    older: frozenset[CanonicalTitle] | None = None
    for index, op in enumerate(batch.ops):
        sent = op
        if is_stale is not None:
            if isinstance(op, CreatePageOp) and is_stale(op.page_title):
                # the replica's local page goes through dropStrandedLocalPages
                continue
            op = unlink_stale_text(op, is_stale)
        stale_links: StaleLinks | None = None
        if (isinstance(sent, UpdateTextOp) and op is not sent
                and sent.base_text_hash is not None):
            if older is None:
                older = older_pages(db, batch.seen_seq)
            stale_links = StaleLinks(sent.text, frozenset(
                stale_titles_linked(sent.text, stale, canonical)), stale,
                older)
        ctx = _context_for(db, op, now_ms, is_stale,
                           client_id=batch.client_id, replay=replay,
                           canonical=canonical, stale_links=stale_links)
        effects = plan_op(index, op, ctx)
        recorded = author_effects(op, ctx, effects, batch.client_id)
        replayed: tuple[RewriteStep, ...] = ()
        known: Mapping[StepKey, str] = {}
        unlinked: AbstractSet[CanonicalTitle] = stale
        if isinstance(ctx, HASHED_EDIT_CONTEXTS):
            replay.charge(ctx.outcome)
            # an over_limit edit lands as sent: no replayed text to record
            if ctx.outcome.kind != "over_limit":
                replayed = ctx.outcome.replayed
                known = ctx.outcome.known
                unlinked = ctx.outcome.unlinked
        if replayed or (is_stale is not None and op is not sent):
            # proptest/sync_server.py replaces this through this module
            # global, so call it by its bare name.
            effects += rewrite_effects(
                sent, effects, unlinked, canonical, replayed,
                ctx.outcome.text if isinstance(ctx, TextEditContext) else None,
                known)
        for eff in (*effects, *recorded):
            if isinstance(eff, RecordRewrite):
                eff = RecordRewrite(eff.uid,
                                    replay.recorded(db, eff.uid, eff.rewrites))
            _execute(db, eff, now_ms, canonical=canonical)
        if isinstance(ctx, (*SKIPPED_CONTEXTS, ReplayOverLimitContext)):
            skipped.append(skip_report(index, op, ctx))
        else:
            broadcast_ops.append(_broadcast_op(db, op, ctx))
    return BatchEffects(broadcast_ops, skipped)
