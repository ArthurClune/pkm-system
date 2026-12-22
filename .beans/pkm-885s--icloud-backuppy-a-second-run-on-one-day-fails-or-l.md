---
# pkm-885s
title: 'icloud_backup.py: a second run on one day fails or leaves a stale database copy'
status: completed
type: bug
created_at: 2026-12-22T17:20:01Z
updated_at: 2026-12-22T17:20:01Z
---

Running the iCloud job by hand on a day it has already run could go wrong in two ways.

- `main snapshot (D) is not older than today (D); clock went backwards?`, exit 1: main carried today's date, either because that day's run created it or because a run after a gap longer than --keep-days folded today's incremental into it.
- `db copied=0`: `mirror_db` skipped a snapshot whose size matched, and SQLite snapshots taken an hour apart often match, so iCloud kept the earlier one.

## Summary of Changes

A main dated today is accepted, and the rerun's incremental holds what changed since; only a newer main is refused. Today's snapshot is always recopied.
