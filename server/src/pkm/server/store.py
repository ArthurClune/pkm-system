# pattern: Imperative Shell
"""Shared page fetch/create. get_or_create_page never commits: the caller
owns the transaction (read routes commit; the ops batch commits once)."""
from __future__ import annotations

import json
import sqlite3
from collections.abc import Callable, Iterable, Mapping, Sequence
from collections.abc import Set as AbstractSet

from pkm.contracts.daily import date_for_title
from pkm.contracts.ops import (BlockUid, PageId, SidebarEntryId,
                               SidebarOrderIdx, SyncSeq, text_hash)
from pkm.database import Db
from pkm.contracts.titles import RawTitle
from pkm.refs import (CanonicalTitle, NormalizedTitle, describe_title_length,
                      extract, is_blank_title, normalize_title,
                      title_length_over, title_syntax_reason)
from pkm.rename import rewrite_title_refs_map, spelled_or_canonical
from pkm.rows import Row
from pkm.server.block_authors import NOBODY, Authors
from pkm.server.replay_core import BlockRewrite
from pkm.server.sync_meta import read_title, title_reader
from pkm.text_limits import (TextLimitViolation, describe_text_limit,
                             rewrite_text_limit_violation)
from pkm.unlink import (DeleteBlocker, DeletePlan, SourceBlock,
                        linked_titles, plan_page_delete)

# How long a rename/merge rewrite record and a page-deletion record stay
# replayable (see _prune_block_rewrites, _prune_page_deletions).
BLOCK_REWRITE_RETENTION_MS = 30 * 24 * 60 * 60 * 1000


class ForbiddenTitleError(ValueError):
    def __init__(self, title: CanonicalTitle) -> None:
        super().__init__(f"unsupported page-title syntax: {title!r}")
        self.title = title


class TitleTooLongError(ValueError):
    """get_or_create_page was asked to create a page whose title is over
    MAX_PAGE_TITLE_CHARS. Only creating one is refused: a page stored
    before the cap is still found by its title."""

    def __init__(self, title: CanonicalTitle, measured: int) -> None:
        super().__init__(describe_title_length(measured))
        self.title = title
        self.measured = measured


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


class BlankTitleError(ValueError):
    """Raised by get_or_create_page when the title normalizes to "" (e.g. a
    whitespace-only string -- pydantic's `min_length=1` on ops page_title
    fields lets that through untouched). This function never commits a
    blank-titled page itself; every caller must pick an explicit policy:
    reject before mutation (the plain HTTP routes do), or -- on the ops
    path, where a rejection wedges an offline client's replay queue
    -- substitute a fixed fallback title (see ops_apply.py)."""


def fetch_page(db: Db, title: CanonicalTitle) -> Row | None:
    return db.select_one(
        "SELECT id AS page_id, title, created_at, updated_at FROM pages"
        " WHERE title = ?", (title,))


def get_or_create_page(
    db: Db, title: RawTitle, now_ms: int, *,
    canonical: Callable[[str], CanonicalTitle] | None = None,
) -> Row:
    """Canonicalize at the choke point shared by every creation path.

    Whitespace runs always fold (refs.normalize_title), because a lookup
    key folds too and an unfolded title would be unreachable. Boundary U+0020
    on a title with nothing to fold remains byte-exact before the title
    migration, then is stripped only after the durable activation flag is
    set. This lets pre-migration padded rows keep resolving to themselves
    while preventing their recreation after migration.

    Blankness remains a separate policy: a title that is all whitespace is
    refused with BlankTitleError. Interactive routes translate that to 422;
    offline-replayed ops substitute their fixed fallback rather than wedging
    the durable queue.

    `canonical` is the caller's `title_reader`, for a caller that resolves
    many titles; None reads the flag here."""
    canonical_title = (read_title(db, title) if canonical is None
                       else canonical(title))
    if is_blank_title(canonical_title):
        raise BlankTitleError(canonical_title)
    if title_syntax_reason(canonical_title) is not None:
        raise ForbiddenTitleError(canonical_title)
    page = fetch_page(db, canonical_title)
    if page is not None:
        return page
    # Judged on a miss only, so a page stored before the cap stays
    # reachable: a reindex keeps its backlinks, a rename finds it.
    measured = title_length_over(canonical_title)
    if measured is not None:
        raise TitleTooLongError(canonical_title, measured)
    try:
        db.execute(
            "INSERT INTO pages(title, created_at, updated_at) VALUES (?,?,?)",
            (canonical_title, now_ms, now_ms))
    except sqlite3.IntegrityError:
        pass  # lost a create race — the row exists now
    page = fetch_page(db, canonical_title)
    assert page is not None  # inserted above, or the race winner inserted it
    return page


def index_ref(db: Db, src_uid: BlockUid,
              ref_title: NormalizedTitle, ref_kind: str, now_ms: int, *,
              canonical: Callable[[str], CanonicalTitle] | None = None,
              ) -> None:
    """Resolve one extracted Ref onto a page and record it in `refs`.

    refs.extract() now filters blank titles itself, including plain-space
    `[[   ]]`, while still leaving valid padded nonblank titles byte-exact.
    The BlankTitleError catch remains defense in depth at the store boundary:
    if a caller ever hands us a blank title anyway, index nothing rather than
    inventing a fallback page for a non-reference. A title the syntax rules
    now forbid (a backtick, a trailing `]`) is skipped the same way: a block
    written before the rule and a rename or reindex that touches it degrade
    to "no backlink" instead of failing the whole request. A title over
    MAX_PAGE_TITLE_CHARS is skipped too, so a server-made text never
    creates a page past the cap and never fails for one; a page stored
    before the cap is found, not created, so it keeps its backlink.
    `canonical` is as on get_or_create_page.
    """
    try:
        page = get_or_create_page(db, ref_title, now_ms, canonical=canonical)
    except (BlankTitleError, ForbiddenTitleError, TitleTooLongError):
        return
    db.execute("INSERT OR IGNORE INTO refs VALUES (?,?,?)",
              (src_uid, page["page_id"], ref_kind))


def reindex_block_refs(db: Db, src_uid: BlockUid,
                       targets: Iterable[str]) -> None:
    """Replace one block's outgoing ((uid)) rows. Targets may
    dangle -- an unresolved ((uid)) is a legal state -- so no existence
    check. Never commits."""
    db.execute("DELETE FROM block_refs WHERE src_block_uid = ?", (src_uid,))
    db.executemany("INSERT OR IGNORE INTO block_refs VALUES (?,?)",
                   [(src_uid, t) for t in targets])


def reindex_refs_for_text(
    db: Db, src_uid: BlockUid, text: str, now_ms: int, *,
    canonical: Callable[[str], CanonicalTitle] | None = None,
) -> None:
    """Rebuild one block's whole outgoing ref index from its text.

    The invariant every write path shares: `refs` and `block_refs` are
    *derived*, never edited in place, so re-deriving from the block's current
    text is the only way either table changes. Both server call sites -- op
    application (ops_apply's ReindexRefs effect) and snapshot rewriting
    (rewrite_snapshotted_blocks, i.e. rename/merge and the title migration) --
    go through here, so the ritual stays in lockstep with the extractor and
    the schema. `now_ms` only stamps pages that a `[[link]]` creates;
    `canonical` is as on get_or_create_page. Never commits: the caller owns
    the transaction.
    """
    parsed = extract(text)
    db.execute("DELETE FROM refs WHERE src_block_uid = ?", (src_uid,))
    for ref in parsed.refs:
        index_ref(db, src_uid, ref.title, ref.kind, now_ms,
                  canonical=canonical)
    reindex_block_refs(db, src_uid, parsed.block_refs)


def delete_page_rows(db: Db, page_id: PageId,
                     title: CanonicalTitle) -> None:
    """Deletes a page, its blocks, and any sidebar entry. Never commits --
    the caller owns the transaction. Blocks are deleted explicitly (not left
    to the pages FK cascade) so the blocks_fts_ad trigger fires for every
    row; cascade-triggered deletes are not guaranteed to fire triggers."""
    db.execute("DELETE FROM blocks WHERE page_id = ?", (page_id,))
    db.execute("DELETE FROM pages WHERE id = ?", (page_id,))
    db.execute("DELETE FROM sidebar_entries WHERE title = ?", (title,))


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


def insert_block_rewrites(
    db: Db, uid: BlockUid, rows: Iterable[BlockRewrite], now_ms: int,
) -> None:
    """The one writer of `block_rewrites`. Rows land in the order given:
    replay reads a hash's rows newest first by rowid, and an older row's
    copy of a key wins."""
    db.executemany(
        "INSERT INTO block_rewrites(uid, base_hash, after_hash, old_title,"
        " new_title, created_at, kind) VALUES (?,?,?,?,?,?,?)",
        [(uid, r.base_hash, r.after_hash, r.old_text, r.new_text,
          now_ms, r.kind) for r in rows])


def set_block_authors(db: Db, uid: BlockUid, authors: Authors) -> None:
    """Record whose words the block holds (block_authors.py). Only the
    delete trigger writes `block_authors` beside this."""
    db.execute(
        "INSERT INTO block_authors(uid, made_by, placed_by) VALUES (?,?,?)"
        " ON CONFLICT(uid) DO UPDATE SET made_by = excluded.made_by,"
        " placed_by = excluded.placed_by"
        " WHERE made_by IS NOT excluded.made_by"
        " OR placed_by IS NOT excluded.placed_by",
        (uid, authors.made_by, authors.placed_by))


def _record_block_rewrite(
    db: Db,
    uid: BlockUid,
    original_text: str,
    new_text: str,
    replacements: Mapping[str, RawTitle],
    now_ms: int,
    canonical: Callable[[str], str],
) -> None:
    """Record what this rewrite did to one block, for push-time replay.

    One row per title that actually moved in *this* block's text -- a pair
    whose key it never mentioned is not a rewrite of it -- and every row
    carries the before/after hashes of the whole rewrite. That is what lets
    `replay_core.replay` reassemble the map this call applied
    (the title migration rewrites several titles in one pass, and applying
    them one at a time would not reproduce it) without a second table.

    A title a link moved to that the text linked already, as a merge can
    find, gets a row to itself. The two links read the same from then on,
    and a stale edit needs to know the block had its own
    (`replay_core.stale_unlink_titles`).
    """
    before, after = text_hash(original_text), text_hash(new_text)
    moved = {old_title: new_title
             for old_title, new_title in replacements.items()
             if rewrite_title_refs_map(
                 original_text, {old_title: new_title},
                 normalize=spelled_or_canonical(
                     canonical, {old_title: new_title}),
             ) != original_text}
    normalize = spelled_or_canonical(canonical, moved)
    linked = {canonical(normalize_title(raw))
              for raw in linked_titles(original_text)
              if normalize(raw) not in moved}
    kept = {title: title for title in moved.values() if title in linked}
    insert_block_rewrites(
        db, uid,
        [BlockRewrite(before, after, old_title, new_title, "retitle")
         for old_title, new_title in (*moved.items(), *kept.items())],
        now_ms)


def _prune_block_rewrites(db: Db, now_ms: int) -> None:
    """Drop records past the retention window. A replay only ever matches an
    edit made before the rewrite it describes, and no offline queue survives
    a month, so old rows are dead weight -- and pruning here keeps the table
    bounded without a scheduled job."""
    cutoff = now_ms - BLOCK_REWRITE_RETENTION_MS
    db.execute("DELETE FROM block_rewrites WHERE created_at < ?", (cutoff,))


def _prune_page_deletions(db: Db, now_ms: int) -> None:
    """Same retention as the rewrite records. Only the page-delete path runs
    it: deleted_at is unindexed, so a rename must not pay a scan for it."""
    db.execute("DELETE FROM page_deletions WHERE deleted_at < ?",
               (now_ms - BLOCK_REWRITE_RETENTION_MS,))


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
) -> int:
    """Rewrite each original block snapshot once, then replace its ref index.

    The complete replacement map is applied to original text rather than to
    intermediate database text, so multi-source migrations never hide a later
    source reference. Every changed block also leaves a `block_rewrites`
    record so the ops path can replay this rewrite over a stale device's
    edit to the same block. `canonical` is the caller's `title_reader`,
    passed in so a rename reads the title flag once. Every changed text is
    judged before this writes any block: one over a limit raises
    RewriteTextLimitError, and the caller rolls back the page moves it has
    already made. Never commits.
    """
    rewritten = 0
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
            _record_block_rewrite(
                db, uid, original_text, new_text, replacements, now_ms,
                canonical,
            )
            rewritten += 1
        reindex_refs_for_text(db, uid, new_text, now_ms)
    _prune_block_rewrites(db, now_ms)
    return rewritten


def insert_sidebar_entry(db: Db, title: CanonicalTitle,
                         order_idx: SidebarOrderIdx) -> SidebarEntryId:
    """The one way a sidebar entry's title is written on creation -- a typed
    choke point alongside `retitle_sidebar_entry` and `delete_page_rows`'s
    own sidebar_entries write, so a route can't bind a raw title here.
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
        db.execute("DELETE FROM sidebar_entries WHERE title = ?",
                   (old_title,))
    else:
        db.execute("UPDATE sidebar_entries SET title = ? WHERE title = ?",
                   (new_title, old_title))


def retitle_page_without_rewrite(
    db: Db,
    page_id: PageId,
    old_title: CanonicalTitle,
    new_title: CanonicalTitle,
    now_ms: int,
) -> None:
    """Retitle a page and reconcile its sidebar entry without touching refs."""
    db.execute(
        "UPDATE pages SET title = ?, updated_at = ? WHERE id = ?",
        (new_title, now_ms, page_id),
    )
    retitle_sidebar_entry(db, old_title, new_title)


def append_page_without_rewrite(
    db: Db,
    source_id: PageId,
    target_id: PageId,
    old_title: CanonicalTitle,
    new_title: CanonicalTitle,
    now_ms: int,
) -> int:
    """Append a source page's stable top-level order and preserve its
    subtrees."""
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
    retitle_sidebar_entry(db, old_title, new_title)
    return moved


def rename_page_rows(db: Db, page_id: PageId,
                     old_title: CanonicalTitle, new_title: CanonicalTitle,
                     now_ms: int, canonical: Callable[[str], str]) -> None:
    """Rename in place while preserving the public composed behavior."""
    snapshots = _snapshot_referencing_blocks(db, page_id)
    retitle_page_without_rewrite(db, page_id, old_title, new_title, now_ms)
    rewrite_snapshotted_blocks(db, snapshots, {old_title: new_title}, now_ms,
                               canonical)


def merge_page_rows(db: Db, source_id: PageId,
                    target_id: PageId,
                    old_title: CanonicalTitle, new_title: CanonicalTitle,
                    now_ms: int, canonical: Callable[[str], str]) -> None:
    """Merge a page while preserving stable blocks, subtrees, refs and
    sidebar."""
    snapshots = _snapshot_referencing_blocks(db, source_id)
    append_page_without_rewrite(
        db, source_id, target_id, old_title, new_title, now_ms
    )
    rewrite_snapshotted_blocks(db, snapshots, {old_title: new_title}, now_ms,
                               canonical)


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


def _record_delete_rewrite(
    db: Db, uid: BlockUid, original_text: str, new_text: str,
    plan: DeletePlan, title: CanonicalTitle, now_ms: int,
) -> None:
    """Replay rows for one delete rewrite: an `unlink` row naming the deleted
    title, and one `inline` row per block ref copied in. Every row carries
    the before/after hashes of the whole rewrite."""
    base, after = text_hash(original_text), text_hash(new_text)
    rows: list[BlockRewrite] = []
    if uid in plan.unlinked:
        rows.append(BlockRewrite(base, after, title, "", "unlink"))
    rows.extend(BlockRewrite(base, after, target, copy, "inline")
                for target, copy in plan.inlined.get(uid, {}).items())
    insert_block_rewrites(db, uid, rows, now_ms)


def delete_page_unlinking(db: Db, page_id: PageId,
                          title: CanonicalTitle, now_ms: int) -> DeletePlan:
    """Delete a page after turning inbound links into plain text and inbound
    block refs into copies. Raises DeleteBlockedError before any write when a
    source cannot be rewritten. Never commits."""
    plan = plan_delete(db, page_id, title)
    if plan.blockers:
        raise DeleteBlockedError(plan.blockers)
    for uid, new_text in plan.rewrites.items():
        current = db.select_one(
            "SELECT text FROM blocks WHERE uid = ?", (uid,))
        assert current is not None  # plan_delete read it in this transaction
        original = current["text"]
        db.execute(
            "UPDATE blocks SET text = ?, updated_at = ? WHERE uid = ?",
            (new_text, now_ms, uid))
        _record_delete_rewrite(
            db, uid, original, new_text, plan, title, now_ms)
        if plan.inlined.get(uid):
            # the text copied in can be anyone's, and its own block goes
            set_block_authors(db, uid, NOBODY)
        reindex_refs_for_text(db, uid, new_text, now_ms)
    delete_page_rows(db, page_id, title)
    if date_for_title(title) is None:
        # After the delete, so the seq covers the journal rows it wrote.
        db.execute(
            "INSERT INTO page_deletions(title, seq, deleted_at)"
            " SELECT ?, COALESCE(MAX(seq), 0), ? FROM changes",
            (title, now_ms))
    _prune_block_rewrites(db, now_ms)
    _prune_page_deletions(db, now_ms)
    return plan


def stale_titles(db: Db,
                 seen_seq: SyncSeq | None) -> frozenset[CanonicalTitle]:
    """Titles deleted after the journal position a batch was made against.
    None means the client did not say, so nothing is stale and no query
    runs. A seen_seq beyond the journal's head comes from a replaced
    database: every recorded deletion is then newer than what it saw."""
    if seen_seq is None:
        return frozenset()
    rows = db.select(
        "SELECT DISTINCT title FROM page_deletions WHERE seq > ?"
        "  OR ? > (SELECT COALESCE(MAX(seq), 0) FROM changes)",
        (seen_seq, seen_seq))
    return frozenset(r["title"] for r in rows)


def live_titles(db: Db,
                titles: AbstractSet[str]) -> frozenset[CanonicalTitle]:
    """Those of `titles` a page holds."""
    if not titles:
        return frozenset()
    rows = db.select(
        "SELECT title FROM pages WHERE title IN"
        " (SELECT value FROM json_each(?))", (json.dumps(sorted(titles)),))
    return frozenset(r["title"] for r in rows)


def older_pages(db: Db,
                seen_seq: SyncSeq | None) -> frozenset[CanonicalTitle]:
    """Of `stale_titles`, those a page made before the title's last delete
    holds now: it was renamed to the title since, so it is not the page
    deleted, nor one made in its place. Only the importer makes a page with
    no creation time, and it starts a database with no deletes. A
    `seen_seq` of None matches no row."""
    rows = db.select(
        "SELECT p.title FROM pages p JOIN ("
        "  SELECT title, MAX(deleted_at) AS deleted_at FROM page_deletions"
        "   WHERE seq > ?"
        "      OR ? > (SELECT COALESCE(MAX(seq), 0) FROM changes)"
        "   GROUP BY title) d ON d.title = p.title"
        " WHERE COALESCE(p.created_at, 0) < d.deleted_at",
        (seen_seq, seen_seq))
    return frozenset(r["title"] for r in rows)
