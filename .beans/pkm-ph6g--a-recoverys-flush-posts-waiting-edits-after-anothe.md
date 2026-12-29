---
# pkm-ph6g
title: A recovery's flush posts waiting edits after another edit was refused
status: in-progress
type: bug
created_at: 2026-12-29T16:51:58Z
updated_at: 2026-12-29T16:51:58Z
---

The queue property fails now and then with
"barrier: leased lane q-2 posted while poison held".

A recovery's flush posts each stored batch through `deliverLeased`, which
first posts the in-memory lane entries that batch follows. It asks whether
`poison` is held only once all of those are out. When an earlier POST is
refused while the first of two lane entries is out, `poison` is claimed and
the second lane entry is posted all the same.

`docs/architecture/contracts/sync-recovery.md` already says that this flush
asks about `poison` with the lane entries ahead included, so the code is what
is wrong. A blocking flush does not stop for the claim, and stays so.

- [x] the shrunk example as a unit test beside `deliverLeased`'s others
- [x] ask before each lane entry, not only after the last
- [x] a queue teeth mutant for the check
