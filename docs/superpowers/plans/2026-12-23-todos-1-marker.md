# Todos step 1: marker, chip and `/todo` Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A todo carries a due date and one of four statuses in its block's
text, shows them, and gets its date from `/todo`, Cmd-Enter or a click.

**Architecture:** The marker `{{STATE | due: YYYY-MM-DD}}` is read and
rewritten by one pure module on each side (`server/src/pkm/todo.py`,
`web/src/grammar/todo.ts`), held together by a generated fixture. The
tokenizer adds a `todo-meta` segment at the end of a dated block, which
renders as a chip. One picker component serves the editor (mouse only) and a
popover (focusable). "Today" enters pure code as an argument.

**Tech Stack:** Python 3.12, pytest, Hypothesis; React 19, TypeScript,
vitest, fast-check, Playwright.

**Spec:** `docs/superpowers/specs/2026-12-23-todos-design.md`, step 1 of
"Order of building". Steps 2 to 5 get their own plans, each written when the
one before has merged. Bean: pkm-n7ur, which stays in progress after this.

## Global Constraints

- States: `TODO`, `DOING`, `WAITING` (open), `DONE`. The stored date is
  always ISO, `due: 2026-12-25`.
- A marker counts only at the start of a block, after an optional exact
  `> `. `{{[[TODO]]}}` and its one-sided variants still read. DOING and
  WAITING are always written without inner brackets.
- A date that does not exist, or an unknown option, leaves a valid todo with
  no date and its text as typed.
- No edit changes any text outside the marker.
- A new todo is due today. A `{{TODO}}` typed by hand stays undated.
- Chip text: "Today", "Tomorrow", otherwise "Fri 25 Dec", with the year when
  it is not this year.
- The picker opened from the block editor is mouse only and never takes
  focus. Anywhere else it is also usable by keyboard.
- Functional Core files take today as an argument. Only shells call
  `new Date()`.
- The two sides strip and match alike: `[0-9]` never `\d` in Python, and the
  web uses `strip` from `grammar/macroOptions.ts`, never `trim()`.
- AGENTS.md rules on comments, FCIS headers and brands apply. Run commands
  from the worktree. Never stage `web/node_modules`.

## Review Focus

1. Clicking a chip, or a key pressed in its popover, must not open the block's
   editor or act on selected blocks. → Task 6
2. Another device edits the block while its popover is open: the pick changes
   the date in the new text, and the new wording survives. → Task 6
3. The app is left open overnight: "Today" turns into an overdue date when the
   window is next looked at. → Task 4
4. A pick or Cmd-Enter is one undo step, and Cmd-Z gives back the exact
   text. → Task 7 e2e
5. A todo ending in a code fence, a query or a link still shows its chip, last.
   → Task 4

---

### Task 1: The marker on the server

**Files:**
- Modify: `server/src/pkm/todo.py`, `server/src/pkm/server/routes_search.py`
  (`todos`), `server/src/pkm/regen.py` (`STEPS`)
- Create: `server/src/pkm/todo_parity_dump.py`,
  `shared/fixtures/todo_parity.json` (generated)
- Test: `server/tests/test_todo.py`, `server/tests/test_todos_endpoint.py`,
  `server/tests/test_todo_parity_fixture.py` (create)

**Interfaces — Produces:**

```python
TodoState = Literal["TODO", "DOING", "WAITING", "DONE"]
TaskMark = Literal["TODO", "DONE"]        # what the CLI and MCP accept today

@dataclass(frozen=True)
class TodoMarker:
    state: TodoState
    due: datetime.date | None

def parse_marker(text: str) -> TodoMarker | None
def is_open(text: str) -> bool            # replaces is_todo
def with_state(text: str, state: TodoState | None) -> str
def with_due(text: str, due: datetime.date | None) -> str
```

`marker_state` and `is_todo` go; `TaskMark` stays unwidened, so the tools'
contract does not change in this step.

The grammar, which Task 2 repeats exactly:

```python
r"^(?P<quote>> )?\{\{(?P<open>\[\[)?(?P<state>TODO|DOING|WAITING|DONE)"
r"(?P<close>\]\])?(?P<options> +\| [^{}\[\]`\n]*)?\}\}"
```

`options` starts with its padding and first separator. Drop up to and
including the first `| `, then cut the rest at each ` | `; keep the raw
segments. A segment is `name: value`, name stripped and lowercased. `due`
takes a value that fullmatches `[1-9][0-9]{3}-[0-9]{2}-[0-9]{2}` and is a real
date; the last valid one wins.

`with_due` on text with no marker returns it unchanged. Setting puts
`due: <iso>` where the first `due` segment was and drops the others, or
puts it first when there was none: after a segment that ends in ` |` it would
not read back. Clearing drops every `due`
segment. Other segments keep their bytes. No segments left means no options.

- [ ] **Step 1: Write the failing tests** in `test_todo.py`

```python
XMAS = date(2026, 12, 25)

@pytest.mark.parametrize("text,marker", [
    ("{{TODO}} x", TodoMarker("TODO", None)),
    ("{{DOING}} x", TodoMarker("DOING", None)),
    ("{{TODO | due: 2026-12-25}} x", TodoMarker("TODO", XMAS)),
    ("> {{WAITING | due: 2026-12-25}} x", TodoMarker("WAITING", XMAS)),
    ("{{[[TODO]] | due: 2026-12-25}} x", TodoMarker("TODO", XMAS)),
    ("{{TODO   |   DUE:   2026-12-25  }} x", TodoMarker("TODO", XMAS)),
    ("{{TODO | due: 2026-02-30}} x", TodoMarker("TODO", None)),
    ("{{TODO | due: 25 Dec}} x", TodoMarker("TODO", None)),
    ("{{TODO | colour: red}} x", TodoMarker("TODO", None)),
    ("{{TODO | }} x", TodoMarker("TODO", None)),
    ("{{TODO | due: 2026-12-25 | due: nope}} x", TodoMarker("TODO", XMAS)),
    ("{{TODO|due: 2026-12-25}} x", None),
    ("{{TODO | due: [[A]]}} x", None),
    ("{{TODO | due: 2026-12-25", None),
])
def test_parse_marker(text, marker): assert parse_marker(text) == marker

def test_with_state_keeps_options_and_brackets_only_todo_and_done():
    assert with_state("{{TODO | due: 2026-12-25}} x", "DONE") == "{{DONE | due: 2026-12-25}} x"
    assert with_state("{{[[TODO]] | a: b}} x", "DOING") == "{{DOING | a: b}} x"
    assert with_state("{{[[TODO]]}} x", "DONE") == "{{[[DONE]]}} x"
    assert with_state("{{DOING}} x", "TODO") == "{{TODO}} x"
    assert with_state("> {{TODO | due: 2026-12-25}} x", None) == "> x"

def test_with_due():
    assert with_due("{{TODO}} x", XMAS) == "{{TODO | due: 2026-12-25}} x"
    assert with_due("{{TODO | due: 2026-01-01 | a: b}} x", XMAS) == "{{TODO | due: 2026-12-25 | a: b}} x"
    assert with_due("{{TODO | due: nope | a: b | due: x}} x", None) == "{{TODO | a: b}} x"
    assert with_due("> {{[[DONE]] | due: 2026-12-25}} x", None) == "> {{[[DONE]]}} x"
    assert with_due("plain", XMAS) == "plain"
```

Add three Hypothesis properties over texts drawn as quote × bracket variant ×
state × options (a mix of valid and invalid `due`, unknown names, empty) ×
tail: `parse_marker(with_state(t, s)).state == s` with `due` unchanged and the
tail unchanged; `parse_marker(with_due(t, d)).due == d` with state and tail
unchanged; and for a text with no `due` segment,
`with_due(with_due(t, d), None) == t`. Convert the existing `marker_state`
and `is_todo` tests to `parse_marker` and `is_open`.

In `test_todos_endpoint.py`: blocks `{{DOING}} a`, `{{WAITING}} b`,
`{{TODO | due: 2026-12-25}} c` are listed, `{{DONE | due: 2026-12-25}} d` is
not.

- [ ] **Step 2: Run and see them fail**

Run: `cd server && uv run pytest -q tests/test_todo.py tests/test_todos_endpoint.py`
Expected: FAIL, `cannot import name 'TodoMarker'`.

- [ ] **Step 3: Implement** `todo.py` as above, and in `todos` widen the SQL
  prefilter to the three open words and decide with `is_open`. Correct both
  docstrings.

- [ ] **Step 4: Add the fixture.** `todo_parity_dump.py` follows
  `macro_options_parity_dump.py`: `fixture()` returns `{"cases": [...]}`, each
  `{"text", "state", "due", "with_state": {TODO, DOING, WAITING, DONE, null},
  "with_due", "without_due"}`, with `with_due` using 2026-12-25 and the null
  state keyed `"plain"`. Its texts are every one in Step 1 plus the lenient
  bracket spellings, `{{DONE}}x` with no space, a block that is only a marker,
  and U+0085 and U+FEFF beside a date. Add
  `Step("todo-parity", "pkm.todo_parity_dump", target="shared/fixtures/todo_parity.json")`
  after `macro-options-parity`, and a currency test like
  `test_macro_options_parity_fixture.py`.

- [ ] **Step 5: Regenerate and verify**

Run: `cd server && uv run python -m pkm.regen && uv run pytest -q && uv run pyrefly check && uv run ruff check`
Expected: all pass; `git status` shows the new fixture and `openapi.json` with
its generated types, no other generated file.

- [ ] **Step 6: Commit** `todos: statuses and due dates in the marker, server side (pkm-n7ur)`

---

### Task 2: The marker on the web

**Files:**
- Create: `web/src/grammar/isoDate.ts` (Functional Core)
- Modify: `web/src/grammar/scan.ts` (`TODO_RE`, the todo token),
  `web/src/grammar/todo.ts`, `web/src/api/brands.ts`,
  `server/src/pkm/brand_registry.py`, `web/src/test-mint.ts`
- Test: `web/src/grammar/isoDate.test.ts`, `todo.test.ts`, `scan.test.ts`,
  `todo.props.test.ts` (create)

**Interfaces**
- Consumes: `shared/fixtures/todo_parity.json`, Task 1's grammar.
- Produces:

```ts
// brands.ts
export type IsoDate = string & { readonly __brand: "IsoDate" };
// isoDate.ts: the only mint site
export function isoDate(d: Date): IsoDate;                 // local calendar day
export function parseIsoDate(text: string): IsoDate | null;
export function dateOfIso(iso: IsoDate): Date;             // local midnight
export function addDays(iso: IsoDate, days: number): IsoDate;
export function nextMonday(today: IsoDate): IsoDate;       // strictly after today
// scan.ts
export type TodoState = "TODO" | "DOING" | "WAITING" | "DONE";
// the "todo" token's `state` becomes TodoState and it gains
//   options: readonly string[]  (raw segments)   due: IsoDate | null
// todo.ts; every function here handles the `> ` prefix
export function todoOf(text: string): { state: TodoState; due: IsoDate | null } | null;
export function withTodoState(text: string, state: TodoState | null): string;
export function withDue(text: string, due: IsoDate | null): string;
export function newTodo(text: string, due: IsoDate): string; // unchanged if already a todo
export function toggleTodo(text: string): string | null;     // open -> DONE, DONE -> TODO
export function caretAfterEdit(before: string, after: string, caret: number): number;
```

`caretAfterEdit` is the caret rule now inline in `keyboardPolicy.ts`: shift by
the length change, clamped to the new text. Leave `cycleTodo` and
`hasTodoMarker` in place; Task 3 deals with them.

- [ ] **Step 1: Write the failing tests**

```ts
test("isoDate uses the local day, and parse refuses a day that does not exist", () => {
  expect(isoDate(new Date(2026, 11, 25, 23, 59))).toBe("2026-12-25");
  expect(parseIsoDate("2026-02-30")).toBeNull();
  expect(parseIsoDate("0026-01-01")).toBeNull();
  expect(parseIsoDate("2028-02-29")).toBe("2028-02-29");
});
test("addDays crosses clock changes, months and years by calendar day", () => {
  expect(addDays(isoDateOf("2026-03-28"), 2)).toBe("2026-03-30");
  expect(addDays(isoDateOf("2026-10-24"), 2)).toBe("2026-10-26");
  expect(addDays(isoDateOf("2026-12-31"), 1)).toBe("2027-01-01");
});
test("nextMonday is never today", () => {
  expect(nextMonday(isoDateOf("2026-12-23"))).toBe("2026-12-28");
  expect(nextMonday(isoDateOf("2026-12-27"))).toBe("2026-12-28");
  expect(nextMonday(isoDateOf("2026-12-28"))).toBe("2027-01-04");
});
```

`todo.test.ts` replays every fixture case through `todoOf`, `withTodoState`
and `withDue`, and adds:

```ts
expect(newTodo("> buy milk", D)).toBe("> {{TODO | due: 2026-12-25}} buy milk");
expect(newTodo("{{DONE}} x", D)).toBe("{{DONE}} x");
expect(toggleTodo("{{WAITING | due: 2026-12-25}} x")).toBe("{{DONE | due: 2026-12-25}} x");
expect(toggleTodo("{{DONE | due: 2026-12-25}} x")).toBe("{{TODO | due: 2026-12-25}} x");
```

`scan.test.ts`: `` {{TODO | `a}} b` `` is no todo and keeps its code token.
`todo.props.test.ts` states the three Task 1 properties in fast-check.

- [ ] **Step 2: Run and see them fail**

Run: `cd web && pnpm vitest run src/grammar`
Expected: FAIL, `isoDate` not found.

- [ ] **Step 3: Implement.** Register `IsoDate` in `brand_registry.py` (mint
  site `grammar/isoDate.ts`, a test mint `isoDateOf` in `test-mint.ts` and its
  shape), following [checks.md § Brand rules](../../architecture/checks.md#brand-rules),
  then regenerate with `cd server && uv run python -m pkm.regen`.

- [ ] **Step 4: Verify**

Run: `cd web && pnpm vitest run src/grammar && pnpm typecheck && pnpm lint && cd ../server && uv run pytest -q`
Expected: PASS.

- [ ] **Step 5: Commit** `todos: the web reads and writes the same marker (pkm-n7ur)`

---

### Task 3: New todos are due today

**Files:**
- Modify: `web/src/grammar/todo.ts` (`cycleTodo`),
  `web/src/outline/keyboardPolicy.ts` (`EditorKeyInput`),
  `web/src/outline/slashCommands.ts`, `web/src/components/BlockInput.tsx`
- Test: `todo.test.ts`, `keyboardPolicy.test.ts`, `slashCommands.test.ts`

**Interfaces**
- Consumes: Task 2.
- Produces: `cycleTodo(text: string, today: IsoDate): string`;
  `EditorKeyInput.today: IsoDate`, filled by `BlockInput` from `new Date()`;
  a new `SlashPick` member
  `{ kind: "todo"; text: string; cursor: number }`, returned by `planPick`
  for `/todo`. Until Task 5 `BlockInput` treats it as `text`.

- [ ] **Step 1: Write the failing tests**

```ts
expect(cycleTodo("buy milk", D)).toBe("{{TODO | due: 2026-12-25}} buy milk");
expect(cycleTodo("{{TODO}} x", D)).toBe("{{DONE}} x");
expect(cycleTodo("{{DOING | due: 2026-01-01}} x", D)).toBe("{{DONE | due: 2026-01-01}} x");
expect(cycleTodo("{{DONE | due: 2026-01-01}} x", D)).toBe("x");
// planPick("todo", ...) with now = 25 Dec 2026
// "/todo"               -> "{{TODO | due: 2026-12-25}} ",          caret at end
// "buy /todo milk"      -> "{{TODO | due: 2026-12-25}} buy  milk", caret after "buy "
// "> call /todo"        -> "> {{TODO | due: 2026-12-25}} call "
// "{{TODO}} x /todo"    -> "{{TODO}} x ", caret where the "/" was
```

Update the existing `/todo` and Cmd-Enter expectations to the dated marker;
the caret still moves by the length change.

- [ ] **Step 2: Run and see them fail**

Run: `cd web && pnpm vitest run src/grammar src/outline/keyboardPolicy.test.ts src/outline/slashCommands.test.ts`

- [ ] **Step 3: Implement** with `newTodo` and `caretAfterEdit`. Delete
  `applyTodoPrefix`, and `hasTodoMarker` if nothing else uses it.
  `applySlashCommand`'s `todo` case returns the same text and cursor.

- [ ] **Step 4: Run** `cd web && pnpm test:unit && pnpm typecheck`. Expected: PASS.

- [ ] **Step 5: Commit** `todos: Cmd-Enter and /todo make a todo due today (pkm-n7ur)`

---

### Task 4: Show the date and status

**Files:**
- Create: `web/src/components/dueLabel.ts` (Functional Core),
  `web/src/components/TodoMeta.tsx`, `web/src/useToday.ts` (Imperative Shell)
- Modify: `web/src/grammar/tokenize.ts`, `web/src/components/InlineSegments.tsx`,
  `web/src/components/tocEntries.ts`, `web/src/tables/plainTable.ts`,
  `web/src/styles.css`
- Test: `dueLabel.test.ts`, `TodoMeta.test.tsx`, `useToday.test.tsx`,
  `tokenize.test.ts`, `plainTable.test.ts`

**Interfaces — Produces:**

```ts
// BlockSegment gains, always last, only when due !== null or the state is
// DOING or WAITING. The leading { kind: "todo"; done } is unchanged.
| { kind: "todo-meta"; state: TodoState; due: IsoDate | null }
export function dueLabel(due: IsoDate, today: IsoDate): string;
export function dueTone(due: IsoDate, today: IsoDate, state: TodoState): "overdue" | "today" | "plain";
export function useToday(): IsoDate;
export function TodoMeta(props: { state: TodoState; due: IsoDate | null }): ReactNode;
```

- [ ] **Step 1: Write the failing tests**

```ts
// today = 2026-12-23
expect(dueLabel(iso("2026-12-23"), today)).toBe("Today");
expect(dueLabel(iso("2026-12-24"), today)).toBe("Tomorrow");
expect(dueLabel(iso("2026-12-25"), today)).toBe("Fri 25 Dec");
expect(dueLabel(iso("2026-12-22"), today)).toBe("Tue 22 Dec");
expect(dueLabel(iso("2027-01-04"), today)).toBe("Mon 4 Jan 2027");
expect(dueTone(iso("2026-12-22"), today, "WAITING")).toBe("overdue");
expect(dueTone(iso("2026-12-23"), today, "TODO")).toBe("today");
expect(dueTone(iso("2026-12-22"), today, "DONE")).toBe("plain");
```

- `tokenizeBlock` puts `todo-meta` last for a dated todo ending in a link, a
  closed code fence and a `{{query: ...}}`; an undated `{{TODO}}` block's
  segments are exactly what they were.
- `TodoMeta` outside a `BlockEditContext` renders the date in a `<span>`, no
  button, and "Doing" or "Waiting" beside it. Overdue is also said in words:
  the chip's accessible text is `Overdue, due Tue 22 Dec`.
- `useToday`: with the clock moved past midnight, a `visibilitychange` or
  window `focus` event changes a rendered "Today" to the dated overdue chip;
  the same event on the same day causes no render.
- `headerSegments("{{DOING | due: 2026-12-25}} x")` ends with the text
  `" doing 2026-12-25"`; an undated TODO header is unchanged.
- `headingText` ignores the segment.

- [ ] **Step 2: Run and see them fail**

Run: `cd web && pnpm vitest run src/components src/grammar src/tables src/useToday.test.tsx`

- [ ] **Step 3: Implement.** `useToday` is `useSyncExternalStore` whose
  snapshot is `isoDate(new Date())`, so an unchanged day never re-renders.
  Styles: `.todo-due` (small, rounded, `--color-text-muted`), `.overdue`
  (`--color-error`), `.today` (`--color-stamp-week` fill, checked for contrast
  in dark mode), `.todo-state` muted. No new colour tokens.

- [ ] **Step 4: Run** `cd web && pnpm test:unit && pnpm typecheck && pnpm lint`. Expected: PASS.

- [ ] **Step 5: Commit** `todos: a due chip and status label on the block (pkm-n7ur)`

---

### Task 5: `/todo` opens the date picker

**Files:**
- Modify: `web/src/components/DatePickerPopup.tsx`,
  `web/src/components/BlockInput.tsx`, `web/src/styles.css`
- Test: `DatePickerPopup.test.tsx`, `BlockInput.test.tsx`

**Interfaces — Produces:**

```ts
/** The month grid, with the due choices above it when `due` is given. */
export function DatePicker(props: {
  today: IsoDate;
  /** Marked in the grid; its month opens first. */
  selected: IsoDate | null;
  /** "keep-focus": acts on mousedown and never takes focus.
   *  "focusable": acts on click, so Tab, Enter and Space work. */
  press: "keep-focus" | "focusable";
} & ({ kind: "link"; onPick: (d: IsoDate) => void }
   | { kind: "due"; onPick: (d: IsoDate | null) => void })): ReactNode;
```

`DatePickerPopup` becomes the positioned wrapper `BlockInput` renders. Kind
`due` shows Today, Tomorrow, Next week (`nextMonday`) and No date above the
grid. The dialog's name is "pick a date" for `link` and "due date" for `due`.
`BlockInput`'s `datePickerAt` becomes
`picker: { kind: "link"; at: number } | { kind: "due" } | null`.

- [ ] **Step 1: Write the failing tests** in `BlockInput.test.tsx`, in a
  `describe("/todo picker")` beside the `/date` one

- Picking `/todo` on "buy milk" sets the draft to the marker due today and
  opens the "due date" dialog with today selected.
- Mousedown on Tomorrow changes only the date, closes the dialog, keeps
  the textarea focused and the caret beside the same character.
- No date gives `{{TODO}} buy milk`.
- Typing, Escape and Cmd-Enter each close it; typing and Escape leave the
  date as it was.
- On `{{TODO | due: 2027-03-05}} x`, `/todo` opens on March 2027 with the 5th
  selected and changes no text beyond the trigger.
- On an undated todo, `/todo` then Escape leaves it undated.
- A remote edit adopted while it is open closes it; a read-only tree never
  opens it.

In `DatePickerPopup.test.tsx`: `press="focusable"` acts on click and not on
mousedown; `press="keep-focus"` calls `preventDefault` on mousedown. The
existing `/date` tests pass with only their props changed.

- [ ] **Step 2: Run and see them fail**

Run: `cd web && pnpm vitest run src/components/BlockInput.test.tsx src/components/DatePickerPopup.test.tsx`

- [ ] **Step 3: Implement.** A pick writes
  `withDue(draft.text, due)` through `setText` with `caretAfterEdit` on the
  live `selectionStart`. The grid keeps the height of six weeks, so a month
  change never moves what is under the pointer.

- [ ] **Step 4: Run** `cd web && pnpm test:unit && pnpm typecheck && pnpm lint`. Expected: PASS.

- [ ] **Step 5: Commit** `todos: /todo offers a due date (pkm-n7ur)`

---

### Task 6: Click the chip to change the date

**Files:**
- Modify: `web/src/components/TodoMeta.tsx`, `web/src/styles.css`
- Test: `web/src/components/TodoMeta.test.tsx`,
  `web/src/components/EditableBlockTree.test.tsx`

**Interfaces — Consumes:** `DatePicker` with `kind: "due"`,
`press: "focusable"`; `Popover`; `BlockEditContext` (`text`, `setText`);
`island` from `tables/island.ts`.

- [ ] **Step 1: Write the failing tests**

- Inside the editable outline the chip is a button named
  `Due Fri 25 Dec, change date` (`Overdue, due …, change date` when late).
  Clicking it opens the "due date" dialog and focuses Today, and
  `onFocusBlock` is not called.
- Choosing a day calls `onSetText` once with only the date changed, `> `
  prefix included, closes the dialog and returns focus to the chip.
- Escape closes it, writes nothing and returns focus to the chip. A mousedown
  outside closes it and leaves focus alone.
- With blocks selected, Enter, Backspace and Cmd-Backspace inside the popover
  never reach the outline's selection commands.
- The block's text changes to `{{TODO | due: 2026-12-25}} new words` while the
  popover is open; picking then writes the new date with `new words`.
- When editing pauses while it is open, the dialog goes and the chip becomes a
  `<span>`.

- [ ] **Step 2: Run and see them fail**

Run: `cd web && pnpm vitest run src/components/TodoMeta.test.tsx src/components/EditableBlockTree.test.tsx`

- [ ] **Step 3: Implement.** Split `TodoMeta` so the open state lives in a
  component mounted only when `BlockEditContext` is present. Spread `island`
  on both the chip's wrapper and the popover's content. `island` stops Escape
  before `useDismiss` hears it on `document`, so the content's own
  `onKeyDown` closes on Escape first. Return focus to the chip only if it was
  still inside the popover. Give the focusable picker's buttons a
  `:focus-visible` ring, and correct the stylesheet comment that says the
  picker has none by design.

- [ ] **Step 4: Run** `cd web && pnpm test:unit && pnpm typecheck && pnpm lint`. Expected: PASS.

- [ ] **Step 5: Commit** `todos: change a due date from its chip (pkm-n7ur)`

---

### Task 7: In the browser, docs, gates

**Files:**
- Create: `web/e2e/todo-due.spec.ts` (imports `test` from `./ownPage`)
- Modify: `docs/architecture/frontend-rendering.md`,
  `docs/architecture/frontend-editor.md`,
  `docs/architecture/contracts/frontend-editor.md` (Keyboard policy, only if a
  row states what Cmd-Enter writes), `docs/architecture/backend.md` (the
  fixture's row in "Generated artifacts and parity fixtures"),
  `docs/keyboard.md`, the bean pkm-n7ur

- [ ] **Step 1: Write the e2e spec** on its own page

- Type "buy milk", `/todo`, pick Tomorrow by mouse, keep typing " today":
  the words land where the caret was. Blur: the chip reads "Tomorrow".
  Reload: still there.
- Click the chip, choose No date: the chip goes, the checkbox stays. Cmd-Z
  brings the date back in one step.
- Cmd-Enter on a plain block shows "Today"; Cmd-Z restores the exact text.
- Tick a dated todo: the chip stays and is no longer coloured.
- Open the chip's popover with Tab and Enter alone and pick a day.

- [ ] **Step 2: Run it alone, then everything**

Run: `cd web && set -o pipefail && pnpm verify 2>&1 | tail -40`
Expected: exit 0.

- [ ] **Step 3: Update the docs** with the `architecture-docs` skill. In
  `frontend-rendering.md` a "Todo markers" section beside "Macro options":
  why DOING and WAITING drop their brackets, that an option holds no brackets,
  braces or backticks, that both sides share `todo_parity.json`, and that
  today is passed in. In `frontend-editor.md`: the `/todo` picker keeps focus
  in the block, the chip's picker takes it, and why the popover handles Escape
  itself. In `keyboard.md`: Cmd+Enter makes a todo due today, and `/todo` adds
  a todo due today and offers other dates. Tick this step's items in the bean.

- [ ] **Step 4: Look at it** with the `verify` skill on a scratch server
  (port 8975): a page of dated, overdue, done, doing and waiting todos, in
  light, dark and at phone width, with the picker open in the editor and from
  a chip. Fix what looks wrong.

- [ ] **Step 5: Run the gates**, one at a time, in the foreground

Run: `cd server && uv run pytest -q && uv run pyrefly check && uv run ruff check`,
then from the root `proptest/check.sh server`, `proptest/check.sh web`,
`perf/check.sh`.
Expected: all pass; keep the perf table for the review.

- [ ] **Step 6: Commit** `todos: browser tests and docs for the due date (pkm-n7ur)`

After the final review, Arthur tries `/todo`, Cmd-Enter and the chip with a
real keyboard and on the iPad before the branch merges with `--no-ff`.
