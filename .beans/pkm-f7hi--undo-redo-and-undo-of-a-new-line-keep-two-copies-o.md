---
# pkm-f7hi
title: Undo, redo and undo of a new line keep two copies of another device's words
status: scrapped
type: bug
priority: low
created_at: 2026-12-28T00:39:08Z
updated_at: 2027-01-01T10:24:51Z
parent: pkm-1aqj
---

Observed: a new line is made here and another device writes in it. Undo, redo
and undo again leave two copies of the line on the daily note, both with the
other device's words.

Cause: the server's record of a block outlives it, so the line that the redo puts
back is still one that another client has written in: `made_by` stays null
(`when_created` in server/src/pkm/server/block_authors.py). The second undo asks
for a copy unless this client made all that goes, and the server keeps one once
more. It happens with every block of the step there, so it is not the cause of a
redo that leaves the other device's words out.

No words are lost. The rule is that a copy too many loses nothing
(docs/architecture/write-path.md, Block authors).

- [ ] Decide whether the second copy is worth avoiding: the record would have to
      say that the server has kept the first one

## Reasons for Scrapping

Accepted. Nothing is lost: a second copy of the same words after undo, redo and undo.

Decided with Arthur on 2027-01-01, in a pass over the open sync beans. Take it up again if it is seen in use.
