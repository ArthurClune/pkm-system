---
# pkm-bzoa
title: The topic picker's refusal can be out of sight when little of the window shows
status: scrapped
type: bug
priority: normal
created_at: 2026-12-24T15:29:16Z
updated_at: 2026-12-26T19:50:03Z
---

In the topic picker, type a name that comes to nothing, such as `[]`, and press Add while an on-screen keyboard or a pinch zoom hides most of the window. The line that says why it was refused is under the field, below the popover's edge, so nothing seems to happen.

Measured in Chromium with a stubbed visual viewport: with 260px or less to see, the line starts below the edge. At 300px nearly all of it shows, and from 320px all of it. An iPad's keyboard probably leaves more than that; a phone held sideways may not.

## Cause

`Popover.tsx` limits the popover to the height that shows and scrolls it until the focused field is in sight (`showFocused`), not the line under the field. The line has `role="alert"`, so a screen reader still says it, and the popover can be scrolled to it.

- [ ] Show the refusal with the field where both fit, the field alone where they do not


## Reasons for Scrapping

Arthur's ruling, 2026-12-26: only a window with about 300px or less to see hides the line, a screen reader still says it, and the popover scrolls to it.
