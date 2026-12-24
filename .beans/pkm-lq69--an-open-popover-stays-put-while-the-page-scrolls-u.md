---
# pkm-lq69
title: An open popover stays put while the page scrolls under it
status: todo
type: bug
priority: normal
created_at: 2026-12-24T15:05:36Z
updated_at: 2026-12-24T15:34:32Z
---

Open any anchored popover (a todo's topic or date on the Todos page, a block's references, a file card's popover) and scroll the page. The popover stays where it was in the window while its button or badge scrolls away, so it ends up beside something else.

Measured on the Todos page: with the topic picker open, scrolling 200px moved the button from y 23 to y -177, and the dialog stayed at y 59.

## Cause

`Popover.tsx` is `position: fixed`. It is placed from the anchor's coordinates at the moment of opening, and again only when a declared value changes, the visual viewport resizes, or a pan of it hides the text field being typed in. `useDismiss` listens for an outside `mousedown` and Escape, not for a scroll. So this holds for every user of `Popover`.

## To decide

- Close on a page scroll, or follow the anchor. Following needs the anchor element rather than its coordinates.
- A scroll inside the popover must do neither. Nor may the scroll iOS makes to show a focused field as its keyboard opens: closing then would make "New topic" unusable on an iPad.
- `Popover` must still not drift on a cosmetic re-render (docs/architecture/frontend.md, "Popovers and menus").

- [ ] Choose the behaviour
- [ ] Apply it in `Popover`, not in each caller
- [ ] Check on an iPad with the on-screen keyboard open
