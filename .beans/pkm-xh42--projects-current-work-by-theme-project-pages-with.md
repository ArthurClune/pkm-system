---
# pkm-xh42
title: 'Projects: Current Work by theme, project pages with panes'
status: in-progress
type: feature
priority: normal
created_at: 2026-12-23T10:00:05Z
updated_at: 2026-12-24T20:07:02Z
parent: pkm-1aqj
blocked_by:
    - pkm-g6r2
---

- Current Work by theme and as a week grid, beside today's by-time list. A daily note appears under each theme it touches, showing only that theme's lines
- "Keep as project" turns a theme into a page with panes: draft, lines from daily notes, todos, reading
- CLI and MCP: list themes for a window, read a project

The grouping check has its result: clusters of recently edited pages that link to each other (pkm-g6r2 has the rule). They are shown, and nothing is put in a project unless Arthur does it.

## First part: clusters on Current Work

Design: docs/superpowers/specs/2026-12-24-work-clusters-design.md, approved 2026-12-24. Plan: docs/superpowers/plans/2026-12-24-work-clusters.md.

- [x] The rule and the route
- [x] The offline twin
- [x] The page
- [x] CLI and MCP

Differs from the design: the line about bulk edits says the pages are left out, and does not send the reader to By time. A rename rewrites blocks without marking their pages as changed, so By time does not list them.

Found on the way: a page titled with a day no month has ("April 31st, 2026") was a daily note in the browser and an ordinary page on the server. `dateForTitle` now takes only the title that the date would be given.

"Keep as project" comes after the clusters have been used for a while.
