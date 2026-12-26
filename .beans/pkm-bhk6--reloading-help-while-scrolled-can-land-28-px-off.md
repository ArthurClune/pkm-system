---
# pkm-bhk6
title: Reloading /help while scrolled can land 28 px off
status: todo
type: bug
priority: low
created_at: 2026-12-24T14:34:38Z
updated_at: 2026-12-26T19:50:03Z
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

- [ ] Find when the 28 px goes: log every scroll event and the banner stack's height from step 2 on
- [ ] A failing spec, on /help or on an ordinary page if it happens there
- [ ] Fix; `web/e2e/help.spec.ts` can then ask for the exact offset
