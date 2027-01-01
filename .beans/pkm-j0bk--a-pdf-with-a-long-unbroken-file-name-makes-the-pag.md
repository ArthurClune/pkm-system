---
# pkm-j0bk
title: A PDF with a long unbroken file name makes the page scroll sideways
status: completed
type: bug
priority: normal
created_at: 2027-01-01T11:36:46Z
updated_at: 2027-01-01T11:42:47Z
---

On an iPad, tapping into the assistant on the daily notes moves the whole page sideways. The document is wider than the window, because a day holds a PDF whose file name is one long word.

- [x] Reproduce with a failing test
- [x] Fix the footer, the plain link and the overlay's title
- [x] Verify

## Summary of Changes

Symptom: on an iPad, the assistant opens in the right place on the daily notes, and a tap in its text box moves the whole page sideways. Pages without such a PDF are fine.

Cause: `.pdf-download` is an `inline-block`, and a flex item in the viewer's footer. It inherited `overflow-wrap: break-word`, which leaves such a box as wide as its longest word, so the document was wider than the window. The assistant and the Journal were not at fault.

Fix: the name takes `overflow-wrap: anywhere`, in the full-screen viewer's title too, and the page count and buttons beside it keep their width. The rule is in styling.md § Layout invariants. `e2e/pdf.spec.ts` measures the page's width with such a name.

Checked in the iPad simulator's WebKit: no sideways room with the fix, and 996px with the old rule put back. The simulator has no on-screen keyboard.
