---
# pkm-2j0d
title: Warn in the app when nightly backups stop
status: completed
type: feature
priority: normal
created_at: 2026-12-22T17:20:01Z
updated_at: 2026-12-22T18:26:15Z
---

Nothing reports a backup job that has stopped: launchd does not load a job whose Login Items switch is off, and the server runs on without it.

Spec: docs/superpowers/specs/2026-12-22-backup-staleness-design.md
Plan: docs/superpowers/plans/2026-12-22-backup-warning.md

- [x] Success record written by both jobs
- [x] GET /api/backup-status
- [x] Banner in the app
- [x] Docs
- [x] Gates (server, pnpm verify, perf) and a look at the running app

## Summary of Changes

Both backup jobs write `backups/last-success/<job>` as their last act. `GET /api/backup-status` judges the records (`STALE_AFTER_MS`), and `BackupNotice` shows "Backups have stopped" with the jobs that are behind. The rule is in docs/architecture/import-export-and-backup.md § Backup job. The check costs one request per page load, accepted and recorded in the frontend perf baseline.
