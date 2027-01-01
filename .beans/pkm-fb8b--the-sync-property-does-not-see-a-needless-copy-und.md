---
# pkm-fb8b
title: The sync property does not see a needless copy under a conflict header already there
status: scrapped
type: bug
priority: low
created_at: 2027-01-01T03:54:24Z
updated_at: 2027-01-01T10:24:51Z
---

The web sync property's rule "conflict noise" (`web/src/props/sync/conflictNoise.ts`)
finds needless conflict copies by the conflict headers that the server makes. A
block has one header a day, and a second copy of its text goes under the header
already there. So once a block has any header that day, a later needless copy of it
is not judged, and the property passes.

The first header need not be for an overwritten text. Seen on the real server: after
a move of the block that could not be done, the server was made to keep a needless
copy and `conflictNoise` returned `[]`. Without the move it reported that copy.

The rule is also asked of a batch and not of an edit: a copy that is right at one
edit excuses a needless one at another edit of the same block in the same batch.

How often the suite draws either is not measured.

## Fix

Log each copy with its block and its batch in `server/tooling/proptest/sync_server.py`,
beside the log of headers, and judge those. That closes both. `edit_landings_dump.py`
had the same gap and counts the copies now.

- [ ] the sync server logs each copy
- [ ] `conflictNoise` judges copies, with a tooth for a second copy under one header

## Reasons for Scrapping

Merged into pkm-1vmm, which has its text.
