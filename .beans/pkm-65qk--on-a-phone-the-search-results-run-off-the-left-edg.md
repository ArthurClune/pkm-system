---
# pkm-65qk
title: On a phone the search results run off the left edge of the screen
status: completed
type: bug
priority: normal
created_at: 2026-12-26T23:19:47Z
updated_at: 2026-12-27T12:45:55Z
---

## Symptom

On a phone, search for anything. The list of results is wider than the space to the left of the search box's right edge, so its left side is off the screen: the first letter of each page title is cut, and with it the bar that marks a quoted result. Seen in Chromium at 390 x 844 with an iPhone user agent, before and after pkm-zdlp.

Also at phone widths, found while measuring: the search box does not shrink with its place in the bar. With a long page title it covers the "?" button and the page menu, and widens the page. At 390 px the page could be scrolled 71 px sideways, and did so when the box took the focus.

## Checklist

- [x] The whole list is on screen at phone widths, in portrait and landscape
- [x] Unchanged at desktop and iPad widths
- [x] A browser test at 390 x 844

- [x] The search box, the "?" button and the page menu do not overlap, and the page has no sideways scroll

## Summary of Changes

**Symptom.** On a phone the left side of the search results was off the screen, and the search box covered the "?" button and the page menu. The page also moved sideways as the box took the focus.

**Cause.** Two faults. The results were `80vw` wide from the right edge of the box, but the buttons to its right take part of the bar. And the input is itself a flex item inside `.search-field`: only the field had `min-width: 0`, so the input kept its fixed width and ran out of the field.

**Fix.** Under 600 px the results are placed against the top bar and span the window, with its 16 px margins. The input shrinks with its field, which keeps room for "Search…" while idle. With the focus it takes the room of the page title in the bar, and typed text takes the room of the shortcut chip, which is hidden then. Nothing changes at 601 px and wider.

Rule: docs/architecture/styling.md, "Controls". Tests: `web/e2e/search-results-viewport.spec.ts`.

**Still to check on a real iPhone**, with the on-screen keyboard up: search for a word with many results, in portrait and in landscape. See that both edges of the list are on screen, that the page does not move sideways, that the last result can be scrolled to, and that "?" can be tapped before and after a search.
