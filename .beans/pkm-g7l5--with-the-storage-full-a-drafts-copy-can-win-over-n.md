---
# pkm-g7l5
title: With the storage full, a draft's copy can win over newer text on its line
status: scrapped
type: bug
priority: low
created_at: 2026-12-29T22:33:09Z
updated_at: 2027-01-01T10:24:51Z
---

With the browser storage full at a flush, the batch gets no copy and the entry of the draft it came from stands in for it. That entry has an id of its own and is put back after every batch. So in a few cases, each of which also needs the page to be killed before the edits are sent, an older text of the line is applied last:

- the batch was stored, and the newer text had put the line back to what the draft started from: the older text applies with no conflict copy
- two flushes found no room and a third did: the third is put back, then the first
- the batch was not stored either (its write to the replica failed), and a newer one was stored with no copy: the newer, then the older
- a split or a delete was stored: its words can show twice

Except in the first case the newer text is kept, in the line or in a conflict copy. The cases are listed in docs/architecture/contracts/sync-recovery.md, "What the copy does not cover".

A direction to look at, not yet checked: give the batch the id of the draft it takes in. Its entry would then overwrite the draft's in one write, so there is no moment between two writes, and a draft put back for a batch that has a row or was acked would be left out by its id, as a batch is. The place of a stand-in among the batches needs its own rule.

- [ ] Decide whether one id for a draft and its batch holds in every flush, the split and delete ones included
- [ ] Fix, with the property judging drafts by the order rule as well as batches
- [ ] Take the cases out of the contract

## Reasons for Scrapping

Accepted, knowing that an older text can win over a newer one. It takes full browser storage at a flush and the app killed before the edits are sent. docs/architecture/contracts/sync-recovery.md, What the copy does not cover, has the cases.

Decided with Arthur on 2027-01-01, in a pass over the open sync beans. Take it up again if it is seen in use.
