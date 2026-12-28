---
# pkm-eca8
title: A redo can delete a line that another device moved to another page, with no copy
status: todo
type: bug
priority: high
created_at: 2026-12-28T02:11:41Z
updated_at: 2026-12-28T15:11:58Z
parent: pkm-1aqj
---

Observed: another device's line, with that device's words, is gone from the
page it was moved to, and no copy is on the daily note. The undo property found
it once in about 40 million examples (seed -2074541656).

1. This tab makes a line N. Another device puts "tea" under it.
2. This tab deletes "tea" and undoes that. Another device puts "milk" under
   "tea".
3. This tab undoes the making of N. Before the server gets that delete,
   another device moves "tea", with "milk", to another page.
4. This tab redoes the making of N and then the delete of "tea".

## When words are lost

Run in Chromium, with a second client posting to `/api/ops`. "Lost" means that
a search finds the words on no page, the daily note included. "Branch" is
`fix/undo-old-text` at ce7ab3ea, "main" is 2f99b18d, before that branch.

The steps above:

| When the move reaches the server | Branch | Main |
|---|---|---|
| While the undo of N is held for 2 s | lost | lost |
| The same, in a second tab | lost | lost |
| Undo made offline, the move meanwhile, redo after reconnecting | lost | lost |
| Undo and redo both offline | lost | lost |
| This tab saw the move before the undo | copy kept | lost |
| Fast link, 0 or 10 ms after the first of two undo presses | copy kept | lost |
| Fast link, 30 ms after | lost | lost |
| Fast link, 60, 100 or 200 ms after | copy kept | lost |

The times are rough: other suites shared the machine.

A shorter form: delete a line, undo, the other device changes it, redo.

| What the other device did after the undo | Branch | Main |
|---|---|---|
| Added a child, then moved the line to another page | copy kept | lost |
| Moved it, then added a child there | copy kept | lost |
| Moved it, then changed its text | copy kept | lost |
| Added a child and did not move it | copy kept | lost |
| Moved it, then added a child, after the redo was sent | copy kept | copy kept |
| Only moved it | gone, no copy | gone, no copy |

The last row is not counted as a loss: it holds only what the user had deleted
and asked to delete again.

So the branch needs all of the longer steps and a move in the time before the
server gets the undo of N. That is the delay of the link, or the whole time
offline. Main needs no slow link and no timing.

## Cause

The redo of N also puts back what the undo found under it, so it sends creates
for "tea" and "milk". They are on the other page. Online the server refuses the
whole redo (400, "uid already exists"), and the tab shows "Server rejected a
change". The tab still counts "tea" and "milk" as put back: `forRedo` in
web/src/outline/ownText.ts takes a text that a replay put back as own, whoever
wrote it. The next redo hashes "tea" as holding just that. The server has the
same on the other page, so the delete goes ahead there with no copy.

In these lost cases N is not restored on the branch either, since the redo is
refused whole. Its text goes to the daily note. Main puts N back.

## Ways to close it

| Way | Closes | Cost |
|---|---|---|
| A delete names the page it was planned on, and the server keeps a copy when the block is on another | all of it | a new field on the op, the server's judge, the replica and old clients |
| When a replay is refused, the tab takes back what it noted as put back: for each block that the replay creates, the own-text record from before it is restored, unless something changed it since. About ten lines in `send` in web/src/outline/undoManager.ts | redo online. Tried once each: the 2 s hold, a second tab, undo offline, and 30 ms | does not cover undo and redo both offline, where no refusal has come yet when the next redo is made. No unit test or mutant yet |
| A redo never counts another device's words as own | all of it | a copy that nobody needs each time a line older than the page load is deleted, undone and deleted again |
| The same, only where the page that was read lacks the block | a part: not while the creates wait, and not in an open outline | a few copies that nobody needs |

The first is for the sync design review (pkm-xqld).

- [ ] Decide which way
- [ ] A failing test for the steps above, at the server or in
      web/src/outline/undoDelete.test.ts
- [ ] A scene in the undo property that reaches it in a normal run, with a floor
      and a mutant
- [ ] The rows for a block that another device moved away, in
      docs/architecture/contracts/frontend-editor.md

## Decided

Arthur, 2026-12-28: none of the four. The server records which client made each block and whether another has written in it since, and an undo's or redo's delete asks it to keep a copy unless all of that is this tab's. The delete then need not name its page, and the tab's own record (ownText.ts) goes. Design: docs/superpowers/specs/2026-12-28-block-authors-design.md, whose details he has still to approve.
