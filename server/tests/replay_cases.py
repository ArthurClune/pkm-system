"""Rewrites of a block a test writes down. Either brought to an edit as the
shell does it: the walk from a base hash, the record of the renames and
deletes, then the landing or the decision. Or stored, for a batch to read."""
from __future__ import annotations

from collections.abc import Callable, Sequence
from dataclasses import replace
from typing import Final, NamedTuple

from pkm.contracts.ops import (BlockUid, RewriteKind, Sha256Hex, SyncSeq,
                               text_hash)
from pkm.server.config import Config
from pkm.server.db import open_db
from pkm.server.page_events import PageEvent, PageEvents
from pkm.server.replay_core import (BlockRewrite, RewriteHistory,
                                    TextEditOutcome, classify_text_edit,
                                    land_text, text_age)
from pkm.server.rewrite_log import write_steps
from pkm.test_data.ids import canonical_title_of, client_id_of, seq_of

ME = client_id_of("me_client")
# An allowance past the work of any text, for a test of something else: the
# product has no call without one.
NO_BOUND: Final = 2**62
# Journal positions a step spans: more than any test's step has titles.
_SPAN = 1_000_000


class Rewritten(NamedTuple):
    """`rows` with the positions they would have been written with, and the
    record of the events they name."""
    rows: tuple[BlockRewrite, ...]
    events: PageEvents


def rewritten(rows: Sequence[BlockRewrite],
              canonical: Callable[[str], str]) -> Rewritten:
    """`rows`, newest first, as routes would have left them: each
    before/after pair is one rewrite, after the one before it, and each title
    of it an event of its own."""
    pairs = list(dict.fromkeys(
        (r.base_hash, r.after_hash) for r in reversed(rows)))

    def span(row: BlockRewrite) -> tuple[SyncSeq, SyncSeq]:
        low = pairs.index((row.base_hash, row.after_hash)) * _SPAN
        return seq_of(low), seq_of(low + _SPAN)

    events = []
    for n, row in enumerate(reversed(rows)):
        if row.kind != "inline":
            events.append(PageEvent(
                seq_of(span(row)[0] + n + 1),
                canonical_title_of(canonical(row.old_text)),
                canonical_title_of(row.new_text) if row.kind == "retitle"
                else None))
    return Rewritten(tuple(
        replace(row, base_seq=span(row)[0], after_seq=span(row)[1],
                copy_seq=span(row)[1] if row.kind == "inline" else None)
        for row in rows), PageEvents(events))


class Walked(NamedTuple):
    """The text a landing made, and the hash its walk ended at."""
    text: str | None
    end: Sha256Hex


def land_rows(text: str, base_hash: Sha256Hex,
              rows: Sequence[BlockRewrite],
              canonical: Callable[[str], str],
              current: Sha256Hex | None = None) -> Walked:
    """An edit hashed on `base_hash`, brought through `rows`, newest first."""
    placed, events = rewritten(rows, canonical)
    history = RewriteHistory(placed)
    walk = history.walk_to(base_hash, current)
    landed = land_text(text, walk.steps,
                       text_age(None, walk.steps, history, ME),
                       events, lambda raw: canonical_title_of(canonical(raw)),
                       NO_BOUND)
    return Walked(landed.text, walk.end)


def classify(text: str, base_hash: Sha256Hex, current_text: str,
             rows: Sequence[BlockRewrite],
             canonical: Callable[[str], str],
             allowance: int = NO_BOUND,
             seen: SyncSeq | None = None) -> TextEditOutcome:
    """Where an edit hashed on `base_hash` lands, by `rows`, newest first."""
    placed, events = rewritten(rows, canonical)
    history = RewriteHistory(placed)
    walk = history.walk_to(base_hash, text_hash(current_text))
    return classify_text_edit(
        text, walk, text_age(seen, walk.steps, history, ME), events, current_text,
        lambda raw: canonical_title_of(canonical(raw)), ME, allowance)


def store_rewrites(config: Config, rows: Sequence[tuple[BlockUid, BlockRewrite]],
                   events: Sequence[PageEvent] = ()) -> None:
    """Straight to the tables: `rows` in the order given, so the last is the
    newest, and `events`."""
    db = open_db(config.db_path)
    try:
        write_steps(db, [(uid, [row]) for uid, row in rows], 0, replace=False)
        db.executemany(
            "INSERT INTO page_deletions(title, seq, deleted_at)"
            " VALUES (?,?,0)",
            [(e.old, e.seq) for e in events if e.new is None])
        db.executemany(
            "INSERT INTO page_renames(old_title, new_title, merged, seq,"
            " renamed_at) VALUES (?,?,?,?,0)",
            [(e.old, e.new, int(e.merged), e.seq) for e in events
             if e.new is not None])
        db.commit()
    finally:
        db.close()


def renamed(at: int, old: str, new: str) -> PageEvent:
    return PageEvent(seq_of(at), canonical_title_of(old),
                     canonical_title_of(new))


def deleted(at: int, title_text: str) -> PageEvent:
    return PageEvent(seq_of(at), canonical_title_of(title_text), None)


def step_row(before: Sha256Hex, after: Sha256Hex, low: int, high: int,
             old: str = "", new: str = "", kind: RewriteKind = "retitle",
             ) -> BlockRewrite:
    """A row of a step from position `low` to `high`, where a copy is as of
    `high`."""
    return BlockRewrite(before, after, old, new, kind, seq_of(low),
                        seq_of(high), seq_of(high) if kind == "inline"
                        else None)
