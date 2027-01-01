---
# pkm-rl7s
title: Clicking the assistant's text box with a trackpad scrolls the page on an iPad
status: completed
type: bug
created_at: 2027-01-01T12:55:04Z
updated_at: 2027-01-01T12:55:04Z
---

With a trackpad on an iPad, a click in the assistant's text box still scrolls the page behind it, on any page. The fix in pkm-693u was tested with finger taps only.

- [x] Reproduce with a pointer click in the simulator
- [x] The browser never focuses the box by itself
- [x] Check builds from before the recent changes
- [x] Verify with taps and clicks, in Safari and in the installed app

## Summary of Changes

Symptom: the page jumps down (1500 to 2269 on a 13-inch iPad) when the assistant's box is clicked with a trackpad. It does not happen on every click.

Cause: pkm-693u focused the box with preventScroll on mousedown. On a pointer click iOS can focus the field before the page hears mousedown, and then scrolls the page to centre it.

Fix: on iOS the box takes no pointer events until it has the focus. The press goes to its wrapper, whose click focuses the box with preventScroll. The rule is in frontend.md § iOS and phone behaviour. A press on one of the panel's buttons now leaves the focus in the box: losing it closed the keyboard, and the panel moved from under the press.

Measured in the simulator: with the earlier fix, 3 of 4 clicks and 0 of 4 taps scrolled the page. With this one, 0 of 20 clicks and 0 of 4 taps did. Builds from 2026-11-27 and 2026-12-24 scroll on a click too, so no recent change to the app brought it in.

Cost: on iOS, the press that gives the box the focus does not place the caret in text already there. The next press does.
