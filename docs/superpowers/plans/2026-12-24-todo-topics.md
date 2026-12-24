# Todos by topic: implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The Todos page is a table sorted by topic or by due date, where a todo's topic is the line it is nested under or a `topic:` in its marker.

**Architecture:** The marker grammar gains a `topic` option on both sides. `/api/todos` (and its offline twin) says for each todo which line and which todo it is under; the reader works the topic out from that, in one small core module on each side held together by a fixture. The page, the CLI and the MCP tools read topics through that module.

**Tech stack:** FastAPI and SQLite (Python 3.12), React and TypeScript, pytest, vitest, Playwright.

**Spec:** `docs/superpowers/specs/2026-12-24-todo-topics-design.md`. Its section "Which topic a todo has" is authoritative for the rules.

## Global constraints

- No note is rewritten in bulk, and setting a topic never moves a block. A change touches only the marker.
- `web/tooling/budgets.json` `initialEntryBytes` (602,000) is not raised. Topic code loads with the Todos page: nothing in the entry chunk (`grammar/scan.ts`, `grammar/todo.ts`, `todos/feed.ts`, `todos/openTodos.ts`) imports it.
- FCIS headers and the comment rules of `AGENTS.md`. No new design token.
- A wrong topic word fails in the same words in the CLI, MCP and the approval card.
- The repo is public: no real note text or page titles in tests, beans or commits.
- The due strip on daily notes stays as it is.

## Review focus

1. The section line is renamed, here or on another device, while the Todos page is open: rows show the new topic with no reload by hand (Task 2).
2. A new topic typed with characters an option cannot hold, such as `R&D [core] | ops`: they are dropped, and the marker stays readable (Tasks 1 and 3).
3. A section line that is a long meeting note with links: the cell cuts it with an ellipsis, the whole name is in its title, and the table does not widen (Task 5).
4. `Work`, `work` and `[[Work]]` as section lines on two pages: one topic (Task 3).
5. A todo whose parent todo is done and so not listed: it keeps the topic of the line above that parent (Tasks 2 and 3).

---

### Task 1: The marker's `topic:` option

**Files:**
- Modify: `server/src/pkm/todo.py`, `server/tests/test_todo.py`, the generator of `shared/fixtures/todo_parity.json` (`server/tests/test_todo_parity_fixture.py`)
- Create: `web/src/grammar/todoTopic.ts` (Functional Core), `web/src/grammar/todoTopic.test.ts`
- Modify: `web/src/grammar/todo.ts` only to export what `todoTopic.ts` needs

**Interfaces, produced:**
- Python: `TodoMarker.topic: str | None`; `with_topic(text: str, topic: str | None) -> str`; `topic_value(name: str) -> str | None`; `change_todo(text, state, due, today, topic: Topic | None = None)`, where `Topic = str | NoTopic` and `NO_TOPIC` clears it, as `Due` and `NO_DATE` do; `given_topic(word: str | None) -> Topic | None` (`none` in any case gives `NO_TOPIC`; a word with no value left raises `TodoWordError`).
- TypeScript: `topicOf(text: string): string | null`, `withTopic(text: string, topic: string | null): string`, `topicValue(name: string): string | null`.

**Decisions:**
- `topic_value` turns each brace, square bracket, `|`, backtick and newline into a space, folds runs of spaces to one, trims, and gives `None` for nothing left.
- The last `topic` segment with a value counts, as for `due`. A new one goes after the last `due` segment, else last. An existing one is replaced where it stands, and further ones are dropped. Clearing the only option leaves the bare marker.
- After a kept segment that ends in ` |`, appending would misread the separator: insert before such a segment, as `with_due` does by going first.
- `change_todo` accepts a topic alone; the "needs" error now reads "a state, a due date or a topic".

- [ ] **Step 1:** Failing tests on both sides, including: `with_topic("{{TODO}} x", "Work") == "{{TODO | topic: Work}} x"`; `with_topic("{{TODO | due: 2026-12-25}} x", "Work") == "{{TODO | due: 2026-12-25 | topic: Work}} x"`; `with_topic("> {{[[TODO]] | topic: A | x: 1}} y", "B") == "> {{[[TODO]] | topic: B | x: 1}} y"`; clearing gives back the text from before; `with_due` and `with_state` keep a topic; `topic_value("R&D [core] | ops") == "R&D core ops"`; `{{TODO | topic: }} x` has no topic and keeps its bytes; text with no marker is unchanged.
- [ ] **Step 2:** Run them; they fail on the missing names.
- [ ] **Step 3:** Implement, then add `topic`, `with_topic` (`"Work"`) and `without_topic` to every fixture case, plus cases for the texts above. Regenerate with the command in `docs/architecture/backend.md` § Generated artifacts. `todoTopic.test.ts` replays them.
- [ ] **Step 4:** Extend the marker's existing property tests with topic changes: the text outside the marker is kept, and set then clear gives the original back. Show one mutant failing.
- [ ] **Step 5:** `cd server && uv run pytest -q tests/test_todo.py tests/test_todo_parity_fixture.py`, `uv run pyrefly check`, `cd web && pnpm vitest run src/grammar`. All pass. Commit.

### Task 2: What each todo is under

**Files:**
- Modify: `server/src/pkm/contracts/responses.py`, `server/src/pkm/server/{ancestors_db,grouping,routes_search}.py`, `web/src/replica/localApi/todos.ts`, `web/src/todos/{sections,feed,feedLoads}.ts`, `web/src/props/todos/{model,arbitraries,run}.ts`, `server/src/pkm/server/shim_parity_dump.py`
- Regenerate: `openapi.json`, `types.d.ts`, `shim_parity.json`
- Test: `server/tests/test_todos_endpoint.py`, `test_grouping.py`, `web/src/todos/feed.test.ts`

**Interfaces, produced:**
- `TodoItem.section: TodoSection | None` (`uid`, `text`) and `TodoItem.parent: BlockUid | None`, both left out of the JSON when empty (`OmitEmptyModel`).
- `parent` is the nearest ancestor that is a todo of any status. `section` is the block directly above the outermost todo in the item's chain of ancestors, the item itself included; empty when that one is at the top level.
- `TodoEntry` in `sections.ts` gains `section?: { uid: BlockUid; text: string }` and `parent?: BlockUid`.

**Decisions:**
- One walk serves order and nesting: the positions read also returns `text`. The "only todo on its page" shortcut goes, since that todo needs its section too. Keep `UNION`, and no per-row path string. A corrupt parent cycle ends the walk.
- The feed replays an `update_text` of a listed section line into the `section.text` of every entry under it, and such a batch is not quiet. A todo created locally has no section until the reload its batch already asks for.

- [ ] **Step 1:** Failing server tests: a todo under a line, under a todo under a line (`parent` is the todo, `section` the line), under a note under a todo (the same), under a done todo with `status=open`, and at the top level (both keys absent).
- [ ] **Step 2:** Failing feed tests: a local and a remote `update_text` of a section line change `section.text` at once; the remote one sets `wanted`; with nothing changed the array is the same one.
- [ ] **Step 3:** Implement both sides, regenerate, and add the nested shapes to the shim parity cases.
- [ ] **Step 4:** Put section lines in the feed's property model and generator, with a labelled path and a floor for "a section line of a listed todo was edited", and a teeth route that drops the new replay rule. Run `PROPTEST_PORT=8991 proptest/check.sh web --file todos` and `proptest/check.sh server`.
- [ ] **Step 5:** `cd server && uv run pytest -q`, `cd web && pnpm test:unit && pnpm build`. Report the entry chunk's size. Commit.

### Task 3: Topic rules, and topics in the CLI, MCP and assistant

**Files:**
- Create: `server/src/pkm/todo_topics.py` and `web/src/todos/topics.ts` (both Functional Core), `shared/fixtures/todo_topics.json` with its server generator test, `web/src/todos/topics.test.ts`
- Modify: `server/src/pkm/{todo_list,render,planning,batch}.py`, `client/workflows.py`, `cli/main.py`, `mcp/tools.py`, `assistant/write_preview.py` and their tests; `docs/cli.md`, `.claude/skills/pkm/SKILL.md`

**Interfaces:**
- Consumes: Task 1's functions, Task 2's `section` and `parent`.
- Produces, Python: `line_topic(text: str) -> str | None`; `topics_of(payload: TodosPayload) -> dict[BlockUid, str | None]`; `filter_topic(payload, name: str | None) -> TodosPayload`.
- Produces, TypeScript: `lineTopic(text: string): string | null`; `topicsOf(entries: readonly TodoEntry[]): Map<BlockUid, string | null>`; `topicKey(name: string): string` (for comparing without case).

**Decisions:**
- `line_topic` reads one line: a leading `> ` goes; `[label](url)` becomes its label; `[[`, `]]`, `**`, `__`, `~~`, `^^`, a `#` that starts a word, and `:` at the end go; then `topic_value`. It gives `None` for text that starts with `{{`, a code fence or `![`, or that is nothing but a block reference.
- `topics_of` follows the spec's five rules. A parent that is not in the payload is passed over in favour of `section`. The spelling shown for a key is the first in payload order.
- `pkm todos` prints `(topic NAME)` after the uid and before `(written DAY)`.
- `--topic` needs `--todo` on `save`, as `--due` does. On `update` it can be given with a status or a date, but not with new text. The batch commands `todo` and `mark` take `topic`.
- The approval card settles the topic as it settles the date, and shows the text the write leaves.

- [ ] **Step 1:** Fixture cases for every rule and every form of line above, plus `Work`/`work`/`[[Work]]` giving one topic, a tag on a parent reaching its child, a child's own tag winning, an ordinary page's title, and `TODO` and a daily note giving none.
- [ ] **Step 2:** Failing tests for each command, tool and card in the table under "CLI and MCP" in the spec, including `--topic none` for reading and for clearing.
- [ ] **Step 3:** Implement. Update the `--help` texts, tool docstrings, `docs/cli.md` § Todos and the pkm skill's Todos section.
- [ ] **Step 4:** Full server gates: `uv run pytest -q`, `uv run pyrefly check`, `uv run ruff check`; `cd web && pnpm vitest run src/todos`. Commit.

### Task 4: Topic changes from a list, and the add box goes

**Files:**
- Modify: `web/src/todos/{todoWrites,useTodoWrites,useRowFocus}.ts`, `web/src/components/TodoMeta.tsx`, `web/src/props/todos/{historyRun,history.prop,historyTeeth.prop}.ts`, `web/src/styles.css`, `web/e2e/todos-view.spec.ts`
- Delete: `web/src/todos/{AddTodo.tsx,addDraft.ts,typedDue.ts}` and their tests, `web/src/props/todos/addDraft*`

**Interfaces, produced:** `TodoChange` gains `{ kind: "topic"; topic: string | null }`. `CONTROL_OF` gains `topic: ".todo-topic button"`.

**Decisions:**
- Messages: `Topic Work: "…"`, `No topic of its own: "…"`, and for several `3 todos, topic Work`. Undoing a block changed since puts the topic back only while it is still what the change made it, as for the date.
- `useTodoWrites` loses `add`, and with it everything only the add line used: `planAdd`, `addOp`, `deleteAddedOp`, `nextAddKey`, the `add*Message` functions, `lastAddKey`, `ADD_LINE`, `DueButton`'s `typed` and `children`, and `orderIdxFromClock` if nothing else calls it. `TodosPage` stops rendering the box.
- Update `docs/architecture` where it names what is deleted (the add line's sections, its row in checks.md, the clock key).

- [ ] **Step 1:** Failing unit tests for the change, its three messages, its undo and redo, and undo after another edit.
- [ ] **Step 2:** Implement, delete, and add topic changes to the undo history's property suite with a teeth route.
- [ ] **Step 3:** `PROPTEST_PORT=8991 proptest/check.sh web --file todos`, `E2E_PORT=8986 pnpm verify`. Commit.

### Task 5: The table

**Files:**
- Create: `web/src/todos/todoTable.ts` (Functional Core: groups and order), `web/src/todos/TopicButton.tsx` (the cell and its picker), tests beside each
- Modify: `web/src/todos/{sections.ts,TodosPage.tsx}`, `web/src/prefKeys.ts`, `web/src/styles.css`, `web/src/views/Todos.test.tsx`, `web/e2e/todos-view.spec.ts`

**Interfaces:**
- Consumes: `topicsOf`, `topicKey`, `topicValue`, the `topic` change, `todoSections`.
- Produces: `type TodoSort = "topic" | "due"`; `todoGroups(entries, sort, today, nowMs): TodoTableGroup[]`, where a group is `{ id: string; name: string; kind: "topic" | "due" | "done"; rows: { entry: TodoEntry; topic: string | null; ownTopic: boolean; depth: number; under: string | null }[] }`.

**Decisions:**
- Order, headings, default sort and what a row shows are in the spec, "The Todos page". The group for no topic is named "No topic".
- In a topic, a row is indented when its parent is a row of the same group; the parent and those under it move as one, placed by the parent's date. `depth` counts listed parents. `under` is the parent's text without its marker, and is set in the due sort only.
- The sort is a stored preference, `pkm:todos-sort`, values `topic` and `due`.
- It is a real `<table>`: a `<tbody>` for each group with a `<th scope="rowgroup">` heading, and `aria-sort` on the sorted column. The sort controls are buttons in the header cells. On a narrow pane the topic and date wrap under the text by a container query, not a window one.
- The picker uses `Popover` as `DuePopover` does, and gives focus back to its cell. The text field takes Enter; picking the topic a todo already has closes it and writes nothing. Offered topics are those of the listed todos, in alphabetical order.
- A row that changes group keeps the keyboard's place through `useRowFocus`.
- With no write access (offline limits), topic and date are plain text.

- [ ] **Step 1:** Failing tests of `todoGroups`: both sorts, none last, alphabetical without case, nested rows, a parent and child with different topics (not nested), a done parent, and Done this week last in both.
- [ ] **Step 2:** Failing component tests: sorting by each header and its return after a remount, setting, creating and clearing a topic, the picker's keys and focus, "Set date" on an undated row, "Move all to today", and a long name's `title`.
- [ ] **Step 3:** Implement; `pnpm test:unit`.
- [ ] **Step 4:** e2e: todos under two section lines show in two groups; a topic set from the picker survives a reload; Cmd-Z clears it.
- [ ] **Step 5:** `E2E_PORT=8986 pnpm verify`. Screenshots through the `verify` skill in light and dark, at desktop, iPad (820 px) and phone (390 px) widths; look at each one. Commit.

### Task 6: Help, docs and the merge gates

**Files:** `docs/keyboard.md`, `docs/architecture/{frontend,frontend-rendering,cli-and-mcp,backend,styling,checks}.md`, `docs/architecture/contracts/frontend.md`, the bean

- [ ] **Step 1:** A "Todos" section in `docs/keyboard.md` before "Query tables": adding one (`/todo`, Cmd+Enter, and that a line above gives the topic), dating it, its statuses as written, its topic and `topic:`, and what the Todos page shows and how it sorts. For users, with no design reasons. The heading of the page becomes "Help" if "Keyboard shortcuts" no longer covers it, with "Keyboard shortcuts" as its first section.
- [ ] **Step 2:** Architecture docs through the `architecture-docs` skill: the topic rules and why the reader works them out, the feed's new row, the new fields of `/api/todos`, the table's stylesheet rules.
- [ ] **Step 3:** All gates in order, on a quiet machine: server suite, pyrefly, ruff, `pnpm verify`, `proptest/check.sh`, `perf/check.sh`. Report the perf table. The todo read may cost a little more; say how much.
- [ ] **Step 4:** Tick the bean and commit.
