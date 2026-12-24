---
# pkm-7l49
title: 'Todos by topic: a table sorted by topic or due date'
status: completed
type: feature
priority: normal
created_at: 2026-12-24T11:48:34Z
updated_at: 2026-12-24T15:34:04Z
parent: pkm-1aqj
---

The Todos page shows one flat list and ignores the line a todo is nested under, so todos kept under section lines lose their grouping there.

Design: docs/superpowers/specs/2026-12-24-todo-topics-design.md

- [x] The marker takes a topic: option, on both sides
- [x] The todo read says which line and which todo each todo is under
- [x] The Todos page is a table, sorted by topic or by due date, with a topic picker
- [x] The add box is gone; the help page has a Todos section
- [x] CLI and MCP tools read, filter by and set a topic
- [x] Architecture docs, docs/cli.md and the pkm skill updated

## Summary of Changes

A todo's topic is the `topic:` in its marker, or its parent todo's, or the line it is under, or its page's title. Only the marker's is stored; the page, `pkm todos`, MCP `todos` and the assistant's approval card work the rest out from the same `section` and `parent` that `/api/todos` returns.

- The Todos page is a table sorted by topic or due date, with topic and date pickers and undo. Its rows stay in place while a picker is open.
- The add box is gone. Help has a Todos section and loads on the first visit, which keeps its text out of the entry chunk.
- Popovers stay clear of an on-screen keyboard. Checked in Chromium with a stubbed visual viewport, not on an iPad.
- `/api/todos` is larger, since each todo carries its section and parent: the perf baseline records it.

Rules: docs/architecture/frontend.md § The Todos table, docs/architecture/cli-and-mcp.md. Follow-ups: pkm-e17h, pkm-bzoa, pkm-lq69, pkm-bhk6.
