# pattern: Imperative Shell
"""Whether the nightly backup jobs are still succeeding."""
from __future__ import annotations

from fastapi import APIRouter, Depends

from pkm.backup.staleness import BACKUP_JOBS, is_stale
from pkm.backup.success import last_success
from pkm.contracts.responses import BackupJobStatus, BackupStatusPayload
from pkm.server.auth import require_auth
from pkm.server.clock import now_ms
from pkm.server.config import Config
from pkm.server.db import get_config

router = APIRouter(dependencies=[Depends(require_auth)])


@router.get("/api/backup-status", response_model=BackupStatusPayload)
def backup_status(config: Config = Depends(get_config),
                  now: int = Depends(now_ms)) -> BackupStatusPayload:
    """When each backup job last succeeded; no jobs without a backups
    directory."""
    backups = config.backups_dir
    if not backups.is_dir():
        return BackupStatusPayload(jobs=[])
    jobs = []
    for job in BACKUP_JOBS:
        last = last_success(backups, job)
        jobs.append(BackupJobStatus(job=job, last_success=last,
                                    stale=is_stale(last, now)))
    return BackupStatusPayload(jobs=jobs)
