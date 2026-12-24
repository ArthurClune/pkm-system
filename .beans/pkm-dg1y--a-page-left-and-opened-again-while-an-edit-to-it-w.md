---
# pkm-dg1y
title: A page left and opened again while an edit to it waits shows another device's old text
status: completed
type: bug
priority: normal
created_at: 2026-12-23T22:46:49Z
updated_at: 2026-12-24T00:14:07Z
parent: pkm-1aqj
---

## Symptom

Edit a page and leave it before the edit reaches the server. Another device changes a different block. Open the page again while the edit still waits: the page shows the old text of that block until the edit is delivered. An edit to it there, or a tick in the todo list, starts from the old text and puts the old words back, and the other device's words survive only as a conflict copy.

## Cause

An undelivered write keeps the page's session after its outline goes, but only a mounted outline puts other devices' edits on the tree. `transitionOutline` still took that tree to be newer than any read, so it put the new read off until the write settled.

## Rule

`docs/architecture/frontend-editor.md` § Reading a page while a write to it waits; the cases are in `contracts/frontend-editor.md` § Per-title outline sessions.

- [x] Reproduce with the real view, session and write path
- [x] A page opened again is read from the replica, which holds the waiting writes
- [x] A write that lands while a journal's read is out is not lost from the day
- [x] Undo from another page still plans from this tab's own waiting edits
- [x] Property floor and mutants, browser spec, architecture docs

## Summary of Changes

- `OutlineState.tree` goes `behind` when the page's last outline goes, and only a `current` tree puts a read off. A read the session starts itself, with no outline mounted, leaves it `behind`.
- `captureActiveOutlineReads` reads a day again when a write to it settled while the journal's request was out.
- The page-read property covers a page opened again, with another device creating, moving, deleting and editing at any point.

Not covered: a tick in a list while the page stays closed still starts from the tree as it was left.
