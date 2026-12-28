---
# pkm-eca8
title: A redo can delete a line that another device moved to another page, with no copy
status: todo
type: bug
priority: normal
created_at: 2026-12-28T02:11:41Z
updated_at: 2026-12-28T03:11:44Z
parent: pkm-1aqj
---

Observed: another device's line, with that device's words, is gone from the
page it was moved to, and no copy is on the daily note. Found by the undo
property, once in about 40 million examples (seed -2074541656).

1. This tab makes a line N. Another device puts "tea" under it.
2. This tab deletes "tea" and undoes that. Another device puts "milk" under
   "tea".
3. This tab undoes the making of N. Before the server gets that delete,
   another device moves "tea", with "milk", to another page.
4. This tab redoes the making of N and then the delete of "tea".

Cause: the redo in step 4 sends creates for "tea" and "milk", as it found them
in step 3. They exist on the other page, so the server inserts nothing
(`uid_taken` in server/src/pkm/server/ops_apply.py). This tab takes them for
put back: `forRedo` in web/src/outline/ownText.ts counts a text that a replay
put back as own, whoever wrote it. The next redo hashes "tea" as holding just
that. The hash is of what the server has, on the other page, so the delete goes
ahead there with no copy.

The tab cannot tell. Its view of the page has its own waiting creates put on,
and an open outline shows them too. From reading the code, the same steps lose
the words without any of the own-text rules, since the delete was hashed on what
the page showed.

| Way | Closes it | Cost |
|---|---|---|
| A delete names the page it was planned on, and the server keeps a copy when the block is on another | wholly | a new field on the op, the server's judge, the replica and old clients |
| A redo never counts another device's words as own | wholly | a copy that nobody needs each time a line older than the page load is deleted, undone and deleted again |
| The same, only where the page that was read lacks the block | in part: not while the creates wait, and not in an open outline | a few copies that nobody needs |

The first is for the sync design review (pkm-xqld).

- [ ] Decide which way
- [ ] A failing test for the steps above, at the server or in
      web/src/outline/undoDelete.test.ts
- [ ] The rows for a block that another device moved away, in
      docs/architecture/contracts/frontend-editor.md, and the undo property
