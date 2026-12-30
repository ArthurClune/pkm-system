---
# pkm-ti9h
title: Search never offers the app's own views, so it makes a second page named Todos
status: completed
type: bug
priority: normal
created_at: 2026-12-29T15:11:58Z
updated_at: 2026-12-29T15:18:28Z
---

Typing "Todos" in search and pressing Enter opened a page called Todos, while the Todos link in the left sidebar opened the Todos view. Both show the title "Todos".

## Cause

Search listed only pages in the database, and the app's own views (`STATIC_ROUTES`) are not pages. With no page of that name it offered `Create page "Todos"`, which made an empty one; from then on that page was the only result. Current Work, Files, Help, Settings and Daily Notes had the same trap.

## Summary of Changes

- Search lists the views too, marked "App view". One named in full is first; one named in part is below the pages, so "todo" still opens the page TODO.
- No "Create page" row for a name that a view has.
- The rule is in docs/architecture/frontend.md, "Views and navigation"; the help page says it too.

A `[[Todos]]` link still makes a page of that name. Search then shows both, told apart by the mark.
