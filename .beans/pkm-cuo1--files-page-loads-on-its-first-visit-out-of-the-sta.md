---
# pkm-cuo1
title: Files page loads on its first visit, out of the startup chunk
status: completed
type: task
priority: normal
created_at: 2026-12-27T01:09:40Z
updated_at: 2026-12-27T01:15:56Z
---

The startup chunk is close to its cap (initialEntryBytes in web/tooling/budgets.json). The Files page is a large part of it that no first page view needs, and the simplest to move.

- [x] The Files route loads its page through LazyPage, as Help and Todos do
- [x] Popovers, scroll on back and forward, a direct link, the title, find in page and focus behave as before
- [x] frontend.md names the route
- [x] Startup chunk measured before and after

## Summary of Changes

views/Files.tsx is now only the route, and loads views/FilesPage.tsx through LazyPage. The cap is unchanged at 602,000.

| initialEntryBytes | before | after |
|---|---|---|
| startup chunk | 601,155 | 588,755 |

The page's own chunk is 12,934 bytes, and the precache has one more entry (106).

On a normal build in Chromium the first visit shows its Loading line for a few milliseconds, less than one frame, so it does not flash. Title, focus on arrival, find in page and the scroll offset after back, a reload, and back with the chunk not yet loaded were the same before and after.

A tab left open across a deploy can ask for a chunk that is gone. The page then says it could not load, with Retry and a reload, as Help and Todos do.
