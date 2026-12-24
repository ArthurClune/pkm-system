---
# pkm-c8ft
title: The perf gate does not count scans of a whole index
status: completed
type: bug
priority: normal
created_at: 2026-12-24T13:12:37Z
updated_at: 2026-12-24T13:39:54Z
---

full_scans in server/tooling/perfcheck/sqlplan.py skips every plan row containing ' USING ', so a scan of a whole index is not counted. Nor is a search on 'parent_uid IS NULL' that visits every top-level block. That is why the slow query/records plans were never flagged.

- [x] Count whole-index scans as their own metric
- [x] Show that it flags the old query/records plans, or say which part it cannot see and why

## Summary of Changes

- `index_scans` (`sqlplan.py`, `backend.py`) counts plan rows that read a whole index, as an exact metric beside full_scans.
- `aliases` now sees a table inside `JOIN (refs r JOIN ...)`. Without that, the old query/records scan stayed uncounted under the new metric too.
- Tests cover both, and pin that a SEARCH is never an index scan. `docs/architecture/checks.md` § Performance gate states what the counts cannot see.

What the gate sees of the two old query/records faults, each put back alone (fixture, fixed code: index_scans 0, vm_steps_k 113):

| Old SQL | index_scans | vm_steps_k |
|---|---|---|
| nested (refs JOIN pages) | 1 | 159 |
| parent_uid IS NULL without the + | 0 | 302 |

- The second plans as a SEARCH on idx_blocks_parent, so no scan count can see it. vm_steps_k rises for either, so bringing one back now fails the check once the lower count is in the baseline.
- Neither metric would have failed the check on the day the scenario was added: a new scenario's counts are recorded as they come. index_scans 1 would have been in the printed table for someone to notice.
- The frontend half's port (`web/tooling/perf/sqlcount.ts`) has no index_scans, but its `aliases` has the same parenthesised-join fix.
