---
# pkm-n7ur
title: 'Todos: due dates, status, and list, board and week views'
status: in-progress
type: feature
priority: normal
created_at: 2026-12-23T10:00:05Z
updated_at: 2026-12-23T18:34:33Z
parent: pkm-1aqj
---

Agreed scope:

- [x] A todo can carry a due date and a status (to do, doing, waiting, done)
- [ ] Todos view with list, board and week, a quick-add line, and one-click dates for undated todos
- [ ] Daily note shows overdue and due-today items at the top; each todo stays in the block where it was written
- [ ] Weekly review: undated todos one at a time, to schedule, keep or drop
- [x] CLI and MCP: read by due date and status, set both on save, update and batch
- [ ] Architecture docs, docs/cli.md and the pkm skill updated

Decided: the date is an option inside the marker (`{{TODO | due: 2026-12-25}}`) and the status is the marker word. `/todo` also opens a date picker. Design: docs/superpowers/specs/2026-12-23-todos-design.md, approved 2026-12-23. A new todo is due today unless told otherwise.

## Progress

Step 1 of the spec's order of building is done: the marker's due date and status on both sides, the chip, `/todo` with its picker, and new todos due today. Checked by hand on an iPad.

Step 2 is done: the todo read by status on the server and offline, without the copies saved under a conflict header; due filters, dates and all four statuses in the CLI and the MCP tools; the batch `mark` command; and the assistant's approval card, which settles dates and shows the text a mark leaves. The architecture docs, docs/cli.md and the pkm skill cover steps 1 and 2; each later step updates them again. The rules are in docs/architecture/cli-and-mcp.md, "Todo dates" and "Writes, uids and missing pages".

A todo added without naming a page goes to the end of the `TODO` page, not to today's daily note. Today's note still shows what is due, in the strip of step 3.

Notes for the later steps:

- Step 3: the Todos view's add line writes to the `TODO` page too.
- Step 3: a write from a list should transform the block's live text, as the checkbox does, not the text of the last render, as the chip does.
- Step 3: `/api/todos` reads every block. Decide whether it needs an index once the journal calls it on every load.
- Step 3: the todo read leaves out conflict copies with one statement, `NOT IN` over the copies. A second statement that lists the copies, dropped in Python, costs about 25k fewer VM steps when there are none. Weigh it when the journal calls the read on every load.
- Step 3: "Today" is recomputed when the window is next looked at. Views grouped by day need a timer to the next midnight.
- The checkbox of a doing or waiting todo is still named "TODO" to a screen reader.
