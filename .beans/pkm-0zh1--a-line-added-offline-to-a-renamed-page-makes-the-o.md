---
# pkm-0zh1
title: A line added offline to a renamed page makes the old page again
status: in-progress
type: bug
priority: normal
created_at: 2026-12-30T12:25:51Z
updated_at: 2027-01-01T03:30:03Z
---

A device adds a top-level line to page A, or moves a block onto it, while offline. Another device renames A to B meanwhile. When the first device syncs, page A exists again, holding only that line, and B never gets it. If B was deleted since, A comes back all the same. A new line that links [[A]] makes A again, empty.

Expected: the line goes on B, or to the daily note when B is gone, as for a page deleted since; the link reads [[B]].

## Cause

A create's or move's page_title is looked up as sent (ops_apply._resolve_page), and only deletes are recorded with a place in the journal (page_deletions). Nothing says that the title's page was renamed.

One record of page renames serves this with pkm-tjfz, pkm-7h9s and pkm-qyw6. Design: docs/superpowers/specs/2026-12-30-page-rename-record-design.md

## Summary of Changes

**Seen as:** an offline device syncs, and a page that was renamed is back under
its old title, holding only the line added or moved there offline.

**Cause:** the `page_title` of a create or move was looked up as sent, and only
deletes were on record.

**Fix:** a `page_title` is followed through the renames, merges and deletes since
the batch's `seen_seq`. The line lands on the renamed page. If that page was
deleted since, a new line goes to the daily note and a moved block stays where it
was, both reported as `page_deleted`. A batch with no `seen_seq` still makes the
old page.

**The rule:** `docs/architecture/write-path.md`, Where a title went, with the
table for each op under the same name in `contracts/write-path.md`.
