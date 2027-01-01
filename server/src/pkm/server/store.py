# pattern: Imperative Shell
"""Shared page fetch/create. get_or_create_page never commits: the caller
owns the transaction (read routes commit; the ops batch commits once)."""
from __future__ import annotations

import sqlite3
from collections.abc import Callable, Iterable

from pkm.contracts.ops import BlockUid
from pkm.database import Db
from pkm.contracts.titles import RawTitle
from pkm.refs import (CanonicalTitle, NormalizedTitle, describe_title_length,
                      extract, is_blank_title, title_length_over,
                      title_syntax_reason)
from pkm.rows import Row
from pkm.server.block_authors import Authors
from pkm.server.sync_meta import read_title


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


class BlankTitleError(ValueError):
    """Raised by get_or_create_page when the title normalizes to "" (e.g. a
    whitespace-only string -- pydantic's `min_length=1` on ops page_title
    fields lets that through untouched). This function never commits a
    blank-titled page itself; every caller must pick an explicit policy:
    reject before mutation (the plain HTTP routes do), or -- on the ops
    path, where a rejection costs an offline client the whole batch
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
    offline-replayed ops substitute their fixed fallback rather than have
    the client drop the batch.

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
