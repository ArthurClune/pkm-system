# Help

## Keyboard shortcuts

Shortcuts are listed Mac-first. Where a Ctrl variant exists for non-Mac
keyboards, it is noted. Keys not listed here keep the browser's native text
editing: Option/Alt word moves, Cmd+arrow line and document jumps,
Ctrl+Shift+arrow paragraph selection, and the emacs-style Ctrl+letter
bindings.

## Anywhere in the app

| Shortcut | Action |
|---|---|
| Cmd+U (or Ctrl+U) | Focus search; press again in search to cancel and clear it |
| Ctrl+Shift+D | Go to Daily Notes |
| Cmd+/ (or Ctrl+/) | Show / hide the right sidebar |
| Cmd+Z / Shift+Cmd+Z (or Ctrl variants) | Undo / redo your last change, in a note or in a list of todos, whether or not a block is being edited. Undoing an edit on a page that isn't open takes you there; undoing a change to a todo with no list open takes you to Todos |
| Cmd+J (or Ctrl+J) | Show / hide the Assistant panel |
| Ctrl+Shift+T | Show / hide timestamps |
| Cmd+F (installed app only) | Find on this page |
| Cmd+G / Shift+Cmd+G (installed app only) | Next / previous match |

## Find on page

| Shortcut | Action |
|---|---|
| Enter / Shift+Enter | Next / previous match |
| Escape | Close find, wherever the cursor is, and return to where you were |

## Search

| Shortcut | Action |
|---|---|
| ↑ / ↓ | Move the highlight through the results, including the "Create page" row |
| Enter | Open the highlighted result, or create the page from the "Create page" row |
| Shift+Enter | Open the highlighted result in the right sidebar |
| Escape | Cancel and clear the search |

The results include the app's own views, such as Todos, Files and Settings,
marked "App view". They always open in the main pane.

## Editing a block

### Moving between blocks

These use plain arrows. With a modifier, arrows do something else or keep
their native behaviour.

| Shortcut | Action |
|---|---|
| ↑ / ↓ | Move within the block; from its first/last line, move to the block above/below |
| ← / → | Move within the block; from its start/end, move to the previous/next block |

### Selecting text

| Shortcut | Action |
|---|---|
| Shift+arrows | Native text selection within the block; at the block's first/last line it becomes a block selection (see below) |
| Shift+Cmd+← | Select to the start of the current line; each further press adds the line above |
| Shift+Cmd+→ | Select to the end of the current line; each further press adds the line below |
| Ctrl+Cmd+← | Select from the caret to the start of the block, across all its lines |
| Ctrl+Cmd+→ | Select from the caret to the end of the block, across all its lines |

### Selecting blocks

| Shortcut | Action |
|---|---|
| Ctrl+Cmd+↑ or Ctrl+Cmd+↓ | Select the current block; each further press extends the selection one block up/down |
| Shift+↑ at the block's first line / Shift+↓ at its last line | Select the current block and its neighbour. With text selected, once the selection can't grow within the block, the next Shift+↑/↓ turns it into a block selection |

See "While blocks are selected" below for what you can do next.

### Structure and movement

| Shortcut | Action |
|---|---|
| Enter | Split the block at the caret |
| Shift+Enter | New line inside the block |
| Tab / Shift+Tab | Indent / outdent (outdent takes the following siblings along as its children) |
| Shift+Cmd+↑ / Shift+Cmd+↓ | Move the block and its subtree up/down at the same depth, crossing into other parents where needed |
| Backspace at the start of a block | Merge into the previous sibling when neither block has children. Otherwise an empty block without children is deleted |
| Shift+Cmd+V (or Ctrl+Shift+V) | Paste multi-line text as an outline: each line becomes a block, and indentation (tabs or spaces) becomes nesting. Plain Cmd+V pastes into the current block |

### Formatting and editing

| Shortcut | Action |
|---|---|
| Cmd+B / Cmd+I | Bold / italic (wraps or unwraps the selection) |
| Cmd+K | Wrap the selection as a markdown link |
| Cmd+Enter (or Ctrl+Enter) | Cycle plain → TODO due today → DONE → plain |
| Cmd+Alt+1/2/3 | Heading level 1/2/3 |
| Cmd+Alt+0 | Back to plain text |
| Ctrl+O | Open the `[[page]]` the caret is inside |
| Ctrl+Shift+O | Open the `[[page]]` the caret is inside in the sidebar |
| `[`, `(`, `{`, `"`, `'`, backtick | Auto-pair, or wrap the selection; typing `[[` opens the page-link autocomplete |
| `]`, `)`, `}`, `"`, `'`, backtick, typed right before the same character | Steps over it instead of inserting another |
| Escape | Stop editing the block |

### Autocomplete popup (after `[[`, `#`, or `/`)

| Shortcut | Action |
|---|---|
| ↑ / ↓ | Move the highlight |
| Enter or Tab | Pick the highlighted row |
| Escape | Close the popup, keeping what you typed |

Keys with a modifier keep their usual meaning while the popup is open.

### On an iPhone

The iPhone keyboard has no Tab key. While you edit a block, a bar above the
keyboard offers the missing keys. Each does what that key does on a hardware
keyboard.

| Key | Action |
|---|---|
| → | Indent (Tab) |
| ← | Outdent (Shift+Tab) |
| ( ) [ ] | Type the bracket, with the usual auto-closing and `[[` link popup |

## Slash commands

Typing `/` at the start of a block or after a space opens the command menu.
The menu uses the autocomplete popup keys above. Keep typing to filter the
list: `/py` narrows to the Python code block and `/query-o` to the OR query.

| Command | Action |
|---|---|
| `/text` | Turn the block into a plain text block (shown verbatim, no formatting) |
| `/todo` | Make the block a TODO due today and offer other dates; keep typing or press Escape to leave it at today. On a block that is already a todo, offer a new date |
| `/table` | Turn an empty block into a `{{table}}`: the block's children become the table's rows, the first row being the header |
| `/toc` | Turn an empty block into a `{{toc}}`: a table of contents of the page's headings, nested by outline and kept up to date; each entry jumps to its heading |
| `/python`, `/shell`, `/javascript` | Turn the block into a highlighted code block |
| `/mermaid` | Turn the block into a Mermaid diagram |
| `/upload` | Pick files to upload; each goes on its own bullet after this one (an empty block takes the first); an image shows inline |
| `/h1`, `/h2`, `/h3` | Make the block a heading (picking its current level turns it back into normal text) |
| `/normal` | Back to normal text |
| `/query-and` | Turn an empty block into a query placeholder, `{{query: {and: A B}}}`, for blocks tagged with both pages |
| `/query-or` | Turn an empty block into a query placeholder for blocks tagged with either page |
| `/query-and-not` | Turn an empty block into a query placeholder for blocks tagged with the first page but not the second |
| `/today`, `/tomorrow` | Insert a link to today's / tomorrow's daily note |
| `/date` | Pick a date from a calendar and insert a link to its daily note; Escape closes the calendar |
| `/link-local-file` | Browse or search the server's local files folder and insert a `Local copy::` link to the file you pick |
| `/goodlinks` | Find the nearest web link: in this block, then its parent, then its previous sibling. Look it up in GoodLinks and insert a `Local copy::` link to the saved copy. A page GoodLinks does not have yet is saved there, marked read |

Replace the `A` and `B` placeholders with `[[Page]]` links to run the query.
Type `[[` to search for a page. The query shows an error until you fill them
in.

## Todos

A todo is a block that starts with a marker, such as
`{{TODO | due: 2026-12-25}}`. The block shows it as a checkbox and a date.

| To | Do this |
|---|---|
| Add a todo | Type `/todo` in a block, or press Cmd+Enter in it. It is due today; `/todo` also offers other dates |
| Change its date | Click the date and pick another, or No date. For a todo with no date, click Set date on the Todos page, or type `/todo` in the block |
| Finish it | Click its checkbox, or press Cmd+Enter in the block |
| Mark it as started or waiting | Edit the block and change `TODO` in the marker to `DOING` or `WAITING` |
| Give it a topic | Put it under a line that names the topic, or click Set topic, or the topic it has, on the Todos page |

### Topics

A todo's topic is the line it is directly under. Under a line `Work`, or
`[[Work]]`, its topic is Work. A todo under another todo has that todo's
topic. With no line above it, a todo has the title of its page as its topic,
unless it is on a daily note or the page TODO.

You can also give a todo a topic of its own, without moving it. On the Todos
page, click its topic, then pick one or type a new one. "Use its section" takes
that topic away again, and so does typing `none`.

You can type the topic in the marker too:
`{{TODO | due: 2026-12-25 | topic: Work}}`. It can't hold braces, square
brackets, `|`, a backtick or a block reference. The note shows it only while
you edit the block.

### The Todos page

The page lists the todos of every page that are not done, then those done in
the last week. Click the Topic or Due heading to sort by it.

| Sorted by | Groups | In a group |
|---|---|---|
| Topic | Each topic, in alphabetical order, then No topic | By date, with undated todos last. A todo under another one of the same topic stays below it, indented |
| Due | Overdue, Today, Next 7 days, Later, No date | By date. A todo under another one says which |

When sorted by date, Move all to today gives every overdue todo today's date.
The ↗ at the end of a row opens the todo where it is written; Shift-click opens
it in the sidebar. The number beside Todos in the left sidebar is how many are
overdue.

## Query tables

A query shows what it finds as a table, as cards or as blocks; the buttons at
its top right switch between them. Each row is a page or a line, and each
column is a `Key::` line, such as `Author:: Jane Smith`. Which row a result
gives, and where its columns come from:

| Result | Row | Columns |
|---|---|---|
| A `Key::` line at the top level of a page, such as `Tags:: #Paper #LLM` | The page | The page's top-level `Key::` lines |
| A `Key::` line nested under another line | The line above it | That line's `Key::` children |
| Any other line, such as `[Title](url) #Paper` | The line itself | Its `Key::` children; none if it has none |

So for a query table to show a page's details, give the page `Key::` lines at
its top level (`URL::`, `Author::`, `Date::`), and put the tags the query
looks for in one of them, `Tags:: #Paper #LLM`, not loose in a line of text.
For a line, put `Key:: value` lines under it.

A table starts with the columns that at least half its rows have. A column
header's ▾ menu hides, moves and adds columns.

The Filter box keeps the rows that match every term. A word matches the start
of a word in any column: `kind` finds Kindle. `author:smith` looks only in
columns with a word starting `author`, so `status:read` searches Reading
Status. `source:` looks in the page a line is on. A `-` in front leaves
matches out: `-status:read`. `status:` with nothing after it finds rows with
an empty Status. Quotes keep a phrase together: `"machine learning"`.

Save this view writes the view, filter, sort and columns into the query's own
text, so they come back next time; Reset goes back to what was saved.
Editing a cell leaves the rows where they are, even one that no longer
matches; Refresh runs the query again. Saved,
a query reads like `{{query: {and: [[Paper]] [[LLM]]} | view: table | sort:
Date desc | columns: Author, Date, URL}}`. You can type these options by hand
too: `view:` is table, cards or blocks, `sort:` is a column then asc or desc,
`columns:` lists columns in order, and `filter:` is the Filter box's text. A
saved filter, sort or column cannot hold `|`, braces, `[[`, `((` or `#`.

## While blocks are selected

The selection takes over the keyboard until it's cleared.

| Shortcut | Action |
|---|---|
| Ctrl+Cmd+↑/↓ or Shift+↑/↓ | Extend or shrink the selection one block at a time |
| Shift+Cmd+↑ / Shift+Cmd+↓ | Move the selected blocks up/down as a group, keeping their structure |
| Tab / Shift+Tab | Indent / outdent the selected blocks (outdent takes the trailing siblings along under the last selected block) |
| Cmd+C (or Ctrl+C) | Copy the selected blocks' text, one line per block with nesting as tabs; Shift+Cmd+V pastes it back with the hierarchy intact |
| Backspace or Delete | Delete the selected blocks (asks first when more than 20; Cmd+Z undoes it until the tab reloads) |
| ↑ / ↓ (no modifier) | Drop the selection and go back to editing |
| Escape | Clear the selection |

## Block menu

Open it by clicking or right-clicking a block's bullet. On a focused bullet,
Enter, Space, Shift+F10 or the context-menu key opens it too.

| Shortcut | Action |
|---|---|
| ↑ / ↓ / Home / End | Move through the menu items |
| Enter | Pick the highlighted item |
| Escape or Tab | Close the menu |

## Tables

Click a cell in a table, or in a query's table view, to edit it. Clicking a
link in a cell follows the link instead. From the keyboard, Tab reaches each
cell you can edit; press Enter on one to edit it.

A PDF or image in a cell or card shows as a 📄 or 🖼 label: click it to open
it full screen, and Escape takes you back to the table as you left it. In a
query's table or cards, other embeds (a diagram, code, a Bluesky post, a
query) show as a ↗ label that goes to the line holding them; Shift-click
opens that line in the sidebar. In a plain table they show in the cell: code
as code, a diagram or query as its source, a Bluesky post as a link.

| Shortcut | Action |
|---|---|
| Click a column header | Sort by that column: ascending, then descending, then unsorted |
| Enter on a cell | Edit the cell |
| Enter while editing | Save the cell |
| Escape | Cancel the change; with a page list open (after `[[` or `#`), close the list first |
| Tab / Shift+Tab | Save and move to the next / previous cell, on to the next / previous row at the end of one; past the last or first cell, save and stay on it |
| Shift+Enter | New line in the cell |
| ↑ / ↓, then Enter | Pick a suggested value or page |

Cmd+Z undoes a change to a table on the page. A change made in a query's
table is undone with Undo in the note that names it.

## Elsewhere

| Context | Shortcut | Action |
|---|---|---|
| Page title (while renaming) | Enter | Commit the new title |
| Page title (while renaming) | Escape | Cancel the rename |
| Block reference `((…))` (focused) | Enter | Jump to the referenced block |
| A block's references popover, on an entry (focused) | Enter | Jump to the referencing block |
| Assistant panel | Enter | Send the message |
| Assistant panel | Shift+Enter | New line in the message |
| Assistant panel | Escape | Close the panel |
| Link a local file | ↑ / ↓ | Move the highlight |
| Link a local file | Enter | Open the highlighted folder, or link the highlighted file |
| Link a local file | Backspace in an empty search | Go up one folder |
| Link a local file | Escape | Close |
| Confirmation dialog | Enter / Escape | Confirm / cancel; Escape leaves the menu, expanded image or viewer beneath it open |
| Expanded image | Escape | Close |
| PDF viewer (expanded) | Escape | Close |
| GoodLinks reader | Escape | Close |
