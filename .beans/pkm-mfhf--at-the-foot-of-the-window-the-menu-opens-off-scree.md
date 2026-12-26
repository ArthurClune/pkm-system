---
# pkm-mfhf
title: At the foot of the window the / menu opens off screen, and on a phone the keyboard bar hides the line
status: completed
type: bug
priority: normal
created_at: 2026-12-23T13:06:33Z
updated_at: 2026-12-26T20:20:26Z
---

Two faults with one setting: the block being edited is at the foot of the window, which is where writing down a long page keeps it. The browser scrolls only far enough to show the caret.

**Symptom 1: the `/` menu opens where it cannot be seen.** Typing `/` appears to do nothing, because the whole menu is below the window's edge. Enter still picks its first row.

**Symptom 2: on a phone the line being typed is hidden.** The bar of editing keys covers it, so you cannot see what you type.

**Reproduce.** On an empty page type about 45 lines, pressing Enter after each, then some words and ` /`. Measured in Chromium with no on-screen keyboard, in px from the window's top:

| Window | Line being edited | `.ac-popup` | `.keyboard-bar` |
|---|---|---|---|
| 1100 x 760 | 741 to 762 | 762 to 1066, all below the window | none |
| 390 x 844, iPhone user agent | 809 to 830, behind the bar | 830 to 1167, only its top edge in the window | 795 to 844 |

Not yet tried on a real phone with its keyboard up.

**Where.**

- Menu: `.ac-popup` in `web/src/styles.css` is always `top: 100%` of `.block-input-wrap`, and `web/src/components/AutocompletePopup.tsx` never measures. The `[[` and `#` lists are the same popup. `DatePickerPopup` in `web/src/components/DatePickerPopup.tsx` already solves this for the date picker: `visibleArea` and `placeUnderAnchor` put it above the block when it does not fit under it.
- Line: `.keyboard-bar` is `position: fixed` at the foot (`web/src/components/KeyboardBar.tsx`), and nothing tells the browser's scroll to the caret that the bar covers that strip.

- [x] The completion menu is on screen wherever the block is
- [x] On a phone the line being edited stays above the keyboard bar
- [x] Browser tests pin both, beside `web/e2e/todo-picker-position.spec.ts`

## Summary of Changes

**Symptom.** At the foot of the window, typing `/`, `[[` or `#` seemed to do
nothing: the list opened below the window's edge. On a phone the line being
typed was behind the bar of editing keys.

**Cause.** `.ac-popup` was always `top: 100%` of its block. And the browser
scrolls to a caret only until it is in the window, not knowing that the fixed
bar covers its foot.

**Fix.** The date picker's placement is now `placeByBlock`, which the completion
list uses too. The list is placed again on every render, stays on its side as it
is filtered, and is shortened where neither side has room. `useCaretAboveBar`
scrolls the caret's line clear of the bar after an edit or a resize of the
visual viewport, and `--keyboard-room` gives the page's end room for that.

`scroll-padding-bottom` was tried first. It works in Chromium and in desktop
WebKit. In the iPhone simulator (iOS 26.5) it changed nothing: the page did not
scroll to the caret at all, with it or without it.

Rule: docs/architecture/frontend-editor.md, "Popups beside the block". Tests:
`web/e2e/block-popup-position.spec.ts`.

**Still to check on a real iPhone**, since the on-screen keyboard cannot be
simulated: write at the end of a long page, by Enter and by letting a line wrap,
and see that the line stays just above the bar with no jump; type `/` there and
see the whole list above the line; scroll away while the keyboard is up and see
that the page stays where it was put.
