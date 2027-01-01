---
# pkm-wqut
title: The hidden rule passes over a line this browser moved out itself
status: scrapped
type: bug
priority: low
created_at: 2026-12-30T08:34:16Z
updated_at: 2027-01-01T10:24:51Z
---

The `hidden` rule of `web/src/props/sync/unstored.prop.ts` passes over a line that the batches a window names take away on their own (`mayBeMissing` in `web/src/props/sync/namedDelete.ts`). It judges by the server rows the replica has been given. Those do not hold a batch of this browser that was acked, or named by an earlier window, with its row still to come.

So if this browser itself moved a line out of a block, and then deleted the block in a later batch, a fault that dropped the first batch's effect would be passed over. The replica shows the line, rightly, today: unit tests confirm both halves. The text would be hidden for part of a long catch-up and not lost, and the checks at rest still ask for it.

- [ ] Before the named ops, apply to the record the ops of this browser's batches that were acked or named earlier with a seq past the cursor
- [ ] A scripted run with a mutant that drops such a batch's effect, caught by `hidden`

## Reasons for Scrapping

Merged into pkm-1vmm, which has its text.
