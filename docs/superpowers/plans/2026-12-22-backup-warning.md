# Backup warning implementation plan

**Goal:** the app says so when a backup job has not succeeded for two nights.

**Architecture:** each job writes the time of its last complete success under
`backups/last-success/`. `GET /api/backup-status` reads those files and judges
staleness against the server's clock. `BackupNotice` in the banner stack shows
what the route reports.

**Spec:** docs/superpowers/specs/2026-12-22-backup-staleness-design.md

## Constraints

- `deploy/icloud_backup.py` stays stdlib-only and runs on the system python.
- Stale means no success for 54 hours: past the second missed 03:30 run, with
  the early morning for a Mac that was asleep to catch up.
- No backups directory means no jobs reported, so no warning.

## Review focus

- A record that is missing, empty or not a number reads as never succeeded.
- A record in the future (clock moved back) is not stale.
- A partial iCloud run, or a local run that fails after its snapshot, leaves
  the previous record.
- A failed or offline check keeps what the last good check said.
- A tab woken after hours away checks again without waiting for the timer.

## Tasks

- [x] 1. `icloud_backup.py`: a second run on one day succeeds when main already
  carries today's date, and refreshes today's database copy.
- [x] 2. Success record: `pkm.backup.staleness` (Core: `BACKUP_JOBS`,
  `STALE_AFTER_MS`, `parse_success`, `is_stale`), `pkm.backup.success` (Shell:
  `record_success`, `last_success`), written by both jobs.
- [x] 3. `Config.backups_dir`, `GET /api/backup-status` →
  `BackupStatusPayload{jobs: [{job, last_success, stale}]}`, regen.
- [x] 4. `web/src/backupStatus.ts` (Core: `backupWarning(jobs)`),
  `components/BackupNotice.tsx`, mounted in `App`'s banner stack.
- [x] 5. Docs: API table row, import-export-and-backup.md, deploy/README.md.
