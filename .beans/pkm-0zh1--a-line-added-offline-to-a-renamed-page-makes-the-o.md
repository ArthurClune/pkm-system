---
# pkm-0zh1
title: A line added offline to a renamed page makes the old page again
status: in-progress
type: bug
priority: normal
created_at: 2026-12-30T12:25:51Z
updated_at: 2026-12-30T12:47:45Z
---

A device adds a top-level line to page A, or moves a block onto it, while offline. Another device renames A to B meanwhile. When the first device syncs, page A exists again, holding only that line, and B never gets it. If B was deleted since, A comes back all the same. A new line that links [[A]] makes A again, empty.

Expected: the line goes on B, or to the daily note when B is gone, as for a page deleted since; the link reads [[B]].

## Cause

A create's or move's page_title is looked up as sent (ops_apply._resolve_page), and only deletes are recorded with a place in the journal (page_deletions). Nothing says that the title's page was renamed.

One record of page renames serves this with pkm-tjfz, pkm-7h9s and pkm-qyw6. Design: docs/superpowers/specs/2026-12-30-page-rename-record-design.md
