---
# pkm-1vmm
title: Faults that the web's property suites cannot see
status: completed
type: task
priority: normal
created_at: 2027-01-01T10:24:51Z
updated_at: 2027-01-02T01:34:57Z
---

Four places where a property passes over a fault, or never draws the case.

- [x] The hidden rule, for a line this browser moved out itself
- [x] Conflict noise, for a second copy under one header
- [x] The undo property, on a page that an outline shows
- [x] The delete-wins check, for a block that ever held a `((ref))`

## The hidden rule passes over a line this browser moved out itself

The `hidden` rule of `web/src/props/sync/unstored.prop.ts` passes over a line that the batches a window names take away on their own (`mayBeMissing` in `web/src/props/sync/namedDelete.ts`). It judges by the server rows the replica has been given. Those do not hold a batch of this browser that was acked, or named by an earlier window, with its row still to come.

So if this browser itself moved a line out of a block, and then deleted the block in a later batch, a fault that dropped the first batch's effect would be passed over. The replica shows the line, rightly, today: unit tests confirm both halves. The text would be hidden for part of a long catch-up and not lost, and the checks at rest still ask for it.

- [x] Before the named ops, apply to the record the ops of this browser's batches that were acked or named earlier with a seq past the cursor
- [x] A scripted run with a mutant that drops such a batch's effect, caught by `hidden`

## The sync property does not see a needless copy under a conflict header already there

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

### Fix

Log each copy with its block and its batch in `server/tooling/proptest/sync_server.py`,
beside the log of headers, and judge those. That closes both. `edit_landings_dump.py`
had the same gap and counts the copies now.

- [x] the sync server logs each copy
- [x] `conflictNoise` judges copies, with a tooth for a second copy under one header

## The undo property covers a page that an outline shows

`web/src/props/outline/undo.prop.ts` replays edits only on a page that no
outline shows. There a replay reads the page first and is planned on that read.
With an outline open, a replay is planned on the session's tree, which changes
under it as writes are delivered and other devices' writes come in. Unit and
browser tests cover that path, and no property does.

- [x] The harness can have an outline session open for the page, and open or
      close it between steps
- [x] The same model judges the result (`undoModel.ts`), with a label and a
      floor for a replay on an open outline
- [x] A mutant that only an open outline shows is caught


Two rules of `outline/ownText.ts` are too rarely decisive on a page that no outline shows, and their mutants can survive the 20,000 examples of a mutant run. Both have unit tests.

- [x] Blocks under a deleted one are gone too. Its mutant survived 1 run of 6: "the blocks under a deleted one are taken to be there"
- [x] A second waiting undo that puts a block back goes on from the texts since the first. Its mutant starts the record again
- [x] A refused make or delete, which the harness does not refuse

## The delete-wins check is wide after a `((ref))`

In `web/src/props/sync/deleteWins.ts`, `sentTitles` allows any age for every write
of a block that ever had a `((ref))` (`hadRef`), not only for the write that had
it. No contract row is that wide. Add a tally beside `lentNamers`, so that its
share of the runs is known, then narrow it to the writes from the one with the
ref on.


## Results, all but the undo item

- **Conflict noise.** The sync server logs each copy with its block, batch, op and reason (`proptest_copies`), and the rule judges each by the edit that left it. In eleven runs of 2,100 examples, 9 to 22 had an overwritten copy under an older header, and 3 to 14 had one in a batch that writes its block twice. Both labels have a floor. Each case has a tooth that the old rule passes.
- **Delete wins.** Only the edits from the first one with a `((ref))` on have an open age. The suite never draws a `((ref))`, so the share of runs is 0 before and after. With one drawn now and then, on one seed, 16.0% of the runs had such an edit before and 15.2% after. Drawing it was not kept: in all those runs the check judges less. A tooth types one, and the old rule passes it.
- **Hidden.** A batch of this browser that was answered, or named by an earlier window, with its rows to come, is applied to the record first. No run of the suite draws the case, so its label has no floor. Two scripted runs reach it, and the mutant "answered forgotten" fails both.

No run found a fault in the app.

## Found by reading, and not seen by the hidden rule

A put-back can place a batch ahead of one whose POST is out. When that POST is answered, its batch leaves the queue, and its records lie after the waiting one's. The next window short of the head takes both off (`rewind("pending")`) and puts back only the waiting one: `freezeApplied` replays only batches that the window names and that are still queued. So the answered edit's text goes from view until its rows come. It is on the server and not lost.

Seen in a unit run on the replica: the line read "second", then its old text after a window short of the head, then "second" once its row came. `hidden` looks only at windows that name a queued batch, so it does not ask. A count in the suite met such a window in 0 of 4,200 examples.

## Results, the undo item

- **Drawn now.** Half the examples start with the page's outline open. It is opened and left between steps, through the real session and the real `queueAndShow`. Other devices' batches come at once or late. A refused write has the session read the page again through the real repair. `undoOutline.ts` keeps what the session should hold, and the run fails if the session holds anything else ("shown"). `undoModel.ts` judges the replays as before.
- **Reach**, the lowest share over 34 runs of 50,000: a replay on an open outline 38%, on a page just left with a write out 3%, a refused make 8%, a refused delete 2%, a refused move 2%. Each has a floor.
- **Only an open outline shows them.** "a replay is not shown in the open outline", "an open outline counts as not there" and "a page that its outline has just left counts as not there" survived 20,000 examples on two seeds when no outline was ever opened. As drawn, each was caught within 80.
- **The three weak spots.** `outline/ownText.ts` is gone, and the server's block authors do its work, so two of the mutants named above no longer exist. Today's are "a delete asks about the block alone, not those under it" and "an undo asks who put the block back". For the third, makes and deletes are refused now, and "one that makes or deletes a block counts as made when it is refused" is new. Over 20 seeds all of the suite's mutants were caught, the slowest after 1,188 of 20,000 examples.
- **Floors that went down.** Half the examples no longer read the page, so the labels of that read are rarer, and 37 floors were lowered to match. The rarest is "a move put on an answer that had it", in about 0.5% of the examples.
- **Left out.** An outline that still says "Loading…", and the order of blocks under another block.

No run found a fault in the app.
