# pattern: Imperative Shell
"""The writes that change a page as a whole: rename, merge, delete, and the
sidebar rows that follow. Never commits: the caller owns the transaction."""
from __future__ import annotations

from collections.abc import Callable, Mapping, Sequence

from pkm.contracts.daily import date_for_title
from pkm.contracts.ops import (BlockUid, PageId, SidebarEntryId,
                               SidebarOrderIdx, SyncSeq)
from pkm.contracts.titles import RawTitle
from pkm.database import Db
from pkm.refs import CanonicalTitle, normalize_title
from pkm.rename import rewrite_title_refs_map, spelled_or_canonical
from pkm.server.block_authors import NOBODY
from pkm.server.stale_text import delete_rows, rename_rows
from pkm.server.rewrite_log import (prune_block_rewrites,
                                    prune_page_deletions, record_deletion,
                                    record_rename, write_steps)
from pkm.server.store import reindex_refs_for_text, set_block_authors
from pkm.server.sync_meta import latest_seq, title_reader
from pkm.text_limits import (TextLimitViolation, describe_text_limit,
                             rewrite_text_limit_violation)
from pkm.unlink import (DeleteBlocker, DeletePlan, SourceBlock,
                        plan_page_delete)


class RewriteTextLimitError(ValueError):
    """A rename, merge or title migration would store a block over a text
    limit. A rename lengthens a block by the difference in title length per
    link, so a block within the limits can grow past one; raised before
    any block is written."""

    def __init__(self, uid: BlockUid, page_title: CanonicalTitle,
                 violation: TextLimitViolation) -> None:
        super().__init__(f"block {uid} on {page_title!r}: "
                         f"{describe_text_limit(violation)}")
        self.uid = uid
        self.page_title = page_title
        self.violation = violation


def _delete_page_and_blocks(db: Db, page_id: PageId) -> None:
    """Blocks are deleted explicitly (not left to the pages FK cascade) so
    the blocks_fts_ad trigger fires for every row; cascade-triggered deletes
    are not guaranteed to fire triggers. The page's row goes last."""
    db.execute("DELETE FROM blocks WHERE page_id = ?", (page_id,))
    db.execute("DELETE FROM pages WHERE id = ?", (page_id,))


def _delete_sidebar_entry(db: Db, title: CanonicalTitle) -> None:
    db.execute("DELETE FROM sidebar_entries WHERE title = ?", (title,))


def delete_page_rows(db: Db, page_id: PageId,
                     title: CanonicalTitle) -> None:
    """Deletes a page, its blocks, and any sidebar entry. Never commits --
    the caller owns the transaction."""
    _delete_page_and_blocks(db, page_id)
    _delete_sidebar_entry(db, title)


def _snapshot_referencing_blocks(
    db: Db, page_id: PageId
) -> tuple[tuple[BlockUid, str], ...]:
    rows = db.select(
        """SELECT DISTINCT b.uid, b.text FROM refs r
             JOIN blocks b ON b.uid = r.src_block_uid
            WHERE r.target_page_id = ?
            ORDER BY b.uid""",
        (page_id,),
    )
    return tuple((row["uid"], row["text"]) for row in rows)


def _block_page_title(db: Db, uid: BlockUid) -> CanonicalTitle:
    row = db.select_one(
        "SELECT p.title FROM blocks b JOIN pages p ON p.id = b.page_id"
        " WHERE b.uid = ?", (uid,))
    assert row is not None  # the snapshot read it in this transaction
    return row["title"]


def rewrite_snapshotted_blocks(
    db: Db,
    snapshots: Sequence[tuple[BlockUid, str]],
    replacements: Mapping[str, RawTitle],
    now_ms: int,
    canonical: Callable[[str], str],
    *,
    base_seq: SyncSeq,
    after_seq: SyncSeq | None,
) -> int:
    """Rewrite each original block snapshot once, then replace its ref index.

    The complete replacement map is applied to original text rather than to
    intermediate database text, so multi-source migrations never hide a later
    source reference. Every changed block also leaves a `block_rewrites`
    record so the ops path can walk a stale device's edit of the same block
    through this rewrite. `canonical` is the caller's `title_reader`,
    passed in so a rename reads the title flag once. The records carry
    `base_seq`, the journal head before the caller's first write, and
    `after_seq`, its event's position. None is a caller with no event, the
    title migration: the head once every block is written. Every changed text
    is judged before this writes any block: one over a limit raises
    RewriteTextLimitError, and the caller rolls back the page moves it has
    already made. Never commits.
    """
    changed: list[tuple[BlockUid, str, str]] = []
    normalize = spelled_or_canonical(canonical, replacements)
    planned: dict[BlockUid, tuple[str, str]] = {}
    for uid, original_text in snapshots:
        if uid in planned:
            continue
        new_text = rewrite_title_refs_map(
            original_text, replacements, normalize=normalize)
        planned[uid] = (original_text, new_text)
        if new_text != original_text:
            violation = rewrite_text_limit_violation(original_text, new_text)
            if violation is not None:
                raise RewriteTextLimitError(
                    uid, _block_page_title(db, uid), violation)
    for uid, (original_text, new_text) in planned.items():
        if new_text != original_text:
            db.execute(
                "UPDATE blocks SET text = ?, updated_at = ? WHERE uid = ?",
                (new_text, now_ms, uid),
            )
            changed.append((uid, original_text, new_text))
        reindex_refs_for_text(db, uid, new_text, now_ms)
    after = latest_seq(db) if after_seq is None else after_seq
    write_steps(db, [
        (uid, rename_rows(original_text, new_text, replacements, canonical,
                          base_seq, after))
        for uid, original_text, new_text in changed], now_ms)
    prune_block_rewrites(db, now_ms)
    return len(changed)


def insert_sidebar_entry(db: Db, title: CanonicalTitle,
                         order_idx: SidebarOrderIdx) -> SidebarEntryId:
    """The one way a sidebar entry's title is written on creation -- a typed
    choke point alongside `retitle_sidebar_entry` and
    `_delete_sidebar_entry`, so a route can't bind a raw title here.
    Raises `sqlite3.IntegrityError` on a `UNIQUE(title)` collision; never
    commits, the caller owns the transaction."""
    row = db.select_one(
        "INSERT INTO sidebar_entries(title, order_idx) VALUES (?, ?)"
        " RETURNING id AS sidebar_entry_id", (title, order_idx))
    assert row is not None  # the row just inserted
    return row["sidebar_entry_id"]


def retitle_sidebar_entry(db: Db, old_title: CanonicalTitle,
                          new_title: CanonicalTitle) -> None:
    """Follow a rename/merge in the title-keyed sidebar table. If an entry
    already exists under the new title (merge target pinned, or an orphan),
    the old entry is dropped instead of violating UNIQUE(title)."""
    if db.select_one(
            "SELECT id AS sidebar_entry_id FROM sidebar_entries"
            " WHERE title = ?", (new_title,)) is not None:
        _delete_sidebar_entry(db, old_title)
    else:
        db.execute("UPDATE sidebar_entries SET title = ? WHERE title = ?",
                   (new_title, old_title))


def _retitle_page_row(db: Db, page_id: PageId, new_title: CanonicalTitle,
                      now_ms: int) -> None:
    db.execute(
        "UPDATE pages SET title = ?, updated_at = ? WHERE id = ?",
        (new_title, now_ms, page_id),
    )


def retitle_page_without_rewrite(
    db: Db,
    page_id: PageId,
    old_title: CanonicalTitle,
    new_title: CanonicalTitle,
    now_ms: int,
) -> None:
    """Retitle a page and reconcile its sidebar entry without touching refs."""
    _retitle_page_row(db, page_id, new_title, now_ms)
    retitle_sidebar_entry(db, old_title, new_title)


def _append_page_rows(db: Db, source_id: PageId, target_id: PageId,
                      now_ms: int) -> int:
    """Move a page's blocks after the target's and remove its row, last.
    Returns how many blocks moved."""
    counted = db.select_one(
        "SELECT count(*) AS n FROM blocks WHERE page_id = ?", (source_id,))
    next_top = db.select_one(
        "SELECT COALESCE(MAX(order_idx) + 1, 0) AS next_order_idx"
        " FROM blocks WHERE page_id = ? AND parent_uid IS NULL",
        (target_id,))
    assert counted is not None and next_top is not None  # aggregates
    moved = counted["n"]
    base = next_top["next_order_idx"]
    tops = db.select(
        "SELECT uid FROM blocks WHERE page_id = ? AND parent_uid IS NULL"
        " ORDER BY order_idx, uid",
        (source_id,),
    )
    for offset, row in enumerate(tops):
        db.execute(
            "UPDATE blocks SET page_id = ?, order_idx = ?, updated_at = ?"
            " WHERE uid = ?",
            (target_id, base + offset, now_ms, row["uid"]),
        )
    db.execute(
        "UPDATE blocks SET page_id = ?, updated_at = ? WHERE page_id = ?",
        (target_id, now_ms, source_id),
    )
    db.execute("UPDATE pages SET updated_at = ? WHERE id = ?", (now_ms, target_id))
    db.execute("DELETE FROM pages WHERE id = ?", (source_id,))
    return moved


def append_page_without_rewrite(
    db: Db,
    source_id: PageId,
    target_id: PageId,
    old_title: CanonicalTitle,
    new_title: CanonicalTitle,
    now_ms: int,
) -> int:
    """Append a source page's stable top-level order, preserve its subtrees
    and reconcile its sidebar entry."""
    moved = _append_page_rows(db, source_id, target_id, now_ms)
    retitle_sidebar_entry(db, old_title, new_title)
    return moved


def rename_page_rows(db: Db, page_id: PageId,
                     old_title: CanonicalTitle, new_title: CanonicalTitle,
                     now_ms: int, canonical: Callable[[str], str]) -> None:
    """Rename in place while preserving the public composed behavior."""
    snapshots = _snapshot_referencing_blocks(db, page_id)
    base_seq = latest_seq(db)
    _retitle_page_row(db, page_id, new_title, now_ms)
    seq = record_rename(db, old_title, new_title, False, now_ms)
    retitle_sidebar_entry(db, old_title, new_title)
    rewrite_snapshotted_blocks(db, snapshots, {old_title: new_title}, now_ms,
                               canonical, base_seq=base_seq, after_seq=seq)


def merge_page_rows(db: Db, source_id: PageId,
                    target_id: PageId,
                    old_title: CanonicalTitle, new_title: CanonicalTitle,
                    now_ms: int, canonical: Callable[[str], str]) -> None:
    """Merge a page while preserving stable blocks, subtrees, refs and
    sidebar."""
    snapshots = _snapshot_referencing_blocks(db, source_id)
    base_seq = latest_seq(db)
    _append_page_rows(db, source_id, target_id, now_ms)
    seq = record_rename(db, old_title, new_title, True, now_ms)
    retitle_sidebar_entry(db, old_title, new_title)
    rewrite_snapshotted_blocks(db, snapshots, {old_title: new_title}, now_ms,
                               canonical, base_seq=base_seq, after_seq=seq)


class DeleteBlockedError(Exception):
    """A delete the unlinking cannot perform without changing meaning."""

    def __init__(self, blockers: Sequence[DeleteBlocker]) -> None:
        super().__init__(f"delete blocked by {len(blockers)} block(s)")
        self.blockers = tuple(blockers)


def plan_delete(db: Db, page_id: PageId,
                title: CanonicalTitle) -> DeletePlan:
    """What deleting this page would rewrite. Read-only."""
    page_blocks: dict[BlockUid, str] = {
        row["uid"]: row["text"]
        for row in db.select(
            "SELECT uid, text FROM blocks WHERE page_id = ?", (page_id,))
    }
    rows = db.select(
        """SELECT b.uid, b.text, p.title AS page_title FROM blocks b
             JOIN pages p ON p.id = b.page_id
            WHERE b.page_id != ?
              AND (b.uid IN (SELECT src_block_uid FROM refs
                              WHERE target_page_id = ?)
                   OR b.uid IN (SELECT br.src_block_uid FROM block_refs br
                                  JOIN blocks t ON t.uid = br.target_block_uid
                                 WHERE t.page_id = ?))
            ORDER BY b.uid""",
        (page_id, page_id, page_id),
    )
    sources = [SourceBlock(r["uid"], r["page_title"], r["text"]) for r in rows]
    canonical = title_reader(db)
    return plan_page_delete(
        lambda raw: canonical(normalize_title(raw)) == title,
        page_blocks, sources)


def delete_page_unlinking(db: Db, page_id: PageId,
                          title: CanonicalTitle, now_ms: int) -> DeletePlan:
    """Delete a page after turning inbound links into plain text and inbound
    block refs into copies. Raises DeleteBlockedError before any write when a
    source cannot be rewritten. Never commits."""
    plan = plan_delete(db, page_id, title)
    if plan.blockers:
        raise DeleteBlockedError(plan.blockers)
    base_seq = latest_seq(db)
    originals: dict[BlockUid, str] = {}
    for uid, new_text in plan.rewrites.items():
        current = db.select_one(
            "SELECT text FROM blocks WHERE uid = ?", (uid,))
        assert current is not None  # plan_delete read it in this transaction
        originals[uid] = current["text"]
        db.execute(
            "UPDATE blocks SET text = ?, updated_at = ? WHERE uid = ?",
            (new_text, now_ms, uid))
        if plan.inlined.get(uid):
            # the text copied in can be anyone's, and its own block goes
            set_block_authors(db, uid, NOBODY)
        reindex_refs_for_text(db, uid, new_text, now_ms)
    _delete_page_and_blocks(db, page_id)
    after_seq = (record_deletion(db, title, now_ms)
                 if date_for_title(title) is None else latest_seq(db))
    _delete_sidebar_entry(db, title)
    write_steps(db, [
        (uid, delete_rows(originals[uid], new_text, title,
                          uid in plan.unlinked, plan.inlined.get(uid, {}),
                          base_seq, after_seq))
        for uid, new_text in plan.rewrites.items()], now_ms)
    prune_block_rewrites(db, now_ms)
    prune_page_deletions(db, now_ms)
    return plan
