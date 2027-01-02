# pattern: Imperative Shell
"""The push-time records a stale edit is read against, `block_rewrites`,
`page_renames` and `page_deletions`: their writers, their charged read, their
prunes and their loads. Never commits: the caller owns the transaction."""
from __future__ import annotations

import json
from collections.abc import Sequence
from typing import NamedTuple

from pkm.contracts.ops import NO_SEQ, BlockUid, Sha256Hex, SyncSeq
from pkm.database import Db
from pkm.refs import CanonicalTitle
from pkm.rows import Row
from pkm.server.page_events import PageEvent
from pkm.server.stale_text import ROW_CHARS, BlockRewrite
from pkm.server.sync_meta import latest_seq

# How long a rewrite, a rename and a page deletion stay on record (see
# prune_block_rewrites, prune_page_renames, prune_page_deletions).
BLOCK_REWRITE_RETENTION_MS = 30 * 24 * 60 * 60 * 1000


# CROSS JOIN: each pair seeks its rows through `idx_block_rewrites_uid`.
_DELETE_PAIRS = """
    DELETE FROM block_rewrites WHERE rowid IN (
      SELECT r.rowid FROM json_each(?) AS pair CROSS JOIN block_rewrites AS r
       WHERE r.uid = pair.value ->> 0 AND r.base_hash = pair.value ->> 1
         AND r.after_hash = pair.value ->> 2)"""


def write_steps(
    db: Db, steps: Sequence[tuple[BlockUid, Sequence[BlockRewrite]]],
    now_ms: int, *, replace: bool = True,
) -> None:
    """The one writer of `block_rewrites`: each block's rows. They land in
    the order given: a walk reads a hash's rows newest first by rowid.

    A step replaces the block's older one between the same two texts, so
    that a stale edit sent again adds no rows. `replace` false leaves the
    older rows, for a batch with no budget to go through them. A reader drops
    them all the same (`stale_text.RewriteHistory`)."""
    if replace:
        pairs = {(uid, r.base_hash, r.after_hash)
                 for uid, rows in steps for r in rows}
        if pairs:
            db.execute(_DELETE_PAIRS, (json.dumps(sorted(pairs)),))
    db.executemany(
        "INSERT INTO block_rewrites(uid, base_hash, after_hash, old_title,"
        " new_title, created_at, kind, base_seq, after_seq, copy_seq,"
        " sent_by, own_base_seq) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)",
        [(uid, r.base_hash, r.after_hash, r.old_text, r.new_text, now_ms,
          r.kind, r.base_seq, r.after_seq, r.copy_seq, r.sent_by,
          r.own_base_seq)
         for uid, rows in steps for r in rows])


def record_rename(db: Db, old: CanonicalTitle, new: CanonicalTitle,
                  merged: bool, now_ms: int) -> SyncSeq:
    """Records a rename or merge at the journal head, and returns that head.
    Call it straight after the page row is retitled or removed. A device's
    cursor can stop at any journal row, so a later write under `seq` would
    count the rename as unseen by a device that has it."""
    seq = latest_seq(db)
    db.execute(
        "INSERT INTO page_renames(old_title, new_title, merged, seq,"
        " renamed_at) VALUES (?,?,?,?,?)",
        (old, new, int(merged), seq, now_ms))
    prune_page_renames(db, now_ms)
    return seq


def record_deletion(db: Db, title: CanonicalTitle, now_ms: int) -> SyncSeq:
    """Records a page delete at the journal head, and returns that head.
    Call it straight after the page's row is removed, for the reason
    `record_rename` gives. The caller prunes (`prune_page_deletions`): a
    daily note's delete records nothing and still prunes."""
    seq = latest_seq(db)
    db.execute(
        "INSERT INTO page_deletions(title, seq, deleted_at) VALUES (?,?,?)",
        (title, seq, now_ms))
    return seq


def _rewrites_of(rows: Sequence[Row]) -> tuple[BlockRewrite, ...]:
    return tuple(BlockRewrite(row["base_hash"], row["after_hash"],
                              row["rewrite_old_text"], row["rewrite_new_text"],
                              row["rewrite_kind"], row["base_seq"],
                              row["after_seq"], row["copy_seq"],
                              row["sent_by"], row["own_base_seq"])
                 for row in rows)


# One statement both charges and reads a base hash's rows. `spent` is
# what reading them costs: each row's `ROW_CHARS` and its titles, in bytes
# where writing them counts characters (`stale_text.op_step`), summed over at
# most the rows `allowance` could pay for, by rowid through
# `idx_block_rewrites_uid`, so a hash holding millions of rows costs what
# the budget does. A row with no positions is passed over, not read, and
# costs `ROW_CHARS` alone. `octet_length` takes a title's size
# from the row's record header and reads none of its text, overflow pages
# included; `length(CAST(.. AS BLOB))` would load every measured title.
# The titles load only when the sum fits: past it the join's seek key is
# NULL and finds none. With no rows joined, one row of placeholders
# carries `n` alone. Newest first, by rowid: the order
# `stale_text.RewriteHistory` takes them in, and a row a batch
# writes is always newest, as its history keeps it
# (`RewriteHistory.record`), even after the clock steps back.
_CHARGED_REWRITES = """
    SELECT COALESCE(r.base_hash, :base_hash) AS base_hash,
           COALESCE(r.after_hash, :base_hash) AS after_hash,
           COALESCE(r.kind, 'retitle') AS rewrite_kind,
           COALESCE(r.old_title, '') AS rewrite_old_text,
           COALESCE(r.new_title, '') AS rewrite_new_text,
           r.base_seq, r.after_seq, r.copy_seq, r.sent_by,
           r.own_base_seq, spent.n
      FROM (SELECT COALESCE(SUM(size), 0) AS n
              FROM (SELECT :row_chars + CASE WHEN base_seq IS NULL THEN 0
                             ELSE octet_length(old_title)
                                  + octet_length(new_title) END AS size
                      FROM block_rewrites
                     WHERE uid = :uid AND base_hash = :base_hash
                     ORDER BY rowid DESC LIMIT :rows)) AS spent
      LEFT JOIN block_rewrites AS r
        ON r.uid = :uid AND r.base_seq IS NOT NULL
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


def rewrites_within(
        db: Db, uid: BlockUid, base_hash: Sha256Hex,
        allowance: int) -> tuple[tuple[BlockRewrite, ...], int] | None:
    """The rows of this block's rewrites from `base_hash` that have
    positions, newest first, and what reading them is charged
    (`_CHARGED_REWRITES`); None when that is past `allowance`."""
    rows = db.select(_CHARGED_REWRITES,
                     _charge_params(uid, base_hash, allowance))
    cost = rows[0]["n"]
    if cost > allowance:
        return None
    return _rewrites_of([r for r in rows if r["base_seq"] is not None]), cost


# The LIMIT comes before the sort, so that blocks with millions of rows cost
# what the budget does. CROSS JOIN: each block seeks its rows through
# `idx_block_rewrites_uid`. No title or copied text is loaded.
_ROWS_OF_BLOCKS = """
    SELECT uid, base_hash, after_hash, kind AS rewrite_kind,
           CASE kind WHEN 'inline' THEN old_title ELSE '' END
             AS rewrite_old_text, '' AS rewrite_new_text,
           base_seq, after_seq, copy_seq, sent_by, own_base_seq
      FROM (SELECT r.rowid AS n, r.*
              FROM json_each(:uids) AS u CROSS JOIN block_rewrites AS r
             WHERE r.uid = u.value LIMIT :rows)
     ORDER BY n DESC"""


def rewrites_of_blocks(
        db: Db, uids: Sequence[BlockUid], most: int,
) -> dict[BlockUid, list[BlockRewrite]] | None:
    """Every row of these blocks' rewrites, newest first, with no title
    or copied text; None when there are more than `most`."""
    rows = db.select(_ROWS_OF_BLOCKS,
                     {"uids": json.dumps(uids), "rows": max(0, most + 1)})
    if len(rows) > most:
        return None
    found: dict[BlockUid, list[BlockRewrite]] = {}
    for row, rewrite in zip(rows, _rewrites_of(rows)):
        found.setdefault(row["uid"], []).append(rewrite)
    return found


def prune_block_rewrites(db: Db, now_ms: int) -> None:
    """Drop records past the retention window. A walk only ever matches an
    edit made before the rewrite it describes, and no offline queue survives
    a month, so old rows are dead weight -- and pruning here keeps the table
    bounded without a scheduled job."""
    cutoff = now_ms - BLOCK_REWRITE_RETENTION_MS
    db.execute("DELETE FROM block_rewrites WHERE created_at < ?", (cutoff,))


def prune_page_renames(db: Db, now_ms: int) -> None:
    """Same retention as the rewrite records."""
    db.execute("DELETE FROM page_renames WHERE renamed_at < ?",
               (now_ms - BLOCK_REWRITE_RETENTION_MS,))


def prune_page_deletions(db: Db, now_ms: int) -> None:
    """Same retention as the rewrite records. Only the page-delete path runs
    it: deleted_at is unindexed, so a rename must not pay a scan for it."""
    db.execute("DELETE FROM page_deletions WHERE deleted_at < ?",
               (now_ms - BLOCK_REWRITE_RETENTION_MS,))


class SeenEvents(NamedTuple):
    """The events after `since`, in order, and the journal head."""
    since: SyncSeq
    head: SyncSeq
    events: tuple[PageEvent, ...]


# The head comes first, on a row of its own with a NULL `event_seq`, so it is
# read when no event is newer. `since` is a scalar the seek on each `seq`
# index can use.
_EVENTS_AFTER = """
    WITH journal AS MATERIALIZED (
      SELECT head, CASE WHEN :seen_seq > head THEN 0
                        ELSE :seen_seq END AS since
        FROM (SELECT COALESCE(MAX(seq), 0) AS head FROM changes))
    SELECT head AS latest_seq, NULL AS event_seq, NULL AS event_from,
           NULL AS event_to, NULL AS event_merged
      FROM journal
    UNION ALL
    SELECT head, seq, old_title, new_title, merged
      FROM journal CROSS JOIN page_renames WHERE seq > since
    UNION ALL
    SELECT head, seq, title, NULL, 0
      FROM journal CROSS JOIN page_deletions WHERE seq > since
     ORDER BY event_seq"""

_EVENTS_UP_TO = """
    SELECT seq AS event_seq, old_title AS event_from, new_title AS event_to,
           merged AS event_merged
      FROM page_renames WHERE seq <= :up_to
    UNION ALL
    SELECT seq, title, NULL, 0 FROM page_deletions WHERE seq <= :up_to
     ORDER BY event_seq"""


def _event_of(row: Row) -> PageEvent:
    seq, old = row["event_seq"], row["event_from"]
    assert seq is not None and old is not None  # NULL on the head's row only
    return PageEvent(seq, old, row["event_to"], bool(row["event_merged"]))


def load_events(db: Db, seen_seq: SyncSeq) -> SeenEvents:
    """The renames, merges and deletes after the journal position a batch was
    made against. A `seen_seq` beyond the head comes from a replaced
    database: `since` is then 0, and every event counts."""
    head_row, *rows = db.select(_EVENTS_AFTER, {"seen_seq": seen_seq})
    head = head_row["latest_seq"]
    return SeenEvents(NO_SEQ if seen_seq > head else seen_seq, head,
                      tuple(_event_of(row) for row in rows))


def load_older_events(db: Db, up_to: SyncSeq) -> tuple[PageEvent, ...]:
    """The rest of the record: with `up_to` a load's `since`, the events that
    load left out."""
    return tuple(_event_of(row) for row in
                 db.select(_EVENTS_UP_TO, {"up_to": up_to}))
