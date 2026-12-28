---
# pkm-sg61
title: Nightly backup leaves -wal and -shm files, so restore refuses its snapshots
status: completed
type: bug
priority: normal
created_at: 2026-12-28T14:32:35Z
updated_at: 2026-12-28T14:41:53Z
---

Symptom: `error: restore refused: pkm-YYYY-MM-DD.sqlite3-wal, pkm-YYYY-MM-DD.sqlite3-shm beside the snapshot` for a snapshot the nightly job made. The `-wal`/`-shm` files of rotated snapshots also pile up in `backups/sqlite/`.

Cause: the job reopens its finished snapshot read-only for the markdown export. A read-only connection to a WAL-mode file leaves both files beside it on close. Rotation then unlinks only the snapshot.

- [x] The export opens the snapshot without creating the files
- [x] Rotation removes the files of the snapshots it deletes
- [x] The architecture doc states the rule

## Summary of Changes

- The export opens the finished snapshot with `immutable=1`, which creates no `-wal` or `-shm`, so a restore accepts it.
- Rotation deletes both files along with the snapshot they belong to.
- Snapshots made before this keep their files, and a restore still refuses them until the files are removed.
- The rule is in docs/architecture/import-export-and-backup.md § Backup job.
