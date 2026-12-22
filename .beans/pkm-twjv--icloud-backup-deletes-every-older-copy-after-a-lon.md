---
# pkm-twjv
title: iCloud backup deletes every older copy after a long gap
status: completed
type: bug
created_at: 2026-12-22T18:32:02Z
updated_at: 2026-12-22T18:32:02Z
---

The iCloud job kept 30 days of copies by age. The first run after a gap longer than that printed `pruned=14` and `folded=...` with every earlier date, and left one database copy and one data snapshot in iCloud.

## Summary of Changes

`--keep-days` is now `--keep-copies` (30). `mirror_db` keeps the newest 30 database snapshots across the local and iCloud folders, and `DataMirror.fold` keeps 30 restorable days, whatever their age. The plist template changed, so the job needs `install.sh` after `update.sh`. The rule is in deploy/README.md § Off-machine copy: iCloud Drive.
