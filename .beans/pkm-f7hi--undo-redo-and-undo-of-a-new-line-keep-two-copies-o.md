---
# pkm-f7hi
title: Undo, redo and undo of a new line keep two copies of another device's words
status: todo
type: bug
priority: low
created_at: 2026-12-28T00:39:08Z
updated_at: 2026-12-28T00:39:08Z
parent: pkm-1aqj
---

Observed: a new line is made here and another device writes in it. Undo, redo
and undo again leave two copies of the line on the daily note, both with the
other device's words.

Cause: the redo puts the line back with those words, as a replay (`asReplay` in
web/src/outline/ownWrites.ts), so they still count as another device's. The
second undo hashes the line as holding this tab's own text, and the server
keeps a copy once more. It happens with every block of the step there, so it
is not the cause of a redo that leaves the other device's words out.

No words are lost. The rule is that a copy too many loses nothing
(docs/architecture/frontend-editor.md, The undo history).

- [ ] Decide whether the second copy is worth avoiding: the tab would have to
      know that the server has kept the first one
