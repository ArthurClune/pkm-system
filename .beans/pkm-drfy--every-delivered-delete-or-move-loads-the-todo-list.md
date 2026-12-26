---
# pkm-drfy
title: Every delivered delete or move loads the todo list again
status: scrapped
type: task
priority: low
created_at: 2026-12-24T01:44:30Z
updated_at: 2026-12-26T19:50:03Z
parent: pkm-1aqj
---

A delivered batch with a `delete` or a `move` makes the todo feed load again, whatever page it was on (`reshapes` in `web/src/todos/feed.ts`): an indent, an outdent, a drag, Backspace joining two blocks. So ordinary outlining sends one `/api/todos` per burst of such edits, and two with the Todos page open. Each reads every block. Offline the replica does it.

This is not a fault. Measure it on a phone before changing anything.

If it shows:

- a move within one page needs no reload for what is listed, only for its place in the page order
- an index would make the read itself cheaper (see the notes in pkm-n7ur)

- [ ] Measure on a phone, online and offline
- [ ] Decide, with the numbers here


## Reasons for Scrapping

Arthur's ruling, 2026-12-26: not a fault, and the server now finds todos by an index (pkm-lcp5). Reopen if outlining feels slow on a phone; it was not measured there.
