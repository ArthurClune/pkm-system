---
# pkm-mfhf
title: At the foot of the window the / menu opens off screen, and on a phone the keyboard bar hides the line
status: todo
type: bug
created_at: 2026-12-23T13:06:33Z
updated_at: 2026-12-23T13:06:33Z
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

- [ ] The completion menu is on screen wherever the block is
- [ ] On a phone the line being edited stays above the keyboard bar
- [ ] Browser tests pin both, beside `web/e2e/todo-picker-position.spec.ts`
