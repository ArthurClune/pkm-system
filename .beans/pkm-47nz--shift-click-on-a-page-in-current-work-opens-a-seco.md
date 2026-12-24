---
# pkm-47nz
title: Shift-click on a page in Current Work opens a second window
status: completed
type: bug
priority: normal
created_at: 2026-12-24T11:44:03Z
updated_at: 2026-12-24T11:50:36Z
---

Shift-click on a page listed in Current Work opens the app in a new browser window. It should open the page in the sidebar, as page links elsewhere do.

Cause: the view uses react-router's bare Link, which leaves a modified click to the browser. PageLink and NavPageLink handle shift-click themselves. The day headings in Daily Notes and the page links in the blocked-delete dialog use a bare Link too.

- [x] Current Work, day headings and the blocked-delete dialog open the page in the sidebar on shift-click
- [x] Unit tests for each


## Summary of Changes

The three places use PageLink instead of a bare Link. PageLink gained `plain`
(no class or tree colour, so each place looks as before) and `onFollow`, which
the blocked-delete dialog uses to close on any click. The rule is in
docs/architecture/frontend.md, "Navigation chrome".
