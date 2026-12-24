# Todos by topic

Follows [the todos design](2026-12-23-todos-design.md) and replaces its
"List" view and its add line. The board, the week and the review are unchanged
and still to be built.

## Intent

Arthur keeps his todos under section lines ("Work", "Personal", a project's
page link), with some todos under other todos. The Todos page reads none of
that: it shows one flat list whose only column besides the text is a page name
that is the same on every row. So the page lost the grouping the notes hold.

## Goals

- Every todo has a topic, right from the start, without editing any note.
- The Todos page is a table that can be sorted by topic or by due date.
- Todos nested under a todo stay with it.
- A topic can be set on a todo that is not under a section line.
- An agent can read, filter by and set a topic.

## Non-goals

- The board, week view and weekly review (pkm-n7ur).
- Topics as pages, topic colours, more than one topic to a todo.
- Projects and themes (pkm-xh42), though a topic may later feed them.

## Anti-goals

- No bulk rewrite of notes to give them topics.
- Setting a topic never moves a todo out of the block where it was written.

## Approaches

| | Approach | Verdict |
|---|---|---|
| A | The topic is the line a todo is nested under; an optional `topic:` in the marker wins over it | **Chosen by Arthur.** Right at once for todos that are already grouped, and it covers a todo written in a daily note |
| B | A `#Tag` in every todo's text | Rejected: every todo would need editing, and a todo with other tags is ambiguous |

## Which topic a todo has

The first of these that gives one:

1. its own `topic:` option: `{{TODO | due: 2026-12-25 | topic: Work}}`
2. for a todo nested under another todo at any depth, that todo's topic
3. the line it is directly under
4. the title of its page, unless that is `TODO` or a daily note
5. none

- A topic's name is the line's text without link brackets, tag marks and
  emphasis, trimmed. So a section line `[[Some Project]]` and
  `topic: Some Project` are one topic. Names are compared without case; the
  name shown is the first by page title, then in page order.
- Finished todos are read too, so a finished parent gives its topic as an open
  one does, its own `topic:` included. Only a parent that is not among the
  todos read is looked through, to the line it is under. (Changed while
  building: this said that rule 2 looks through every finished parent.)
- A line that holds only an image, a query or other content with no text of
  its own gives no name, and the next rule applies.
- A `topic:` with nothing after it is no topic. It stays as typed until a
  topic is set or cleared, which replaces or removes it. (Changed while
  building: this said only that it is kept as typed.)
- A `topic:` is read without its tag mark, as a line is, so `topic: #Work` is
  Work. (Added while building.)
- A block reference is no part of a name, in a line or in a `topic:`: a
  reader never sees the raw `((uid))`, and a topic is not a link. So
  `Shed ((uid))` names Shed. A line or a `topic:` that is only references
  gives no name, and the next rule applies. (Added while building.)

## The marker

- `topic` is an option like `due`. Its value may not hold what no option can:
  braces, square brackets, a backtick, a line break or a `|`. (Changed while
  building: this said ` | `, but every `|` is dropped.)
- Setting one changes nothing else in the block. It goes after the date.
  Clearing it leaves the todo with the topic its place gives.
- It is not a link: it makes no page and no reference.
- A page or section line that is renamed does not rename topics written in
  markers.

## The Todos page

```
Todos
Todo                          Topic ▲        Due
── Some Project  3
☐ restart                     Some Project   Fri 2 Jan   ↗
   ☐ move the data            Some Project   Set date    ↗
── Work  9
☐ write the slides            Work           Today       ↗
```

- One table: the todo, its topic, its due date, and a link that opens the
  block. A page other than `TODO` is named beside the link.
- **Sort by topic** (the default): a heading row for each topic with its count,
  topics in alphabetical order, todos with none last. In a topic, by due date,
  undated last, then page order. A todo nested under a listed todo of the same
  topic comes under it, indented.
- **Sort by due:** the headings are those of today's list: Overdue (with "Move
  all to today"), Today, Next 7 days, Later, No date. A nested todo stands
  where its date puts it, with the parent's text shown small.
- Both end with Done this week.
- The Topic and Due column headings are the buttons that sort. The choice is
  kept on the device.
- Clicking a topic opens a small picker: the topics in use, a field for a new
  one, and "Use its section" when the todo has a `topic:` of its own. An
  undated todo's date reads "Set date" and opens the date picker, whose first
  buttons are Today, Tomorrow and Next week. The three buttons on every
  undated row go.
- Every change keeps its notice, its Undo and its place in Cmd-Z.
- On a narrow screen the topic and the date go under the text.

## The add box

It goes, with its reading of dates in the text and all its code. Todos are
added with `/todo` where they belong, with Cmd-Enter, or by the tools. The help
page gets a Todos section that says how to add one, date it, give it a topic
and change its status, and what the Todos page shows.

## CLI and MCP

| | CLI | MCP |
|---|---|---|
| Read | `pkm todos --topic NAME` (`none` for those without) | `todos(topic=)` |
| Create | `pkm save --todo --topic NAME` | `save_note(todo=True, topic=)`, `topic` on a batch `todo` |
| Change | `pkm update <uid> --topic NAME` (`none` clears it) | `update_block(uid, topic=)`, `topic` on a batch `mark` |

- Each listed todo shows its topic after its uid, as the written day is shown.
- `--topic` alone on a block that is not a todo makes it one, as `--due` does.
- The approval card shows the topic a write sets.

## Constraints

- Server and web answer alike: shared fixtures cover the marker's `topic:` and
  the rules that find a topic, and the offline read passes the parity check.
- An edit to a section line shows on the Todos page without a reload by hand.
- Setting and clearing a topic, and undoing either, join the marker's and the
  undo history's property tests. The add line's suites go with it.
- The entry chunk stays within its budget; the picker and the table load with
  the Todos page.

## Calls made (correct any of these)

- Sorted by topic at first, since most todos have no date.
- The direct line above gives the topic, not the outermost one, because a
  whole tree can sit under one wrapper line.
- An ordinary page's title counts as a topic; `TODO` and daily notes do not.
- The per-row Today, Tomorrow and Next week buttons go into the date picker.
- The due strip on daily notes is unchanged.
