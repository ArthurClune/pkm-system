# Frontend architecture (web/)

The frontend is a React single-page app built with Vite: an offline-capable,
real-time-synced Roam-style outliner. The server owns its shapes. API types
are generated from its OpenAPI schema, the replica schema from its DDL, and
the block grammar is pinned to the Python parser by shared fixtures.

This doc covers the app shell. The outline editor is in
[frontend-editor.md](frontend-editor.md), block text to DOM in
[frontend-rendering.md](frontend-rendering.md), CSS in
[styling.md](styling.md), and the sync engine and replica in
[sync-and-offline.md](sync-and-offline.md). The cases the paged lists,
the todo lists and the chat machine meet sit under the same section names in
[contracts/frontend.md](contracts/frontend.md), which their property models
are written from.

## Module map

`outline/` is mapped in
[frontend-editor.md](frontend-editor.md#module-map), and `sync/` and
`replica/` in [sync-and-offline.md](sync-and-offline.md#key-pieces).

```
web/src/
├── main.tsx, App.tsx         Shell  Entry; providers; routes; the global chords
├── routeMeta.ts              Core   Path, label and browser title per route
├── Popover.tsx               Shell  Anchored-popover chrome
├── useDismiss.ts             Shell  Outside-mousedown and Escape dismissal
├── uid.ts                    Shell  Mints uids, ClientId and BatchId
├── ids.ts                    Core   Parses an untrusted string into an id brand
├── paths.ts                  Core   Page title to URL path and back
├── useStaleGuard.ts          Shell  The stale-response idiom for async reads
├── useReducerRef.ts          Shell  A reducer whose handler reads its own dispatch's state
├── useModal.ts, focusWrap.ts Shell  Modal keys, scroll lock and focus; the Tab wrap (Core)
├── api/                      Shell  apiFetch, the typed client, brands.ts, the
│                                    generated openapi.json and types.d.ts
├── views/                    Shell  One file per route. EditablePage is one editable
│                                    outline, shared by PageView and sidebar panels
├── components/               Shell  Editor views (EditableBlockTree, BlockInput),
│                                    inline renderers and chrome; each pure half
│                                    sits beside its component (pdfViewerCore …)
├── assistant/                Shell  The chat panel; chatMachine.ts (Core) is its
│                                    state, sse.ts (Core) parses frames
├── help/                     Shell  The Help page; parseHelpMarkdown.ts (Core)
├── dnd/                      Shell  Drag context and drop zones; dropGeometry.ts (Core)
├── grammar/                  Core   Block grammar (frontend-rendering.md)
├── tables/                   Shell  The table UI {{table}} blocks and query results
│                                    share; viewState.ts and cellEditor.ts (Core) are
│                                    its machines (frontend-editor.md § Tables)
├── todos/                    Shell  The todo feed, the Todos page and the due strip;
│                                    feed.ts, sections.ts, topics.ts, todoTable.ts,
│                                    todoWrites.ts and stripHold.ts (Core) hold the rules
│                                    (§ Todos)
├── outline/                  —      The editor engine (frontend-editor.md)
└── sync/, replica/           —      Delivery and the offline engine
                                     (sync-and-offline.md)
```

## How reads and writes flow

```mermaid
flowchart LR
    subgraph Reads
        V["View"] --> TC["apiGet<br/>(api/typedClient.ts)"]
        TC --> AF["apiFetch<br/>(api/client.ts)"]
        AF -->|socket up| SRV["Server"]
        AF -->|"socket down,<br/>or fetch threw"| SHIM["replica/localApi/router.ts<br/>(replica worker)"]
        PG["page with a write waiting"] --> RF["replicaGet<br/>(replicaFetch)"]
        RF -->|"after a pull,<br/>while connected"| SHIM
    end
    subgraph Writes
        ED["useOutline command"] --> SES["outline session<br/>applyLocal → applyOps"]
        OT["a list, a query cell,<br/>undo and redo"] --> QS["queueAndShow<br/>(outline/queueAndShow.ts)"]
        QS -->|"pages that are open"| SES
        QS --> ENQ
        ED --> ENQ["session.actions.enqueue<br/>(via useSyncActions) → OpQueue"]
        ENQ --> ROW["replica: pending_ops row<br/>+ optimistic local apply"]
        ROW --> POST["POST /api/ops<br/>(FIFO drain)"]
        ENQ -.->|replica unusable| LANE["in-memory lane"]
        LANE -.-> POST
    end
```

- `SyncProvider` registers the offline gateway (`setOfflineGateway`), which
  serves only once the replica is ready. Only a dropped socket counts as
  offline, so a cold start reaches the gateway through a failed fetch. The
  shim and its "online only" routes are in
  [sync-and-offline.md](sync-and-offline.md).
- `replicaFetch` asks the replica even while connected, for a read that must
  hold the writes still waiting
  ([frontend-editor.md](frontend-editor.md#reading-a-page-while-a-write-to-it-waits)).
  It pulls first, because the replica is only as fresh as its last pull, and
  tells its caller of an answer given before the pull finished. `serverGet`
  tells its caller when the replica answered for a server out of reach.
- Views refetch when `resyncGeneration` bumps
  ([sync-and-offline.md](sync-and-offline.md#when-views-refetch)).
- `OfflineIndicator`'s wording states what is true of unsent work, so it
  changes together with the mechanisms that decide it
  ([sync-recovery.md](sync-recovery.md#what-the-ui-shows)).

## State management

The app uses no store library. A view holds the payload it fetched and
refetches through `useResync(fn)`. `sync/session.ts` holds the
queue and connectivity, which `sync/SyncProvider.tsx` publishes.
`outline/outlineSessions.ts` holds one shared block tree per title
([frontend-editor.md](frontend-editor.md#per-title-outline-sessions)), and
`todos/feedStore.ts` the app's one list of todos ([below](#the-todo-feed)).

`SyncProvider` publishes one context per rate of change:

| Hook | Value | New identity when |
|---|---|---|
| `useSyncActions()` | the functions of `SyncActions` (`sync/session.ts`) | never: `session.actions`, one object for the session's life |
| `useResyncGeneration()` | `resyncGeneration` | server state may have diverged (reconnect after a gap, repair finished) |
| `useSyncEditability()` | `canEdit`, `readOnlyReason` | editing becomes allowed or blocked; a flap with a ready replica changes neither |
| `useSyncHealth()` | `status`, `replicaMode`, `pending`, `unsentInMemory`, `problem` | the socket flaps, or an op is queued or acknowledged |

React cannot subscribe to part of a context value, and the Journal mounts one
outline per loaded day. **Anything sharing an identity with `pending`
re-renders every mounted outline twice per flushed edit**, so a consumer takes
the narrowest hook it can. Tests inject a complete `Sync` through
`SyncContext`, which every hook prefers when set. `EditableBlock` is memoised
behind props `EditableBlockTree` holds stable, so only a changed context
identity reaches a row.

`pending` has one publisher, the op queue. Code that changes the durable queue
behind its back calls `queue.refreshPending()` rather than reading the replica.

### Fetch state

A response that lands after its input changed must not commit. Which guard to
use depends on how many requests of the same kind can be live:

| Situation | Idiom | Because |
|---|---|---|
| One request live at a time (a debounced search, a popup, `WorkClusters`) | `useStaleGuard`: `begin()` per request, commit only if `!isStale(token)`, `cancel()` when the surface empties | a later input supersedes the earlier one, even when the offline gateway ignores an abort |
| One request tied to one effect (`SidebarNav`, `BlockRefBacklinksPopover`) | a `cancelled` flag local to the effect, set by its cleanup | the effect re-runs or unmounts when the answer stops mattering |
| Several loads of one list that must stay valid together | a Core reducer whose events carry the load id they answer, driven through `useReducerRef` (its header says why): `journalPaging.ts`, `filesPaging.ts`, `backlinksPaging.ts` | `useStaleGuard` has a single live token; these loads join one generation |

An async handler in chrome that outlives a route, such as `TopBar`'s, checks
after each `await` that the route is still the one it started on (`titleRef`).
Otherwise a slow answer opens a dialog or navigates over the page the user has
moved to.

A `mounted` ref is set `true` in its effect's body, not only by
`useRef(true)`. StrictMode's dev replay runs the cleanup and then the body
again, so a ref set once stays `false`.

A test of that replay puts `<StrictMode>` at the root: it renders it as the
outermost element, or passes `reactStrictMode: true` to `render` or
`renderHook`. React 19 replays none of the first mount's effects under a
StrictMode that a `wrapper` component renders, so such a test passes without
a replay.

## API layer

`apiFetch<T>` (`api/client.ts`) handles JSON, the 401 → `/login` redirect and
the offline gateway. Only reads carry a timeout (`READ_TIMEOUT_MS`;
`client.ts` says why mutations do not). A read may bound its silence instead:
`stallMs` fails it with `StalledReadError` once no byte, headers included,
arrives for that long. The sync snapshot grows with the graph, so it has only
this bound. During a recovery its `onProgress` renews the
[recovery lease](sync-recovery.md#the-recovery-lease). A stall never falls
back to the offline gateway, which does not serve the snapshot.

Product code calls `api/typedClient.ts`'s
`apiGet`/`apiPost`/`apiPut`/`apiDelete`; ESLint's `no-restricted-imports`
bars `apiFetch` elsewhere. The typed client takes the OpenAPI path template,
so the generated `paths` table decides the parameters, body and response
type:

    apiGet("/api/page/{title}", { path: { title } })

Types come from `api/types.d.ts`, generated by `pnpm gen-types` from
`api/openapi.json`. Never hand-write API types: the server suite fails on a
stale artifact ([backend.md](backend.md#generated-artifacts-and-parity-fixtures)).

## Brands

A server field typed with a branded `NewType` carries an `x-brand` marker in
`openapi.json` ([backend.md](backend.md#wire-models-and-brands)).
`tooling/genTypes-core.ts` turns it into `Brands.<Name>`, a reference to the
export of that name in `api/brands.ts`, where every web brand is defined.

**The main tsconfig's `skipLibCheck` skips every `.d.ts`, so a `Brands.<Name>`
that `brands.ts` does not export degrades silently to `any`.** `pnpm typecheck`
therefore runs a second pass, `tsconfig.apitypes.json`, with lib checking on.

Where a brand may be minted is `MINT_SITES`
([checks.md § Brand rules](checks.md#brand-rules)). A title no check has run
on is a `RawTitle`; `brands.ts` documents the title hierarchy above it.

## Views and navigation

The routes are `STATIC_ROUTES` (`routeMeta.ts`) plus `/page/*`; any other path
renders `NotFound`. `App.tsx` maps each route id to its view through `VIEWS`,
which the compiler checks for completeness. TopBar and `useRouteTitle.ts`
read the same array, so a route is labelled everywhere or nowhere.

`SearchBar` offers these routes beside the pages, marked "App view", and does
not offer to create a page called the same as one: no page is behind a route,
so `/todos` and a page "Todos" would be two places of one name. A `[[Todos]]`
link still makes such a page, and search then lists both.

`/todos`, `/help` and `/files` load on the first visit
(`views/LazyPage.tsx`). Help (`help/HelpPage.tsx`) carries the whole of
`docs/keyboard.md`, so in the entry chunk every word added there would count
against
[that chunk's budget](frontend-rendering.md#lazy-renderers-and-their-caches).
No other code in the app may import that file or `help/`. The page renders it
through `help/parseHelpMarkdown.ts`, which knows a narrow subset: a list or
link there renders literally.

Every pathname under `/page/` renders PageView by its prefix, because
react-router's `*` matches no newline, U+2028 or U+2029. A title the fold
changes (a hand-typed `%0A`, a double space, an NBSP) is first redirected to
the title it folds to (`normalizeRefTitle`). PageView, a sidebar panel and the
Journal key their outline session by the page's stored title, whatever
spelling opened them (`outline/titleKeys.props.test.tsx`).

### Scroll on back and forward

The window is the main pane's scroller, and `useHistoryScrollRestore.ts`
restores its offset per history entry, with `history.scrollRestoration` set
to `manual`. The browser's own restoration runs at popstate, before React
renders the entry, so a view that renders a placeholder first (PageView's
"Loading…") clamps it to 0. The hook re-applies the offset as the main pane
grows, until it holds or the reader scrolls. A link to a new page lands at
the top.

The offset is kept less the height of the banner stack, and that height at the
time is added as it is restored. On each load "Offline" shows in the stack
until the socket is up. As a banner goes, the browser takes its height off
`scrollY` to keep the text still. So a plain `scrollY` restored under one would
leave the text lower by that height, and again on each reload. A reader who
was at the top gets the top, banner and all.

An offset is keyed by the entry's key in `history.state`. react-router writes
none for a tab's first entry (its location key is `"default"`), so the hook
mints one there. A view that scrolls to a target of its own on arrival checks
`useRestoresHistoryScroll()` first, as PageView does for a `#uid`. Otherwise
its jump overrides the restored offset.

A navigation that replaces the address of what is on screen, as when its page is
renamed, passes `keepScroll()` as its state. The offset is then restored as on a
back.

The hook also records the outgoing offset at `popstate`, because a scroll
made in the same frame as a back has not yet fired its event. That listener
must run before react-router's: `BrowserRouter` updates the location in a
transition, and React 19 commits it as soon as the router's listener
returns. Chromium runs a window's listeners in the order they were added, so
the hook adds its own in a layout effect, within the router's first commit.
That order holds in WebKit too. There the listener's `capture: true` is a
second guarantee, because WebKit runs capture listeners first: it keeps the
listener first even if the hook ever mounts after the router.
Only a browser shows the order (`e2e/history-scroll.spec.ts`); jsdom does
not.

### Navigation chrome

The left nav holds pinned pages (`/api/sidebar`), app destinations and the
theme toggle. The right sidebar is a session-only stack: shift-clicking a page
link or ref pushes a `SidebarPanel`.

No link in the left nav may leave shift-click to the browser. react-router
ignores modified clicks, so a nav link is never a bare `NavLink`:

| Component | For | Shift-click |
|---|---|---|
| `NavPageLink` | destinations that are pages (pinned entries) | opens the page in the sidebar |
| `NavRouteLink` | routes with no page behind them | swallowed, leaving `onNavigate` unfired so a phone drawer stays open |

Outside the nav, a link to a page is `PageLink` for the same reason. Its `plain`
form keeps the look of the heading or list around it.

The global chords ([keyboard.md](../keyboard.md#anywhere-in-the-app)) are
`window` keydown listeners: `App.tsx`'s effect, `UndoRedoKeys`, `SearchBar`
and `FindBar`. `FindBar` listens in the capture phase, so it acts before the
editor's own key handling. While its bar is open it also takes Escape there,
so Escape closes the bar from anywhere, as it closes a modal, and a block
being edited keeps its edit until the next Escape. The others fire while a block is edited only
because `BlockInput` never calls `stopPropagation` on keydown. The
`Ctrl+Shift` forms exist because the page gets no keydown for the Cmd forms
(macOS reserves `Ctrl+Cmd+D`, the browser owns `Cmd+T`). jsdom and Playwright
deliver keydowns the real OS would swallow, so confirm a new chord in the
running app.

### Paged lists

The Journal and `/files` have sections of their own below. Linked references
keep their paging state in `components/backlinksPaging.ts`, and Unlinked
references in `components/UnlinkedSection.tsx` and
`components/unlinkedStatus.ts`
([contract](contracts/frontend.md#paged-lists)).

#### The Journal

Each day's linked references arrive with the day in `/api/journal`'s payload
and render inline (`JournalDayReferences`, reusing `BacklinksSection`). A day on
screen keeps the list it first rendered: `BacklinksSection` snapshots `initial`
into state, and a resync replaces day objects in place under stable keys.
Nothing unmounts a loaded day, so each mounted outline and its `useDismiss`
listener last for the session (the perf gate's journal scenarios).

`views/journalPaging.ts` pages the days, newest first, with one load in
flight at a time ([contract](contracts/frontend.md#the-journal)).

#### The `/files` browser

`/files` is a table over `/api/assets/search`; the store is in
[files-and-assets.md](files-and-assets.md). `AssetRefGroup` has no `page_id`,
which keeps asset refs out of `mergeGroups`. A filter change takes effect at
the keystroke (`views/filesPaging.ts`). A Select all or Load more started
from the old filter's `items` and `total` could otherwise let a Delete remove
files outside the new one ([contract](contracts/frontend.md#the-files-browser)).

### Popovers and menus

Every anchored popover renders through `Popover.tsx`, `position: fixed` beside
the element it is given as `anchor`. `placeUnderAnchor` puts it under the
anchor, or above where only that fits, and clamps it into the viewport, since
an overflowing fixed element grows no scrollbar. While a keyboard or a pinch
zoom hides part of the window (`windowIsCut`), it is placed in `visibleArea`
instead, limited to that height with its focused field scrolled into sight.

It is held by the edge beside its anchor, `bottom` when it is above, and
`--popover-room` limits its height to what there is on that side. An image that
loads in it changes its height, and nothing places it again for that. `Popover`
writes its place to the element itself, because a rendered place would be
painted a frame behind the anchor on every scroll.

**An open popover moves only for one of these, or it would drift under the
pointer:**

| Event | What it does |
|---|---|
| a scroll of anything but its own content | goes with the anchor, placed at most once a frame |
| a scroll of its own content | nothing |
| the anchor scrolled out of sight | waits at the window's edge. It does not close or leave, since it may hold typed text, and iOS scrolls the page itself to show a focused field |
| the anchor taken off the page, as by another device's edit | stays where it is, since it may be being read. One rendered inside its anchor's own component, such as a todo's topic, goes with it |
| a value in `remeasure` changed | placed again. The prop names the values that resize the content |
| a resize of the visual viewport | placed again |
| a pan of the visual viewport | placed again only when it hides the text field being typed in |
| any other render | nothing |

`Popover` and `BlockMenu` portal into `document.body`
([styling.md](styling.md#layout-invariants) says why). A portal moves the DOM
node, not the React node, so a portalled surface stops its own clicks.

| Surface | Dismissal |
|---|---|
| `BlockRefBacklinksPopover`, `FileCardPopovers` | `Popover`'s own `useDismiss` (outside `mousedown` or Escape) |
| `PopoverButton`'s, for a todo's date and topic | the same, plus its own Escape handlers, since its `island` keeps the key from `document`. It takes focus on opening and gives it back to its button |
| `BlockMenu` | `useDismiss`; roving focus and Tab stay in the component |
| `TopBar`'s page menu, `SearchBar` | `useDismiss` with `enabled` |
| `ConfirmDialog` (Enter on a focused dialog button is left to that button), `DeleteBlockedDialog`, `PdfViewer`'s overlay | `useModal`, `trap: "cycle"` |
| `ImageOverlay`, `GoodlinksReader`, `LocalFilePicker` | `useModal`, `trap: "pin"` |
| `AutocompletePopup`, `DatePickerPopup` | none: `BlockInput` owns their keys |

A modal surface (one that traps focus, locks scrolling or answers keys beyond
Escape) uses `useModal` and nothing hand-rolled; a surface whose keys another
component owns hand-rolls its dismissal. Only the topmost `useModal` answers
keys, and it stops Escape in the capture phase at `window`. So a non-modal
popover inside a modal cannot answer Escape and must itself be a `useModal`.
`"pin"` keeps Tab on one element. `LocalFilePicker` is driven from its search
box. `GoodlinksReader`'s sandboxed iframe would swallow a cycling Tab, since
its keydowns never reach the app
([files-and-assets.md](files-and-assets.md#the-reader-and-the-goodlinks-command)).

A row's `RefCountBadge` opens `BlockRefBacklinksPopover`, which fetches
`GET /api/block/{uid}/backlinks` at open. The list is live, while the count is
as fresh as the page payload.

### Shared UI primitives

| Primitive | Use for | Rule |
|---|---|---|
| `copyText` | every clipboard write | resolves `false` instead of throwing when the Clipboard API is missing or refuses. `Files`, `DroppedDraftNotice` and `EditableBlockTree`'s copies (Copy block reference, Cmd/Ctrl+C on a block selection) then show the text to copy by hand |
| `useConfirm` (`components/ConfirmDialog.tsx`) | every confirmation, never `window.confirm` ([iOS](#ios-and-phone-behaviour)) | a hook with a confirm-backed handler takes `confirm` as an argument, and its owner renders the returned `dialog`, or `confirm()` never settles. Remote batches can land while a dialog is open, so a handler re-derives its target after the await |
| `DismissibleNotice` | dismissible notice lines | `styles.css` and the e2e locators select on its classes and roles (`tone: "error"` is an alert, `"status"` a status) |

## Todos

The Todos page, the strip on a daily note (`todos/DueStrip.tsx`) and the
overdue count in the nav show one list, the todo feed. Which section or strip
a todo is in goes by this device's day (`useToday`), never the server's
([why](cli-and-mcp.md#todo-dates)). Viewing changes no block, and a todo stays
in the block where it was written.

### The todo feed

`TodoFeedProvider` sits above the nav and the routes. The nav needs the count
on every route, and with one feed the count, the strip and the page cannot
disagree. The feed is the last `/api/todos` answer with the edits made since
replayed over it, so a change shows before any request.

| The feed hears of | Through | Because |
|---|---|---|
| this tab's batches, as the queue accepts them, and those an earlier page load left undelivered | `subscribeLocal` | `subscribe` leaves a tab's own batches out, and no server read holds an undelivered one |
| other clients' batches | `subscribe` | |
| a page renamed or deleted, and any other write that is no batch | `subscribeOtherWrites` | [only a nudge](write-path.md#post-commit-nudges) reports it, and does not say what changed, so the feed loads again |
| a resync, every reconnect, and the first connection after a load that failed | `useResync`, `useSyncHealth` | news may have been missed. A reconnect can bring no resync, yet an answer the replica gave offline may lack a batch told just before the drop |

**An answer never overwrites an edit the server has yet to get.** A change
made from a list starts from the text the feed holds, so an older text shown
there would be written back over the newer one.

The feed loads as the app starts, when a view that shows it mounts, and when
it is told of something the last answer may lack. Because a load failed it
loads at most once, and only while no load has landed: a failing server would
otherwise get a steady stream of requests. That one more try is for a request
that fails just after the connection came up, when nothing else would ask
again. When exactly it loads, and what each batch does to the list, is in the
[contract](contracts/frontend.md#the-todo-feed).

`/api/todos` gives each page's todos in page order and sends no position, so
every sort of them has to be stable (`sections.ts`).

### The Todos table

`todoGroups` (`todoTable.ts`) makes the page's groups and rows from every
entry of the feed, the finished ones it does not list included, because
[a topic can come from any of them](cli-and-mcp.md#todo-topics). Each entry
carries the text of the line it is under (`section`), so an edit of that line
changes the topic of its todos with no request.

**A listed todo stands in the table once, whatever the parents say.** They
can be missing, in another topic or, in a corrupt page, in a loop
(`todoTable.props.test.ts`).

**While a row's topic picker or date popover is open, no row changes its
place.** The groups and rows stay as they were when it opened (`heldGroups`),
and only the rows' texts, topics and dates go on updating. A todo added or
deleted meanwhile comes or goes when the popover closes and the table regroups.
A row that moves to another group is mounted anew. That would close the picker,
lose what was typed in it and send the next key to another control. A popover
says that it is open through `PopoverOpenContext`.

### Changes made from a list

A list changes todos only through `useTodoWrites`, which sends them through
the op queue and shows them at once in an open outline of the page.

| Rule | Reason |
|---|---|
| A change transforms the block's live text, and only its marker. That is a mounted outline's text, once `flushOutlineDrafts` has saved what is being typed there, else the feed's | the text of the last render can be older than what was typed since |
| The tree of a session with no mounted outline is not live text (`isOutlineMounted`) | it may lack other devices' edits, so the change would put their old words back |
| Each change is an entry of [the undo history](frontend-editor.md#the-undo-history), and the notice's Undo undoes that entry | Cmd-Z would undo an edit made before it, on another page, and could write back the text from before the change |
| A replay speaks on the list that is on the screen, whichever made the change. With none it goes to the Todos page, unless the user left the list while it was reading | the strip lists only what is due, and an undo nobody sees looks like none |
| What the server says later never navigates; it waits for the next list | the user is doing something else by then |
| Undo of a block changed again since puts back only the status, date or topic, and only while it is still what this change made it ([cases](contracts/frontend-editor.md#the-undo-history)) | what came since is not this change's to remove |
| The surface holds the notice, never the row | most changes take the row away |
| `useRowFocus` gives the keyboard its place back | a row that moves to another section is mounted anew there, which drops the focus |
| Focus lost from inside a row's popover goes to the heading, never to a control | what is typed there would go on to act on that control |

### The due strip's rows

| Where | The strip lists |
|---|---|
| the Journal's first day | what is open and due by today. After midnight it goes by the new day under the old title, until the days are read again |
| today's note on its own page | the same, until midnight |
| a later day's note on its own page | what is due that day |
| a past day's note, any other page, a sidebar panel | no strip |

The strip stands still while a block is edited or a press or drag lasts
([contract](contracts/frontend.md#the-due-strips-rows)). It learns of an
editor from the page's focus. **A new kind of editor must match `EDITOR` in
`todos/useStripHold.ts` and call `editorGone` when it leaves the page**, or
the strip moves the line being typed in it, or stays held after it.

A strip that could not load says so, because a missing one reads as nothing
due.

### What loads lazily

| Part | Loads | Because |
|---|---|---|
| the feed, the overdue count, which pages have a strip (`openTodos.ts`) | in the entry chunk | the nav shows the count on every route, and every page asks whether it has a strip |
| when the strip is held (`stripHold.ts`, `useStripHold.ts`), and its failure line | in the entry chunk | the block editor calls it, and it must know of a press that began before the strip's rows were there |
| the Todos page (`TodosPage.tsx`), with its table and topics, and the strip's rows (`DueStripBox.tsx`) | as lazy chunks | [the entry chunk's budget](frontend-rendering.md#lazy-renderers-and-their-caches) |

Code in the entry chunk imports only types from `sections.ts`, and nothing of
topics: `topics.ts`, `todoTable.ts`, `todoWrites.ts` and
`grammar/todoTopic.ts`, which is apart from `grammar/todo.ts` for this reason.
A value from any of them would pull it into that chunk, which nothing reports
until the budget runs out.

## iOS and phone behaviour

| Platform behaviour | What the app does | Code |
|---|---|---|
| An installed iOS app opens external links in an in-app WKWebView | rewrites a cross-origin click to `x-safari-https://` (or `-http`), which opens Safari. Hrefs stay `https://` | `ExternalLinkInterceptor`, `externalLink.ts::isIosStandalone` |
| In standalone, a same-origin `target="_blank"` link replaces the whole app | PDF links and /files thumbs open the in-app `PdfViewer` overlay; the interceptor leaves same-origin clicks alone | `PdfEmbed`, `PdfViewer`, `externalLink.ts::safariHrefForClick` |
| A tap inside a cross-origin iframe never reaches that listener | in standalone, `BlueskyEmbed` lays a `.bluesky-embed-tap` anchor to the post over its iframe | `BlueskyEmbed.tsx` |
| Standalone suppresses `window.confirm`, returning `false` | every confirmation uses `useConfirm` | `ConfirmDialog.tsx` |
| Standalone ignores `beforeunload`, and iOS kills a frozen app without an event | text not yet stored has a copy on the device, written as it is typed ([sync-recovery.md](sync-recovery.md#the-copy-on-the-device)). Nothing can ask about text whose copy could not be written | `sync/unstoredStore.ts`, `sync/unloadGuard.ts` |
| The installed app has no browser find | `FindBar` binds Cmd-F/Cmd-G only under `display-mode: standalone`, painting with the CSS Custom Highlight API so the DOM React owns is never wrapped | `find/FindBar.tsx` |
| The iPhone keyboard has no Tab key | `BlockInput` renders `KeyboardBar`. `isPhoneUserAgent` decides, not width, so an iPad or narrow desktop never gets it | `outline/keyboardBar.ts` |
| iOS Safari does not shrink the layout viewport for the keyboard | the bar sits `keyboardInset` above its bottom, tracked from `visualViewport`; popovers and [the editor's popups](frontend-editor.md#popups-beside-the-block) are placed in what is left | `KeyboardBar.tsx`, `visibleArea.ts` |
| iOS scrolls the page to centre a field that takes the focus near or behind the keyboard, or an iPad's floating keyboard bar. A field in a fixed panel does not move with the page | the browser never focuses the assistant's box by itself. Until the box has the focus, `pointer-events: none` sends a press to its wrapper, whose `click` focuses it with `preventScroll`. A handler on the box would be too late: with a trackpad, iOS can focus a field before the page hears `mousedown`. iOS then shows nothing by itself, so the panel rises above the keyboard. A new field in a fixed panel needs both | `AssistantPanel.tsx`, `.assistant-box` in `styles.css`, `useKeyboardLift.ts` |
| iOS Safari scrolls to a caret without regard to `scroll-padding` | `useEditorPlacement` scrolls the line clear of the bar ([why](frontend-editor.md#popups-beside-the-block)) | `useEditorPlacement.ts` |
| Safari zooms into a focused field under 16px; `.block-input` is 15px | on an iPhone `main.tsx` adds `maximum-scale=1`, or the zoom pans the bar off screen | `phoneViewportContent` |
| The iOS 26 Safari tab's floating address pill is outside the visual viewport | the bar sits one pill higher, the lowest position where every key can be tapped | `keyboardInset` |
| Cancelling `pointerdown` keeps the keyboard open, but WebKit then sends no click | a bar key acts on `pointerdown`; only a `detail === 0` click (VoiceOver) acts on its own | `KeyboardBar.tsx` |
| A touch on a key starts text selection; two quick taps zoom | `.keyboard-bar` sets `user-select: none`, `-webkit-touch-callout: none`, `touch-action: manipulation` | `styles.css` |
| iPadOS may freeze a hidden tab's socket | a socket still reporting `OPEN` after `RESUME_STALE_MS` hidden is closed on return to visibility ([sync-and-offline.md](sync-and-offline.md#the-socket)) | `sync/socket.ts` |

## The assistant panel

`src/assistant/` is the chat panel for the server-side assistant
([assistant.md](assistant.md)). Conversations are lost on reload. The model
list comes from `GET /api/assistant/models` on first open, with a hardcoded
fallback (`FALLBACK_MODELS` in `chatMachine.ts`).

`AssistantDock` loads the panel on the first open
([lazy renderers](frontend-rendering.md#lazy-renderers-and-their-caches)). It
keeps the panel mounted afterwards, because `useAssistant` inside it holds the
chat and the running turn.

- `client.ts::streamMessage` feeds the response body through `sse.ts` into
  the chat driver (`chatDriver.ts`), bypassing `apiFetch`.
- `sse.ts` drops a frame whose `event:` name is not in the generated
  `EVENT_TYPES`, so a new event type is invisible until the web is
  regenerated ([assistant.md § The stream
  contract](assistant.md#the-stream-contract) owns the tolerance rule).
- `client.ts::readWithStallGuard` fails a stream silent for
  `STREAM_STALL_TIMEOUT_MS` with an error that is not an `AbortError`,
  which the driver would read as the user's Stop and show no error for.
- A tool line pairs with its `tool_finished` by `tool_use_id`, across turns,
  so a stopped turn's write still resolves in the next. Only a line not yet
  done pairs, so a reused id cannot turn a finished line's `✗` into `✓`.
- A tool result is untrusted text, and a failure reason can echo model-chosen
  input, so `.assistant-tool-failed` and `.assistant-tool-warning` are text
  nodes, never `tokenizeBlock`.
- `stripCaretBlockRefs` (`assistant/normalizeRefs.ts`) runs before
  `tokenizeBlock`, because some models copy the `^uid` marker into citations
  and the grammar rejects `((^uid))`. `replyBlocks` then cuts the reply at
  its quotes ([frontend-rendering.md § Quotes](frontend-rendering.md#quotes)).
- Replies render under `UntrustedContentContext`
  ([frontend-rendering.md](frontend-rendering.md#link-safety-and-external-media)).

### The chat machine

`assistant/chatMachine.ts` (Core) holds the whole chat as one reducer:
`step(state, event)` returns the next state and the effects to run.
`useAssistant.ts` only dispatches the user's actions. The driver
(`createChatDriver` in `chatDriver.ts`) starts the requests the effects name
and feeds each result back. The conversation is `none`, `creating` or `open`;
the turn moves like this:

```mermaid
stateDiagram-v2
    [*] --> idle
    idle --> creating: send, no conversation open
    idle --> streaming: send, conversation open
    creating --> streaming: created
    creating --> idle: create failed
    streaming --> creating: 404, first in this turn
    streaming --> idle: stream ended or failed, turn_stopped, or a confirm 404
    creating --> stopping: Stop
    streaming --> stopping: Stop, which posts a stop
    stopping --> idle: the create settles, or the stream is over and the stop POST settled
    creating --> idle: New chat
    streaming --> idle: New chat
    stopping --> idle: New chat
```

The machine accepts Stop while creating or streaming. After it, no output of
that turn reaches the panel, because the user asked for the turn to end. The
panel offers Stop (`canStop`) while no card waits for an answer, and while the
head card's answer posts or has failed, when Stop is the way out of the card.
The panel stays busy after Stop until the server's turn is over
([turn phase](assistant.md#the-turn-phase)). Each rule the machine and the
driver keep, with its reason, is a row in the
[contract](contracts/frontend.md#the-chat-machine).

`web/src/props/assistant` checks the reducer and the driver against a model
written from that contract
([checks.md § Property gate](checks.md#property-gate)).

## Testing and quality gates

`pnpm verify` runs the web gates; [checks.md](checks.md#every-check) lists
what each fails on, and `AGENTS.md` § Testing says how to run them. Traps that
make a unit test (Vitest + jsdom, co-located `*.test.ts(x)`) pass without
proving anything, or fail somewhere else:

| Trap | Instead |
|---|---|
| `src/test-setup.ts` fails whichever test is running when a stray `console.warn` or `console.error` lands, so a timer's message surfaces in a later test | read the message, not the test name |
| `fireEvent.click` in jsdom moves no focus, and the op queue posts nothing | call `focus()` yourself; assert writes through `SyncFake` (`test-helpers.ts`) |
| A bubble listener never sees a click inside an interactive island, which stops propagation | to prove a click was not prevented, read `defaultPrevented` in a `document` listener added with `capture: true` |
| A fixture that derives a daily-page title from the real date collides with a seeded page on some days | pin the date, as `router.test.ts` and `parity.test.ts` pin `nowMs` |
| A hidden `<input type=file>` inside a component that unmounts on blur loses the pick, because `change` fires after the unmount (no `POST /api/assets` in the logs) | keep it in a stable ancestor, as `EditableBlockTree` does with `.upload-input` |
| jsdom computes accessible names differently from Chromium | check one with a Playwright aria snapshot |

Traps that make a Playwright spec (`web/e2e/`) pass vacuously or hang:

| Trap | Instead |
|---|---|
| A bare `#Tag` at the caret's end reopens autocomplete, which swallows Enter | type a trailing space first |
| `Escape` blurs and unmounts `textarea.block-input` | re-locate the textarea after it |
| `getByLabel` matches part of a label, so a label that embeds a filename matches too | pass `{ exact: true }` |
| The op queue drains in order, so an early block can reach the server first | before a reload, wait on `e2e/server-state.ts::waitForServerText` for the last block created |
| A `.ws-banner` count of 0 holds whenever the socket is connected | assert the state the banner reports |
| A unit test cannot see a new window, since jsdom opens none | prove a click opens no window with `context.on("page")` in a spec |
| "element is not stable" or "detached" retries for 30 s | something bumped `resyncGeneration` and remounted the tree |

## Build notes (`vite.config.ts`)

- The dev server proxies `/api` (with WebSocket), `/assets` and `/login` to
  the backend on `PKM_API_PORT`, which defaults to production's port
  ([AGENTS.md](../../AGENTS.md) § Production and ports). The `/api` proxy
  rewrites only the dev server's own `Origin` to the backend's
  (`web/tooling/devProxyOrigin.ts` says why not every origin).
- Hashed bundles go under `app-assets/`. The server sends `index.html` with
  `Cache-Control: no-cache`, so a reload after a deploy fetches the new shell
  and its chunk names.
- A build over budget throws in `generateBundle`, before the output is written,
  so measure a size with the limits in `budgets.json` raised. Attribute a
  budget delta against the commit just before the merge.
- A feature only some pages use keeps its weight out of the entry chunk
  (`initialEntryBytes`) behind an eager shell and a lazy chunk
  ([frontend-rendering.md § Lazy renderers](frontend-rendering.md#lazy-renderers-and-their-caches)).
- `server.fs.allow` lists the repo root so `?raw` can import `docs/keyboard.md`
  from above `web/`; without it vitest fails with "Denied ID".
- The service worker (`vite-plugin-pwa`) precaches what `globPatterns` lists,
  so a cold offline start boots and lazy renderers load offline. It
  runtime-caches `/assets/` and never caches `/api`.
- A home-screen app runs its precached bundle until a new service worker
  installs, and an install can keep failing, so a bundle can outlive many
  deploys. `buildStampPlugin` (`web/tooling/buildStampPlugin.ts`) stamps one
  id per build into the bundle (`__PKM_BUILD__`, `dev` under `vite serve`)
  and into `dist/build-id.json`, which the server echoes as `X-Pkm-Build`.
  `apiFetch` hands each network response's header to `staleBuild.ts`, and
  `StaleBuildNotice` then offers a reload.
- That reload, and the error screen's, is `cleanReload()`. It unregisters
  the service worker and deletes Cache Storage, since a plain reload boots
  the same precached bundle. It probes `/healthz` first and falls back to a
  plain reload, because with no worker and no network nothing boots. It
  never touches OPFS or IndexedDB, where the replica keeps unsynced edits.
- Vite inlines an asset under 4 KB (the `build.assetsInlineLimit` default)
  into its CSS as a data URI. `KaTeX_Size3-Regular.woff2` is one, so it ships
  inside the KaTeX stylesheet, not as a file: a count of the precached core
  KaTeX faces finds one fewer file than the glob names, and none is missing.

## Tech stack

Versions are in `web/package.json`.

| Concern | Choice |
|---|---|
| Build | Vite with `vite-plugin-pwa` and pnpm. Overrides go in `pnpm-workspace.yaml`, since pnpm 11 ignores `package.json` overrides |
| Offline | `@sqlite.org/sqlite-wasm` in a Web Worker on the OPFS SAHPool VFS |
| Lazy-loaded | KaTeX, beautiful-mermaid with a stock Mermaid fallback, react-pdf/pdf.js, highlight.js, fzf, the tables chunk (query results and plain tables), the Todos, Help and Files pages, the due strip's rows, the assistant panel |
