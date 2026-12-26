---
# pkm-nm5f
title: A files drag that loses count holds the due strip still
status: scrapped
type: bug
priority: low
created_at: 2026-12-24T01:44:30Z
updated_at: 2026-12-26T19:50:03Z
parent: pkm-1aqj
---

## Symptom

Files are dragged over the outline, and the row under them is removed meanwhile, for example by another device. After the drag has left the window the due strip still stands still: a tick in it seems to do nothing. It lasts until a drop, a block drag or a reload.

Seen in a test with made-up events. What a browser sends to a removed row was not checked.

## Cause

`web/src/dnd/DndContext.tsx` ends a files drag when `dragenter` and `dragleave` balance. A `dragleave` sent to a row that has left the page is not heard, so the count never gets back to zero. `useStripHold` holds the strip as long as the context has a files drag.

## Likely fix

End a files drag on a mouse move with no button down, as the hold does for a press. No mouse events come during a native drag.

- [ ] A files drag ends when its last `dragleave` goes unheard


## Reasons for Scrapping

Arthur's ruling, 2026-12-26: needs the row under a files drag to be removed during the drag, and a drop, a block drag or a reload clears it.
