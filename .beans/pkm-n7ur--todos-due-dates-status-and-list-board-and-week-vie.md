---
# pkm-n7ur
title: 'Todos: due dates, status, and list, board and week views'
status: in-progress
type: feature
priority: normal
created_at: 2026-12-23T10:00:05Z
updated_at: 2026-12-24T01:44:38Z
parent: pkm-1aqj
---

Agreed scope:

- [x] A todo can carry a due date and a status (to do, doing, waiting, done)
- [ ] Todos view with list, board and week, a quick-add line, and one-click dates for undated todos
- [x] Daily note shows overdue and due-today items at the top; each todo stays in the block where it was written
- [ ] Weekly review: undated todos one at a time, to schedule, keep or drop
- [x] CLI and MCP: read by due date and status, set both on save, update and batch
- [ ] Architecture docs, docs/cli.md and the pkm skill updated

Decided: the date is an option inside the marker (`{{TODO | due: 2026-12-25}}`) and the status is the marker word. `/todo` also opens a date picker. Design: docs/superpowers/specs/2026-12-23-todos-design.md, approved 2026-12-23. A new todo is due today unless told otherwise.

## Progress

Step 1 of the spec's order of building is done: the marker's due date and status on both sides, the chip, `/todo` with its picker, and new todos due today. Checked by hand on an iPad.

Step 2 is done: the todo read by status on the server and offline, without the copies saved under a conflict header; due filters, dates and all four statuses in the CLI and the MCP tools; the batch `mark` command; and the assistant's approval card, which settles dates and shows the text a mark leaves. The architecture docs, docs/cli.md and the pkm skill cover steps 1 and 2; each later step updates them again. The rules are in docs/architecture/cli-and-mcp.md, "Todo dates" and "Writes, uids and missing pages".

Step 3 is done: the Todos page as a list, with its add line and the overdue count in the nav, and the Due strip on today's and later days' notes. The strip can be folded, and stands still while a block is being edited. Every change made there has its own Undo. The rules are in docs/architecture/frontend.md, "Todos", and the cases in docs/architecture/contracts/frontend.md.

A todo added without naming a page goes to the end of the `TODO` page, not to today's daily note.

Left to build: the board, the week view and the weekly review.

Notes for the later steps:

- The board and the week read the todo feed and write through `useTodoWrites`, as the list does. It can tick a todo and set its date; the board needs a change that sets any status.
- The board and the week are part of the address, and the nav link returns to the last one used on that device. The Todos route has one view now, so neither is built.
- The week view is today and the next six days, as `pkm todos --due week` is. The list's "Next 7 days" ends a day later.
- Cards must not change places under the pointer while one is dragged. The strip has the same need and holds its rows (`todos/stripHold.ts`).
- The feed reads finished todos whole while the Todos page is open, and the browser cuts them to the last week. If that grows slow, `/api/todos` needs a limit by time. The same limit would save working out the page order of every finished todo, which the list does not use: it sorts them by when they changed.
- The server finds todos by a partial index (pkm-lcp5). A new query over todos must use `marker_sql`, or it reads every block. The offline copy has no index and reads them all.
- The checkbox of a doing or waiting todo is still named "TODO" to a screen reader.

- The entry chunk is close to its budget (`initialEntryBytes` in `web/tooling/budgets.json`), so the next change to anything in it can fail `pnpm verify` for a reason that is not its own. It was raised once, to 602,000 bytes for pkm-fujh, and 210 were left. Decide before the board is built: move something out of the entry, or raise the budget on purpose.
- Cmd-Z undoes a change made from a list (pkm-fujh, done). A change the board makes through `useTodoWrites` should join the same history.
- Follow-ups still open: pkm-rpxk, pkm-drfy, pkm-7sv6, pkm-40nw, pkm-nm5f, pkm-nmlq, and from the Cmd-Z work pkm-1etf and pkm-fe8s.
