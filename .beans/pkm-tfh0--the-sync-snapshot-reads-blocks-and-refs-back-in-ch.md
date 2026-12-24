---
# pkm-tfh0
title: The sync snapshot reads blocks and refs back in chunks by uid
status: completed
type: task
priority: normal
created_at: 2026-12-24T13:12:37Z
updated_at: 2026-12-24T13:29:22Z
---

snapshot_payload lists every uid, then fetches blocks and refs in chunks by uid. Reading both tables once in uid order gives the same bytes, and about 145 ms less server time on a real-sized database. Compression stays as it is: it cuts the body from 18 MB to 5.

- [x] Read each table once, inside the same read transaction
- [x] Byte-identical JSON on the fixture and on a real-sized database

## Summary of Changes

- `_all_blocks` reads refs once and blocks once, in uid order, inside `snapshot_payload`'s read transaction. The changes feed keeps its chunked reads.
- `_sync_block` and `_add_refs` map rows to the payload for both.
- The JSON is byte-identical on the perf fixture and on a real-sized database, and so are 41 changes windows on each.
- Building the payload takes 433 ms instead of 552 on a real-sized database. On the fixture the statements fall from 216 to 9 and vm_steps_k from 1706 to 758.
- full_scans for sync/snapshot rises from 2 to 3, because refs is now read whole. The perf gate reports that as a regression until its baseline is recorded again.
