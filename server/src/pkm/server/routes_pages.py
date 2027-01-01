# pattern: Imperative Shell
"""Page routes: read, create, delete (with its preview) and rename;
unlinked references; block and block-ref reads; the journal and its
cleanup; current work."""
from __future__ import annotations

import time
from collections.abc import Sequence
from datetime import date
from typing import Literal

from fastapi import APIRouter, Depends, HTTPException, Request
from pydantic import Field
from pkm.contracts.text import WellFormedModel

from pkm.contracts.daily import date_for_title
from pkm.contracts.ops import BlockUid, PageId
from pkm.contracts.responses import (
    Backlinks, BlockBacklinksPayload, BlockPayload, BlockRefsPayload, BlockRefText, CurrentWorkPayload,
    CurrentWorkPage, CurrentWorkSection, DeleteBlockerModel, DeletePreview,
    GroupsPayload, JournalCleanupResponse, JournalDay, JournalPayload, OkAck, PageMeta, PagePayload, RenamePageResponse,
    WorkClustersPayload, WorkDays)
from pkm.contracts.titles import RawTitle
from pkm.contracts.int64 import INT64_MIN, Int64
from pkm.database import Db
from pkm.refs import (CanonicalTitle, canonical_daily_title,
                      describe_title_length, is_blank_title, parse_block_uid,
                      title_length_over, title_syntax_reason)
from pkm.rows import Row
from pkm.server import notify
from pkm.server.ancestors_db import fetch_ancestors
from pkm.server.auth import require_auth
from pkm.server.grouping import group_backlinks, group_by_page
from pkm.server.daily import (is_page_empty, past_week_dates,
                              select_journal_days)
from pkm.server.clock import now_ms
from pkm.server.db import get_db, write_txn
from pkm.server.fts import phrase_query
from pkm.server.path_params import path_uid
from pkm.server.page_changes import (DeleteBlockedError,
                                     RewriteTextLimitError, delete_page_rows,
                                     delete_page_unlinking, merge_page_rows,
                                     plan_delete, rename_page_rows)
from pkm.server.store import (BlankTitleError, ForbiddenTitleError,
                              fetch_page, get_or_create_page)
from pkm.server.sync_core import chunk_ids
from pkm.server.sync_meta import read_title, title_reader
from pkm.server.tree import (BLOCK_COLS, Ancestors, build_tree,
                             collect_block_ref_uids, find_node)
from pkm.server.work_clusters import EditedBlock, TopBlock, build_clusters
from pkm.server import wholepath  # noqa: F401 -- registers {title:wholepath}
from pkm.unlink import DeleteBlocker

router = APIRouter(dependencies=[Depends(require_auth)])

class CreatePageRequest(WellFormedModel):
    title: RawTitle = Field(min_length=1)


class RenamePageRequest(WellFormedModel):
    new_title: RawTitle = Field(min_length=1)
    allow_merge: bool = False


def _block_ref_texts(db: Db,
                     texts: list[str]) -> dict[BlockUid, BlockRefText]:
    return _resolve_ref_uids(db, collect_block_ref_uids(texts))


def _block_ref_counts(db: Db,
                      uids: list[BlockUid]) -> dict[BlockUid, int]:
    """Incoming ((ref)) count per uid, nonzero entries only.
    One GROUP BY per chunk against idx_block_refs_target; src rows CASCADE
    with their block, so every counted row has a live source."""
    counts: dict[BlockUid, int] = {}
    for chunk in chunk_ids(list(dict.fromkeys(uids))):
        marks = ",".join("?" * len(chunk))
        counts.update({r["target_block_uid"]: r["n"] for r in db.select(
            f"""SELECT target_block_uid, count(*) AS n FROM block_refs
                 WHERE target_block_uid IN ({marks})
                 GROUP BY target_block_uid""", chunk)})
    return counts


def _resolve_ref_uids(db: Db, uids: Sequence[BlockUid]
                      ) -> dict[BlockUid, BlockRefText]:
    """Resolve ((refs)) transitively: a referenced block's text may itself
    contain ((refs)) the client renders nested, so follow the chain. The
    seen set makes cycles (and repeated missing uids) terminate."""
    out: dict[BlockUid, BlockRefText] = {}
    seen: set[str] = set()
    pending = uids
    while True:
        new = [u for u in pending if u not in seen]
        if not new:
            return out
        seen.update(new)
        rows: list[Row] = []
        for chunk in chunk_ids(list(dict.fromkeys(new))):
            marks = ",".join("?" * len(chunk))
            rows += db.select(
                f"SELECT b.uid, b.text, p.title AS page_title FROM blocks b"
                f" JOIN pages p ON p.id = b.page_id WHERE b.uid IN ({marks})",
                chunk)
        for r in rows:
            out[r["uid"]] = BlockRefText(
                text=r["text"], page_title=r["page_title"])
        pending = collect_block_ref_uids([r["text"] for r in rows])


def _page_meta(page: Row) -> PageMeta:
    return PageMeta(id=page["page_id"], title=page["title"],
                    created_at=page["created_at"],
                    updated_at=page["updated_at"])


def _breadcrumb_texts(ancestors: Ancestors, uid: BlockUid) -> list[str]:
    """One block's trail as texts: a single trail is `O(depth)`, so
    `GET /api/block/{uid}` sends it whole rather than as uids and a map."""
    return [ancestors.texts[a] for a in ancestors.trails.get(uid, [])]


def _backlinks(db: Db, page_id: PageId,
               offset: int, limit: int) -> tuple[Backlinks, list[str]]:
    """One page of a page's backlinks, and the texts of their blocks.
    A page's own blocks are never its linked references, even when they
    reference it (Roam-style `{{[[TODO]]}}` markers on the TODO page do)
    -- the same `b.page_id != ?` rule unlinked references apply.
    The shim's `backlinks()` mirrors these three queries."""
    counted = db.select_one(
        """SELECT count(DISTINCT b.page_id) AS n FROM refs r
            JOIN blocks b ON b.uid = r.src_block_uid
           WHERE r.target_page_id = ? AND b.page_id != ?""",
        (page_id, page_id))
    assert counted is not None  # an aggregate always yields a row
    total = counted["n"]
    page_ids = [r["page_id"] for r in db.select(
        """SELECT DISTINCT b.page_id FROM refs r
            JOIN blocks b ON b.uid = r.src_block_uid
            JOIN pages p ON p.id = b.page_id
           WHERE r.target_page_id = ? AND b.page_id != ?
           ORDER BY p.updated_at DESC NULLS LAST, p.title
           LIMIT ? OFFSET ?""", (page_id, page_id, limit, offset))]
    if not page_ids:
        return (Backlinks(groups=[], total_pages=total, offset=offset,
                          limit=limit), [])
    marks = ",".join("?" * len(page_ids))
    rows = db.select(
        f"""SELECT b.uid, b.text, p.id AS src_page_id, p.title AS src_page_title
              FROM refs r
              JOIN blocks b ON b.uid = r.src_block_uid
              JOIN pages p ON p.id = b.page_id
             WHERE r.target_page_id = ? AND b.page_id IN ({marks})
             ORDER BY p.updated_at DESC NULLS LAST, p.title, b.uid""",
        [page_id, *page_ids])
    ancestors = fetch_ancestors(db, [r["uid"] for r in rows])
    return (Backlinks(groups=group_backlinks(rows, ancestors),
                      total_pages=total, offset=offset, limit=limit),
            [r["text"] for r in rows])


@router.get("/api/block-refs", response_model=BlockRefsPayload)
def get_block_refs(uids: str,  # brand: untrusted -- comma-separated query
                   db: Db = Depends(get_db)) -> BlockRefsPayload:
    """On-demand ((uid)) resolution for refs pasted after the page payload
    loaded. `uids` is comma-separated; unknown uids are omitted
    (the client renders them unresolved, same as the payload path)."""
    wanted = [u for u in uids.split(",") if u]
    if len(wanted) > 50:
        raise HTTPException(status_code=422, detail="too many uids")
    checked: list[BlockUid] = []
    for uid in wanted:
        parsed = parse_block_uid(uid)
        if parsed is None:
            raise HTTPException(status_code=422,
                                detail=f"malformed uid: {uid!r}")
        checked.append(parsed)
    return BlockRefsPayload(block_ref_texts=_resolve_ref_uids(db, checked))


@router.get("/api/block/{uid}/backlinks", response_model=BlockBacklinksPayload)
def get_block_backlinks(uid: BlockUid = Depends(path_uid),
                        db: Db = Depends(get_db)) -> BlockBacklinksPayload:
    """The ((uid)) badge's popover read: who references this
    block. Same group shape and ordering as page backlinks; the count badge
    itself rides the page/journal payloads (block_ref_counts)."""
    if db.select_one("SELECT uid FROM blocks WHERE uid = ?",
                     (uid,)) is None:
        raise HTTPException(status_code=404, detail="block not found")
    rows = db.select(
        """SELECT b.uid, b.text, p.id AS src_page_id, p.title AS src_page_title
             FROM block_refs r
             JOIN blocks b ON b.uid = r.src_block_uid
             JOIN pages p ON p.id = b.page_id
            WHERE r.target_block_uid = ?
            ORDER BY p.updated_at DESC NULLS LAST, p.title, b.uid""",
        (uid,))
    ancestors = fetch_ancestors(db, [r["uid"] for r in rows])
    return BlockBacklinksPayload(
        groups=group_backlinks(rows, ancestors))


@router.get("/api/block/{uid}", response_model=BlockPayload)
def get_block(uid: BlockUid = Depends(path_uid),
              db: Db = Depends(get_db)) -> BlockPayload:
    """One block's subtree plus its page and ancestor texts (the CLI/MCP
    `get <uid>` read; pages remain the only other read unit)."""
    row = db.select_one(
        "SELECT p.id AS page_id, p.title, p.created_at, p.updated_at"
        "  FROM blocks b JOIN pages p ON p.id = b.page_id WHERE b.uid = ?",
        (uid,))
    if row is None:
        raise HTTPException(status_code=404, detail="block not found")
    blocks = db.select(
        f"SELECT {BLOCK_COLS} FROM blocks WHERE page_id = ?",
        (row["page_id"],))
    node = find_node(build_tree(blocks), uid)
    assert node is not None  # the block row exists on this page
    texts = [r["text"] for r in blocks]
    return BlockPayload(
        page=_page_meta(row),
        block=node,
        breadcrumbs=_breadcrumb_texts(fetch_ancestors(db, [uid]), uid),
        block_ref_texts=_block_ref_texts(db, texts),
    )


@router.get("/api/page/{title:wholepath}", response_model=PagePayload)
def get_page(request: Request, title: RawTitle, bl_offset: Int64 = 0, bl_limit: Int64 = 20,
             db: Db = Depends(get_db)) -> PagePayload:
    bl_limit = max(1, min(bl_limit, 100))
    canonical_title = read_title(db, title)
    page = fetch_page(db, canonical_title)
    if page is None:
        # Only TODAY auto-creates on read (journal semantics). Auto-creating
        # any daily title resurrected deleted dailies as zombies and let
        # plain reads mint pages.
        if date_for_title(canonical_title) != date.today():
            raise HTTPException(status_code=404, detail="page not found")
        with write_txn(db):
            # Re-read under the lock: another request may have created it.
            page = fetch_page(db, canonical_title)
            created = page is None
            if page is None:
                page = get_or_create_page(
                    db, canonical_title, int(time.time() * 1000))
        if created:
            notify.nudge_threadpool(request, db)
    blocks = db.select(
        f"SELECT {BLOCK_COLS} FROM blocks WHERE page_id = ?",
        (page["page_id"],))
    backlinks, bl_texts = _backlinks(db, page["page_id"], bl_offset, bl_limit)
    return PagePayload(
        page=_page_meta(page),
        blocks=build_tree(blocks),
        backlinks=backlinks,
        block_ref_texts=_block_ref_texts(
            db, [r["text"] for r in blocks] + bl_texts),
        block_ref_counts=_block_ref_counts(
            db, [r["uid"] for r in blocks]),
    )


@router.post("/api/pages", response_model=PageMeta)
def create_page(request: Request, body: CreatePageRequest,
                db: Db = Depends(get_db)) -> PageMeta:
    """Idempotent: creating an existing page returns its row, not an error.
    A title over `MAX_PAGE_TITLE_CHARS` is a 422, even for a page stored
    before the cap."""
    # Judged on the title as sent, before the store looks it up: the store
    # refuses only creating a long page, and this route refuses the title.
    measured = title_length_over(body.title)
    if measured is not None:
        raise HTTPException(status_code=422,
                            detail=describe_title_length(measured))
    # get_or_create_page is the shared boundary that defines "blank" (a
    # whitespace-only title normalizes to "" there); this route is
    # interactive, so it turns that into an explicit 422 rather than the
    # ops path's fallback-title recovery (ops_apply.py).
    with write_txn(db):
        try:
            page = get_or_create_page(
                db, body.title, int(time.time() * 1000))
        except BlankTitleError:
            raise HTTPException(status_code=422,
                                detail="title must not be blank") from None
        except ForbiddenTitleError as exc:
            raise HTTPException(status_code=422, detail=str(exc)) from None
    notify.nudge_threadpool(request, db)
    return _page_meta(page)


def _blocker_models(blockers: Sequence[DeleteBlocker]) -> list[DeleteBlockerModel]:
    return [DeleteBlockerModel.of(b.uid, b.page_title, b.text, b.reason)
            for b in blockers]


@router.get("/api/delete-preview", response_model=DeletePreview)
def delete_preview(title: RawTitle,
                   db: Db = Depends(get_db)) -> DeletePreview:
    """What deleting the page would rewrite: how many [[links]] become plain
    text and ((block refs)) become copies (blocks and distinct pages), and the
    blocks that would make DELETE refuse (a query macro naming the page, or a
    rewrite that would change the leading attribute name, as for
    `[[page]]:: v`, still reference the page, or carry the block over a text
    limit with the copies it inlines). Read-only; 404 when the page
    does not exist. Not under /api/page/ because GET /api/page/{title:wholepath}
    would swallow it."""
    canonical_title = read_title(db, title)
    page = fetch_page(db, canonical_title)
    if page is None:
        raise HTTPException(status_code=404, detail="page not found")
    plan = plan_delete(db, page["page_id"], canonical_title)
    return DeletePreview(
        links=plan.links, link_pages=plan.link_pages,
        block_refs=plan.block_refs, block_ref_pages=plan.block_ref_pages,
        blockers=_blocker_models(plan.blockers))


@router.delete("/api/page/{title:wholepath}", response_model=OkAck)
def delete_page(request: Request, title: RawTitle,
                db: Db = Depends(get_db)) -> OkAck:
    """Deletes the page, its blocks, and any sidebar entry for it. Inbound
    [[links]] and #tags in other pages' blocks become plain
    text, and inbound ((block refs)) are replaced by a copy of the referenced
    text. 409 with the offending blocks when a query macro names the page or
    unlinking would change a block's leading attribute name (`[[page]]:: v`)
    or still leave a reference, since those cannot be rewritten, or when the
    copies inlined would carry a block over the text length cap or nest its
    `[[` past the cap; nothing is changed."""
    # Same ordering rule as rename: the write lock precedes the snapshot of
    # referencing blocks, so no batch can commit between snapshot and rewrite.
    with write_txn(db):
        canonical_title = read_title(db, title)
        page = fetch_page(db, canonical_title)
        if page is None:
            raise HTTPException(status_code=404, detail="page not found")
        try:
            delete_page_unlinking(db, page["page_id"], canonical_title,
                                  int(time.time() * 1000))
        except DeleteBlockedError as exc:
            raise HTTPException(status_code=409, detail={
                "message": "page is still referenced in ways a delete cannot"
                           " rewrite",
                "blockers": [b.model_dump()
                             for b in _blocker_models(exc.blockers)],
            }) from None
    notify.nudge_threadpool(request, db)
    return OkAck(ok=True)


@router.post("/api/page/{title:wholepath}/rename", response_model=RenamePageResponse)
def rename_page(request: Request, title: RawTitle, body: RenamePageRequest,
                db: Db = Depends(get_db)) -> RenamePageResponse:
    """Rename a page, rewriting every [[link]]/#tag/attr:: in block text.
    When the new title is taken: 409 unless allow_merge is true, in which
    case the source page is concatenated onto the target (source's
    top-level blocks appended after the target's, referencing text
    rewritten to the target, source page row dropped) -- a confirm-gated
    merge, not a silent overwrite. Case-sensitive throughout, like
    pages.title itself. 422 when the new title is blank, refused or over
    `MAX_PAGE_TITLE_CHARS`, or when the rewrite would carry a block over the
    text length cap or nest its `[[` past the cap (a longer title lengthens
    every link to it); the detail names the block, and nothing changes."""
    # The write lock is taken before the first read the decision rests on
    # (existence, target, the snapshot of referencing blocks), so a batch
    # cannot commit between that snapshot and the rewrite and escape it:
    # it is ordered wholly before or wholly after the rename.
    result: Literal["renamed", "merged"]
    with write_txn(db):
        canonical = title_reader(db)
        canonical_title = canonical(title)
        # normalized here as well as in get_or_create_page: the merge branch
        # below compares and reports new_title directly, so it has to be the
        # title that actually lands in the row.
        new_title = canonical(body.new_title)
        if is_blank_title(new_title):
            raise HTTPException(status_code=422,
                                detail="title must not be blank")
        # Before the syntax check, whose detail echoes the title.
        measured = title_length_over(body.new_title)
        if measured is not None:
            raise HTTPException(status_code=422,
                                detail=describe_title_length(measured))
        if title_syntax_reason(new_title) is not None:
            raise HTTPException(
                status_code=422,
                detail=f"unsupported page-title syntax: {new_title!r}",
            )
        page = fetch_page(db, canonical_title)
        if page is None:
            raise HTTPException(status_code=404, detail="page not found")
        if new_title == canonical_title:
            raise HTTPException(status_code=400, detail="title is unchanged")
        if date_for_title(canonical_title) is not None:
            raise HTTPException(status_code=400,
                                detail="daily notes cannot be renamed")
        now_ms = int(time.time() * 1000)
        # No IntegrityError branch: with the write lock held no other
        # writer can create new_title after this check, and the helpers
        # retitle sidebar entries without tripping UNIQUE(title).
        target = fetch_page(db, new_title)
        if target is not None and not body.allow_merge:
            raise HTTPException(status_code=409,
                                detail=f"page {new_title!r} already exists")
        try:
            if target is None:
                rename_page_rows(db, page["page_id"], canonical_title,
                                 new_title, now_ms, canonical)
                result = "renamed"
            else:
                merge_page_rows(db, page["page_id"], target["page_id"],
                                canonical_title, new_title, now_ms, canonical)
                result = "merged"
        except RewriteTextLimitError as exc:
            raise HTTPException(status_code=422,
                                detail=f"rename refused: {exc}") from None
    notify.nudge_threadpool(request, db)
    return RenamePageResponse(result=result, title=new_title)


@router.get("/api/unlinked", response_model=GroupsPayload)
def get_unlinked(title: RawTitle, limit: Int64 = 20, offset: Int64 = 0,
                 db: Db = Depends(get_db)) -> GroupsPayload:
    limit = max(1, min(limit, 100))
    canonical_title = read_title(db, title)
    page = fetch_page(db, canonical_title)
    if page is None:
        raise HTTPException(status_code=404, detail="page not found")
    where = """FROM blocks_fts f
               JOIN blocks b ON b.rowid = f.rowid
               JOIN pages p ON p.id = b.page_id
              WHERE blocks_fts MATCH ? AND b.page_id != ?
                AND NOT EXISTS (SELECT 1 FROM refs r
                                 WHERE r.src_block_uid = b.uid
                                   AND r.target_page_id = ?)"""
    params = (phrase_query(canonical_title), page["page_id"], page["page_id"])
    counted = db.select_one(f"SELECT count(*) AS n {where}", params)
    assert counted is not None  # an aggregate always yields a row
    rows = db.select(
        f"""SELECT b.uid, b.text, p.id AS page_id, p.title AS page_title
            {where} ORDER BY p.title, b.uid LIMIT ? OFFSET ?""",
        (*params, limit, offset))
    return GroupsPayload(groups=group_by_page(rows), total=counted["n"])


_HOUR_MS = 60 * 60 * 1000
_CURRENT_WORK_SECTIONS = [
    ("last-24-hours", "Last 24 hours", 0, 24 * _HOUR_MS),
    ("24-to-48-hours", "24–48 hours", 24 * _HOUR_MS, 48 * _HOUR_MS),
    ("48-hours-to-7-days", "48 hours–7 days", 48 * _HOUR_MS, 7 * 24 * _HOUR_MS),
]


@router.get("/api/current-work", response_model=CurrentWorkPayload)
def get_current_work(now: int = Depends(now_ms),
                     db: Db = Depends(get_db)) -> CurrentWorkPayload:
    sections: list[CurrentWorkSection] = []
    for section_id, heading, min_age, max_age in _CURRENT_WORK_SECTIONS:
        # A test's clock override can be any int64, so the window bounds can
        # leave the range SQLite binds; clamping keeps the comparison's
        # meaning.
        newer_than = max(INT64_MIN, now - max_age)
        older_than = max(INT64_MIN, now - min_age)
        lower_operator = ">=" if max_age == 7 * 24 * _HOUR_MS else ">"
        rows = db.select(
            f"""SELECT id AS page_id, title, updated_at FROM pages
                WHERE updated_at IS NOT NULL
                  AND updated_at {lower_operator} ?
                  AND updated_at <= ?
                ORDER BY updated_at DESC, title""",
            (newer_than, older_than),
        )
        sections.append(CurrentWorkSection(
            id=section_id,
            heading=heading,
            # The query's `updated_at IS NOT NULL` makes the filter a no-op;
            # it narrows the Row's nullable column for the model.
            pages=[CurrentWorkPage(id=r["page_id"], title=r["title"],
                                   updated_at=r["updated_at"])
                   for r in rows if r["updated_at"] is not None],
        ))
    return CurrentWorkPayload(sections=sections)


_WORK_DAYS: dict[str, WorkDays] = {"7": 7, "14": 14, "28": 28}


@router.get("/api/current-work/clusters", response_model=WorkClustersPayload)
def get_work_clusters(days: Literal["7", "14", "28"] = "14",
                      now: int = Depends(now_ms),
                      db: Db = Depends(get_db)) -> WorkClustersPayload:
    """The pages edited in the last `days` days, grouped by the links
    between them, with the lines of daily notes that link to each group."""
    window = (max(INT64_MIN, now - _WORK_DAYS[days] * 24 * _HOUR_MS), now)
    edited = "b.updated_at > ? AND b.updated_at <= ?"
    blocks: list[EditedBlock] = []
    in_daily: dict[BlockUid, str] = {}
    for r in db.select(
            f"""SELECT b.uid, b.page_id, p.title AS page_title, b.text,
                       b.updated_at
                  FROM blocks b JOIN pages p ON p.id = b.page_id
                 WHERE {edited}""", window):
        # the window makes it non-null; the test narrows the Row's type
        if r["updated_at"] is None:
            continue
        blocks.append(EditedBlock(r["uid"], r["page_id"], r["page_title"],
                                  r["updated_at"]))
        if date_for_title(r["page_title"]) is not None:
            in_daily[r["uid"]] = r["text"]
    links: dict[BlockUid, set[PageId]] = {}
    # CROSS JOIN keeps SQLite from walking every ref there is
    for r in db.select(
            f"""SELECT r.src_block_uid, r.target_page_id
                  FROM blocks b CROSS JOIN refs r ON r.src_block_uid = b.uid
                 WHERE {edited} AND r.kind <> 'attribute'""", window):
        links.setdefault(r["src_block_uid"], set()).add(r["target_page_id"])
    return build_clusters(
        _WORK_DAYS[days], blocks, links,
        _linked_from(db, sorted({b.page_id for b in blocks})),
        _top_blocks(db, in_daily))


def _linked_from(db: Db, targets: list[PageId]) -> dict[PageId, int]:
    """How many other pages link to each page, daily notes aside."""
    counts: dict[PageId, int] = {}
    for chunk in chunk_ids(targets):
        marks = ",".join("?" * len(chunk))
        for r in db.select(
                f"""SELECT DISTINCT r.target_page_id, p.title AS page_title
                      FROM refs r JOIN blocks b ON b.uid = r.src_block_uid
                      JOIN pages p ON p.id = b.page_id
                     WHERE r.target_page_id IN ({marks})
                       AND r.kind <> 'attribute'
                       AND b.page_id <> r.target_page_id""", chunk):
            if date_for_title(r["page_title"]) is None:
                target = r["target_page_id"]
                counts[target] = counts.get(target, 0) + 1
    return counts


def _top_blocks(db: Db,
                texts: dict[BlockUid, str]) -> dict[BlockUid, TopBlock]:
    """The top-level block that each block of `texts` is in, or is."""
    above = fetch_ancestors(db, list(texts))
    tops: dict[BlockUid, TopBlock] = {}
    for uid, text in texts.items():
        trail = above.trails.get(uid)
        tops[uid] = (TopBlock(trail[0], above.texts[trail[0]]) if trail
                     else TopBlock(uid, text))
    return tops


# Non-empty = any block with non-whitespace text; the trim char set matches
# is_page_empty()'s strip() for ASCII whitespace, and the offline shim runs the
# identical SQL so both engines agree byte-for-byte (docs/architecture/
# backend.md § Generated artifacts and parity fixtures).
_NONEMPTY_DAILY_SQL = (
    "SELECT title FROM pages WHERE EXISTS ("
    " SELECT 1 FROM blocks b WHERE b.page_id = pages.id"
    " AND trim(b.text, char(9)||char(10)||char(13)||char(32)) <> '')")

# A daily page with zero blocks still has something worth surfacing on the
# scroll if another page [[links]] to it ("Remind me on [[July
# 28th, 2026]]" should show under that day even before anyone writes to it
# directly) -- so a daily title with an inbound ref counts as non-empty too.
# Same SQL in the offline shim.
_REFERENCED_DAILY_SQL = (
    "SELECT DISTINCT p.title FROM pages p JOIN refs r ON r.target_page_id = p.id")

# How many referencing pages each journal day carries inline. A scroll full of
# days each listing every referencing page would be noisy; the day's own
# BacklinksSection pages the rest from /api/page on demand. The offline shim
# uses the same number, and the web client reads the limit back off the
# payload rather than hardcoding it.
JOURNAL_BACKLINK_PREVIEW = 5


@router.get("/api/journal", response_model=JournalPayload)
def get_journal(request: Request, before: str | None = None, days: Int64 = 7,
                db: Db = Depends(get_db)) -> JournalPayload:
    """Newest-first batch of non-empty daily pages. The head
    batch (no `before`) starts with today — auto-created so there is a
    page to compose into, even when empty — followed by the most recent
    non-empty days; `before` pages strictly backwards from that date. A
    day with no blocks but an inbound [[link]] from elsewhere counts as
    non-empty too, so a reminder written on another page surfaces under
    the day it points at once that day would otherwise show.
    Empty, unreferenced days are omitted, and a batch shorter than `days`
    tells the client the journal is exhausted.

    Each day carries its own linked-references preview
    (JOURNAL_BACKLINK_PREVIEW pages of them), so a scroll of N days is N/batch
    requests rather than one page read per day."""
    days = max(1, min(days, 31))
    cursor: date | None = None
    if before:
        try:
            cursor = date.fromisoformat(before)
        except ValueError:
            raise HTTPException(status_code=400, detail="invalid before date")
    today = date.today()
    if cursor is None and fetch_page(db, canonical_daily_title(today)) is None:
        with write_txn(db):
            created = fetch_page(db, canonical_daily_title(today)) is None
            if created:
                get_or_create_page(
                    db, canonical_daily_title(today), int(time.time() * 1000))
        if created:
            notify.nudge_threadpool(request, db)
    nonempty: set[date] = set()
    for row in db.select(_NONEMPTY_DAILY_SQL):
        d = date_for_title(row["title"])
        if d is not None:
            nonempty.add(d)
    for row in db.select(_REFERENCED_DAILY_SQL):
        d = date_for_title(row["title"])
        if d is not None:
            nonempty.add(d)
    out: list[JournalDay] = []
    texts: list[str] = []
    uids: list[BlockUid] = []
    for d in select_journal_days(nonempty, today, cursor, days):
        page = fetch_page(db, canonical_daily_title(d))
        if page is None:  # pragma: no cover - selected days exist
            continue
        blocks = db.select(
            f"SELECT {BLOCK_COLS} FROM blocks WHERE page_id = ?",
            (page["page_id"],))
        backlinks, bl_texts = _backlinks(
            db, page["page_id"], 0, JOURNAL_BACKLINK_PREVIEW)
        texts.extend(r["text"] for r in blocks)
        texts.extend(bl_texts)
        uids.extend(r["uid"] for r in blocks)
        out.append(JournalDay(
            date=d.isoformat(), title=page["title"], exists=True,
            blocks=build_tree(blocks),
            backlinks=backlinks))
    return JournalPayload(
        days=out, block_ref_texts=_block_ref_texts(db, texts),
        block_ref_counts=_block_ref_counts(db, uids))


def _daily_is_linked(db: Db, page_id: PageId) -> bool:
    """True if a block on another page links, tags or attribute-references
    the page (any `refs` kind), or ((embeds)) one of its blocks."""
    return db.select_one(
        "SELECT 1 AS n FROM refs r JOIN blocks b ON b.uid = r.src_block_uid"
        " WHERE r.target_page_id = ? AND b.page_id != ?"
        " UNION ALL"
        " SELECT 1 AS n FROM block_refs br"
        " JOIN blocks t ON t.uid = br.target_block_uid"
        " JOIN blocks s ON s.uid = br.src_block_uid"
        " WHERE t.page_id = ? AND s.page_id != ? LIMIT 1",
        (page_id, page_id, page_id, page_id)) is not None


@router.post("/api/journal/cleanup", response_model=JournalCleanupResponse)
def cleanup_journal(request: Request,
                    db: Db = Depends(get_db)) -> JournalCleanupResponse:
    """Deletes completely-empty daily pages from the 7 days before today
    (today is spared: the journal auto-creates it for composing). Stateless:
    every call re-checks the whole window, so a page emptied later by block
    moves is caught on the next load. A day with any incoming link is
    spared, never rewritten: a `refs` row of any kind (link, tag, attribute)
    targeting the page, or a ((block ref)) to one of its blocks, from a
    block on another page."""
    # The write lock precedes the emptiness and link checks, so no block
    # created on a day between its check and its delete goes with the page.
    deleted: list[CanonicalTitle] = []
    with write_txn(db):
        for d in past_week_dates(date.today()):
            title = canonical_daily_title(d)
            page = fetch_page(db, title)
            if page is None:
                continue
            blocks = db.select(
                "SELECT uid, text FROM blocks WHERE page_id = ?",
                (page["page_id"],))
            if not is_page_empty([r["text"] for r in blocks]):
                continue
            if _daily_is_linked(db, page["page_id"]):
                continue
            delete_page_rows(db, page["page_id"], title)
            deleted.append(title)
    # Guarded (unlike most routes' unconditional nudge): this route is
    # called on every journal load (docstring above), so a no-op run is the
    # common case, and only a non-empty `deleted` actually advanced
    # changes.seq (notify.py's invariant) -- nudging every empty run would
    # broadcast a no-op frame to every connected replica on each load.
    if deleted:
        notify.nudge_threadpool(request, db)
    return JournalCleanupResponse(deleted=deleted)
