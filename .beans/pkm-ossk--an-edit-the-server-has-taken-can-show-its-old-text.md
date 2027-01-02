---
# pkm-ossk
title: An edit the server has taken can show its old text during a long catch-up
status: todo
type: bug
priority: deferred
created_at: 2027-01-02T00:33:09Z
updated_at: 2027-01-02T09:50:51Z
---

An edit that the server has taken can go from view for part of a long catch-up. Its line shows the text from before it, and then the edit's text again. No words are lost: the server has them.

Found by reading, and confirmed by a unit run on the replica. The random tests have not met it: 0 of 4,200 examples of the `unstored` suite had such a window.

## Steps

1. The user types edit A, and the page dies before A is stored. Only its local copy is left.
2. Another tab has stored edit B, on another line, and B's POST is out.
3. A is put back, ahead of B in the queue. Then B is answered and leaves the queue.
4. The browser is so far behind that it catches up in several windows. After one that stops short of B's row, B's line shows its old text.
5. The window with B's row brings B's text back.

What happens to text typed in that line meanwhile is not tested.

## Cause

`rewind("pending")` takes off every record from the oldest pending one on, and so an answered batch's too. `freezeApplied` replays only batches that the window names and that are still queued.

## To do

- [ ] Put an answered batch's effect back while its row is to come
- [ ] The `hidden` rule of `web/src/props/sync/unstored.prop.ts` asks about such a window too. It looks only at windows that name a queued batch. A scripted run, red before the fix
- [ ] What typing in the line meanwhile does

Deferred by Arthur on 2027-01-02.
