---
# pkm-n7ur
title: 'Todos: due dates, status, and list, board and week views'
status: in-progress
type: feature
priority: normal
created_at: 2026-12-23T10:00:05Z
updated_at: 2026-12-23T12:34:45Z
parent: pkm-1aqj
---

Agreed scope:

- [x] A todo can carry a due date and a status (to do, doing, waiting, done)
- [ ] Todos view with list, board and week, a quick-add line, and one-click dates for undated todos
- [ ] Daily note shows overdue and due-today items at the top; each todo stays in the block where it was written
- [ ] Weekly review: undated todos one at a time, to schedule, keep or drop
- [ ] CLI and MCP: read by due date and status, set both on save, update and batch
- [ ] Architecture docs, docs/cli.md and the pkm skill updated

Decided: the date is an option inside the marker (`{{TODO | due: 2026-12-25}}`) and the status is the marker word. `/todo` also opens a date picker. Design: docs/superpowers/specs/2026-12-23-todos-design.md, approved 2026-12-23. A new todo is due today unless told otherwise.
