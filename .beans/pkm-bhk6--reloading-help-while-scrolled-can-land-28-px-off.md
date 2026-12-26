---
# pkm-bhk6
title: Reloading /help while scrolled can land 28 px off
status: completed
type: bug
priority: low
created_at: 2026-12-24T14:34:38Z
updated_at: 2026-12-26T23:47:13Z
---

Reload `/help` while it is scrolled to a section. The page comes back at that section, but `window.scrollY` can be 28 px less than it was before the reload. Nothing is lost; the text sits slightly lower.

Steps, in Playwright against the e2e server, viewport 1280x720:

1. Log in and open `/help`.
2. Call `scrollIntoView()` on a section heading far down the page, and read `window.scrollY`.
3. Wait two animation frames, then reload.
4. Read `window.scrollY` until it stops changing.

Measured, 20 runs each on one machine:

| Build | Before | After | Runs that were off |
|---|---|---|---|
| 390389ff, before the help changes, page in the entry chunk | 3899 | 3871 | 19 |
| 7dcc79c4, page in a lazy chunk | 3955 | 3927 | 2 |

So it is older than the help changes and the lazy page, which only make it rarer. In the runs that were off, the offset was already 28 px less at the first reading after the heading was back in view, and stayed there for the half second sampled. The banner stack was 0 px high in each of those readings.

It did not show in 8 runs against a server with the generated test graph, where step 3 waited about 200 ms.

The cause is not traced. It is not known whether the offset moves in the frames before the reload, so that the smaller one is recorded, or while it is being restored. `web/src/useHistoryScrollRestore.ts` does both. Other pages were not tried.

- [x] Find when the 28 px goes: log every scroll event and the banner stack's height from step 2 on
- [x] A failing spec, on /help or on an ordinary page if it happens there
- [x] Fix; `web/e2e/help.spec.ts` can then ask for the exact offset

## Traced

The 28 px are the "Offline" banner (27.5 px), which shows on every load until
the socket is up. It is in the page's flow, above the pane. Every frame, scroll
event and height was logged from step 2 on, with the socket held back:

| Socket slow on | What happens |
|---|---|
| the way in | the offset (4360) is restored under the banner, so the section is 27 px too low. The banner goes, the browser's scroll anchoring takes its height off the offset (4332), and the section stays 27 px too low. 4332 is then recorded, so the next reload can lose 28 px more |
| the first load, before step 2 | the offset in step 2 is read with the banner up (4387), falls to 4359 when it goes, and is restored as 4359. The section has not moved: only the number differs |

So the offset is lost on the way in, not in the frames before the reload. The
banner stack was 0 px high in the readings above because it had gone by then.
It happens on every page, and on back to a page that loads anew.

## Summary of Changes

`useHistoryScrollRestore` keeps each offset less the banner stack's height, and
adds the height the stack has as it restores. A reader at the top gets the top.

Rule: docs/architecture/frontend.md, "Scroll on back and forward". Specs:
web/e2e/scroll-under-banner.spec.ts; web/e2e/help.spec.ts now asks for the
exact offset.
