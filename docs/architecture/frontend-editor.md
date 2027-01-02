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
├── editRefusal.ts,          Core   The batches the server would refuse;
│   depthCap.ts                     MAX_OUTLINE_DEPTH
├── droppedDrafts.ts         Shell  Refused drafts kept for the app-level notice
├── parentReadElection.ts,   Shell  Who starts a title's next parent read; the
│   repairEpochs.ts                 post-settlement repair pass
├── useOutlinePageLoad.ts    Shell  The read lifecycle for PageView and sidebar panels
├── followPages.ts           Shell  Moves everything the tab has of a page to its new
│                                   title; knownPages.ts keeps the record of moves
├── loadOutlineBlocks.ts     Shell  The page read behind every loader; applies
│                                   missingPage.ts (Core)
├── tree.ts, orderIdx.ts     Core   applyOps and hidesChildren; order-key arithmetic
├── edits.ts, keyEdits.ts    Core   Structural edit planning; text and caret transforms
├── keyboardPolicy.ts        Core   Keystroke → KeyDecision
├── useBlockDraft.ts         Shell  The focused block's draft, IME, caret, auto-grow
├── autocomplete.ts,         Core   Completion contexts and commands; useAutocomplete.ts
│   slashCommands.ts                holds the popup state
├── history.ts               Core   Undo entries, invertOps, resolveAnchors
├── carryEdit.ts             Core   A text edit made again on a later text
├── undoManager.ts           Shell  Undo/redo dispatch, re-keyed and re-stamped at replay
├── readOwnWrites.ts         Shell  A page read that holds this tab's waiting writes
├── queueAndShow.ts          Shell  Queues a write made outside an outline and shows
│                                   it in an open one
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

The pure reducer is `outlineState.ts::transitionOutline`. A fetched payload
carries a `ReadToken`, and only the newest request can be adopted. While an
outline keeps the tree up to date, a read is adopted only if no write to the
page waits and the revision has not moved since it was sent. `repairEpochs.ts`
runs the post-settlement repair
([sync-recovery.md](sync-recovery.md#a-local-write-fails)).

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
its session (`putOff`), which tells it when to read again.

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

### Reading a page while a write to it waits

A page on screen takes a read only when nothing waits and nothing has changed
since the read was sent. This section is about the rest: a page opened while
this tab's writes to it are unsettled, and a replica that is behind. The
[contract](contracts/frontend-editor.md#per-title-outline-sessions) has every
case.

Only a tree that a mounted outline keeps up to date is newer than a read.
`OutlineState.tree` says whether the session has one:

| `tree` | When |
|---|---|
| `unread` | a view acquired the session, and nothing has read the page |
| `behind` | no outline keeps it up to date: the last one went while a write was unsettled, which keeps the session, or a read came with none mounted |
| `current` | an outline keeps it up to date, or is about to mount on it |

**Never work out from a tree which writes it holds.** The server may have
committed any of them before its ack arrives, and another device's edits can
make a tree that holds none look like one that holds them all. The replica can
answer: it stores a write before the write is sent, and applies every stored
one on top of the server's rows. So while writes wait, a page whose tree is not
`current`, or may lack something, is read from the replica, even while connected
(`readSource`, [frontend.md](frontend.md#how-reads-and-writes-flow)). A write
that is in memory only, or a replica that cannot answer, leaves the page no
source. A page opened then shows as loading until the writes settle. A write
stored in a replica that has died never does in this page load, so such a page
shows "Loading…" until a reload
([an accepted limit](sync-recovery.md#rows-left-in-a-replica-that-died)).

Writes that an earlier page load left in the queue count too. The queue does
not record which pages a batch is on, so a session finds its own by the pages
and blocks their ops name (`noteLeftovers`). Sessions are told of them only once
the replica can answer (`trackLeftoverWrite`). Told earlier, a page would have
no source until they were delivered. Until then the page shows without them, and
an edit to such a block starts from its old text.

The replica leaves a batch the server refused off every page it answers with
(`takeOffRefused`). It does not wait for the poison repair, because a repair
that fails is tried again only on a reconnect, Retry or a reload. Nor does it
withhold only the pages the batch names: a later batch can have moved a refused
block to a page that the refused one does not name.

#### When the replica is behind

The replica pulls before it answers, but a page waits only `REFRESH_WAIT_MS`
for that, because a pull can hang. An answer without the pull is marked as
behind. Its blocks are shown and can be edited, and `OutlineState.mayLack` has
the page read again. That later answer never replaces an edit made since it was
asked for. An answer with no blocks is not shown: the replica may not have
heard of them yet, and the page would look empty.

**A page already on screen keeps its tree when a replica that is behind or
offline answers.** The tree has every batch its outline heard, and the replica
may not, so its page could take away a line that someone is typing in. Two
answers are taken all the same:

- one that holds a write an earlier page load left, which only the replica has,
  unless it lacks a block that no such write took off the page (`outlasts`);
- a repair's, because the tree shows the write that was refused.

A page that may lack something is read again after growing waits, up to a limit
(`RETRY_DELAYS_MS`). Otherwise a read that failed would leave another device's
edit off the page until the next write or reconnect.

Once the socket is known to be down the replica has the last word, an empty
page included. The exception is a page this tab knows to have had a block that
the replica may lack (`lacksKnown`). It stays loading while a write to it
waits. Any write an earlier page load left may be to it, since one that deleted
the page's last block names nothing that is still there (`mayBeEmptied`). That
errs on the safe side: a page this tab emptied while another device wrote to it
can stay loading until the reconnect.

#### Batches from other devices

`sync/session.ts` tells the sessions of other devices' batches
(`hearOutlineBatch`), so a view need not subscribe for the page it shows. A page
hears them from when a view opens it, and while a request that reads it is out.

A batch does not say whether a read has it, and one applied twice can put older
text back. So a batch that comes before an outline has mounted on the read is
not applied, and the page is read again. Once an outline is mounted every batch
is applied. One that its read already had shows older text until the next read.

A read that was out when a batch came may lack it. The page shows that read and
asks for another at once: refusing it would keep the page loading for as long
as another device writes to it. A repair, which delivery waits for, goes round
again once at most. Only a batch that concerns the page counts (`concerns`),
because every device hears the batches for all pages.

#### What may change a tree

The editor lease is granted only while the tree is `current`, since nothing may
edit a tree that is not the page's. An outline on screen keeps the lease until
it goes: taking the text box away and giving it back would lose the caret, or
take the focus from another field. So no answer may move `current` to `behind`
under an outline.

`peekOutlineSession` answers null for an `unread` page, as for one that is not
open, but still answers a `behind` one. That tree holds this tab's unsettled
writes, and an undo hashed against a server copy that lacks them would come back
as a conflict.

A write that is not made in an outline (a list, a query cell, Link in the
unlinked references, an undo or redo) goes through `queueAndShow`. One that is
only queued leaves an open outline on the old text until it is delivered, which
offline means until reconnect.

### A page renamed elsewhere

An open page follows a rename or a merge made on another device: the address,
or a side panel's title, becomes the new one, and the caret and the scroll
offset stay. The user is told nothing. A page that is deleted stays as it was.

```mermaid
sequenceDiagram
    participant F as Changes feed
    participant K as knownPages
    participant S as outlineSessions
    participant V as The view
    participant W as Replica worker
    F->>K: hearPages(window)
    K->>K: foldWindow: which pages this tab has read are where
    K->>S: movePages(moves)
    Note over S: waiting writes get the new title,<br/>the session is out of the registry
    S-->>V: snapshot.moved
    F->>W: applyChanges(window)
    V->>V: no draft open, no write out: keepCaret, replace the address
    V->>S: loads the new title as a link to it would
```

**The tab is told before the worker has the window.** The worker stamps each
batch with the `seen_seq` it has applied. An old title stamped with a seq from
after the rename means a new page to the server
([Where a title went](write-path.md#where-a-title-went)), so a line typed then
would make the old page again. `movePages` is one synchronous call for the same
reason: from when it returns, no write names the old title, though the old view
is still up.

Until the worker has the window too, a batch has the new title and a seq from
before the rename. The server then asks which page had the new title at that
seq. If another page had it, the line goes to where that page went, or to the
daily note if it was deleted. The gap is short, except when the worker refuses
the window (`pending-changed`) and the pull asks for it again. Nothing guards
against this.

A page is its `id` and its `created_at`, because the server gives an id again
once its page is deleted. Its title alone would take a new page of the old title
for the page that left it. The feed does not say that a page was merged. It is
told by where the page's blocks went (`mergedInto` in `sync/pageMoves.ts`), and
so a page without blocks that is merged away counts as deleted.

The moves of one window are made together, since two pages can swap titles.

What is used long after it was made keeps a mark (`moveMark`) and asks for its
title since (`titleSince`, `opsSince`): an undo entry, an upload, a write made
by an outline that has gone. The mark is what tells a page that had the title
then from one that has it now. New code that holds a title across an await
needs one.

**The view waits while a draft is open or a write of this tab is out**
(`moved.isHeld`). With a draft open, the text box would go in mid-word. With a
write out, the new view would lack it: the replica files a batch under the title
it was made with until the server answers. The old view stays usable meanwhile,
and what it sends goes to the new title.

So the wait may be long, as offline or behind a repair, and ends with the
delivery, the refusal or the discard. One case ends only with the page load: a
write stored in a replica that has died gets no answer. The view stays then too,
because a new one could read the page from nowhere
([sources](contracts/frontend-editor.md#per-title-outline-sessions)).

A rename made in this tab takes the same way (`followRename`), ahead of the
feed.

The server has nothing under the old title from the rename on, and the tab may
read the page before the feed has told of it. So over a page that is on screen
"not found" waits for `TOLD_WITHIN_MS` (`useOutlinePageLoad.ts`): shown at once
it would take the outline away, with its caret.

Two limits, neither of which loses text. Two renames told before the first is
drawn end on "Could not load". A click whose press ends the draft can miss its
target, because the view goes before the button is released.

A tab with no replica reads the feed for this alone (`sync/pageFeed.ts`). Its
batches have no `seen_seq`, so a line it sends before it is told still makes the
old page again.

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
| `onEditInBlock(uid, plan)` | the ops `plan` makes from the block as the tree holds it now | a plain table's cell writes, "+ New row" and Save; a due chip's pick (`BlockEditApi.setDue`) |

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
| A history replay re-keys creates and moves against the live tree (`resolveAnchors`), or a fresh read when no session exists. Hashes are stamped at dispatch; entries hold ops unstamped (`withoutStamps`) | a recorded `order_idx` names a different slot after any intervening edit, and an entry-time hash lands a spurious conflict |
| Undo of an upload clears redo (`takeUndo`); after delivery `undoManager` releases its `freshAssets` (`sync/assetRelease.ts`, `if_unreferenced=true`) | a delete before delivery gets a 409; a redo would name a deleted file |
| `setHeading`, `setViewType` and `setCollapsed` emit nothing for the current value | a no-op gesture sends ops; a repeated heading or view type re-dates the block and adds an empty undo step |
| A restored focus lands on a visible block with a clamped caret (`validateOutlineFocus`). One rule, `hidesChildren`, decides what hides, for it, `visibleUids` and the renderer ([contract](contracts/frontend-editor.md#rules-an-edit-must-not-break)) | focus on a block the user cannot see, or thrown out of a table cell the user can; arrows skip visible cell rows |
| A block selection treats a valid Roam table as one row (`selectableUids`, `startSelection`, `selectionText`) | Shift+Arrow spends presses on table cells, and a copied table loses them |
| A selection and an editing focus never coexist: every focus set clears the selection, and each adopted tree drops a selection whose end is gone or hidden (`pruneSelection`) | the tree keeps owning the keyboard for a selection that selects nothing |
| Deleting a block selection first moves out each unselected row on screen under a selected block, at its own depth but no deeper than one under the row above the selection ([contract](contracts/frontend-editor.md#rules-an-edit-must-not-break)) | a delete cascades to the whole subtree, so the rows below the selection vanish with it |
| An edit never places a block under a collapsed row; indent, outdent and cross-parent moves expand it first, and `allowedDepths` offers no depth under one | the block vanishes into a closed subtree |
| An offset transform, and a caret the editor places, snaps with `snapCaret` (`keyEdits.ts`) | a slice between surrogate halves stores two U+FFFD |
| `set_collapsed` does not stamp (`opBumpsUpdatedAt`, which `replica/localOps.test.ts` pins for the replica) | collapsing re-dates the block |
| `run()`, `undoManager`'s dispatch, a cross-page drop and every write through `queueAndShow` queue no batch the server would refuse: each asks `editRefusal` (below), and a refusal stops the whole command | the server refuses the batch whole, and the offline queue's [rebase](sync-recovery.md#a-batch-the-server-rejects) drops its other ops with it |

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
for a retry (`restoreEntry`). A query cell's write shows its refusal in the
table's write notice, and Link in the unlinked references shows its own under
the row. A cross-page drop, an undo for an unmounted page whose read fails, and
the check in `queueAndShow` reach `editRefusal` with no tree, so the server
judges the depth of what nothing else has judged.

### The undo history

One history per tab holds the outline edits and the changes made from a list
of todos, so Cmd-Z undoes what was done last, wherever that was. An outline
edit is a batch and its inverse (`HistoryEntry`). A list's change replays
itself (`ListEntry`). A query cell's edit is not in it ([Tables](#tables)). The
[contract](contracts/frontend-editor.md#the-undo-history) has the cases.

**Undoing an edit takes back what that edit changed, not what came after it.**
A list, a query cell or another device may have written to the block since. So
a text edit is made again on the text the block has by then, by whole words
(`carryEdit`). Text written without spaces, as Japanese is, is one word up to
the next space.

Where the edit's own words were changed again since, the later text stays and
the user is told (`CHANGED_SINCE`). No part of such a step is made: half an
undone split would leave its words twice or not at all. The entry leaves the
history, or it would stand before every older one.

An undo and its redo go back and forth between the same two texts. What the
edit changed says nothing of a word that another device put in at the same
place, so a redo made from that alone would have to guess. Each replay
therefore records in the entry what it found and what it left
(`replayedEntry`), and the next one is made from those.

An entry changes stacks at the keypress, not when its replay ends, so the next
press takes the next entry. Replays run one at a time, in keypress order.

#### Undoing a new line, or redoing a deletion

Either removes a whole block, and another device may have written in it or put
blocks under it. The user asked for the block to go, so it goes. **Such a delete
never takes another device's words without a copy.** The tab does not judge
that: the page it can read may be out of date, and what it sent may not have
arrived. It only says which kind of delete it is (`copy_unless`), and the server
knows who wrote what and puts the copy on the daily note
([Block authors](write-path.md#block-authors)). Such a delete carries no
`base_subtree_hash`: neither `stampBaseTextHashes` nor the replica's worker adds
one.

#### What a replay is planned on

A replay for a page that no session holds first reads the page, and a list's
change reads its blocks. **Such a read must hold this tab's own writes that are
still on their way** (`readOwnWrites`). A hash of older text would come back as
a conflict with the user's own change. The replica has the writes, so it is
asked while there are any. A second tab has no replica, so there they are put on
the server's answer. A replay does not wait for a changed text to be delivered,
or Cmd-Z would seem dead on a slow link.

A write that creates, moves or deletes a block is waited for, up to
`REFRESH_WAIT_MS`. An answer does not say which writes it has. A text put on it
twice is the same text, but a block placed twice moves the ones after it along
twice, and the next undo would put its block in front of the wrong one.

The page can be [renamed elsewhere](#a-page-renamed-elsewhere) while its replay
waits or reads. An answer that was out then is dropped and the page read again:
another page may have had the title by the time it was given.

A block that the read lacks may be on another page, or may not have reached a
late replica. An outline edit then sends its text hashed on what the edit left,
as when the page cannot be read, and the server keeps a copy if the block has
another by then. A list's change asks the server for the block, and offline
counts it as gone.

### Drafts and commit points

Plain typing debounces into a draft, which every commit point flushes. A draft
is held inside a half-typed `[[ref` or `#tag`, so autosave cannot create a page
from a partial title. When a draft opens, flushes and yields to the tree's text,
and what its flush sends, are in the contract
([commit points](contracts/frontend-editor.md#drafts-and-commit-points),
[flushes](contracts/frontend-editor.md#when-a-draft-flushes)).

**A draft's `base` is the text the textarea showed, and a flush hashes `base`,
never the tree.** A remote batch can reach the tree before the textarea adopts
it, and a dirty textarea never adopts it. Hashing `base` lets the server keep
both texts when another device edited from the same base.

The pending draft (`PendingDraft`, `outline/draft.ts`) is the only record of a
dirty textarea. `useBlockDraft` asks `handlers.pendingDraft(uid)` and keeps no
flag of its own, so a draft a command flushed cannot leave the textarea dirty
over the text the command spliced in. `handlers.subscribeDraftEnd` tells it when
a draft ends, because a flush that sends nothing leaves the tree's text
unchanged and gives it no other cue.

Each change of a draft also writes a
[copy on the device](sync-recovery.md#the-copy-on-the-device), held or not, so
that a killed page loses no typing. A later page load sends that copy, a
half-typed title included: a stray page is better than lost words. When a flush
sends the draft, the queue removes the copy, not `run()`, because only the queue
knows whether the batch got an entry of its own.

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
| A reload or closing the tab | the unload guard (`sync/unloadGuard.ts`) asks first, where the browser shows that prompt, even with a copy on the device: that copy comes back only as a notice to copy from |

When its block can no longer show it (`droppedDrafts.ts` lists when),
`releaseUnshownDraft` and the unmount flush hand the draft to
`droppedDrafts.ts`. Its list feeds `DroppedDraftNotice`, which outlives the
outline. The command or focus change that met the draft then goes ahead. The
draft's copy on the device outlives the tab too: each later page load that
[may take it](contracts/sync-recovery.md#putting-it-back) shows the notice
again, until it is dismissed.

#### When a draft flushes

A held draft has no armed timer, and React delivers no blur for a node it
removes. So `useOutline` flushes on unmount, for navigation the editor never
sees (the `Ctrl-Shift-D` chord, back/forward). That flush is a layout cleanup
declared before the session effect's, so another surface of the page (a
sidebar panel) takes the editor lease already showing the last edit.
`ensureRefPageThenOpen` (`Ctrl-O` over a `[[ref]]`) flushes before
`POST /api/pages`.

`beforeunload` does not flush a draft that has a copy on the device. The event
also fires when the page then stays, and a flush would have made a page from a
half-typed title. Only a draft whose text could not be copied is flushed there,
while there is still time to send it to the replica; if something is in its way,
the browser asks instead.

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

A keydown the IME owns decides `none`, so committing a conversion with Enter
never splits (`useBlockDraft.imeOwns`,
[contract](contracts/frontend-editor.md#keyboard-policy)). `useBlockDraft.ts`
says why keyCode 229 alone is not enough, and why the window is read on
`imeClock`, never an event's `timeStamp`.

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
| A pick writes to | the draft | the block's text at the pick (`BlockEditApi.setDue`), so another device's edit made while it was open survives. `BlockEditApi.text` can be older |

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

On a resize the line is judged and scrolled to within the event (`flushSync`).
React puts the render of a resize off to a later task, and a scroll by the
reader before that task would be undone.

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
`PageView` replaces the history entry without its state, and `App` clears the
entry's `seed`, so a reload or a re-shown sidebar panel does not seed again. Only a title with a template gets a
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
`run()` or the server refuses it. The subtree's height travels in
`BlockDragSource.height`, so a drop on another page is judged without a source
tree. `DndProvider` plans a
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
| A write goes through | `onEditInBlock`, as one outline undo step | `useCellWrites`, by `queueAndShow` |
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
the reader sees. The [contract](contracts/frontend-editor.md#the-table-view)
has what each event does to them.

The live view belongs to the mounted block, never to a cache. It survives a
refetch and is lost on unmount. Reset and Save show only while a field of it
differs from the saved view's (`isDirty`).

Save writes only the fields that differ from the data's defaults
(`optionsFromView`). A block with no `view:` or `columns:` keeps following
its data as the default changes; writing them every time would pin it.

#### Rows held after a cell edit

**After a cell edit the rows on screen are held (`frozen`), so an edited row
neither moves nor vanishes.** They are held until the reader changes the view,
resets it, or a Refresh's records land. Without that, an edit that took a row
out of the query would drop it on the next resync, and commit any draft open in
it. A row the query no longer returns shows its last record, stale
(`holdRecords`).

A query block also holds the columns and the view that the first edit saw, where
the macro leaves them to the data's defaults (`showQuery`). A refetch can move
those defaults, and take a column or the whole table, with any draft open there,
from the reader. A column change from the menu of a held table starts from the
columns on screen, so held columns the reader keeps become their own.

What the first edit saw is taken from the last committed render (`shownNow` in
`QueryResults`), in the step that freezes the rows. The closure of the cell
write can be a render behind ([the cell editor](#the-cell-editor)). It sits in
`QueryBlockState` (`tables/queryBlock.ts`) beside `stepView`: held in `live`,
the columns would make the view dirty, and Save would pin them as `columns:`. A
records load lands in one reducer step. Split across renders, a load could hold
records under a frozen list that an edit has since changed.

A cell edit never refetches. Refresh asks for its records only once the block's
cell writes are delivered (`settled` in `useCellWrites`), or they would show the
old values. The wait ends after `REFRESH_WAIT_MS` regardless: a delivery can
stay out while connected, as when POSTs retry on backoff, and a possibly stale
answer beats a Refresh that does nothing.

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

`stepEditor` (`tables/cellEditor.ts`) is the editor
([cases](contracts/frontend-editor.md#the-cell-editor)). `decideCellKey`
(`cellKeys.ts`) decides its keys, as `decideEditorKey` does the outline's. Tab
moves between cells even while a suggestion list is open, unlike the outline's
popup, where Tab picks.

`DataTable` commits an open draft on every way out: Enter, Tab, a mousedown
outside (in the capture phase, so a surface that stops propagation still
commits), a keyboard blur, the cell's row or column ceasing to render, and
its own unmount. The unmount commit runs after the host's effect cleanups,
in the same commit. So a host's `onWrite` must not depend on anything its
cleanup tears down. That `onWrite` is also the one from the render before the
change that unmounted the table, so a host that freezes what is on screen reads
the last commit instead (`shownNow`). `PlainTable` freezes its rows from the
closure, which holds because its table unmounts only with the block, whose view
state goes with it.

`canEdit` gates opening a cell, never an open one. Losing it in a
connection blip must not write a half-typed draft or close the cell. A
commit the reader then makes still goes to `onWrite`.
