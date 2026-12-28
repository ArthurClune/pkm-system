# Frontend: the outline editor (`web/src/outline/`)

This doc covers the outline engine: the per-title sessions that own a block
tree, the editor that mutates one, and the tables edited inside a block
(`web/src/tables/`). [frontend.md](frontend.md) holds the app shell around
it. The cases these meet sit under the same section names in
[contracts/frontend-editor.md](contracts/frontend-editor.md), which the
property models are written from.

## Module map

```
web/src/outline/
├── handlers.ts              —      OutlineHandlers, the command port (types only)
├── useOutline.ts            Shell  Implements OutlineHandlers: drafts, run(), uploads
├── outlineSessions.ts       Shell  Per-title shared sessions and loader election
├── outlineState.ts          Core   transitionOutline, the session reducer
├── draft.ts                 Core   PendingDraft, openDraft, pendingTextOps
├── command.ts               Core   planCommand, planReplay: what useOutline.run and
│                                   the undo dispatch compose, and the property runner too
├── droppedDrafts.ts         Shell  Refused drafts kept for the app-level notice
├── depthCap.ts              Core   MAX_OUTLINE_DEPTH and findDepthViolation
├── parentReadElection.ts,   Shell  Who starts a title's next parent read; the
│   repairEpochs.ts                 post-settlement repair pass
├── useOutlinePageLoad.ts    Shell  The read lifecycle for PageView and sidebar panels
├── loadOutlineBlocks.ts     Shell  The page read behind every loader; applies
│                                   missingPage.ts (Core)
├── tree.ts, orderIdx.ts     Core   applyOps and hidesChildren; order-key arithmetic
├── edits.ts, keyEdits.ts    Core   Structural edit planning; text and caret transforms
├── keyboardPolicy.ts        Core   Keystroke → KeyDecision
├── useBlockDraft.ts         Shell  The focused block's draft, IME, caret, auto-grow
├── autocomplete.ts,         Core   Completion contexts and commands; useAutocomplete.ts
│   slashCommands.ts                holds the popup state
├── history.ts               Core   Undo entries, invertOps, resolveAnchors
├── undoManager.ts           Shell  Undo/redo dispatch, re-keyed and re-stamped at replay
├── baseTextHash.ts          Core   Base hashes on update_text and delete ops
└── the rest                 Core   blockSelection, blockStamps, paste, dnd, fileDrop,
                                    keyboardBar, localFiles, goodlinks …
```

## Per-title outline sessions

`outline/outlineSessions.ts` holds the block tree. A module-level
`Map<title, Session>` external store hands every view of a title one
ref-counted session, sharing a flushed tree and a monotonic revision. One view
holds the **editor lease** and the others render read-only, so the same page in
the main pane and the sidebar cannot double-edit.

A fetched payload carries a `ReadToken`, and only the newest request can be
adopted. While an outline keeps the tree up to date, a read also waits until
the revision is unchanged and no write to the page waits. The pure
reducer is `outlineState.ts::transitionOutline`. `repairEpochs.ts` runs the
post-settlement repair
([sync-recovery.md](sync-recovery.md#a-local-write-fails)).

### Reading a page while a write to it waits

Only a tree that a mounted outline keeps up to date is newer than a read.
`OutlineState.tree` says whether the session has one:

| `tree` | When |
|---|---|
| `unread` | a view acquired the session, and nothing has read the page |
| `behind` | the last outline went while a write was unsettled, which keeps the session but stops it hearing other devices |
| `current` | an outline keeps it up to date, or is about to mount on it |

A page whose tree is not `current` has to be read while its writes wait.
**Never work out from a tree which writes it holds.** The server may have
committed any of them before its ack arrives, and another device's edits can
make a tree that holds none look like one that holds them all. The replica can
answer: it stores a write before the write is sent, and applies every stored
one on top of the server's rows. So such a page is read from the replica, even
while connected (`readSource`,
[frontend.md](frontend.md#how-reads-and-writes-flow)), and shown as it came.
The read that follows settlement goes to the server as usual
([contract](contracts/frontend-editor.md#per-title-outline-sessions)).

Writes that an earlier page load left in the queue count too. The queue does
not record which pages a batch is on, and a delete names only its block, so a
session finds its own (`noteLeftovers`): by the page an op names, by the blocks
of the tree or of an answer, and by the blocks of the leftovers already found.
The blocks deleted here or dragged to another page since the page was opened
count too, since a leftover may have moved one first. Sessions are told of the
leftovers only once the replica can answer
(`trackLeftoverWrite`). Told earlier, a page would have no source and show as
loading until they were delivered. Until then the page shows without them, and
an edit made to such a block starts from its old text. If the replica is lost
for the session, they are forgotten and every page is the server's again,
since only a later page load can deliver them.

The replica pulls before it answers, but the page waits only
`REFRESH_WAIT_MS` for that, because a pull can hang for as long as its
requests may. After that, or when the pull fails, the replica answers as it is
and the answer is marked as behind. Its blocks are shown and can be edited.
An empty page is not: the replica may not have heard of the blocks yet, and the
page would look empty. `OutlineState.mayLack` marks such a tree,
and the page is read again when a pull succeeds or the last write settles.
That later answer never replaces an edit made since it was asked for.

A server read can also fail while the socket still counts as connected, and
the replica answers it then too (`apiFetch`). That answer counts as an offline
one.

**A page already on screen keeps its tree when a replica that is behind or
offline answers.** The tree has every batch its outline heard, and the replica
may not, so its page could take away a line that someone is typing in. What the
tree lacks comes with the next read in full. The exception is a write that an
earlier page load left, which only the replica has. Its page is taken for one
of those, unless it lacks a block that none of them took off the page
(`outlasts`).

A repair takes the replica's page all the same, because the tree shows the
write that was refused. The page has every write that was stored when the read
was sent, so those are not applied to it again. It is refused if one was stored
since, because it does not say whether it has that one. If that page has no blocks, and this tab knows of one
while a write waits, the tree stays and can be edited. The refused write then
stays on it until a read brings the page.

A page on screen that may lack something is read again until a read brings it
in full, with growing waits and a limit (`RETRY_DELAYS_MS`). Without that, a
read that failed would leave another device's edit off the page until the next
write or reconnect.

Once the socket is known to be down there is nothing to wait for, so the reads
that were put off are sent again (`retryPutOffReads`) and the replica has the
last word, an empty page included. A read that was waiting for a pull asks the
replica again then. The pull may have finished after the replica's page was
read, and nothing would read it later. The exception is a page this tab knows to
have had a block that the replica may lack (`lacksKnown`), while a write to it
waits. It stays loading, because the page would look empty while its blocks are
there. The settling of that write reads it again. The rule is
on the safe side: a page this tab emptied while another device wrote to it can
stay loading until the reconnect.

`sync/session.ts` tells the outlines of other devices' batches
(`hearOutlineBatch`), so a view need not subscribe for the page it shows. A page
hears them from when a view opens it, before any outline is mounted, and while a
request that reads it is out. A read that was out when a batch came may
lack it. The page shows that read and asks for another at once. Refusing it
would keep the page loading for as long as another device writes to it.

Only a batch that concerns the page counts (`concerns`), because every device
hears the batches for all pages. The test needs the answer's blocks, since an
op may name a block and no page. The repair epoch follows the same rule, and
delivery waits for it, so batches send a page round once at most.

A batch does not say whether a read has it, and one applied twice can put
older text back. So one that comes before an outline has mounted on the read
is not applied: the page is read again. Once an outline is mounted every batch
is applied, also between a read's answer and its drawing. One that its read
already had shows older text until the next read.

The replica leaves a batch the server refused off every page it answers with
(`takeOffRefused`). It does not wait for the poison repair, because a repair
that fails is tried again only on a reconnect, Retry or a reload. Nor does it
withhold only the pages the batch names: a later batch can have moved a refused
block to a page that the refused one does not name. While connected, a replica
gives no answer until the batch is marked as refused, since only then can it
tell.

A write that is in memory only, or a replica that cannot answer, leaves no
source for the page. A page with no source shows as loading until the writes
settle, which offline means until reconnect. A journal day left `behind` shows
its old blocks read-only meanwhile. A repair holds the replica while it runs
and can outlast a read, so its end sends the unanswered reads again
(`retryPutOffReads`).

Nothing may edit a tree that is not the page's, so the editor lease is granted
only while it is `current`. An outline on screen keeps the lease until it goes:
taking the text box away and giving it back would lose the caret, or take the
focus from another field. So no answer may move `current` to `behind` under an
outline. `peekOutlineSession` answers null for an `unread`
page, as for one that is not open, but still answers a `behind` one. That tree
holds this tab's unsettled writes, and an undo hashed against a server copy
that lacks them would come back as a conflict.

### Driving a session from a view

**A tree goes from the session to the outline, never back.** A view puts what it
read into the session and hands `useOutline` the session's blocks as `initial`,
which only the first mount uses. By the time a view is drawn with a tree, the
session may have a later one, with another device's batch on it.

`outline/useOutlinePageLoad.ts` is the read lifecycle for both single-page
surfaces, `PageView` and `EditableSidebarPanel`. Both wrap their content in
`BlockRefProvider`, which fetches refs typed after load, not the bare
`BlockRefContext.Provider`. `PageView` answers a `resyncGeneration` bump with
`reload()`; the sidebar does not. A view that shows nothing yet must
hear of every read of its page, not only its own, or it can say "Loading…"
for good. For the same reason a view whose read failed stays registered with
its session, which tells it when to read again (`putOff`).

The hook keys its session by the page's canonical title, which the main
thread cannot compute. A first read that reports a different
`page.title` re-keys the hook once, onto the session every other surface of
that page uses (the hook's header walks it).

The Journal bypasses the hook. It loads many days in one `/api/journal`
request and hands each day's blocks to `captureActiveOutlineReads`, which knows
the days that changed while the request was out. Such a day is read again on
its own, and so is one with a write waiting.

### Loader election

A session also starts reads nobody asked for: after a write settles, when a
remote move names a uid the tree lacks, and once per repair epoch. Several
surfaces of one title are usually mounted, so `LOADER_PRECEDENCE` ranks the
loaders they register: the highest kind wins, then the newest registration.
Mount order must not decide which fetch runs.

| Kind | Registered by | Missing-page policy |
|---|---|---|
| `page` | `useOutlinePageLoad` (`PageView`, `EditableSidebarPanel`) | `substituteMissingDaily` |
| `day` | `Journal` | `substituteMissingDay` |
| `editable` | `useOutline` (every `EditablePage`) | `substituteMissingDaily` |

`substituteMissingDaily` (`outline/missingPage.ts`) turns a 404 on a daily
title into an empty editable page, because the server auto-creates only today's
daily and the first edit creates any other. Every other missing page stays an
error.

### Replay

A repair epoch adopts the server's tree and reapplies every write still
unsettled for that title, so each tracked write carries a **replay**: its own
ops, or `OutlineReplayAction` metadata attached through `attachOutlineReplay`.
Drag-and-drop supplies the moved subtree, which no wire op describes. Both
paths that announce a write to a session, `applyLocal` and the delivery
registry, must state the replay, or the write loses its edit at the next
repair.

### Applying ops

Every mutation goes through the pure `applyOps` (`outline/tree.ts`), which
mirrors the server's op semantics, so the same ops drive the screen, the
replica and the server. `order_idx` is a sparse `OrderIdx` sibling key, not a
position. A dense position converts to one only in
`edits.ts::orderIdxAfterPosition`, and in `orderIdx.ts::freshChildOrderIdx`
for a block the same plan created.

Stored keys, those on the TODO page above all, can be as large as a time in
milliseconds, so no code may take a large key for a wrong one.

`applyOpsWithChange` reports `changed: false` when the result is `blocksEqual`
to the input, and only a changed batch advances `transitionOutline`'s
`revision`. A stamp counts as a change, since `update_text` bumps
`updated_at` whatever the text, as on the server.

`tree.ts::needsAuthoritativeReload` judges each remote move against the tree
the batch's earlier ops leave, so a batch that moves a block off the page and
back reloads.

## The editor

Only the focused block is editable. It is an auto-growing `<textarea>`
holding raw markdown; every other block is rendered HTML (`EditableBlockTree` →
`EditableBlock` → `BlockInput`). There is no `contenteditable`.

```mermaid
flowchart LR
    K[Keystroke] --> KP["keyboardPolicy.decideEditorKey (Core)<br/>DOM + autocomplete state → semantic KeyDecision"]
    KP -->|structural: Enter/Tab/move/…| OPS["edits.ts (Core) → ops"]
    KP -->|plain typing| D["draft (debounced)"]
    D -->|flush| OPS
    OPS --> S["outline session: optimistic applyOps (Core)"]
```

From the session on, a write takes the path in
[frontend.md § How reads and writes flow](frontend.md#how-reads-and-writes-flow).

Components hold no block-tree state. `BlockInput` holds one block's draft,
which `outline/useBlockDraft.ts` tracks. It auto-grows the textarea with CSS
`field-sizing: content`. Where that is unsupported, a JS fallback resets the
height, forcing a layout, only when `textareaHeight.ts::mayHaveShrunk` says
the content might be shorter. While `field-sizing` applies no code sets an
inline `height`. So `useBlockDraft.ts`'s
`CSS.supports("field-sizing", "content")` tests the same declaration as the
`@supports` rule on `.block-input` in `styles.css`.

A keystroke batch re-renders every row, so a row's decisions must be
constant-time. `EditableBlockTree` walks `ancestorChain(blocks, focus.uid)`
once and passes `focusChain` down. Only `TocBlock` reads beyond its own node,
through `RootBlocksContext`.

### The `OutlineHandlers` port

Everything the UI can ask the editor to do is the `OutlineHandlers` port in
`outline/handlers.ts`. `useOutline` implements it; `EditableBlockTree`,
`EditableBlock` and `BlockInput` only call it, so the engine never imports
UI code. An eslint ban on `src/outline/**` keeps that true, so a type the
engine needs from a component moves into `outline/`.

A surface rendered inside a block writes to it through these handlers:

| Handler | Writes | Used by |
|---|---|---|
| `onSetText(uid, text)` | the block's whole text | a query's Save |
| `onEditInBlock(uid, plan)` | the ops `plan` makes from the block as the tree holds it now | a plain table's cell writes, "+ New row" and Save |

Each is one undo step, leaves focus alone, and returns false when nothing
was written. A caller marks a view saved only on true, so a refused write
leaves Reset and Save showing. The caller passes the plan so the table
planners stay in the tables chunk, out of the entry chunk `useOutline` sits
in. **A plan only creates blocks and rewrites texts inside `uid`'s
subtree.** Its type admits only `CreateOp` and `UpdateTextOp`, but nothing
checks the subtree. A move or a delete belongs to a handler that confirms
and guards it.

### Navigating to a block

Toc entries, block refs and search hits link to `#<uid>`.
`useScrollFlashTarget` scrolls to the target and flashes it, in `PageView` or
scoped to a sidebar panel. `PageView` passes the router's location key, so a
second click on one entry jumps again. Content above the target grows after
the jump as PDF pages and embeds load, so the hook re-centres it until the
reader's first input or `PIN_QUIET_MS` of quiet (its header says how).

A target under a collapsed ancestor has no row. `EditablePage` calls
`useOutline.reveal` (`edits.ts::revealBlock`), one `set_collapsed(false)`
batch with no undo step, once per navigation. Re-running it on a lease change
would re-open a row the reader has collapsed since. A read-only outline
cannot emit the batch, so its hidden target stays hidden.

### Rules an edit must not break

| Rule | What breaks without it |
|---|---|
| A programmatic text change rides the draft or key-edit path | the textarea's draft overwrites it at the next flush |
| A command that rewrites a todo's marker places the caret with `caretAfterEdit` (`grammar/todo.ts`), which moves a caret in or before the marker to the start of the text | a caret shifted by the change in length can land between the closing braces, where the next key breaks the marker |
| A growing text selection escalates to a block selection at the block's edge | it falls through to arrow navigation and drops the selection |
| Every mutating selection branch gates on `!readOnly`; a gated key resolves to `"none"`, left uncancelled | `useOutline`'s handlers do not re-check editability; a cancelled read-only Tab traps focus |
| Authoritative text lands on the tree even for the focused block, while the textarea keeps its draft | the flush overwrites the remote text with no conflict copy ([below](#drafts-and-commit-points)) |
| `/upload` blurs the block (`onBlurBlock`) before clicking the tree-owned file input | the blur would depend on the native dialog, and the asset would not render at once |
| `preventDefault` and `dropEffect` stay synchronous and unconditional in every `dragover` handler (`allowedDepths` never returns empty) | the browser ignores them later, refusing the drop |
| A history replay re-keys creates and moves, and makes text edits again, against the live tree (`resolveAnchors`), or a fresh read when no session exists. `undoManager` runs replays in keypress order and stamps hashes at dispatch; entries hold ops unstamped (`withoutStamps`) | a recorded `order_idx` names a different slot after any intervening edit, and an entry-time hash lands a spurious conflict. The headers of `history.ts` and `undoManager.ts` walk the cases |
| Undo of an upload clears redo (`takeUndo`); after delivery `undoManager` releases its `freshAssets` (`sync/assetRelease.ts`, `if_unreferenced=true`) | a delete before delivery gets a 409; a redo would name a deleted file |
| `setHeading`, `setViewType` and `setCollapsed` emit nothing for the current value | a no-op gesture sends ops; a repeated heading or view type re-dates the block and adds an empty undo step |
| A restored focus lands on a visible block with a clamped caret (`validateOutlineFocus`). One rule, `hidesChildren`, decides what hides, for it, `visibleUids` and the renderer ([contract](contracts/frontend-editor.md#rules-an-edit-must-not-break)) | focus on a block the user cannot see, or thrown out of a table cell the user can; arrows skip visible cell rows |
| A block selection treats a valid Roam table as one row (`selectableUids`, `startSelection`, `selectionText`) | Shift+Arrow spends presses on table cells, and a copied table loses them |
| A selection and an editing focus never coexist: every focus set clears the selection, and each adopted tree drops a selection whose end is gone or hidden (`pruneSelection`) | the tree keeps owning the keyboard for a selection that selects nothing |
| Deleting a block selection first moves out each unselected row on screen under a selected block, at its own depth but no deeper than one under the row above the selection ([contract](contracts/frontend-editor.md#rules-an-edit-must-not-break)) | a delete cascades to the whole subtree, so the rows below the selection vanish with it |
| An edit never places a block under a collapsed row; indent, outdent and cross-parent moves expand it first, and `allowedDepths` offers no depth under one | the block vanishes into a closed subtree |
| An offset transform, and a caret the editor places, snaps with `snapCaret` (`keyEdits.ts`) | a slice between surrogate halves stores two U+FFFD |
| `set_collapsed` does not stamp (`opBumpsUpdatedAt`, which `replica/localOps.test.ts` pins for the replica) | collapsing re-dates the block |
| No command queues a batch the server would refuse. Every path that queues (`run()`, `undoManager`'s dispatch, a cross-page drop) asks `editRefusal` (below), and a refusal stops the whole command | the server refuses the batch whole, and the offline queue's [rebase](sync-recovery.md#a-batch-the-server-rejects) drops its other ops with it |

`editRefusal` (`outline/editRefusal.ts`) refuses a batch that would:

- place a subtree past `MAX_OUTLINE_DEPTH` in the tree the ops leave
  (`depthCap.ts`);
- hold a text past a [text limit](write-path.md#work-bounds-under-the-write-lock);
- hold a ref (link, tag or attribute) to a
  [refused title](titles-and-refs.md#refused-titles);
- exceed `MAX_OPS_PER_BATCH` or the body cap (`findBatchSizeViolation`).

`useBlockDraft.admit` also judges a draft's text limit and refs as it is typed
or pasted, and `run()` judges a saved draft's refs again (`draftRefusal`).
Every ref a text holds is judged, so a block already holding a refused one
refuses edits that keep it.

A refusal shows in the outline's one `edit` notice (`outline/notices.ts`
says what clears it), which stays in view on a long page
([styling.md](styling.md#layout-invariants)). A refused keystroke leaves the textarea as it was, with
the caret where the refused insertion began (`refusedEditCaret`). The draft
still ships, unless its own titles are refused
([refused drafts](#refused-drafts)). A refused undo or redo keeps its entry
for a retry (`restoreEntry`). An undo for an unmounted page whose read fails,
and a cross-page drop, reach `editRefusal` with no tree, so the server judges
their depth.

### The undo history

One history per tab holds the outline edits and the changes made from a list
of todos, so Cmd-Z undoes what was done last, wherever that was. An outline
edit is a batch and its inverse (`HistoryEntry`). A list's change replays
itself (`ListEntry`). A query cell's edit is not in it ([Tables](#tables)).

**Undoing an edit takes back what that edit changed, not what came after it.**
A list, a query cell or another device may have written to the block since, and
its recorded text would undo that too. So a text edit is made again on the text
the block has by then (`carryEdit`), as a list's change is. It goes by whole
words, with a link as one word: by letters, two changes to one word would make
a word that nobody wrote. Text written without spaces, as Japanese is, is one
word up to the next space. Two words that both texts had apart may not run
together either: a step that would join them is refused.

**An undo and its redo go back and forth between the same two texts.** What the
edit changed says nothing of a word that another device put in at the same
place, so a redo made from that alone would have to guess. Each replay
therefore records in the entry what it found and what it left
(`replayedEntry`), and the next one is made from those. It does so for the
texts that are there even when another block of the step is not: one deleted
line of a paste must not cost the user the redo of the others. A replay that
the server refused is not one to reverse, so the press after it does nothing.

Where the edit's own words were changed again since, the later text stays and
the user is told that there is nothing to undo. No part of such a step is made:
half an undone split would leave its words twice or not at all. The entry leaves
the history, since trying again would do no better and it would stand before
every older one.

Undoing a new line, or redoing a deletion, removes a whole block, and another
device may have written in it or put blocks under it. **Such a delete never takes
another device's words without a copy.** The user asked for the block to go, so
it goes, and the server puts the copy on the daily note
([Conflicts](write-path.md#conflicts)). A hash of what the block holds now would
hide the other device's words. A hash of what the edit left would copy whatever
the user typed there afterwards. So the tab records the texts that came only
from its own writes (`ownText.ts`) and hashes the block as holding those. In
doubt it takes a text for another's, since a copy too many loses nothing.

A write that puts an earlier text back can bring another device's words with it.
It must say so (`asReplay`), or those words would count as this tab's own from
then on. A notice's Undo is therefore given with the batch that it sends
(`NoticeUndo`), not as a bare function.

Another device can also move a block to another page and write in it there. The
page read shows only that the block is not on it, so its text is sent hashed on
what the edit left, as when the page cannot be read.

Replays run one at a time in keypress order, and some must first read a page
or a block. **Such a read must hold this tab's own writes that are still on
their way** (`readOwnWrites`). A hash of older text would come back as a
conflict with the user's own change. The replica has the writes, so it is asked
while there are any. A second tab has no replica, so there they are put on the
server's answer. A replay does not wait for a changed text to be delivered, or
Cmd-Z would seem dead on a slow link.

**A write that creates, moves or deletes a block is waited for.** An answer
does not say which writes it has. A text put on it twice is the same text, but
a block placed twice moves the ones after it along twice, and the next undo
would then put its block in front of the wrong one. The wait has a limit
(`REFRESH_WAIT_MS`), since the write may be waiting for a connection.

A block that a late replica lacks may only not have reached it, so the server
is asked for it too. Offline such a block counts as gone, since nothing knows
better.

An entry changes stacks at the keypress, not when its replay ends,
so the next press takes the next entry. The
[contract](contracts/frontend-editor.md#the-undo-history) has the cases.

### Drafts and commit points

Plain typing debounces into a draft, which every commit point flushes
([contract](contracts/frontend-editor.md#drafts-and-commit-points)). A draft
is held inside a half-typed `[[ref` or `#tag`, so autosave cannot create a
page from a partial title.

**A draft's `base` is the text the textarea showed, and a flush hashes `base`,
never the tree.** A `PendingDraft` (`outline/draft.ts`) is
`{ uid, text, base }`. A remote batch can reach the tree before the textarea
adopts it, and a dirty textarea never adopts it. Hashing `base` lets the
server keep both texts when another device edited from the same base.

The pending draft is the only record of a dirty textarea. `useBlockDraft`
asks `handlers.pendingDraft(uid)` and keeps no flag of its own, so a draft a
command flushed cannot leave the textarea dirty over the text the command
spliced in. When it adopts the tree's text is a row in the
[contract](contracts/frontend-editor.md#drafts-and-commit-points).
`handlers.subscribeDraftEnd` tells it when a draft ends, because a flush
that sends nothing leaves the tree's text unchanged and gives it no other
cue.

#### Refused drafts

`admit` leaves out the title the caret is in (`heldCaret`). The user is still
typing it, and a title the server accepts can pass through one it refuses
(`[[a [b] c]]` passes through `[[a []]]`). `run()` judges the whole draft's
refs when it saves it, so no path ships an unjudged text. A draft it refuses
is never sent. It stays on screen to be fixed while its block can show it:

| With a refused draft on a shown block | What happens |
|---|---|
| A flush (debounce, blur, tab hide) | nothing is sent; the draft stays pending, its textarea dirty, and the notice shows |
| Another block's first edit | `onDraftStart` returns false and `useBlockDraft` drops the edit |
| A command, or a cross-page drop (`OutlineDndApi.flushDraft`) | refused whole |
| Undo or redo | refused in the textarea, leaving the draft open. From another outline's textarea, `performUndo` does nothing and that outline shows `HISTORY_BLOCKED_NOTICE`, since the draft's own notice may be out of view. With no textarea focused (`UndoRedoKeys`), only the draft's own notice shows |
| Focus leaving the block (click, arrow, blur, block selection) | refused, so the textarea stays mounted and shows the draft |
| `Ctrl-O` / `Ctrl-Shift-O` (`onFlushDraft` returns false) | no page is created and nothing opens |
| A reload or closing the tab | the unload guard (`sync/unloadGuard.ts`) asks first, where the browser shows that prompt |

When its block can no longer show it (`droppedDrafts.ts` lists when),
`releaseUnshownDraft` and the unmount flush hand the draft to
`droppedDrafts.ts`. Its list feeds `DroppedDraftNotice`, which outlives the
outline. The command or focus change that met the draft then goes ahead. A
refused draft is lost only when the tab is killed or reloaded. Desktop asks
before a reload; iPad Safari does not.

#### When a draft flushes

When a draft opens, flushes and yields to the tree's text, and what
`pendingTextOps` sends for it, are rows in the
[contract](contracts/frontend-editor.md#when-a-draft-flushes).

A held draft has no armed timer, and React delivers no blur for a node it
removes. So `useOutline` flushes on unmount, for navigation the editor never
sees (the `Ctrl-Shift-D` chord, back/forward). That flush is a layout cleanup
declared before the session effect's. So another surface of the page (a
sidebar panel) takes the editor lease already showing the last edit.
`ensureRefPageThenOpen` (`Ctrl-O` over a `[[ref]]`) flushes before
`POST /api/pages`. The `visibilitychange` flush covers tab hide. A reload
flushes at `beforeunload`, while there is still time to send the draft to the
replica. If something is in its way, the browser asks instead
([contract](contracts/frontend-editor.md#drafts-and-commit-points)).

### Keyboard policy

`decideEditorKey` (a focused textarea) and `decideSelectionKey` (a
multi-block selection, keyed by the tree container) decide every key. The
shell (`EditableBlockTree.onKeyDown`, `BlockInput`) executes the decision and
owns every DOM effect. The block menu, ref popover and local-file picker are
portalled out of the tree's DOM but not its React tree, so their keys bubble
to `EditableBlockTree.onKeyDown`. It returns early for a target outside its
own DOM; without that check, Tab or Backspace in the menu would indent or
delete the selection.

New shortcuts go into one of the two functions, and Cmd-letter wraps into
`META_WRAP_EDITS`, never into ad-hoc handlers. [keyboard.md](../keyboard.md)
owns the list, and a new key must not collide with an app-global chord.

A keydown the IME owns decides `none`, whatever the key, so committing a
conversion with Enter never splits. `useBlockDraft.imeOwns` answers for it
([contract](contracts/frontend-editor.md#keyboard-policy)).
`useBlockDraft.ts` says why keyCode 229 alone is not enough, and why the
window is read on `imeClock`, never an event's `timeStamp`.

`KeyboardBar` feeds each key to `decideEditorKey` as the key it names. When the
policy answers `none` for a character, `insertTypedChar` types it, since no
native keystroke follows. The bar's platform rules are in
[frontend.md](frontend.md#ios-and-phone-behaviour).

### Autocomplete

`outline/autocomplete.ts` detects contexts; `useAutocomplete.ts` holds the
popup. `keyboardPolicy.autocompleteKeyAction` lets the popup claim only
unmodified Arrow, Enter, Tab and Escape.

No action uses a remembered caret, because clicks and caret moves fire no input
event. Every action re-derives the context through `resolve(textarea)` from
`selectionEnd`, and a pick places its caret in a layout effect of the commit
that sets the value (`useBlockDraft.replace`), never a
`requestAnimationFrame` (`useAutocomplete.ts` says why each).

A read-only outline hides the popup, and the policy is told it is closed,
since a pick edits the block. The highlight is clamped to the rows shown:
title rows can shrink under it when a slower fetch for the query lands, with
no edit to reset it.

### Paste

Plain Cmd-V is native, unless its result would be past a text limit:
`BlockInput` judges it first and prevents it. `Shift-Cmd-V` arms an outline
paste, which `paste.ts` plans as one batch, comparing indent widths
ordinally so 2-space, 4-space and tab clipboards all work. `ClipboardEvent`
carries no modifiers, so the chord is recorded on keydown without
`preventDefault`, and the next `paste` consumes it.

### Slash commands

[keyboard.md](../keyboard.md#slash-commands) lists them, and
`help/slashCommandsDocumented.test.ts` fails on an undocumented one.
`/upload`, `/goodlinks`
([files-and-assets.md](files-and-assets.md#goodlinks-copies)) and
`/link-local-file` give up the block before their picker opens.
`LocalFilePicker` is a cached `import()` chunk, which keeps fzf out of the
entry. `/date` and `/todo` keep the block, because their picker never takes
focus.

### The date picker

`DatePicker` (`components/DatePickerPopup.tsx`) is one month grid with two
hosts. In the editor, a press that took focus would blur the block, which
unmounts `BlockInput` and the picker with it.

| | `DatePickerPopup`, in `BlockInput` | `DateButton` (`TodoMeta.tsx`), in a `PopoverButton` |
|---|---|---|
| Opened by | `/date`, `/todo` | a todo's due chip, or "Set date" on the Todos page (`RowDate.tsx`) |
| Focus | stays in the textarea: a press acts on `mousedown` and cancels it (`press="keep-focus"`) | moves into the popover, so Tab and Enter work (`press="focusable"`) |
| Escape | `decideEditorKey` closes it | the popover's own handler ([frontend.md](frontend.md#popovers-and-menus) says why) |
| A pick writes to | the draft | the block's text at that moment (`BlockEditApi.text`), so another device's edit made while it was open survives |

`/todo` writes today's date before its picker opens. On a block that is
already a todo it writes nothing (`newTodo`). Typing on or Escape closes the
picker and leaves the block as it is by then.

The checkbox and the chip sit inside a row whose click opens the editor, so
each spreads `island` ([Tables](#tables)), as does the chip's popover. A ticked
checkbox keeps the focus, so `isEditableTarget` does not count it as a text
field: Cmd-Z there must undo the tick.

### Popups beside the block

Writing down a long page keeps the block at the foot of the window, because
the browser scrolls only far enough for the caret. What opened under it would
be out of sight. `placeByBlock.ts` therefore puts the completion list and
`DatePickerPopup` above the block when only that fits. It never covers the line
being typed. It measures the fit in `visibleArea` (`visibleArea.ts`), since an
on-screen keyboard shrinks only the visual viewport and `KeyboardBar` covers
part of what is left.

| | Completion list | `DatePickerPopup` |
|---|---|---|
| Placed | on every render, since filtering changes its height | once, as it opens |
| The block leaves too little room beside it, as a long one can | beside the caret's line, over other lines of the block. It stays by the line until it closes | beside the caret's line |
| Neither side of the line fits | shortened to the taller side; it scrolls | stays under and is scrolled to |
| Fits on both sides | stays above if it was, or it would change sides as it is filtered | goes under |

The completion list and a table cell's lists keep their selected row in sight
with `useSelectedRowInSight`. It scrolls the list and never the page. It acts
only when the selection, the rows or the list's height change, so a list that
the reader has scrolled stays put through other renders. It runs after the
placement, which can shorten the list.

**One effect, in `useEditorPlacement`, scrolls the caret's line clear of a
phone's keyboard bar and then places the popup.** Placed first, the popup would
be carried off by that scroll. The scroll is not left to CSS:
`scroll-padding-bottom` does it in desktop engines, so it passes every browser
test here, but iOS Safari does not apply it to a caret.

The line is scrolled to only in these cases, or a reader could not scroll away
from it:

| Event | Scrolls to the line |
|---|---|
| the editor opens, or the text is typed or picked here | yes |
| the visual viewport resizes, as for a keyboard | only if the line was in sight before it |
| a pinch zoom | no |
| the text is changed by another device, or by undo and redo | no |
| a scroll | no |

While the bar is up, `--keyboard-room` adds the height of bar and keyboard to
the foot of the page and of an overlaid sidebar. Without it their last line
could not be scrolled that far. Taking the room away can scroll the page, so
`keyboardRoom.ts` keeps it while
[the due strip is held](contracts/frontend.md#the-due-strips-rows). A press ends
the editing before its click has landed, and the click must land where it was
aimed.

### Page templates

A template is the blocks of the markdown file in `web/src/templates/` named
for the title's namespace (`Paper.md` for `Paper/…`), returned by
`templates/pageTemplates.ts::templateFor`. `useOutline.createFirstBlock`
creates them in one `run()`, so one undo removes them; a title without a
template gets one empty block. `templates/load.ts` bundles the files with
`import.meta.glob`, so they work offline and sit in the entry chunk.

| Trigger | How the page learns of it |
|---|---|
| "Click to start writing…" | the click calls `createFirstBlock` |
| search's "Create page", a page link or tag click, Ctrl-O | router state from `seedTemplateState`, read by `PageView` |
| shift-click, Ctrl-Shift-O | `openInSidebar`'s `seed`, kept on the sidebar entry |

**Opening a page any other way never writes**: not the sidebar list,
history, back/forward, a bookmark or a reload. So the marker is used once.
`EditablePage` acts on `seedTemplate` when its outline is editable,
creating the template only if the page is empty and has one. It then calls
`onSeedTemplateHandled`. A mount waiting for another mount's editor lease
(`isOutlineEditorActive`) drops the marker unused: seeding when the
lease passes to it would rewrite a template the reader undid in the other.
`PageView` replaces the history entry without its state, and `App` clears the entry's `seed`, so a reload or a re-shown
sidebar panel does not seed again. Only a title with a template gets a
marker, so other navigations carry no state.

An empty page that may lack blocks is refused its template, because the blocks
would end up under it. `outlineState.ts::mayTakeTemplate` is the one rule for
every trigger
([contract](contracts/frontend-editor.md#per-title-outline-sessions)). So
offline only a page made on this device takes one. The replica gives such a
page a negative id until the server's row for it arrives, which survives a
reload. A template that is on a page stays there, even if another device turns
out to have written on the page too.

### The bullet and the block menu

The `.bullet` span is the block menu's only keyboard route (a focusable
`role="button"`). Removing its tab stop removes keyboard access to Copy
block reference and the view modes
([styling.md](styling.md#focus-and-interactive-affordances) constrains its
ring). With `fallback=true`, bullets are inert and chevrons disabled, so one
renderer serves the live shared outline.

### Drag and drop

`useDropZone` runs one geometry pass per animation frame, over row rects
cached for the drag (`dnd/dropGeometry.ts::cacheIsUsable` says what discards
them). A drop resolves the last processed candidate, so a block lands where
the indicator was drawn.

A `DragSource` (`outline/dnd.ts`) is `blocks` or `files`; both share the
zone's geometry and `resolveDrop`.

A block drag's `dragend` can be lost. A remote batch that removes the
handle mid-drag detaches it, so its `dragend` never reaches React, or never
fires. The handle therefore listens for its own `dragend`
(`onDragEndBlock`). A zone also ends the block drag at the first drag event
that carries `"Files"` without `BLOCK_DRAG_TYPE` (`useDropZone.ts` says why).
Otherwise a later Finder drop would move the old block instead of uploading
the files.

`allowedDepths` offers no depth past `MAX_OUTLINE_DEPTH`, so a drag needs no
depth notice. A legacy subtree too tall for any depth gets the shallowest, and
`run()` or the server refuses it. The subtree's height travels in `BlockDragSource.height`, so a
drop on another page is judged without a source tree. `DndProvider` plans a
cross-page drop with `planCrossPageDrop`, judges it with `editRefusal`, and
does not record it in history.

| Files drag | Rule |
|---|---|
| Start | `"Files"` in `dataTransfer.types` and `uploadableDrag` (`outline/fileDrop.ts`) finds an image or PDF, or cannot tell (WebKit lists empty types) |
| End | there is no `dragend`. `DndProvider` ends it on a window `drop`, or when its `dragenter` minus `dragleave` count reaches zero, since WebKit's `relatedTarget` is always null |
| Missed | `DndProvider` refuses and swallows it, so the browser never navigates to the file |
| Over a textarea | the zone ignores it; `BlockInput` hands the files to `onFiles` (`planUploadBlocks`) |
| Drop | `useOutline.onDropFiles` uploads in turn, then one `run()` adds a block per file. Focus stays put, or the block would show raw markdown |
| Parent gone | `planFileDropBlocks` appends at the end of the page |

## Tables

`web/src/tables/` is the table UI that a `{{table}}` block
(`components/PlainTable.tsx`) and a query's table view (`QueryTable`) share:
`DataTable` with its sort headers and one open cell, `TableToolbar`'s filter
and saved-view controls, and the view state. It loads as one lazy chunk
([frontend-rendering.md § Lazy renderers](frontend-rendering.md#lazy-renderers-and-their-caches)).
The two hosts differ in where a write lands:

| | Plain `{{table}}` | Query table |
|---|---|---|
| A cell is | a block in the table's subtree | a record's `Key::` line, usually on another page |
| A write goes through | `onEditInBlock`, as one outline undo step | `useCellWrites`: `enqueue` scoped to the record's page, and `applyLocal` on that page's open session |
| Undone by | Cmd-Z, like any outline edit | the `WriteNotice`'s Undo, which sends the inverse captured with that write (`inverseCellWrite`). Cmd-Z does not reach it |
| Write notice | none: the changed block is in view, and a notice's Undo could only undo the newest history entry | one per write, naming the key, value and page |
| A dropped write | like any outline edit ([a batch the server rejects](sync-recovery.md#a-batch-the-server-rejects)) | reverts the cell and names the failure when the ticket's `delivered` fails, or says nothing if a reset the user asked for discarded it. A `settled` failure alone changes nothing, because the queue still delivers an op the replica did not reject ([a local write fails](sync-recovery.md#a-local-write-fails)) |
| A cell opens when | the outline is editable | `BlockEditContext` is present and sync is `connected` ([online-only](sync-and-offline.md#online-only-features)) |

A table's root spreads `island` (`tables/island.ts`), which stops clicks and
unmodified keys there. So a click in a cell does not open the host block's
text, and a key typed in a cell is not an outline key. Cmd and Ctrl chords
go on, because the app's shortcuts listen on `window`. So
`EditableBlockTree.onKeyDown` ignores a chord whose target is editable
(`isEditableTarget`) or inside the island (`isInTableIsland`, which reads
the attribute `island` sets), focused cells included. A click into a cell
leaves a block selection standing, and Cmd-Backspace, Cmd-C or
Shift-Cmd-Arrow there would otherwise act on the selected blocks.

Media in a body cell renders as a label
([frontend-rendering.md § Media in table cells](frontend-rendering.md#media-in-table-cells)).
A click on the label never opens the cell; a click elsewhere in the cell
does. The full-screen viewer portals out of the table, but React bubbles its
events back through the `<td>`. Both overlays stop their own clicks, and
`onCellKeyDown` opens only on a key aimed at the `<td>` itself, so a key or
click in the viewer leaves the cell shut. `useModal` hears Escape on
`window` in the capture phase, ahead of the island's stop.

A column header is the sort `<button>`, so `headerSegments` writes out
everything interactive in a plain table's header as text: links, images,
TODOs and queries. A link, button or checkbox inside a button is invalid
and may not get the click. Emphasis, code and math stay.

A plain table's cells are blocks. Each row is a child chain under the table
block, padded with `null` to the widest row (`roamTableRows`). A write to a
padding cell creates the chain down to it (`planTableCellWrite`). The
"+ New row" button makes a chain as wide as the padded table
(`planNewRow`), not as the header row, which may be one of the short ones.

### The table view

`stepView` (`tables/viewState.ts`) holds two views, each a filter, a sort,
a view and columns. The saved one is what the macro's
[options](frontend-rendering.md#macro-options) say, and the live one is what
the reader sees. Its cases are in the
[contract](contracts/frontend-editor.md#the-table-view).

The live view belongs to the mounted block, never to a cache. It survives a
refetch and is lost on unmount. Reset and Save show only while Save would
write different macro text, so a filter that differs only in padding
offers no Save. A live view nobody changed follows a new saved one, so a
Save on another device does not leave this one offering Reset. After a
cell edit the rows on screen are held (`frozen`) until the reader changes
the view, resets it, or a Refresh's records land, so an edited row neither
moves nor vanishes. A resync keeps them. A refetch that no longer returns
a held row keeps showing its last record, stale (`holdRecords`). Otherwise
an edit that took a row out of the query would drop it, and commit any
draft open in it, on the next resync.
A cell edit never refetches. Refresh asks for its records only once the
block's cell writes are delivered (`settled` in `useCellWrites`), including
writes made while it waits. The click's own mousedown commits an open cell,
and records requested before that write reaches the server would show the
cell's old value. The wait ends after `REFRESH_WAIT_MS` regardless: a
delivery can stay out while connected, as when POSTs retry on backoff, and
a possibly stale answer beats a Refresh that does nothing. The contract's
rows say when an edit cancels a pending Refresh.
A query block also holds what the first edit saw (`stepQueryView`): a view
or column list the macro leaves to the data's defaults stays as it was
then (`showQuery`). A refetch can move those defaults: records that no
longer hold a key drop its column, and records with no `::` line make
blocks the default. Either would take a column or the whole table, with
any draft open there, from the reader. While held, a column the current key
stats no longer name finds its key in the first edit's, so a held row's
cell reads and writes its own line. What the macro sets shows as it is. A
column change from the menu of a held table starts from the columns on
screen, so held columns the reader keeps become their own.

The snapshot is taken in the step that freezes the rows, from the last
committed render (`shownNow` in `QueryResults`), not from a load or from
the closure of the cell write. DataTable's unmount commit runs the
`onWrite` of the render before the change that unmounted it, which would
freeze what is gone. It sits in the query block's state
(`QueryBlockState`, `tables/queryBlock.ts`) beside `stepView`, not in it:
held in `live`, the columns would make the view dirty, and Save would pin
them as `columns:`. A records load lands in one reducer step, which holds
records under the rows frozen in the state it steps and then steps the
view. Splitting the two across renders would let a load hold records under
a frozen list an edit has since changed.

Save writes only the fields that differ from the data's defaults
(`optionsFromView`). A block with no `view:` or `columns:` keeps following
its data as the default changes; writing them every time would pin it.

### The cell editor

**The open cell is a `<textarea>` (`CellTextarea`), never an `<input>`.**
iPad Safari with a hardware keyboard keeps Tab inside an `<input>` for its
own field navigation and never sends the page a keydown, so Tab could not
move between cells. Neither the iOS Simulator nor Playwright WebKit
reproduces this, so only a real iPad shows the break.

Each cell that can open is a tab stop (`tabIndex` 0), and Enter on it
opens it. A cell that cannot open is not one, so Tab never stops where
Enter does nothing. Focus stays in the DOM rather than in `stepEditor`. A
cell closed by a key (Enter, Escape, Tab off either end) takes focus back,
so the reader keeps their place. One closed by a click elsewhere does not,
or it would pull focus from what was clicked.

`stepEditor` (`tables/cellEditor.ts`) is the editor, and its cases are in
the [contract](contracts/frontend-editor.md#the-cell-editor).
`decideCellKey` (`cellKeys.ts`) decides its keys, as `decideEditorKey` does
the outline's. Tab moves between cells even while a suggestion list is
open, unlike the outline's popup, where Tab picks.

`DataTable` commits an open draft on every way out: Enter, Tab, a mousedown
outside (in the capture phase, so a surface that stops propagation still
commits), a keyboard blur, the cell's row or column ceasing to render, and
its own unmount. The unmount commit runs after the host's effect cleanups,
in the same commit. So a host's `onWrite` must not depend on anything its
cleanup tears down; `PlainTable`'s reads only its props. That `onWrite` is
also the one from the render before the change that unmounted the table.
A host that freezes what is on screen reads the last commit instead
(`QueryResults`' `shownNow`). `PlainTable` freezes its rows from the
closure, which holds because its table unmounts only with the block,
whose view state goes with it.

`canEdit` gates opening a cell, never an open one. Losing it in a
connection blip must not write a half-typed draft or close the cell. A
commit the reader then makes still goes to `onWrite`.
