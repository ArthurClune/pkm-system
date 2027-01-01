---
# pkm-693u
title: Tapping the assistant's text box scrolls the page down on an iPad
status: completed
type: bug
priority: normal
created_at: 2027-01-01T11:59:22Z
updated_at: 2027-01-01T12:06:08Z
---

On every page, a tap in the assistant's text box scrolls the page behind it down by about half a window.

- [x] Reproduce with a real tap in the simulator
- [x] The box takes the focus without a scroll
- [x] The panel stays above the keyboard
- [x] Verify

## Summary of Changes

Symptom: with a hardware keyboard attached to an iPad, a tap in the assistant's text box scrolls the page down behind the panel, on every page.

Cause: WebKit's `_zoomToFocusRect` scrolls the page to centre a field that takes the focus within 50px of the keyboard or its floating bar, or behind it. It does so for a field in a fixed panel too, which the scroll does not move.

Fix: the box takes the focus with `preventScroll` on `mousedown`. iOS then uncovers nothing, so `useKeyboardLift` raises the panel above the keyboard while its box is typed in. The rule is in frontend.md § iOS and phone behaviour.

Measured in the iPad simulator with real taps: the page went from 1000 to 1503 before, and stays at 1000 now, with the full keyboard, with the floating bar and in landscape.

WebDriver's taps never reach the page as a press. A UI test (XCUITest) that drives Safari gives real ones, and its `typeText` brings up the on-screen keyboard, and after that the floating bar.

Correction: this held for finger taps only. A trackpad's click still scrolled the page, which pkm-rl7s fixes by another mechanism.
