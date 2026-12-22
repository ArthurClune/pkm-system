# pattern: Imperative Shell
"""The success records: one file per backup job under
`<backups>/last-success/`, holding the epoch-ms time of its last complete run.
`deploy/icloud_backup.py` writes its own, since it cannot import this."""
from __future__ import annotations

import os
from pathlib import Path

from pkm.backup.staleness import BackupJob, parse_success


def _record(backups_dir: Path, job: BackupJob) -> Path:
    return backups_dir / "last-success" / job


def record_success(backups_dir: Path, job: BackupJob, at_ms: int) -> None:
    path = _record(backups_dir, job)
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(path.name + ".tmp")
    tmp.write_text(str(at_ms), encoding="ascii")
    os.replace(tmp, path)


def last_success(backups_dir: Path, job: BackupJob) -> int | None:
    try:
        return parse_success(_record(backups_dir, job).read_text("utf-8"))
    except (OSError, UnicodeDecodeError):
        return None
