# Todos step 3: the list view and the due strip Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A Todos page lists every todo by when it is due and edits it in
place, and today's daily note shows what is overdue and due.

**Architecture:** One feed of todos lives above the routes: a pure state
machine (`todos/feed.ts`) holds the last `/api/todos` answer with this tab's
and other devices' edits replayed over it, so the nav count, the strip and
the view agree and change at once. Rows render the block's own text through
`InlineSegments` under a `BlockEditContext`, so the checkbox and the due chip
are the outline's. Writes go through the op queue, as a query table's cells
do, and leave a notice with Undo.

**Tech Stack:** TypeScript, React 19, vitest, fast-check, Playwright; Python,
FastAPI, pytest.

**Spec:** `docs/superpowers/specs/2026-12-23-todos-design.md`, step 3 of
"Order of building" ("The Todos view": shared rules and List; "The daily
note"; "New todos go on the TODO page"; "Constraints"). Bean: pkm-n7ur, which
stays in progress after this. The board, the week and the review are later
steps: build no control for them.

## Global Constraints

- Viewing never writes. Opening the page or a daily note changes no block.
- An edit transforms the block's live text, never the text of the last
  render, and changes nothing outside the marker. It carries a
  `base_text_hash` of that live text and goes through `sync.enqueue`.
- Every change made in the view or the strip shows a notice with Undo. "Move
  all to today" is one change with one Undo.
- What is overdue is decided by this device's day (`useToday`), never the
  server's. Functional Core files take today as an argument.
- No list is cut short.
- A new todo is due today unless a date is given, and goes to the end of the
  page `TODO`, created if missing.
- Works offline with a ready replica: gate on `useSyncEditability().canEdit`,
  not on being connected.
- Conflict copies are in no list or count (the read leaves them out).
- Existing tokens, buttons and fields only. No link in the left nav may leave
  shift-click to the browser.
- AGENTS.md rules on comments, FCIS headers, brands and generated artifacts
  apply. A route docstring or model change regenerates with
  `cd server && uv run python -m pkm.regen`.

## Review Focus

- The same todo is open in an outline with an unsent draft when it is ticked
  or dated from the strip: the draft's words survive (Task 7).
- The last item in the strip is ticked: its notice, with Undo, stays (Task 7).
- An edit made on another device while a load is in flight, or a slow load
  that answers after a newer local edit: the newer text stays (Task 3).
- Undo after the block was edited again: only the marker goes back (Task 5).
- Two todos added quickly, or while offline: both land, in the order typed
  (Task 5).
- The page is left open past midnight: Today's items become Overdue without a
  click or a reload (Task 2).

## File map

| File | Change |
|---|---|
| `server/src/pkm/server/routes_search.py`, `grouping.py`; `web/src/replica/localApi/todos.ts` | items in page order; conflict copies by a second statement |
| `web/src/useToday.ts` | a timer to the next midnight |
| `web/src/todos/sections.ts`, `typedDue.ts` (new, Core) | which section a todo is in; a date typed at the end of a line |
| `web/src/todos/feed.ts` (new, Core), `web/src/props/todos/` | the feed's state machine and its property suite |
| `web/src/sync/session.ts`, `SyncProvider.tsx` | `subscribeLocal` |
| `web/src/todos/TodoFeedProvider.tsx` (new) | loads, subscriptions, hooks |
| `web/src/todos/todoWrites.ts` (Core), `useTodoWrites.ts`, `TodoRow.tsx` (new) | edits, adds, Undo, a row |
| `web/src/contexts.ts`, `components/TodoMeta.tsx`, `components/EditableBlockTree.tsx` | `setDue` on live text |
| `web/src/views/Todos.tsx`, `todos/AddTodo.tsx` (new), `routeMeta.ts`, `App.tsx` | the page, its route, the nav link |
| `web/src/todos/DueStrip.tsx` (new), `views/Journal.tsx`, `views/PageView.tsx`, `prefKeys.ts` | the strip |

---

### Task 1: The todo read in page order

**Files:** modify `server/src/pkm/server/routes_search.py`,
`server/src/pkm/server/grouping.py`, `web/src/replica/localApi/todos.ts`,
`server/src/pkm/server/shim_parity_dump.py`; test
`server/tests/test_todos_endpoint.py`, the shim parity suite. Regenerate.

**Interfaces — produces:** `GET /api/todos` unchanged in shape. Groups stay in
title order; `items` in each group are in the order the page shows them:
depth first, siblings by `(order_idx, uid)`, a parent before its children.

- [ ] **Step 1: Failing tests.** A page whose todos were created in an order
  unlike their position, at three depths, with a todo under a plain parent and
  a todo under a todo: the uids come back in page order. Two siblings with the
  same `order_idx` come back by uid. A corrupt parent cycle still answers.
  Offline gives the same (extend the parity cases so the uid order and the
  page order differ).
- [ ] **Step 2: Run them.** Expected: FAIL on order.
- [ ] **Step 3: Implement.** Walk up from the kept todos only, once per
  distinct ancestor (UNION, no per-row path string: see
  `ancestors_db.fetch_ancestors`), reading `uid, parent_uid, order_idx` and no
  text; sort in a pure function in `grouping.py`. In the same change, list the
  conflict copies with their own statement and drop them in Python instead of
  `NOT IN`, on both sides. Existing conflict-copy tests must stay green
  unchanged.
- [ ] **Step 4: Run** the files above, `uv run python -m pkm.regen`, then
  `perf/check.sh backend` alone on a quiet machine. Report the table for
  `todos/all`; do not rebaseline.
- [ ] **Step 5: Commit** `todos: the read lists each page's todos in page order (pkm-n7ur)`

### Task 2: The day, the sections and typed dates

**Files:** modify `web/src/useToday.ts`; create `web/src/todos/sections.ts`,
`web/src/todos/typedDue.ts`; tests beside each.

**Interfaces — produces:**

```ts
// sections.ts
export interface TodoEntry { uid: BlockUid; text: string; page_title: CanonicalTitle;
                             created_at: number | null; updated_at: number | null }
export type SectionId = "overdue" | "today" | "next7" | "later" | "none" | "done";
export interface TodoSection { id: SectionId; entries: TodoEntry[] }
export function todoSections(entries: readonly TodoEntry[], today: IsoDate, nowMs: number): TodoSection[]
export function overdueCount(entries: readonly TodoEntry[], today: IsoDate): number
/** What a daily note's strip lists: for today's note everything open and due by today, for a later day what is due that day. */
export function stripEntries(entries: readonly TodoEntry[], note: "today" | IsoDate, today: IsoDate): TodoEntry[]
// typedDue.ts
export interface TypedDue { text: string; due: IsoDate; words: string }
export function typedDue(line: string, today: IsoDate): TypedDue | null
```

- [ ] **Step 1: Failing tests.**
  - Sections come in the order of `SectionId`, empty ones left out. Overdue is
    due before today; Next 7 days is tomorrow to today + 7; Later is after
    that. DOING and WAITING count as open. Within a section: due date, then
    page title, then the order given (the read's page order). Done holds DONE
    entries whose `updated_at` is within the last seven days (exactly seven
    days counts, `null` does not), newest change first.
  - `stripEntries` for a day before today is empty; a finished todo is never in it.
  - `typedDue`, with today Wednesday 2026-12-23:

    | Line | Result |
    |---|---|
    | `call the bank friday` | `call the bank`, 2026-12-25 |
    | `call the bank by Fri` / `… on friday` | `call the bank`, 2026-12-25 |
    | `call the bank wednesday` | 2026-12-30 |
    | `x today`, `x Tomorrow`, `x 2027-01-05` | those days |
    | `x 25 dec`, `x 25 December` | 2026-12-25 |
    | `x 3 jan` | 2027-01-03, the next one; `x 23 dec` is today |
    | `x 3 jan 2028` | 2028-01-03 |
    | `friday`, `x 30 feb`, `x friyay`, `today is long`, `x 2026-02-30` | null |

    `words` is what was taken from the line, `by`/`on` included, so that
    `text + " " + words` is the line with its spacing collapsed at the join.
  - `useToday` with fake timers: with one subscriber mounted at 23:59:30 and
    no focus event, the day changes at midnight and again the next midnight;
    with no subscriber no timer is left; across a clock change (a 23 and a 25
    hour day, `TZ=Europe/London`) it still changes at local midnight.
- [ ] **Step 2: Run.** `cd web && pnpm test:unit src/todos src/useToday.test.tsx`. Expected: FAIL.
- [ ] **Step 3: Implement.** Use `todoOf`, `addDays`, `parseIsoDate`. The timer
  is shared like the listeners, re-armed from `dateOfIso(addDays(today, 1))`,
  and never fires early.
- [ ] **Step 4: Run.** Expected: PASS, and `pnpm typecheck`, `pnpm lint`.
- [ ] **Step 5: Commit** `todos: sections, typed dates and a day that turns at midnight (pkm-n7ur)`

### Task 3: The feed's state machine

**Files:** create `web/src/todos/feed.ts`, `web/src/todos/feed.test.ts`,
`web/src/props/todos/{feed.prop.ts,feedTeeth.prop.ts,model.ts}`; modify
`docs/architecture/contracts/frontend.md` (a section "The todo feed", the
rules below as rows), `docs/architecture/checks.md` (the suite's row).

**Interfaces — consumes:** `TodoEntry` (Task 2), `BlockOp`. **Produces:**

```ts
export type FeedEvent =
  | { type: "local"; id: string; ops: readonly BlockOp[]; title: CanonicalTitle | null; nowMs: number }
  | { type: "remote"; ops: readonly BlockOp[]; nowMs: number }
  | { type: "delivered" | "dropped" | "stored"; id: string }
  | { type: "want" }                                  // a reload is needed
  | { type: "load-started"; load: number }
  | { type: "loaded"; load: number; entries: readonly TodoEntry[] }
  | { type: "load-failed"; load: number; message: string };
export interface FeedState { /* base, pending, load, wanted, error */ }
export const initialFeed: FeedState;
export function stepFeed(state: FeedState, event: FeedEvent): FeedState
/** Null until the first load lands. The same array while nothing changed. */
export function feedEntries(state: FeedState): readonly TodoEntry[] | null
```

Rules (these are the contract rows):

| Case | Result |
|---|---|
| a local or remote batch that could change the list | kept in `pending` and replayed over `base` at once |
| a batch that cannot (its text is no todo and its uid is not listed) | the same state object |
| before the first load, or while one is in flight | every text op is kept, since the answer may list its uid |
| `update_text` on a listed uid | the new text; one that is no todo leaves the list; `updated_at` is `nowMs` |
| `update_text` on an unlisted uid whose text is a todo | listed last on its page (`page_title` from the op, else the batch's `title`; with neither it only sets `wanted`) |
| `create` whose text is a todo | listed last on its page, `created_at` and `updated_at` `nowMs` |
| `delete` of a listed uid | leaves the list |
| a local batch with any `delete` or `move` | kept, whatever it names, because the block may hold todos or take them to another page: the reload has to come after the server has it |
| a remote batch with any `delete` or `move` | `wanted` |
| `stored` for a kept batch with a `delete` or `move` | `wanted`; the batch stays in `pending` |
| a remote batch that was kept | `wanted` |
| `delivered` for a kept batch | `wanted`, and a load started from now on covers it |
| `dropped` for a kept batch | leaves `pending`, and `wanted` |
| `load-started` | `wanted` clears; the batches this load covers are those remote or delivered by now |
| `loaded` for the live load | `base` is the answer, covered batches go, the rest replay over it, the error clears |
| `loaded` or `load-failed` for any other load | the same state |
| `load-failed` | the error is set, `base` and `pending` stay |

- [ ] **Step 1: Failing unit tests**, one per row, each asserting
  `feedEntries`. Include: a load that started before a local tick and answers
  after it leaves the todo ticked.
- [ ] **Step 2: Run.** Expected: FAIL. **Step 3: Implement.** Pure; no text
  hashing, no clock.
- [ ] **Step 4: The property suite.** A model server (a uid → text and page
  map) takes interleaved local batches, remote batches, deliveries, drops and
  loads that answer out of date. Invariants: once every batch is delivered or
  dropped and a load that started after that has landed, `feedEntries` equals
  the server's todos; while a local text op is undelivered its uid shows that
  op's text; a state with `wanted` false and no load in flight equals the
  server once nothing is pending; an unrelated batch returns the same object.
  Floors on: a stale load landing over a pending edit, a dropped batch, a
  remote batch during a load, a delete of a listed uid. Teeth: replaying
  nothing on load; covering undelivered batches; ignoring `dropped`; accepting
  a superseded load. Follow `checks.md` § Property gate.
- [ ] **Step 5: Run** `pnpm test:unit src/todos` and
  `proptest/check.sh web --file todos`. Expected: PASS, each mutant caught.
- [ ] **Step 6: Commit** `todos: a feed that keeps the list true between loads (pkm-n7ur)`

### Task 4: The feed in the app

**Files:** modify `web/src/sync/session.ts`, `web/src/sync/SyncProvider.tsx`,
`web/src/test-helpers.ts`, `web/src/App.tsx`; create
`web/src/todos/TodoFeedProvider.tsx` and its test.

**Interfaces — produces:**

```ts
// SyncActions
/** This tab's own batches, told once each as the queue accepts them. */
subscribeLocal(fn: (batch: { ticket: WriteTicket; ops: readonly BlockOp[] }) => void): () => void;
// TodoFeedProvider.tsx
export function TodoFeedProvider({ children }: { children: ReactNode })
export function useTodoEntries(): readonly TodoEntry[] | null
export function useTodoFeedError(): string | null
/** Refreshes on mount; with `done`, the feed also holds finished todos while mounted. */
export function useTodoFeedRefresh(options: { done: boolean }): void
export function useOverdueCount(): number
/** The feed's current text for a uid, for a write to transform. */
export function useTodoText(): (uid: BlockUid) => string | null
```

- [ ] **Step 1: Failing tests** with `makeSync` and a fake `/api/todos`: one
  request on mount, after the children's own; a local tick changes
  `useTodoEntries` in the same tick, before delivery; the reload follows
  delivery, and a burst of batches makes one reload; a `delivered` failure
  drops the edit and reloads; a remote batch shows at once and reloads; a
  resync reloads; while not connected, a delete reloads from the replica once
  its ticket has `settled` (the `stored` event, sent only then), and a load
  still answers offline; `done: true` also requests `status=done` and shows both;
  typing plain text in an outline makes no request; a second subscriber to an
  unchanged feed does not re-render; unmount leaves no timer. A listener that
  throws stops neither the write nor the other listeners.
- [ ] **Step 2: Run.** Expected: FAIL. **Step 3: Implement.** The provider goes
  inside `SyncProvider`, above the nav and the routes, and publishes a stable
  store read with `useSyncExternalStore`, so no outline re-renders on a feed
  change. `subscribeLocal` fires inside the session's `enqueue`, after the
  queue accepted the ops and `outlines.track` ran. Reloads after an edit wait
  `RELOAD_DELAY_MS = 300` from the last one; the first load, a mount refresh
  and a resync do not wait. One load is live at a time. Finished todos come
  from `status=done`, in the same load.
- [ ] **Step 4: Run** `pnpm test:unit`; fix tests elsewhere that counted
  requests at App level. Expected: PASS, and `pnpm typecheck`, `pnpm lint`.
- [ ] **Step 5: Commit** `todos: one feed for the whole app, told of every edit (pkm-n7ur)`

### Task 5: Editing a todo from a list

**Files:** create `web/src/todos/todoWrites.ts`, `web/src/todos/useTodoWrites.ts`,
`web/src/todos/TodoRow.tsx` and tests; modify `web/src/contexts.ts`,
`web/src/components/TodoMeta.tsx`, `web/src/components/EditableBlockTree.tsx`,
`web/src/tables/useCellWrites.ts` only if the notice's press guard is shared.

**Interfaces — consumes:** Task 4's hooks; `peekOutlineSession`,
`toggleTodo`, `withDue`, `newTodo`. **Produces:**

```ts
// contexts.ts, BlockEditApi gains
/** Sets or clears the due date on the block's live text. */
setDue: (due: IsoDate | null) => void;
// todoWrites.ts (Core)
export type TodoChange = { kind: "toggle" } | { kind: "due"; due: IsoDate | null };
export interface TodoEdit { uid: BlockUid; title: CanonicalTitle; before: string; after: string }
export function planChange(uid, title, live: string, change: TodoChange): TodoEdit | null  // null: no change
export function editOps(edits: readonly TodoEdit[]): UpdateTextOp[]                        // stamped with hash and page_title
export function planUndo(edit: TodoEdit, live: string | null): TodoEdit | null
export function changeMessage(edits: readonly TodoEdit[], change: TodoChange, today: IsoDate): string
export function planAdd(line: string, due: IsoDate | null, today: IsoDate): string         // the stored text
// useTodoWrites.ts
export function useTodoWrites(): {
  change(targets: readonly TodoEntry[], change: TodoChange): void;
  add(line: string, due: IsoDate | null): Promise<boolean>;
  notice: { id: number; message: string; undo?: () => void } | null; dismiss(): void }
// TodoRow.tsx
export function TodoRow(props: { entry: TodoEntry; onChange: (change: TodoChange) => void; children?: ReactNode }): ReactNode
```

- [ ] **Step 1: Failing Core tests.** `planChange` toggles and dates like the
  checkbox and the chip, brackets and quote prefix kept. `planUndo` with
  `live === after` gives `before` exactly; with words added since, only the
  status and date go back and the words stay; with the marker gone or the
  block unknown it is null. `editOps` hashes `before`. Messages:
  `Done: "ring the plumber"`, `Reopened: "…"`, `Due Fri 25 Dec: "…"`,
  `No date: "…"`, `3 todos due today`; the quoted text is without its marker
  and shortened with `…` past 60 characters.
- [ ] **Step 2: Failing hook and row tests.** The live text is the open
  session's when the page is open, else the feed's. A write goes out as one
  `enqueue` scoped `["page", ...titles]`, and an open outline of the page shows
  it at once. More than `MAX_OPS_PER_BATCH` targets go out in several batches
  under one notice and one Undo. A failed delivery names itself in the notice.
  Undo sends the inverse once; with nothing left to undo the notice says so.
  `add` puts the block last at the top level of `TODO`: with the page open,
  closed, missing (404), and twice in quick succession with the second read
  not yet showing the first. A failed add returns false and leaves a notice.
  Its Undo deletes the block, with `base_subtree_hash`. A text over the limit
  sends nothing. The row's checkbox and chip act through `onChange`; with
  `canEdit` false both are plain; the page link goes to
  `pagePath(title)#uid`, and shift-click opens it in the sidebar at the block.
- [ ] **Step 3: Implement.** `DueButton` calls `edit.setDue(day)` instead of
  rewriting `edit.text`; the outline's `setDue` transforms the live block as
  its `toggleTodo` does, as one undo step, with a test that a remote edit
  arriving while the picker is open is kept. `TodoRow` renders
  `InlineSegments` over the entry's tokens inside its own
  `BlockEditContext`, media as in table cells (`CellMediaContext`). The next
  order key for an add is the larger of the page's and one past the last this
  tab used. Reuse `WriteNotice`; read `useCellWrites` for why a notice is not
  swapped during a press on it.
- [ ] **Step 4: Run** `pnpm test:unit`, `pnpm typecheck`, `pnpm lint`,
  `pnpm check:fcis`. Expected: PASS.
- [ ] **Step 5: Commit** `todos: change, date and add a todo from a list, with undo (pkm-n7ur)`

### Task 6: The Todos page

**Files:** create `web/src/views/Todos.tsx`, `web/src/todos/AddTodo.tsx`,
tests, `web/e2e/todos-view.spec.ts`; modify `web/src/routeMeta.ts`,
`web/src/App.tsx`, `web/src/styles.css`, and existing tests that expect the
nav's TODO link.

**Interfaces — consumes:** everything above.

- [ ] **Step 1: Failing tests.**
  - `/todos` is a `STATIC_ROUTES` row: id `todos`, label `Todos`, title
    `Todos — pkm`. The nav link "Todos" replaces the TODO link in the same
    place, with the overdue count in a badge when it is above 0; its
    accessible name is `Todos, 3 overdue`. It is a `NavRouteLink`.
  - Sections "Overdue", "Today", "Next 7 days", "Later", "No date", "Done this
    week", each a heading with its count; none shown when empty; with no todos
    at all, one line says so. Before the first load it says "Loading…"; a
    failed first load says so and offers Retry; a failed later load leaves the
    list up.
  - "Move all to today" on Overdue only. "Today", "Tomorrow" and "Next week"
    on every No date row. A dated row's chip opens the picker.
  - Add line: Enter adds and clears it, and focus stays. Typed date words
    show as the chip's date with an × that puts them back in the text; no
    words shows "Today"; the chip opens the picker, and a picked day wins over
    typed words. An empty line, or Enter during IME composition, adds nothing.
    A failed add keeps the line. Not shown when `canEdit` is false.
  - After a keyboard tick or date the row's own control has focus again where
    the row landed; if it left the page, focus goes to its section's next row,
    else the page heading.
- [ ] **Step 2: Implement.** Row layout: checkbox, text, page link, chip,
  buttons, wrapping on a phone, as in the agreed mock-up; use the app's
  tokens, not its colours. Update `styling.md` only for a new token.
- [ ] **Step 3: Playwright** (`ownPage`): make todos on the scratch page
  through the outline, open `/todos`, tick one, undo, date an undated one,
  add one with `friday` and find it at the end of `TODO` (and delete it in
  `afterEach`); the count in the nav follows. Existing specs that use the
  nav's TODO link move to a page link.
- [ ] **Step 4: Run** `cd web && pnpm verify`. Expected: exit 0. Take a
  screenshot, light and phone width, with the `verify` skill.
- [ ] **Step 5: Commit** `todos: a Todos page in place of the TODO link (pkm-n7ur)`

### Task 7: The due strip

**Files:** create `web/src/todos/DueStrip.tsx`, its test,
`web/e2e/due-strip.spec.ts`; modify `web/src/views/Journal.tsx`,
`web/src/views/PageView.tsx`, `web/src/prefKeys.ts`, `web/src/styles.css`.

**Interfaces — produces:**
`DueStrip({ note }: { note: "today" | IsoDate })`, rendering nothing when
`stripEntries` is empty and no notice is up. Pref:
`DUE_STRIP_STORAGE_KEY = "pkm:due-strip"`, values `["open", "folded"]`.

- [ ] **Step 1: Failing tests.**
  - The Journal's first day gets `note="today"` whatever its date says; no
    other day has a strip. `PageView` for a daily title: this device's today →
    `"today"`, a later day → that day, an earlier day or any other page →
    none. A sidebar panel never has one.
  - Between the title and the outline: a "Due" heading, a summary
    (`2 overdue, 1 today`; on a later day `3 due`), a fold button with
    `aria-expanded`, and rows of checkbox, text, "written in" page link, chip
    and a Tomorrow button (on today's strip only). Folded it keeps the heading
    and summary, and stays folded after a remount.
  - Nothing renders before the feed's first load, and the journal's own
    request is sent first and does not wait for it.
  - Ticking the last row leaves the notice, whose Undo brings the row back.
  - A todo on the same note: ticking in the strip ticks its block, and the
    other way round, before any response.
- [ ] **Step 2: Implement**, then **Step 3: Playwright**: the two-way tick on
  the scratch page and the journal; type into a todo's block, then without
  leaving it press Tomorrow in the strip: the typed words are kept and the
  date changes. That spec needs the block and the strip on one screen: use a
  future daily note, and delete it afterwards. The journal spec restores what
  it wrote in `afterEach`.
- [ ] **Step 4: Run** `cd web && pnpm verify`. Expected: exit 0. Specs that
  matched one checkbox or todo on the journal and now see two are scoped to
  `.journal-day .block-row`. Screenshot as in Task 6, against the mock-up.
- [ ] **Step 5: Commit** `todos: today's note shows what is overdue and due (pkm-n7ur)`

### Task 8: Docs, gates and the bean

**Files:** `docs/architecture/{frontend,frontend-rendering,frontend-editor,backend,sync-and-offline}.md`
as each owns a rule; `docs/cli.md` (order within a page);
`.beans/pkm-n7ur--*.md`; `README.md` only if it lists the nav's pages.

- [ ] **Step 1: Docs** with the `architecture-docs` skill: why one feed sits
  above the routes and hears `subscribeLocal`; that a feed answer never
  overwrites an undelivered edit; that list writes transform live text; that
  Undo is the notice's, not Cmd-Z; when the strip shows; the nav table's TODO
  example. State only what the code does now.
- [ ] **Step 2: Bean.** Tick the daily-note item. Leave the view item open for
  the board and week. Drop the step 3 notes that are done; add what the later
  steps need.
- [ ] **Step 3: Gates**, one at a time on a quiet machine: the server suite,
  `pnpm verify`, `proptest/check.sh server`, `proptest/check.sh web`,
  `perf/check.sh`. The extra `/api/todos` request on load is expected: report
  the table, rebaseline nothing.
- [ ] **Step 4: Commit** `todos: docs for the list and the strip (pkm-n7ur)`
