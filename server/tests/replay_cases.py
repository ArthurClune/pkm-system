"""The replay of rows a test writes down, as the shell runs one from the
database: the walk from a base hash, then the replay or the decision."""
from __future__ import annotations

from collections.abc import Callable, Sequence
from typing import NamedTuple

from pkm.contracts.ops import Sha256Hex, text_hash
from pkm.server.replay_core import (BlockRewrite, Ownership, RewriteHistory,
                                    SentText, TextEditOutcome,
                                    classify_text_edit, replay)


class RowsReplayed(NamedTuple):
    """The text a replay made, and the hash its walk ended at."""
    text: str | None
    end: Sha256Hex


def replay_rows(text: str, base_hash: Sha256Hex,
                rows: Sequence[BlockRewrite],
                canonical: Callable[[str], str],
                current: Sha256Hex | None = None) -> RowsReplayed:
    """`rows`, newest first, replayed onto an edit hashed on `base_hash`."""
    walk = RewriteHistory(rows).walk_to(base_hash, current)
    return RowsReplayed(replay(text, walk, canonical).text, walk.end)


def classify(text: str, base_hash: Sha256Hex, current_text: str,
             rows: Sequence[BlockRewrite] | RewriteHistory,
             canonical: Callable[[str], str],
             allowance: int | None = None) -> TextEditOutcome:
    """Where an edit that links no deleted title lands."""
    history = (rows if isinstance(rows, RewriteHistory)
               else RewriteHistory(rows))
    return classify_text_edit(
        SentText(text, text), Ownership(),
        history.walk_to(base_hash, text_hash(current_text)), current_text,
        canonical, allowance)
