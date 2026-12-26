---
# pkm-lq69
title: An open popover stays put while the page scrolls under it
status: completed
type: bug
priority: normal
created_at: 2026-12-24T15:05:36Z
updated_at: 2026-12-26T22:02:44Z
---

Open any anchored popover (a todo's topic or date on the Todos page, a block's references, a file card's popover) and scroll the page. The popover stays where it was in the window while its button or badge scrolls away, so it ends up beside something else.

Measured on the Todos page: with the topic picker open, scrolling 200px moved the button from y 23 to y -177, and the dialog stayed at y 59.

## Cause

`Popover.tsx` is `position: fixed`. It is placed from the anchor's coordinates at the moment of opening, and again only when a declared value changes, the visual viewport resizes, or a pan of it hides the text field being typed in. `useDismiss` listens for an outside `mousedown` and Escape, not for a scroll. So this holds for every user of `Popover`.

## To decide

- Close on a page scroll, or follow the anchor. Following needs the anchor element rather than its coordinates.
- A scroll inside the popover must do neither. Nor may the scroll iOS makes to show a focused field as its keyboard opens: closing then would make "New topic" unusable on an iPad.
- `Popover` must still not drift on a cosmetic re-render (docs/architecture/frontend.md, "Popovers and menus").

- [x] Choose the behaviour: it follows its button
- [x] Apply it in `Popover`, not in each caller
- The check on an iPad with the on-screen keyboard open is under Summary of Changes

## Summary of Changes

**Symptom.** With a todo's topic or date, a block's references or a file card's
popover open, scrolling the page left the popover where it was in the window,
beside something else.

**Cause.** `Popover` was given the coordinates its anchor had on opening, so it
could not know that the anchor had moved.

**Fix.** Callers pass the anchor element, and `Popover` listens for scrolls in
the capture phase, so that a sidebar's own scroll counts, and places itself at
most once a frame. It follows; it never closes, since closing could lose typed
text and iOS scrolls the page as its keyboard opens. With its anchor out of
sight it waits at the window's edge, and with its anchor off the page it stays.

Two things changed with it. Every popover now goes above its anchor where it
does not fit under it: a references popover used to be clamped over its badge,
and could not have been seen to follow it. And a file card's popover opens under
its badge, not at the pointer.

Above its anchor a popover is held by its `bottom`, so that an image loading in it
does not open a gap, and its height is limited to what there is on its side. A
resize of the window places it again too. It is measured from the window's left
edge, since a fixed box is no wider than what is right of it: measured where it
stood, one near the right edge slid left and re-wrapped with each scroll.

Rule: docs/architecture/frontend.md, "Popovers and menus". Tests:
`web/e2e/popover-follow.spec.ts` and `web/src/Popover.test.tsx`.

**Still to check on a real iPad**, since the on-screen keyboard cannot be
simulated: on the Todos page open a topic low on the screen and tap "New topic";
as the keyboard comes the field must stay in sight and keep its text while you
type, and as you scroll with the keyboard up. The same with a due date.
