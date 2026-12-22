---
# pkm-2j0d
title: Warn in the app when nightly backups stop
status: in-progress
type: feature
created_at: 2026-12-22T17:20:01Z
updated_at: 2026-12-22T17:20:01Z
---

Nothing reports a backup job that has stopped: launchd does not load a job whose Login Items switch is off, and the server runs on without it.

Spec: docs/superpowers/specs/2026-12-22-backup-staleness-design.md
Plan: docs/superpowers/plans/2026-12-22-backup-warning.md

- [x] Success record written by both jobs
- [x] GET /api/backup-status
- [x] Banner in the app
- [x] Docs
- [ ] Gates (server, pnpm verify, perf) and a look at the running app
