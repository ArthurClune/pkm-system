# Todos: due dates, status, and views to work from

Bean: pkm-n7ur (epic pkm-1aqj)

## Intent

A todo today is a `{{TODO}}` marker on a block, listed by page and nothing
else. Arthur wants it to be something he can work from: what is late, what is
due today, what is in hand, and what has been sitting without a date. Most of
his open todos have no date, so sorting out that pile matters as much as
showing deadlines.

He also moves his whole Todos block to today's daily note each morning. Due
items showing on today's note by themselves should make that unnecessary.

Clickable mock-ups of every screen were agreed on 2026-12-23. This document
says what they do; where it differs from them, "Changes from the mock-ups"
says so.

## Goals

- A todo carries a due date and a status, in the block's own text.
- `/todo` sets the marker and offers a date picker in one move.
- A Todos view shows every todo as a list, a board or a week, and edits them.
- The daily note shows what is overdue and due, without moving any block.
- A weekly review goes through undated todos one at a time.
- An agent can do all of it through the CLI and MCP tools.
- All of it works offline, except the assistant.

## Non-goals

- Projects, themes, and filtering todos by project (pkm-xh42, after
  pkm-g6r2). Todos show the page they are on.
- Calendar integration (pkm-lovs), reminders, notifications, times of day,
  repeating todos, priorities, subtasks.
- Arranging cards by hand within a board column.
- A Due column in query tables.
- Support for app versions from before this change.

## Anti-goals

- Viewing never writes. Opening a view, the daily note or the review leaves
  every block alone.
- A todo is never moved or copied out of the block where it was written.
- No list is cut short without saying so.
- Ticking, dating or dragging never alters the rest of the text this device
  holds for the block. When another device has changed the block meanwhile,
  the existing [conflict rule](../../architecture/write-path.md#conflicts)
  decides, as it does for a tick today.

## Approaches

Where the due date is stored (Arthur's call: C):

| | Approach | Verdict |
|---|---|---|
| A | A date link in the line, `due:[[December 25th, 2026]]` | Rejected: long while editing. Its gains were a link from the day's page and safe display in older app versions; the first is covered by the due strip, and the second does not matter now that the app asks for a reload when it is out of date |
| B | A child line, `Due:: [[December 25th, 2026]]` | Rejected: a second block for every dated todo, which ticking and dragging must keep together |
| C | An option inside the marker, `{{TODO \| due: 2026-12-25}}` | **Chosen.** Short, moves with the marker, and reads like the options on `{{query}}` and `{{table}}`. It is not a link, so it adds no page and no reference |

Where status is stored (agreed with the approach): the marker word itself.

## Decided

### The marker

| Status | Marker | Open? |
|---|---|---|
| To do | `{{TODO}}` | yes |
| Doing | `{{DOING}}` | yes |
| Waiting | `{{WAITING}}` | yes |
| Done | `{{DONE}}` | no |

- Any of them may carry a date: `{{WAITING | due: 2026-12-25}}`. The stored
  form is always the ISO date, whoever writes it.
- Every existing marker keeps its meaning and is never rewritten in bulk.
- The marker is still recognised only at the start of a block, after an
  optional `> `, in either bracket spelling (`{{[[TODO]]}}`).
- TODO and DONE keep the spelling they are found in, as now. DOING and
  WAITING are always written without inner brackets, because `[[DOING]]` is a
  link and would create a page. So a bracketed todo moved to Doing and back
  comes back as `{{TODO}}`.
- A date that does not exist (`due: 2026-02-30`) or an option nobody knows
  leaves a valid todo with no date. The text is kept as typed, not repaired.
- Changing status keeps the options. Changing the date keeps the status and
  any other option. Clearing the last option leaves the bare `{{TODO}}`.

### New todos are due today

Arthur's call: a new todo gets a date, and the date is today unless another is
given. So it shows in today's strip at once.

- This holds wherever the app or a tool turns text into a todo: `/todo`,
  Cmd-Enter on a plain block, the add line, `pkm save --todo`, `pkm update`
  with a status on a plain block, and the MCP equivalents.
- An undated todo is a choice: No date in the picker, or `--due none`.
- A `{{TODO}}` typed by hand is left as typed, with no date. Todos that exist
  already stay undated until they are given a date.
- Reopening a finished todo keeps the date it had, or its lack of one.

### New todos go on the TODO page

Arthur's call, 2026-12-23, after trying step 2: adding a todo does not write
to today's daily note.

- A todo made without naming a page goes to the end of the `TODO` page, which
  is created if missing. This covers the add line, `pkm save --todo`, and
  `save_note` with `todo`, so the assistant too.
- A page that is named is used. `/todo` and Cmd-Enter mark the block they are
  used on, wherever it is.
- A save that is not a todo still goes to today's daily note.
- Today's note still shows what is due, in its strip. It does not hold it.

### Changing status in the outline

| Action | Result |
|---|---|
| Tick the checkbox | TODO, DOING or WAITING becomes DONE; DONE becomes TODO |
| Cmd-Enter | plain, TODO due today, DONE, plain. DOING and WAITING go to DONE |
| Cmd-Enter on DONE | removes the marker with its date |

### How it looks in a block

- Checkbox, text, then a small chip at the end of the text with the date:
  "Today", "Tomorrow", otherwise "Fri 25 Dec", with the year when it is not
  this year. Overdue is red, due today is the warm tint already used for
  fresh timestamps. A finished todo's chip is plain.
- DOING and WAITING show their word as a quiet label beside the chip.
- Where a checkbox can be ticked, the chip can be clicked to change the date.
  Where it cannot (backlinks, query results, block refs), the chip is plain
  text.
- While the block is being edited, its raw marker text shows, as macros do.

### `/todo`

- On a plain block it adds the marker, due today, and opens the date picker. On a block
  that is already a todo it keeps the marker and opens the picker on the
  current date.
- The picker has Today, Tomorrow, Next week (the coming Monday) and No date
  above the month grid.
- Carrying on typing closes the picker and keeps the date as it is, so a todo
  for today takes no more keys than an undated one does now. Escape does the
  same.
- Like the `/date` picker it takes the mouse only, so the block keeps focus
  and the caret keeps its place in the text.
- Opened anywhere else (a chip, a card's menu, the review) the same picker is
  also usable from the keyboard: its buttons and days take Tab and Enter,
  Escape closes it, and focus returns to what opened it.

### The Todos view

At `/todos`, linked in the left nav as "Todos" with a count of overdue items
when there are any. It takes the place of the nav's TODO link; the TODO page
itself is untouched and can be pinned.

The view is part of the address, so back, reload and bookmarks keep it.
Opening the nav link returns to the last view used on that device.

**Shared by all three views**

- An add line at the top. The todo goes to the end of the `TODO` page, as
  `pkm save --todo` does (see "New todos go on the TODO page"). If its last words are a date (`today`, `tomorrow`,
  a weekday, `25 dec`, an ISO date) they become the due date, shown as a chip
  before you press Enter, with an × to keep the words as text instead. With no
  date words the chip says Today, and clicking it opens the picker. A bare
  weekday means the next one, never today.
- Every todo shows its page as a link, which opens the block.
- Every change shows the notice a query table shows after an edit, with
  Undo. "Move all to today" is one change with one Undo.
- After a change the row or card moves to where it now belongs.

**List.** Sections in this order, each with its count, and none shown when
empty: Overdue (with "Move all to today"), Today, Next 7 days, Later, No date
(with Today, Tomorrow and Next week buttons on each row), Done this week.
Within a section: by date, then page, then position on the page.

**Board.** Columns To do, Doing, Waiting, Done this week. Drag a card to
change its status. Each card also has a menu that does the same, for the
keyboard and touch.

**Week.** Today and the next six days, with overdue items in Today, and an
undated shelf below. Drag a card to a day to date it, or to the shelf to
clear the date. The same menu offers the date picker. Anything later is
listed under the grid.

"Done this week" is a DONE block whose text or place last changed in the past
seven days. No completion time is stored, so editing an old finished todo
brings it back for a week. That is accepted.

### The daily note

- **Today's note**, the first day in Daily Notes, opens with a Due strip above
  its outline when anything open is overdue or due today: a checkbox, the
  text, a link to where it was written, the date chip, and a Tomorrow button.
  It can be folded, and stays folded on that device until unfolded.
- **A future day's note** has the same strip listing what is due that day.
  This is what replaces the day-page link that approach A would have given.
- **A past day's note** has none. What is still open from it is in today's
  strip as overdue.
- Which note is today's stays as the journal decides it now. The strip's
  contents go by the device's date. An open journal does not roll over at
  midnight, as now; its strip still shows the right items until it reloads.
- No strip when there is nothing in it. It shows wherever that day's note
  does: in Daily Notes and on its own page, not in sidebar panels.
- A todo written on today's note and due today shows both in the strip and in
  its block. Ticking either ticks both.

### The weekly review

Opened from the No date section of the list. It goes through open todos with
no date, oldest first, showing one at a time: its text, how long it has
waited since it was written, the page, and the lines around it (its parent
line and its children).

| Choice | What it does |
|---|---|
| This week | due on the coming Monday |
| Pick a day | opens the date picker |
| Keep, no date | changes nothing and moves on |
| Let it go | removes the marker and strikes the text through (`~~text~~`) where it was written |

Decisions so far are listed underneath with "Undo last". Nothing is remembered
between reviews: a todo kept without a date is offered again next time the
review is opened.

### CLI and MCP

| | CLI | MCP |
|---|---|---|
| Read | `pkm todos [-p PAGE] [--due WHEN] [--status S]` | `todos(page, due, status)` |
| Create | `pkm save --todo --due DATE` | `save_note(todo=True, due=)`, and `due` on a batch `todo` |
| Change | `pkm update <uid> [-D \| -T \| --doing \| --waiting] [--due DATE]` | `update_block(uid, mark=, due=)` |
| Change several | a batch `mark` command: `{uid, mark?, due?}` | the same, in `batch` |

- `WHEN` is `overdue`, `today`, `week` (today and the next six days), `none`,
  or a date. `S` is `todo`, `doing`, `waiting`, `done`, or `open`, the
  default, which is everything except done.
- `DATE` is an ISO date, `today`, `tomorrow`, a weekday name, or `none` to
  clear it. "Today" is the calendar day on the machine running the command.
- On `update`, `--due` can be given with a status or alone, but not with new
  text. Alone on a block that is not a todo, it makes it one.
- Output keeps the raw marker, so what an agent reads is what it can write
  back. An undated todo also shows the day it was written, so an agent can run
  the weekly review.
- A batch `mark` reads the block first and is guarded like `pkm update`. It
  lets the assistant move every overdue item with one approval.
- The assistant's reads stay automatic and its writes still ask first. The
  approval card shows the new date and status.

## Constraints

- The server (Python) and web (TypeScript) read and write markers with
  separate code. A shared fixture holds both to the same answers, as for the
  macro options.
- The offline copy answers the same request as the server, under the existing
  parity check.
- What is overdue is decided where it is shown, from that device's date. The
  server's date must not decide it for a browser in another time zone. The
  Todos view, left open past midnight, moves on to the new day when it is next
  looked at.
- A write from a view goes through the ordinary edit queue with the usual
  guard, and shows at once in an open outline of the same page, as a query
  table's cell does.
- The marker's changes of status and date are a state machine, so they get
  property tests before merge: every change keeps the rest of the text, and
  setting a date on an undated todo then clearing it returns the original
  text. The one exception
  is the bracket spelling after Doing or Waiting.
- The text a conflict saves under a `[[conflict]]` header is left out of every
  todo list and count, in the app and in the tools, because it can hold a
  second copy of a live todo. It stays where it is, unchanged, to be merged by
  hand.
- The due strip must not delay the journal's first paint. The todo read looks
  at every block today; perf decides whether it needs an index.
- A new screen or control uses the app's existing tokens, buttons and fields.

## Order of building

Each step is useful by itself and can merge by itself.

1. Marker, chip, `/todo` with its picker, shortcuts.
2. The todo read on the server and offline, CLI, MCP, the pkm skill.
3. The list view and the due strip.
4. Board and week.
5. Weekly review.

## Changes from the mock-ups

- No project names, colours or filters yet, and no `#ledger` shorthand in the
  add line. A tag typed there is an ordinary tag.
- A waiting card does not name who it waits on. Write it in the text.
- The review shows the surrounding lines, not "since then you have…".
- A board card has a menu as well as dragging.

## Calls made (correct any of these)

- The due-today default covers Cmd-Enter and the CLI and MCP tools as well as
  `/todo` and the add line.
- "Todos" replaces the TODO link in the left nav.
- "This week" in the review means the coming Monday.
- "Done this week" goes by last change, not by a stored completion date.
- Moving a bracketed todo to Doing or Waiting drops its link to the TODO page.
- Saved conflict copies do not count as todos.
- The journal keeps its present behaviour at midnight.
- Dropping a todo strikes it through and removes the marker, so it leaves
  every todo list but stays on its page.

## Left to the builder

- Module layout, names, the response's shape, and whether the todo read gets
  an index.
- Whether dragging in the board and week shares code with the outline's.
- The exact wording of notices and empty states.
- Doc homes: the marker's rules belong in `frontend-rendering.md` beside the
  macro options, the read in `backend.md`'s table, and the tools in
  `cli-and-mcp.md`. `docs/cli.md`, `docs/keyboard.md` and the pkm skill
  change with the step that changes them.
