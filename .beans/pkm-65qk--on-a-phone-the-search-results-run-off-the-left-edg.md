---
# pkm-65qk
title: On a phone the search results run off the left edge of the screen
status: todo
type: bug
created_at: 2026-12-26T23:19:47Z
updated_at: 2026-12-26T23:19:47Z
---

## Symptom

On a phone, search for anything. The list of results is wider than the space to the left of the search box's right edge, so its left side is off the screen: the first letter of each page title is cut, and with it the bar that marks a quoted result. Seen in Chromium at 390 x 844 with an iPhone user agent, before and after pkm-zdlp.

## Checklist

- [ ] The whole list is on screen at phone widths, in portrait and landscape
- [ ] Unchanged at desktop and iPad widths
- [ ] A browser test at 390 x 844
