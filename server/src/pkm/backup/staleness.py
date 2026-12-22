# pattern: Functional Core
"""When a nightly backup job counts as stopped."""
from __future__ import annotations

from typing import Final, Literal, get_args

BackupJob = Literal["backup", "icloud-backup"]
BACKUP_JOBS: Final[tuple[BackupJob, ...]] = get_args(BackupJob)

# Both jobs run once a night, so this is past the second missed run, plus a
# few hours for a Mac that was asleep to wake and catch up.
STALE_AFTER_MS: Final = 54 * 60 * 60 * 1000

_MAX_DIGITS = 15


def parse_success(text: str) -> int | None:
    """The epoch-ms time in a success record, or None if it holds none."""
    digits = text.strip()
    if not digits.isascii() or not digits.isdigit() or len(digits) > _MAX_DIGITS:
        return None
    return int(digits)


def is_stale(last_success: int | None, now: int) -> bool:
    return last_success is None or now - last_success > STALE_AFTER_MS
