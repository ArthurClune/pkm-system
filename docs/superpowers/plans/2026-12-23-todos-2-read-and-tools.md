# Todos step 2: the todo read, CLI, MCP and assistant Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** An agent can list todos by date and status, and create, date and
change them, through the CLI, the MCP tools and the in-app assistant; the
same todo read answers offline.

**Architecture:** `pkm/todo.py` gains the one function every tool write goes
through (`change_todo`) and the date words. `GET /api/todos` filters by
status and leaves out saved conflict copies; it never decides what is
overdue, so the CLI and MCP tools filter by date themselves with their own
"today". A batch `mark` command reads its blocks in one request and is hash
guarded. The approval card resolves date words before it is shown, so what
was approved is what is written.

**Tech Stack:** Python 3.12, FastAPI, Pydantic, pytest, Hypothesis;
TypeScript, vitest.

**Spec:** `docs/superpowers/specs/2026-12-23-todos-design.md`, step 2 of
"Order of building" ("CLI and MCP", "New todos are due today",
"Constraints"). Bean: pkm-n7ur, which stays in progress after this.

## Global Constraints

- `WHEN` (read filter) is `overdue`, `today`, `week` (today and the next six
  days), `none`, or an ISO date. `S` is `todo`, `doing`, `waiting`, `done` or
  `open`, the default: everything except done.
- `DATE` (write) is an ISO date, `today`, `tomorrow`, a weekday name, or
  `none` to clear. A bare weekday is the next one, never today. Words are
  case-insensitive; weekdays also take their three-letter form.
- A tool that turns text into an open todo dates it today unless told
  otherwise. Text that is already a todo keeps the date it has, or its lack
  of one, unless a date is given.
- Changing status keeps the options; changing the date keeps the status and
  every other option. No edit changes any text outside the marker.
- "Today" is the calendar day on the machine running the command. Functional
  Core files take it as an argument. The server's date never decides what is
  overdue.
- Text saved under a `[[conflict]]` header is in no todo list or count.
- Output keeps the raw marker, so what an agent reads it can write back.
- No list is cut short without saying so.
- Marking a plain block done dates nothing: only an open todo is due.
- AGENTS.md rules on comments, FCIS headers, brands and generated artifacts
  apply. A route, response model or route docstring change regenerates
  `openapi.json` and the web types with `uv run python -m pkm.regen`.

## Review Focus

- A `mark` in a batch on a block an earlier command in the same batch created
  or updated: it applies to the text as the batch left it (Task 5).
- A write approved before midnight and run after it: the date shown on the
  card is the date written (Task 6).
- `--due` on a finished todo, or with `-D`: the status and the date are both
  as asked, and nothing else in the text moves (Tasks 1 and 4).
- A todo whose block sits several levels under a conflict header, or beside
  one: only the first is left out (Task 2).
- A filter that matches nothing, or a mistyped word: an empty list says 0,
  and a bad word is refused naming the words allowed, never read as "all"
  (Tasks 2 and 4).

## File map

| File | Change |
|---|---|
| `server/src/pkm/todo.py` | date words, due windows, `change_todo` |
| `server/src/pkm/server/routes_search.py`, `contracts/responses.py`, `server/grouping.py` | `status`, item times, conflict copies left out |
| `server/src/pkm/client/api.py`, `render.py` | `todos(page, status)`, due filter, "written" day |
| `web/src/replica/localApi/todos.ts` (new), `router.ts` | the same read offline |
| `server/src/pkm/server/shim_parity_dump.py` | parity cases |
| `server/src/pkm/planning.py`, `client/workflows.py`, `batch.py` | due on creates, status and due on edits, batch `mark` |
| `server/src/pkm/cli/main.py`, `mcp/tools.py` | the flags and arguments |
| `server/src/pkm/assistant/{policy,write_preview,target_reader}.py` | the card and the prompt |

---

### Task 1: Date words and the one change function

**Files:**
- Modify: `server/src/pkm/todo.py`
- Test: `server/tests/test_todo.py`

**Interfaces:**
- Consumes: `parse_marker`, `with_state`, `with_due`, `TodoState`.
- Produces:
  - `class NoDate(Enum)` with one member, `NO_DATE`; `Due = date | NoDate`.
    `Due | None` in a signature: `None` means "not given".
  - `class TodoWordError(ValueError)`.
  - `parse_due(word: str, today: date) -> Due`
  - `DueFilter`, a frozen dataclass with `matches(due: date | None) -> bool`,
    and `parse_when(word: str, today: date) -> DueFilter`
  - `StatusFilter = Literal["open", "todo", "doing", "waiting", "done"]` and
    `status_matches(text: str, status: StatusFilter) -> bool`
  - `change_todo(text: str, state: TodoState | None, due: Due | None, today: date) -> str`

- [ ] **Step 1: Write the failing tests**

```python
THU = date(2026, 12, 24)  # a Thursday

@pytest.mark.parametrize("word, day", [
    ("today", date(2026, 12, 24)), ("Tomorrow", date(2026, 12, 25)),
    ("friday", date(2026, 12, 25)), ("FRI", date(2026, 12, 25)),
    ("thursday", date(2026, 12, 31)), ("2027-01-02", date(2027, 1, 2)),
    ("none", NO_DATE)])
def test_parse_due(word, day): assert parse_due(word, THU) == day

@pytest.mark.parametrize("word", ["", "soon", "2026-02-30", "24/12", "week"])
def test_parse_due_refuses_other_words(word):
    with pytest.raises(TodoWordError, match="today, tomorrow, a weekday"): ...

# (word, days that match, days that do not); None is an undated todo
("overdue", [Dec 23], [Dec 24, None]), ("today", [Dec 24], [Dec 23, 25, None]),
("week", [Dec 24, Dec 30], [Dec 23, Dec 31, None]), ("none", [None], [Dec 24]),
("2026-12-28", [Dec 28], [Dec 27, None])

# change_todo(text, state, due, THU)
("x", "TODO", None)                      -> "{{TODO | due: 2026-12-24}} x"
("x", "WAITING", None)                   -> "{{WAITING | due: 2026-12-24}} x"
("x", "DONE", None)                      -> "{{DONE}} x"
("x", None, Dec 28)                      -> "{{TODO | due: 2026-12-28}} x"
("x", None, NO_DATE)                     -> "{{TODO}} x"
("> x", "TODO", NO_DATE)                 -> "> {{TODO}} x"
("{{TODO}} x", "DOING", None)            -> "{{DOING}} x"
("{{DONE}} x", "TODO", None)             -> "{{TODO}} x"
("{{DONE | due: 2026-12-01}} x", "TODO", None)
                                         -> "{{TODO | due: 2026-12-01}} x"
("{{WAITING | due: 2026-12-01}} x", None, Dec 28)
                                         -> "{{WAITING | due: 2026-12-28}} x"
("{{TODO | due: 2026-12-01}} x", "DONE", NO_DATE) -> "{{DONE}} x"
```

  Properties, over the texts the existing `test_todo.py` strategies draw:
  the text after the marker is unchanged by any `change_todo`; `parse_marker`
  of the result has the state and date asked for; applying the same change
  twice equals applying it once; any sequence of changes followed by the
  original state and date gives back the original text, except the bracket
  spelling after DOING or WAITING. State and due must each be reachable in
  every combination: assert it with `hypothesis.event`/`target` floors as the
  neighbouring properties do.

- [ ] **Step 2: Run them.** `cd server && uv run pytest -q tests/test_todo.py`
  Expected: FAIL, names not defined.
- [ ] **Step 3: Implement.** `change_todo` with neither `state` nor `due` is a
  `ValueError`: callers must have checked. A plain text marked DONE gets no
  date: only an open todo is due.
- [ ] **Step 4: Run them.** Expected: PASS. Show that each property fails for
  one mutant of `change_todo` and put the mutant in the report.
- [ ] **Step 5: Commit** `todos: date words and one function for every tool write (pkm-n7ur)`

### Task 2: The todo read

**Files:**
- Modify: `server/src/pkm/server/routes_search.py`, `server/src/pkm/server/grouping.py`, `server/src/pkm/contracts/responses.py`, `server/src/pkm/client/api.py`, `server/src/pkm/render.py`, `server/src/pkm/cli/main.py`, `server/src/pkm/mcp/tools.py`
- Regenerate: `web/src/api/openapi.json`, `web/src/api/types.d.ts`
- Test: `server/tests/test_todos_endpoint.py`, `test_render.py`, `test_client_api.py`, `test_cli_main_read.py`, `test_mcp_server.py`

**Interfaces:**
- Consumes: Task 1's `StatusFilter`, `status_matches`, `DueFilter`, `parse_when`.
- Produces:
  - `GET /api/todos?page&status` -> `TodosPayload{groups: list[TodoGroup], total: int}`;
    `TodoGroup{page_id, page_title, items: list[TodoItem]}`;
    `TodoItem{uid, text, created_at: int | None, updated_at: int | None}`.
    `status` defaults to `open`; any other word is a 422.
  - `PkmClient.todos(page: str | None = None, status: StatusFilter = "open") -> TodosPayload`
  - `filter_todos(payload: TodosPayload, when: DueFilter) -> TodosPayload` in
    `render.py`'s neighbour of your choice (Functional Core): keeps matching
    items, drops empty groups, recounts `total`.
  - `render_todos(payload, tz)` and `render_todos_bounded(payload, tz, max_chars, hint)`.
  - `pkm todos [-p PAGE] [--due WHEN] [--status S]`; MCP `todos(page, due, status)`.

- [ ] **Step 1: Write the failing tests.**
  - Each status lists only its own; `open` is TODO, DOING and WAITING; no
    `status` equals `open`; `status=late` is 422.
  - A conflict made through `POST /api/ops` (a stale `base_text_hash` on a
    todo): the live block is listed once and the saved copy is not. A guarded
    delete of a diverged subtree saves nested copies: none of them is listed.
    A todo on the same daily page, beside the header, is listed. A todo whose
    text merely mentions `[[conflict]]` is listed.
  - Items carry the block's `created_at` and `updated_at`.
  - Rendering: a dated todo is `- {{TODO | due: 2026-12-25}} x  ^uid`, as now;
    an undated one is `- {{TODO}} x  (written 2026-11-02)  ^uid`, the day in
    `tz`; with no `created_at` the bracket is left out.
  - `pkm todos --due overdue` against todos dated yesterday, today and never
    lists the first; the count is of what is shown; `--json` is filtered too.
    `--due soon` prints the allowed words to stderr and exits 1, before any
    request.
  - The MCP tool does the same, and still says so when its list is cut.
- [ ] **Step 2: Run them.** Expected: FAIL.
- [ ] **Step 3: Implement.** A conflict copy is a block below a block whose
  text starts with `[[conflict]] `. Find those headers through `refs` to the
  page `conflict`, not a second scan of every block, and walk down from them
  once per request; a parent cycle must terminate. Keep the single
  `instr(b.text, '{{')` test.
- [ ] **Step 4: Run the files above, then regenerate** with
  `uv run python -m pkm.regen`. Expected: PASS, and `git diff` shows the new
  models in `openapi.json`.
- [ ] **Step 5: Commit** `todos: list by status and date, without conflict copies (pkm-n7ur)`

### Task 3: The same read offline

**Files:**
- Create: `web/src/replica/localApi/todos.ts`
- Modify: `web/src/replica/localApi/router.ts`, `web/src/api/payloads.ts`, `server/src/pkm/server/shim_parity_dump.py`
- Regenerate: `shared/fixtures/shim_parity.json`
- Test: `web/src/replica/localApi/router.test.ts`, `parity.test.ts`, `payloadTypes.test.ts`

**Interfaces:**
- Consumes: Task 2's route and models; `todoOf` from `grammar/todo.ts`.
- Produces: `todosPayload(db: ReplicaDb, page: string | null, status: TodoStatus): TodosPayload`.

- [ ] **Step 1: Add parity cases** `todos_open`, `todos_page`, `todos_done`,
  `todos_unknown_page`, and to the seed: one todo in each state with and
  without a date, a quoted one, a `{{query}}` block, and a conflict header
  with a todo two levels below it and one beside it.
- [ ] **Step 2: Regenerate the fixture and run**
  `cd web && pnpm exec vitest run src/replica/localApi`.
  Expected: the new cases FAIL as not handled; every old case passes.
- [ ] **Step 3: Implement the handler.** An unknown `status` is a 422, as on
  the server; pin that in `router.test.ts`, since parity records only 200s. A
  page title is canonicalised as `/api/page/` does it.
- [ ] **Step 4: Run them.** Expected: PASS. Then break the conflict rule on
  the web side and show the parity test fails.
- [ ] **Step 5: Commit** `todos: the todo read answers offline (pkm-n7ur)`

### Task 4: Create and change with a date

**Files:**
- Modify: `server/src/pkm/planning.py`, `server/src/pkm/client/workflows.py`, `server/src/pkm/batch.py`, `server/src/pkm/cli/main.py`, `server/src/pkm/mcp/tools.py`, `server/src/pkm/todo.py` (`TaskMark` goes; `TodoState` replaces it)
- Test: `server/tests/test_planning.py`, `test_client_workflows.py`, `test_cli_main_write.py`, `test_mcp_server.py`

**Interfaces:**
- Consumes: Task 1's `change_todo`, `parse_due`, `Due`.
- Produces:
  - `save_blocks(..., todo: bool = False, due: Due | None = None)`
  - `edit_block(client, uid, text=None, mark: TodoState | None = None, due: Due | None = None, expect=())`
  - `plan_mark(uid, current_text, mark: TodoState | None, due: Due | None, today: date, page_title=None)`
  - `NewTodo{due: Due | None, today: date}`, a frozen dataclass.
    `Planner.creates`, `create_at` and `plan_save` take `todo: NewTodo | None`
    in place of the boolean, `None` for "not a todo". It keeps "no date
    given" apart from a date, since text that is already a todo is only
    re-dated by a date that was given.
  - `plan_batch(..., today: date)`, which Task 5 extends.
  - CLI `pkm save --todo [--due DATE]`,
    `pkm update <uid> [-D | -T | --doing | --waiting] [--due DATE]`.
  - MCP `save_note(..., todo, due)`, `update_block(uid, text, mark, due, expect)`
    with `mark` one of the four states.
  - Batch `todo` params gain `due: str | None`.

- [ ] **Step 1: Write the failing tests.**
  - `pkm save --todo "x"` stores `{{TODO | due: <today>}} x`; `--due none`
    stores `{{TODO}} x`; `--due friday` the coming Friday. Only top-level
    items of an outline are marked, as now. `--due` without `--todo` exits 1
    and sends nothing.
  - `save --todo "{{TODO}} x"` stores `{{TODO}} x`: it was a todo already.
    With `--due friday` it stores the Friday.
  - `update <uid> --waiting` on `{{TODO | due: 2026-12-25}} x` keeps the date;
    `--due tomorrow` alone on a plain block makes it a todo due tomorrow;
    `-D --due none` does both.
  - Two of `-D -T --doing --waiting` together, or `--due` with TEXT, exit 1
    with a message naming the choices, and send nothing.
  - A heading block keeps its level through any of these; the write carries
    `base_text_hash` of the text read.
  - A bad date word is refused before any request, in the CLI, the MCP tools
    and a batch `todo` (where the message names the item).
- [ ] **Step 2: Run them.** Expected: FAIL. Existing tests that expect an
  undated `{{TODO}} x` from `--todo`, `-T` or a batch `todo` now expect
  today's date: change those expectations, and list each in the report.
- [ ] **Step 3: Implement.** Every one of these goes through `change_todo`;
  no caller builds a marker itself. Shells call `date.today()`, once per
  command.
- [ ] **Step 4: Run the split server suite, pyrefly and ruff.** Expected: PASS.
- [ ] **Step 5: Commit** `todos: the CLI and MCP tools set a date and all four statuses (pkm-n7ur)`

### Task 5: Batch `mark`

**Files:**
- Modify: `server/src/pkm/batch.py`, `server/src/pkm/client/workflows.py`, `server/src/pkm/client/api.py`, `server/src/pkm/cli/main.py` (batch help), `server/src/pkm/mcp/tools.py` (docstring)
- Test: `server/tests/test_planning.py`, `test_client_workflows.py`, `server/tests/props/test_planner_props.py`

**Interfaces:**
- Consumes: `change_todo`, `parse_due`, `plan_mark`.
- Produces:
  - `MarkCommand{command: "mark", params: MarkParams{uid, mark?: TodoState, due?: str}}`;
    at least one of `mark` and `due`, or the item is refused.
  - `mark_uids(commands) -> list[BlockUid]`, first-seen, aliases left out.
  - `PkmClient.block_texts(uids: Sequence[BlockUid]) -> dict[BlockUid, BlockRefText]`
    over `GET /api/block-refs`, at most 50 uids a request.
  - `plan_batch(..., marked: Mapping[BlockUid, BlockRefText], today: date)`.

- [ ] **Step 1: Write the failing tests.**
  - Three marks on three blocks send one read and one `POST /api/ops`; 51
    send two reads. Each op carries the hash of the text read and the page
    title as its hint.
  - `{"uid": "u", "due": "tomorrow"}` on an overdue DOING block moves the
    date and keeps DOING.
  - `update` then `mark` on one block: the mark applies to the updated text,
    and its hash is of that text. `create as: "a"` then `mark {{a}}` works
    with no read. Two marks on one block both hold.
  - A `mark` on a uid no block has fails the whole batch before anything is
    sent, naming the item: with no text there is nothing to write.
  - Neither `mark` nor `due`, an unknown state, or a bad date word is refused
    before any read.
  - Property, in `test_planner_props.py`: over random batches of create,
    update, mark and delete, applying the planned ops to the model leaves
    each marked block with the text `change_todo` gives when folded over the
    same commands. Give marks after an update and marks on an alias a
    labelled floor, and show one mutant that fails.
- [ ] **Step 2: Run them.** Expected: FAIL.
- [ ] **Step 3: Implement.** Keep the current text of every fetched, created
  and updated block in `_BatchCtx`, advanced in `record`, beside the subtree
  models that already do this for deletes.
- [ ] **Step 4: Run the split server suite, pyrefly and ruff.** Expected: PASS.
- [ ] **Step 5: Commit** `todos: a batch can set the status and date of several blocks (pkm-n7ur)`

### Task 6: The assistant's card and prompt

**Files:**
- Modify: `server/src/pkm/assistant/policy.py`, `write_preview.py`, `target_reader.py`
- Test: `server/tests/test_assistant_policy.py`, `test_approval_guard.py`, `test_write_preview.py`

**Interfaces:**
- Consumes: `change_todo`, `parse_due`, Task 5's `batch:mark`.
- Produces: `check_write(short, tool_input, today: date)`; `batch:mark` in
  `WRITE_PREVIEW_FIELDS` and `CURRENT_TEXT_ENTRIES`; a content row `becomes`.

- [ ] **Step 1: Write the failing tests.**
  - `todos` stays a read, with no card. `batch` with `mark` items, and
    `update_block` with `due`, show a card.
  - A card for `mark` or `due` on a block shows the block's text now and a
    `becomes` row holding the text it will have, with the ISO date.
  - Date words are resolved when the card is made. The input that runs after
    Allow (`approved_input`) holds the ISO date, also where the date came
    from the default: build the card with `today` = 23 December, run the
    approved input with `today` = 24 December, and the stored text has the
    date the card showed. Cover `save_note(todo=True)`, a batch `todo`,
    `update_block(mark=)` on a plain block, and a batch `mark` on one.
  - A batch `mark` on an existing block adds that block to `expect` with its
    text hash; the write is refused if the block changed since the card.
  - A bad date word is refused with no card, and the message says which words
    are allowed.
- [ ] **Step 2: Run them.** Expected: FAIL.
- [ ] **Step 3: Implement.** In a batch, a `mark` on a block an earlier item
  changes shows `becomes` for the text as the batch will have left it, or no
  `becomes` row when that needs more than the card has read. Add a short
  "Todos" section to `SYSTEM_PROMPT`: the marker's form, that `todos` filters
  by `due` and `status`, that new todos are due today unless told otherwise,
  and that several changes go in one `batch` of `mark` commands.
- [ ] **Step 4: Run the split server suite, pyrefly and ruff.** Expected: PASS.
- [ ] **Step 5: Commit** `todos: the approval card shows the status and date a write leaves (pkm-n7ur)`

### Task 7: Docs, the pkm skill, and the gates

**Files:**
- Modify: `docs/cli.md`, `docs/architecture/cli-and-mcp.md`, `docs/architecture/backend.md`, `docs/architecture/assistant.md`, `docs/architecture/sync-and-offline.md` (only where they now say something false or owe a row), `.claude/skills/pkm/SKILL.md`, `server/src/pkm/cli/main.py` (help text), bean pkm-n7ur

- [ ] **Step 1: Docs**, through the `architecture-docs` skill. State why the
  due filter runs in the client, why conflict copies are found from the header
  down, and why the card resolves date words. The skill file goes through
  `superpowers:writing-skills`.
- [ ] **Step 2: Drive the real CLI** against a scratch server on port 8975
  with its own `PKM_CLI_CONFIG`: save, list by each filter, change, a batch
  `mark`, and a conflict copy. Put the transcript in the report.
- [ ] **Step 3: Gates, serially:** split server suite with pyrefly and ruff;
  `pnpm verify`; `proptest/check.sh server`, then `web`; `perf/check.sh`. The
  read now returns two times per todo and leaves out conflict copies, so
  `todos/all` may rise: find out what each part costs, and report the table.
  Never `--bootstrap`.
- [ ] **Step 4: Tick the bean's step 2 notes** and commit
  `todos: docs and the pkm skill for dates and statuses (pkm-n7ur)`
