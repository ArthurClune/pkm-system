# pattern: Imperative Shell
"""Sync-down protocol: windowed changes feed + bootstrap snapshot.

Both endpoints do ALL reads inside one explicit read transaction
(python's sqlite3 runs bare SELECTs in autocommit, where each statement
sees its own snapshot): without BEGIN, a write landing between the
journal scan and the hydration queries could advance the data past the
cursor we return -- reflected in the cursor but missing from the payload.
"""
from __future__ import annotations

import json
import logging
from collections.abc import Mapping, Sequence
from typing import Annotated, Any

from fastapi import APIRouter, Depends, Query, Request, Response
from pydantic import BaseModel

from pkm.contracts.ops import NO_SEQ, BlockUid, PageId, SyncSeq
from pkm.contracts.responses import (AppliedBatch, ChangesPayload, EntityKind,
                                        OkAck, OpsAck, SnapshotPayload,
                                        SyncBlock, SyncPage, SyncRef,
                                        SyncSidebarEntry, SyncTombstone)
from pkm.contracts.text import WellFormedModel
from pkm.contracts.int64 import INT64_RANGE, Int64
from pkm.database import Db
from pkm.rows import Row, heading_level
from pkm.server.auth import require_auth
from pkm.server.db import get_db, read_txn
from pkm.server.http_encoding import encode_body
from pkm.server.logfmt import truncate_for_log
from pkm.server.sync_core import (ChangeRow, chunk_ids, dedupe_window,
                                    hydrate_in_order, missing_parent_uids,
                                    tombstone_entities, tombstoned_page_ids, window_block_uids,
                                    window_page_ids)
from pkm.server.sync_meta import (
    database_generation,
    latest_seq,
    plain_space_title_canonicalization_active,
)

router = APIRouter(dependencies=[Depends(require_auth)])

MAX_LIMIT = 5000

# The client's pending batch ids, repeated: `?pending=a&pending=b`.
PendingIds = Annotated[list[str] | None, Query(
    description="Batch ids the client still holds as pending. The response's"
                " applied_batches names those this payload already holds.")]

logger = logging.getLogger("pkm.sync")

# Truncate rather than 413: the report is evidence a replica posts just
# before it destroys its database, so refusing it would lose the evidence.
_MAX_DIAGNOSTICS_LOG_CHARS = 64 * 1024


class ClientDiagnosticsRequest(WellFormedModel):
    """A replica's self-report, sent before it rebuilds itself."""
    kind: str
    error: str
    report: dict[str, Any]
    client: dict[str, Any]


@router.post("/api/client/diagnostics", response_model=OkAck)
def client_diagnostics(body: ClientDiagnosticsRequest) -> OkAck:
    """Record a replica's self-report in the server log.

    A browser replica that finds its database corrupt rebuilds itself from a
    snapshot, which destroys the evidence. Before it does, it posts what the
    database said about itself (integrity checks, row counts, cursor) and
    which kind of client it is. The server only logs the body, cut at a
    fixed size with a marker naming the full length: the access
    log around the line already holds the requests that led up to it.
    Nothing is written to the database, so there is no journal row and no
    nudge.
    """
    # ensure_ascii means the marker's ellipsis cannot occur inside a dump.
    # The dump is a pkm.* message, so EscapePkmMessages writes its quotes
    # as \" and its backslashes as \\ in server.log; a grepped dump needs
    # `.encode().decode("unicode_escape")` before `json.loads`.
    dump = json.dumps(body.model_dump(), sort_keys=True, ensure_ascii=True)
    logger.warning("client diagnostics %s",
                   truncate_for_log(dump, _MAX_DIAGNOSTICS_LOG_CHARS))
    return OkAck(ok=True)


_BLOCK_ROWS = ("SELECT uid, page_id, parent_uid, order_idx, text, heading,"
               " collapsed, created_at, updated_at, view_type FROM blocks")
_REF_ROWS = "SELECT src_block_uid, target_page_id, kind AS ref_kind FROM refs"
# The refs' primary key, so that a block's refs keep one order in every
# payload.
_REF_ORDER = "ORDER BY src_block_uid, target_page_id, kind"


def _blocks_by_uid(db: Db,
                   uids: Sequence[BlockUid]) -> dict[BlockUid, Row]:
    out: dict[BlockUid, Row] = {}
    for chunk in chunk_ids(uids):
        marks = ",".join("?" * len(chunk))
        for row in db.select(
                f"{_BLOCK_ROWS} WHERE uid IN ({marks})", chunk):
            out[row["uid"]] = row
    return out


def _add_refs(out: dict[BlockUid, list[SyncRef]],
              rows: Sequence[Row]) -> None:
    for row in rows:
        out.setdefault(row["src_block_uid"], []).append(
            SyncRef(target_page_id=row["target_page_id"],
                    kind=row["ref_kind"]))


def _refs_by_block(db: Db,
                   uids: list[BlockUid]) -> dict[BlockUid, list[SyncRef]]:
    out: dict[BlockUid, list[SyncRef]] = {}
    for chunk in chunk_ids(uids):
        marks = ",".join("?" * len(chunk))
        _add_refs(out, db.select(
            f"{_REF_ROWS} WHERE src_block_uid IN ({marks}) {_REF_ORDER}",
            chunk))
    return out


def _sync_block(row: Row,
                refs_by_uid: Mapping[BlockUid, list[SyncRef]]) -> SyncBlock:
    return SyncBlock(
        uid=row["uid"], page_id=row["page_id"],
        parent_uid=row["parent_uid"], order_idx=row["order_idx"],
        text=row["text"], heading=heading_level(row["heading"]),
        view_type=row["view_type"],
        collapsed=row["collapsed"], created_at=row["created_at"],
        updated_at=row["updated_at"], refs=refs_by_uid.get(row["uid"], []))


def _with_parent_closure(db: Db,
                         block_rows: dict[BlockUid, Row]
                         ) -> dict[BlockUid, Row]:
    """Extend block_rows with every ancestor block (parent, grandparent,
    ...) not already present, walking the parent_uid chain to a fixpoint
    via chunked queries: a window whose journal rows predate a
    parent-child move can hydrate a block whose parent_uid points at a
    block none of this window's rows created, and a replica applying
    windows under deferred FKs needs that ancestor shipped in the same or
    an earlier window. `queried` tracks every uid ever fetched -- found or
    not -- so a cycle or a dangling parent_uid (an ancestor that no longer
    exists; not a dependency to ship, its own tombstone covers it) can't
    cause re-fetching or an infinite loop. Mutates `block_rows` in place
    and returns that same dict."""
    queried = set(block_rows)
    frontier = missing_parent_uids(
        (row["parent_uid"] for row in block_rows.values()), queried)
    while frontier:
        queried |= frontier
        found = _blocks_by_uid(db, list(frontier))
        block_rows.update(found)
        frontier = missing_parent_uids(
            (row["parent_uid"] for row in found.values()), queried)
    return block_rows


def _block_payloads(db: Db,
                    uids: Sequence[BlockUid]) -> tuple[list[SyncBlock], set[PageId]]:
    """Hydrate blocks + their refs, plus their transitive parent-block closure.
    Also return every page id a shipped block depends on: ref target pages
    (docs/architecture/sync-and-offline.md § The changes feed -- a window
    boundary can split a block+refs from the implicitly-created page it
    points at) and each shipped block's
    OWN page (a block moved to a brand-new page has the same hazard). Fetched
    via chunked `WHERE uid IN (...)` set queries rather than one query per
    uid -- a legal window can carry thousands of uids."""
    if not uids:
        return [], set()
    block_rows = _blocks_by_uid(db, uids)
    block_rows = _with_parent_closure(db, block_rows)
    # refs only for uids that still have a block row: a uid whose block
    # was deleted again since has no row here, and the caller ships a
    # tombstone for it when the window holds its delete row -- same as the
    # old per-uid loop skipping the refs query for a missing block.
    refs_by_uid = _refs_by_block(db, list(block_rows))
    by_uid = {uid: _sync_block(row, refs_by_uid)
              for uid, row in block_rows.items()}
    dep_pages: set[PageId] = set()
    for block in by_uid.values():
        dep_pages.update(r.target_page_id for r in block.refs)
        dep_pages.add(block.page_id)
    requested = set(uids)
    added_uids = [uid for uid in block_rows if uid not in requested]
    blocks = (hydrate_in_order(uids, by_uid)
             + hydrate_in_order(added_uids, by_uid))
    return blocks, dep_pages


def _reused_page_dependents(db: Db,
                            page_ids: list[PageId]) -> list[BlockUid]:
    """Uids of the current blocks on any of `page_ids`, then of the blocks
    with a ref to one of them; deduped, first occurrence kept. A page id
    with no live row has neither (its blocks were deleted with it and the
    refs cascade removed the refs), so this returns nothing for it."""
    uids: list[BlockUid] = []
    for chunk in chunk_ids(page_ids):
        marks = ",".join("?" * len(chunk))
        uids.extend(r["uid"] for r in db.select(
            f"SELECT uid FROM blocks WHERE page_id IN ({marks})"
            " ORDER BY uid", chunk))
    for chunk in chunk_ids(page_ids):
        marks = ",".join("?" * len(chunk))
        uids.extend(r["src_block_uid"] for r in db.select(
            "SELECT DISTINCT src_block_uid FROM refs"
            f" WHERE target_page_id IN ({marks}) ORDER BY src_block_uid",
            chunk))
    return list(dict.fromkeys(uids))


def _sync_page(row: Row) -> SyncPage:
    return SyncPage(id=row["page_id"], title=row["title"],
                    created_at=row["created_at"],
                    updated_at=row["updated_at"])


def _page_payloads(db: Db, ids: set[PageId]) -> list[SyncPage]:
    if not ids:
        return []
    ordered = sorted(ids)
    by_id: dict[int, SyncPage] = {}
    for chunk in chunk_ids(ordered):
        marks = ",".join("?" * len(chunk))
        for row in db.select(
                "SELECT id AS page_id, title, created_at, updated_at"
                f" FROM pages WHERE id IN ({marks})", chunk):
            by_id[row["page_id"]] = _sync_page(row)
    return hydrate_in_order(ordered, by_id)


def _applied_batches(db: Db,
                     pending: list[str] | None) -> list[AppliedBatch]:
    """The `pending` ids that have an applied_batches row, in request order,
    each with its stored ack's seq and skipped ops. The caller runs this inside
    the read transaction that hydrates its payload: routes_ops commits a
    batch's writes and its applied_batches row together, so a row visible here
    is a batch whose effects that payload's rows already show. No ids, no
    query."""
    if not pending:
        return []
    ids = list(dict.fromkeys(pending))
    found: dict[str, AppliedBatch] = {}
    for chunk in chunk_ids(ids):
        marks = ",".join("?" * len(chunk))
        for row in db.select(
                "SELECT batch_id, response FROM applied_batches"
                f" WHERE batch_id IN ({marks})", chunk):
            ack = OpsAck.model_validate(json.loads(row["response"]))
            found[row["batch_id"]] = AppliedBatch(
                batch_id=row["batch_id"], seq=ack.seq,
                skipped=ack.skipped)
    return hydrate_in_order(ids, found)


def _sync_sidebar_entry(row: Row) -> SyncSidebarEntry:
    return SyncSidebarEntry(id=row["sidebar_entry_id"], title=row["title"],
                            order_idx=row["sidebar_order_idx"])


def _sidebar_payloads(db: Db,
                      ids: list[int]) -> list[SyncSidebarEntry]:
    if not ids:
        return []
    by_id: dict[int, SyncSidebarEntry] = {}
    for chunk in chunk_ids(ids):
        marks = ",".join("?" * len(chunk))
        for row in db.select(
                "SELECT id AS sidebar_entry_id, title,"
                " order_idx AS sidebar_order_idx FROM sidebar_entries"
                f" WHERE id IN ({marks})", chunk):
            by_id[row["sidebar_entry_id"]] = _sync_sidebar_entry(row)
    return hydrate_in_order(ids, by_id)


def _encoded_json(request: Request, payload: BaseModel) -> Response:
    """The payload rendered as FastAPI renders a response model (pydantic's
    `dump_json`, by alias), gzipped when the client accepts it. Runs after
    the read transaction has closed, in the route's worker thread: neither
    the render nor the gzip holds a read snapshot or blocks the event loop."""
    body, headers = encode_body(payload.model_dump_json(by_alias=True).encode(),
                                request.headers.get("accept-encoding"))
    return Response(body, media_type="application/json", headers=headers)


@router.get("/api/sync/changes", response_model=ChangesPayload)
def sync_changes(request: Request,
                 since: Annotated[SyncSeq, INT64_RANGE] = NO_SEQ,
                 limit: Int64 = 1000,
                 pending: PendingIds = None,
                 db: Db = Depends(get_db)) -> Response:
    """One window of the change journal after `since`, hydrated to current
    rows, plus which of the `pending` batch ids that window already holds."""
    return _encoded_json(request, changes_payload(db, since, limit, pending))


def changes_payload(db: Db, since: SyncSeq = NO_SEQ, limit: int = 1000,
                    pending: list[str] | None = None) -> ChangesPayload:
    limit = max(1, min(limit, MAX_LIMIT))
    with read_txn(db):  # one consistent read snapshot for scan + hydration
        generation = database_generation(db)
        plain_space_active = plain_space_title_canonicalization_active(db)
        latest = latest_seq(db)
        if since > latest:
            # cursor from a different/rebuilt database (importer swap):
            # the client must re-bootstrap from the snapshot
            return ChangesPayload(
                reset=True,
                generation=generation,
                plain_space_title_canonicalization=plain_space_active,
                next_since=NO_SEQ,
                latest_seq=latest,
                pages=[],
                blocks=[],
                sidebar=[],
                tombstones=[],
            )
        rows = db.select(
            "SELECT seq, kind AS change_kind, entity_id, deleted"
            " FROM changes WHERE seq > ? ORDER BY seq LIMIT ?",
            (since, limit))
        win = dedupe_window([
            ChangeRow(seq=r["seq"], kind=r["change_kind"],
                      entity_id=r["entity_id"], deleted=r["deleted"])
            for r in rows])
        block_uids = window_block_uids(win)
        page_ids = set(window_page_ids(win))
        sidebar_ids = [int(e) for k, e in win.entities if k == "sidebar"]

        deleted_pages = tombstoned_page_ids(win)
        pages_by_id: dict[int, SyncPage] = {}
        if deleted_pages:
            # The window's own page rows are fetched first only when it holds
            # a page delete, to tell a reused id (delete row, live row now)
            # from a page that is simply gone.
            pages_by_id = {p.id: p for p in _page_payloads(db, page_ids)}
            reused_pages = [p for p in deleted_pages if p in pages_by_id]
            if reused_pages:
                # A page shipped as both tombstone and live row carries every
                # current block on it or referencing it: the replica applies
                # page tombstones first, and the page's cascade removes those
                # rows before the upserts. Shipping them here makes the page
                # whole again by the window's COMMIT, not only once the
                # blocks' own later journal rows arrive.
                listed = set(block_uids)
                block_uids += [
                    u for u in _reused_page_dependents(db, reused_pages)
                    if u not in listed]

        blocks, dep_pages = _block_payloads(db, block_uids)
        # page ids already queried above are not asked for again, found or not
        still_wanted = (dep_pages - page_ids) if deleted_pages \
            else (page_ids | dep_pages)
        pages_by_id.update(
            (p.id, p) for p in _page_payloads(db, still_wanted))
        pages = [pages_by_id[i] for i in sorted(pages_by_id)]
        sidebar = _sidebar_payloads(db, sidebar_ids)

        # a reused page or sidebar id ships as a tombstone AND a live row
        present: dict[EntityKind, set[str]] = {
            "block": {b.uid for b in blocks},
            "page": {str(p.id) for p in pages},
            "sidebar": {str(s.id) for s in sidebar}}
        tombstones = [SyncTombstone(kind=k, entity_id=e)
                      for k, e in tombstone_entities(win, present)]
        return ChangesPayload(
            generation=generation,
            plain_space_title_canonicalization=plain_space_active,
            next_since=win.next_since if rows else since,
            latest_seq=latest, pages=pages, blocks=blocks, sidebar=sidebar,
            tombstones=tombstones,
            applied_batches=_applied_batches(db, pending))


@router.get("/api/sync/snapshot", response_model=SnapshotPayload)
def sync_snapshot(request: Request, pending: PendingIds = None,
                  db: Db = Depends(get_db)) -> Response:
    """The whole graph at one journal seq, plus which of the `pending` batch
    ids it already holds."""
    return _encoded_json(request, snapshot_payload(db, pending))


def _all_blocks(db: Db) -> list[SyncBlock]:
    """Every block with its refs, in uid order. Two reads, one per table, so
    the caller holds the `read_txn`."""
    refs_by_uid: dict[BlockUid, list[SyncRef]] = {}
    _add_refs(refs_by_uid, db.select(f"{_REF_ROWS} {_REF_ORDER}"))
    return [_sync_block(row, refs_by_uid)
            for row in db.select(f"{_BLOCK_ROWS} ORDER BY uid")]


def snapshot_payload(db: Db,
                     pending: list[str] | None = None) -> SnapshotPayload:
    with read_txn(db):
        seq = latest_seq(db)
        blocks = _all_blocks(db)
        pages = [_sync_page(r) for r in db.select(
            "SELECT id AS page_id, title, created_at, updated_at FROM pages")]
        sidebar = [_sync_sidebar_entry(r) for r in db.select(
            "SELECT id AS sidebar_entry_id, title,"
            " order_idx AS sidebar_order_idx FROM sidebar_entries")]
        return SnapshotPayload(
            generation=database_generation(db),
            plain_space_title_canonicalization=(
                plain_space_title_canonicalization_active(db)
            ),
            seq=seq,
            pages=pages,
            blocks=blocks,
            sidebar=sidebar,
            applied_batches=_applied_batches(db, pending),
        )
