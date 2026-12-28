# pattern: Functional Core
"""Whose words a block holds, as far as an undo's or redo's delete asks
(docs/architecture/contracts/write-path.md § Block authors)."""
from __future__ import annotations

from collections.abc import Iterable
from dataclasses import dataclass

from pkm.contracts.ops import ClientId, CopyUnless


@dataclass(frozen=True)
class Authors:
    """`made_by` first created the block and `placed_by` last did, each only
    while no other client has written in it since; None is nobody."""
    made_by: ClientId | None
    placed_by: ClientId | None


NOBODY = Authors(None, None)


@dataclass(frozen=True)
class Held:
    """What a block holds before an op writes in it."""
    text: str
    authors: Authors


def when_created(before: Authors | None, client_id: ClientId) -> Authors:
    """`before` is None for a uid that never was a block. One that was is
    put back, by an undo or a redo."""
    if before is None:
        return Authors(client_id, client_id)
    return Authors(_kept(before.made_by, client_id), client_id)


def when_written(before: Authors, client_id: ClientId) -> Authors:
    return Authors(_kept(before.made_by, client_id),
                   _kept(before.placed_by, client_id))


def _kept(author: ClientId | None, client_id: ClientId) -> ClientId | None:
    return author if author == client_id else None


def are_all_from(unless: CopyUnless, blocks: Iterable[Authors],
                 client_id: ClientId) -> bool:
    """Whether a delete that sends `unless` takes the client's own words
    alone, so that no copy is kept."""
    return all((b.made_by if unless == "made_here" else b.placed_by)
               == client_id for b in blocks)
