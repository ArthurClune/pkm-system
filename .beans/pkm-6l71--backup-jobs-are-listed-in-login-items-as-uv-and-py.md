---
# pkm-6l71
title: Backup jobs are listed in Login Items as uv and python3
status: completed
type: bug
priority: normal
created_at: 2026-12-22T17:06:30Z
updated_at: 2026-12-22T17:16:24Z
---

System Settings lists a background job by its program's file name, so the two backup jobs appear as `uv` and `python3` and are easy to switch off by mistake. A job whose switch is off is not loaded at the next login, and nothing reports it: the server keeps running while no backup does (`launchctl list` shows only the server; the log has disposition `disallowed`).

Design: docs/superpowers/specs/2026-12-22-backup-staleness-design.md (this bean is the names and docs; the in-app warning is separate).

- [x] A launcher per job, named pkm-<job>
- [x] deploy/README.md: the switch, how to tell, how to restart
- [x] Server tests, pyrefly, ruff

## Summary of Changes

Each backup job starts through its own build of the launcher, `bin/pkm-backup` and `bin/pkm-icloud-backup`; `build.sh` signs each under its job's name. `install.sh` builds the missing ones and `update.sh` checks the source stamp of each. deploy/README.md § Keeping the backup jobs running has the switch and the recovery.
