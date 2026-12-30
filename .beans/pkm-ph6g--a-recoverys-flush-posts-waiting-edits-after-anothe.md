---
# pkm-ph6g
title: A recovery's flush posts waiting edits after another edit was refused
status: completed
type: bug
priority: normal
created_at: 2026-12-29T16:51:58Z
updated_at: 2026-12-29T20:13:09Z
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

## Summary of Changes

**Symptom.** The queue property failed now and then with "leased lane posted while poison held" (in full, "barrier: leased lane q-2 posted while poison held"). In the app, a recovery could post a waiting edit after the server had refused another.

**Cause.** `deliverLeased` asked about `poison` once, after every in-memory lane entry ahead of its batch was out. A refusal that came while the first of two was out did not stop the second.

**Fix.** 9d7d97ba: it asks before each POST, a lane entry's or the batch's own. A blocking flush, which is Reset local data's, still does not ask.

**Rule.** `docs/architecture/sync-recovery.md` § A batch the server rejects (the guard on a preemptible flush), and `docs/architecture/contracts/sync-recovery.md` § The recovery barrier.
