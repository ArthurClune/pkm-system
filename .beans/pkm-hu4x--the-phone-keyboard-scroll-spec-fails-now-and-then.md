---
# pkm-hu4x
title: The phone keyboard scroll spec fails now and then
status: completed
type: bug
priority: normal
created_at: 2026-12-29T19:45:54Z
updated_at: 2027-01-01T12:47:31Z
---

The spec `web/e2e/phone-keyboard.spec.ts` fails in some runs.

- "stays there on an edit from elsewhere, and is back on typing": the scroll position is 1393 where 100 is expected. 11 of 180 runs on a build of ce15e029, 13 of 180 on a later build, so it is older than the work that found it.
- "stays there on a resize": failed 7 of 30 in one run, and in neither run of 180. Not seen on the older build.

The cause has not been looked for. It may be a race in the product (the page scrolls back to the caret after the reader has moved away) and not only in the test, so look at the product first.

- [x] Reproduce with `--repeat-each` on one worker and find what moves the page
- [x] Fix it with a test that fails without the fix

## Summary of Changes

Symptom: with the phone key bar up, a reader who scrolls away from the line just as the keyboard comes up is put back at the line (the spec: scroll position 1393 where 100 is expected).

Cause: a fault in the product. On a resize of the visual viewport, `useEditorPlacement` judged in the listener that the line was in sight, and scrolled to it in the render it asked for. React gives a resize the priority of a scroll, so that render is a later task: some milliseconds as a rule, longer when the page is busy. A scroll in between was undone. Every traced failure had this order: resize, the reader's scroll, the app's `scrollIntoView`. The spec opens the keyboard and scrolls away at once in its `beforeEach`, so both of its tests could meet it.

Fix: the listener renders at once (`flushSync`), so the line is judged and scrolled to within the event. It is added anew when `followLine` changes, which keeps it after the key bar's own listener.

Test: "stays there when it was while the keyboard came up" sends the resize and scrolls in one script. It failed 10 of 10 without the fix, at 1393. With it, the whole spec passed 180 times over (1980 tests).

Rule: docs/architecture/frontend-editor.md, "Popups beside the block".

Another cause of the same symptom has its own bean, pkm-krdx: a remote indent of the block being edited.
