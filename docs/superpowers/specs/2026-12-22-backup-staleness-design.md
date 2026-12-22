# Backups that stop are noticed, and their jobs are named

## Why

A launchd job whose Login Items switch is off is not loaded at the next
login, and nothing says so: the server keeps running while the backups do
not. The switches for the two backup jobs are also labelled with the program
the job starts (`uv`, `python3`), so nothing ties them to PKM.

## Design

1. **Names.** Each backup job starts through its own copy of the launcher,
   `bin/pkm-backup` and `bin/pkm-icloud-backup`, because Login Items lists a
   job by its program's file name. `pkm-server.swift` does not change, since a
   change would give the server's binary a new identity and lose its grant.
2. **Success record.** Each job records the time as its last act, and only
   when the whole run succeeded, so a run that fails or is partial every night
   goes stale like one that never starts.
3. **Warning.** The server reports each job's last success and whether it is
   stale. The app shows a bar in the banner stack, on every device, naming the
   jobs that are behind and the setting to check. It appears after two missed
   nights, cannot be dismissed, and clears after the next good run. An open
   tab rechecks through the day. A server with no backups directory (dev, test)
   reports nothing.
4. **Docs.** `deploy/README.md` covers the switch, how to tell it is off, and
   how to restart the jobs.

## Approaches

- *Success record written by each job* (picked): local reads only, and covers
  partial failure.
- *Look at the newest backup files*: no job change, but it passes a run that
  failed after the snapshot, and reading the iCloud folder from the server can
  hang on a consent prompt or an evicted file.
- *A separate watchdog job*: another background item with the same switch.

## Order

Names and docs ship first, on their own branch, because the new binaries need
consent at the Mac's screen. The record and the warning follow.
