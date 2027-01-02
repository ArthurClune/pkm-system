# Contract: the outline editor

What the outline editor does, case by case. Each section's principle, and why it
holds, is in [frontend-editor.md](../frontend-editor.md) under the same section
name; a reason that belongs to one row sits in that row.

These models are written from this file and never from the code, so a change in
behaviour edits the row here and the models together:

| Model | Checks |
|---|---|
| `web/src/props/outline/pageRead.ts`, `pageReadHarness.tsx` (`pageRead.prop.ts`) | the sessions, the page loader and `useOutline` |
| `web/src/props/sync/pageMovesRun.ts`, `pageMovesServer.ts` (`pageMoves.prop.ts`) | the record of known pages, `sync/pageMoves.ts` |
| `web/src/props/outline/visibleTree.ts`, the row model (`web/src/outline/visibleUids.props.test.tsx`) | `visibleUids`, `selectableUids` and `EditableBlockTree` |
| `web/src/outline/validateOutlineFocus.props.test.ts`, with that row model | `validateOutlineFocus` |
| `deleteSubtrees` in `web/src/props/outline/model.ts` (`outline.prop.ts`) | `deleteSelection` |
| `web/src/props/outline/draftModel.ts` (`draft.prop.ts`) | the real editor's drafts |
| `web/src/props/todos/historyRun.ts` (`history.prop.ts`) | the undo history in `outline/undoManager.ts` |
| `web/src/props/outline/undoModel.ts`, `undoRun.ts` for the read each is planned on, and `undoOutline.ts` for the session that goes before it (`undo.prop.ts`) | the replays of outline edits |
| `web/src/outline/carryEdit.props.test.ts` | `carryEdit`, against every way that small texts with repeated words can be told apart |
| `web/src/props/tables/model.ts` (`viewState.prop.ts`) | `stepView` |
| `web/src/props/tables/queryModel.ts`, `queryFetch.ts` (`queryView.prop.ts`) | the query block reducer (`tables/queryBlock.ts`, over `stepQueryView`, `showQuery` and `holdRecords`) and `groupsFetchDue` |
| `web/src/props/tables/cellModel.ts` (`cellEditor.prop.ts`) | `stepEditor` and `neighbourCell` |

## Per-title outline sessions

| Word | Means |
|---|---|
| "waiting" writes | the page's tickets not yet settled (`OutlineState.waiting`). One that an earlier page load left counts from when the session finds that it is on the page, and goes before the others |
| "stored" | a write whose `settled` says `persisted` |
| "in memory" | one whose `settled` says `failed` |
| "on the page", of a write an earlier page load left | an op names the page, a block of the tree or of an answer, a block this tab took off the tree, or a block of a leftover already found |
| that, for an answer that is offline and has no blocks | every one an earlier page load left is, if the tree is not `current` and this tab knows of a block (`mayBeEmptied`). One that deleted the page's last block names nothing that is still there |
| "took off the tree" | by a delete (`deletedBy`) or by a drag to another page (`draggedOff`), of the block or of one above it |
| "not current" | `OutlineState.tree` is `unread` or `behind` |
| "may lack" | `OutlineState.mayLack` is set |
| "late", "offline", of an answer | its read's `onBehind` was told with a promise, or with `"offline"`. "Behind" is either |
| "knows of a block", of a tab | `OutlineState.lacksKnown` is set or the tree has blocks |
| "concerns", of a batch | an op's `page_title` is the page's title, or its `uid` is a block of the answer |

Where a page is read from (`readSource`), judged when the read is sent:

| Case | Source | Reason |
|---|---|---|
| no write waits | the server | |
| `current`, and lacks nothing | the server | the answer is put off until the writes settle |
| not current or may lack, and every waiting write is stored | the replica | |
| not current or may lack, and a waiting write is not stored yet | none; the read is sent once it is stored | |
| not current or may lack, and a waiting write is in memory | none; the read is sent once it settles | the replica lacks it |
| the replica was asked and cannot answer (`handled: false`, or the call failed) | none; the read is sent once every write settles, another write to the page is stored, a poison repair starts, fails or ends, or the socket goes or comes back (`retryPutOffReads`) | |
| the replica was asked while connected, and a refused batch is not marked yet (`poisonMarkIntents`) | none, as for one that cannot answer | the replica would show it |
| the replica was asked, and every refused batch is marked | the replica, without those batches and with what waits behind them (`takeOffRefused`) | |
| a repair epoch | the server | a rejection pauses the queue, so the server holds none of the later writes, and each is replayed |

Whether the replica's answer is behind (`replicaFetch`, `catchUpReplica`):

| Case | Behind? | It has caught up when |
|---|---|---|
| asked while the socket is known to be down, and still down when it answers | offline, and so is a server read (`serverGet`) | |
| asked then, and the socket is back when it answers | the answer is dropped and the read sent again | |
| asked while connected, late by a row below, and the socket is known to be down when it answers | the answer is dropped and the replica asked again, for an answer that is offline | the pull may have ended since the page was read, and nothing would read it again |
| the pull before it succeeds within `REFRESH_WAIT_MS` | no | |
| that pull is still out then | late | it succeeds, or if it fails, a later pull does |
| that pull fails within the time | late | a later pull succeeds |
| that pull leaves its window to a poison repair | late | a later pull succeeds |
| a server read, of a page or of the journal, gets no answer while the socket counts as connected, and the replica answers instead (`apiFetch`) | offline | |

What the session does with the newest read's answer:

| Case | The session | Reason |
|---|---|---|
| not current; when it was sent every waiting write was stored and the replica was asked, or none waited; no write was made or refused since | adopts it as it came | |
| that, and a waiting write was delivered since | adopts it as it came | the answer holds the write |
| not current; a write was made since | reads again | the answer may lack it |
| not current; a waiting write was refused since | reads again | the answer may hold it |
| that, and another device's batch that concerns the page was heard since | adopts it, may lack; reads again at once | the answer may lack the batch |
| that, and the batches heard since do not concern the page | adopts it, and reads no more | |
| that, but the answer is behind; it has blocks, and a write waits | adopts it, may lack | another read now would find the same |
| that, but the answer is offline; no write waits | adopts it, blocks or none, may lack | nothing better can be had until the reconnect, whose refetch reads again |
| that, but the answer is late; it has blocks, and no write waits any more | adopts it, may lack; reads again at once | the server can now answer |
| that, but the answer is late and has no blocks, or is an error (a 404) | not shown; reads again once the replica has caught up, another write to the page is stored, every write settles, or the socket goes or comes back | the replica may not have heard of the page's blocks |
| that, but the answer is offline and has no blocks; a write waits, and this tab knows of no block | adopts it, may lack | the replica is all there is to ask |
| that, and this tab knows of a block | not shown; reads again as for a late one | the page may not be empty, and would look it |
| the answer shows a write an earlier page load left to be on the page, and was sent before that write was delivered | reads again | the answer may lack it |
| not current; a server read was sent while a write waited (a journal day) | reads again | the answer may lack the write, or hold it |
| `current`, lacks nothing, writes waiting | keeps its tree | |
| `current`, lacks nothing, no write waiting, the revision unchanged | adopts it | |
| `current`, whether it may lack or not; the answer is late or offline and holds every waiting write, none was made or refused since, the revision is unchanged, and no write an earlier page load left waits | keeps its tree, which now may lack | |
| that, but a write an earlier page load left waits; every block of the tree that the answer lacks is one those writes, applied to the tree, take off it | adopts it, blocks or none, may lack | only the replica has the write |
| that, but the answer lacks another block of the tree | keeps its tree, which now may lack | the block came after the replica's last pull |
| any of the three, and the answer is late and no write waits any more | reads again at once as well | the server can now answer |
| `current`, lacks nothing, no write waiting, the revision moved | reads again | a batch the answer may lack moved it |
| `current`, may lack, and by none of the rows above; the answer holds every waiting write, none was made or refused since, and the revision is unchanged | adopts it, by the rows for not current | |
| `current`, may lack; a write was made or refused since, or the revision moved | keeps its tree, and reads again | the answer would undo what was typed or heard |
| the tree shows a refused write, and a batch is heard that changes nothing on it | the batch counts as heard by the reads that are out, and the revision stays | the batch may be for a block that write deleted, which the answer has |
| a 404 the missing-page policy turns into a page | as the empty page it gives | |
| a read that a newer one superseded | ignored; `tree` stays as it was | |

What a repair epoch does with the answer to a page's read:

| Case | The epoch | Reason |
|---|---|---|
| nothing changed here since it was sent, and no batch that moved the tree or concerns the page was heard | adopts it, with the waiting writes replayed | |
| this tab changed the page since | reads again | the answer lacks the change |
| a write was delivered or refused since | reads again | the answer may lack it, and nothing replays it now. Only a refusal by the server holds up delivery |
| the answer is offline, and a waiting write was stored since it was sent, other than one that an earlier page load left | reads again | the replica may be asked long after the read is sent, so its answer may or may not have the write |
| only such a batch was heard since, and it is the page's first read in this epoch | reads again | |
| only such a batch was heard since, and the page was read before in this epoch | adopts it, may lack | |
| a write an earlier page load left moves a block here from another page | adopts it, may lack | the write does not carry the block's content |
| a batch changes a page the epoch has repaired | keeps it as repaired | |
| the answer is offline | adopts it, may lack, and replays only from the first waiting write that was not stored when it was sent. One that an earlier page load left counts as stored | the replica applied the stored ones before that, and one applied again can bring back a block a later one deleted |
| the answer is offline and has no blocks once the writes above are replayed, a write waits, this tab knows of a block, and the tree is not `current` | takes the page as repaired; the tree stays as it was; reads again as for a late one | the epoch must end, and the page may not be empty |
| that, and the tree is `current` | takes the page as repaired; keeps its tree, the refused write with it, which now may lack; it can still be edited | someone may be typing in it |
| the epoch ends, and a page may lack something | reads that page | |

What a view does on `reload`:

| Case | The view | Reason |
|---|---|---|
| it shows the page | takes only the answer to its own read | the session shows any other |
| it shows no page yet | takes the answer to whichever read of the page is newest | a read the session starts replaces the view's own |

What a view whose own read failed does (`putOff("told")`), a page and a sidebar
panel alike:

| Case | The view | Reason |
|---|---|---|
| nothing happens | shows the error, and reads no more | a failing server would get a steady stream of requests |
| the socket goes or comes back, or a poison repair starts, fails or ends (`retryPutOffReads`) | reads again | |
| a repair epoch ends, whether it read the page or failed | reads again | the epoch's answer has blocks and no page, so it cannot be shown |
| that read fails too, and the view has never had the page | shows the error, and waits again | |
| it has had the page, as one in the main pane that a resync read again | shows its old blocks, read-only, while it reads | their outline reads the page for the session, and that read takes the place of the view's |
| it has had the page, and the read for the session fails too | keeps the old blocks, read-only, with "Could not load" and "Try again". The button or a resync reads again, and a change of the socket does not | the view's own read did not fail, so it is not registered |

What else asks for a read:

| Case | The session | Reason |
|---|---|---|
| a write an earlier page load left is found to be on the page, and the tree is `current` | may lack; reads at once | the tree came from the server, which may lack it |
| the replica is lost while writes an earlier page load left wait (`forgetLeftoverWrites`) | counts each as refused, on the page or not | a read that is out may bring the page with it |
| a write an earlier page load left is refused, and the session has not found it on the page | counts it as one of the page's that was refused | the replica may have shown the page with it, and a block it deleted is not there to tell by |
| that, or the replica is lost, while a request for days of the journal is out, and its answer has a page that had no session when it was sent (`captureActiveOutlineReads`) | reads that page instead of taking the answer | as above |
| a batch moves in a block the `current` tree does not hold | may lack; reads at once | the batch does not carry the block's content |
| a batch that concerns the page is heard while the tree is `current` and no outline has mounted on it yet | does not apply it; may lack; reads at once | the read just adopted may have it, with what came after it |
| that, and the tree has no blocks and may lack | the tree is `unread` again; reads at once | the page would look empty, and this tab now knows of a block |
| a replica that answered late has caught up, and the tree is not `current` or may lack | reads | |
| that, and the tree is `current` and lacks nothing | reads nothing | the page was read in full meanwhile |

When a page is read again with nothing else asking for it (`scheduleRetry`).
That is one whose tree is `current` and may lack something, or one that is not
`current` after a repair because no server could be reached:

| Case | The session | Reason |
|---|---|---|
| no read is out or put off, and none of the rows below holds | reads after each of `RETRY_DELAYS_MS` in turn | the read that was to bring the rest failed, or reached no server |
| the last of `RETRY_DELAYS_MS` has passed | reads no more | |
| a row of the table above asks for a read, the last waiting write settles, or the socket goes or comes back (`retryPutOffReads`) | starts again from the first delay | |
| the page is read in full | stops | |
| the socket is known to be down | stops until it is back | |
| the last outline goes | stops | the tree is `behind`, and the next view reads it |
| a repair epoch runs | stops | the epoch's end reads the page |
| the replica's late answer still waits for its pull, and a write waits | waits for either to end | another read now would find the same |

Whether an empty page takes its template (`mayTakeTemplate`), on the
"Click to start writing…" click and for `seedTemplate` alike:

| Case | Template? | Reason |
|---|---|---|
| not `current` | no | |
| `current`, lacks nothing | yes | |
| may lack, and none of the rows below holds | no | another device may have put blocks on it |
| may lack; a view's own read was answered offline with a page this device made and has not heard of from the server (a negative page id, `missingPage.ts::madeHere`) | yes | no other device can have written on it |
| that, and `lacksKnown` is set | no | another device made a page of that title too |
| that, and the tree was kept since when the replica answered with a block it lacks | no | another device may have put the block there |
| that, and the answer of a repair, of the journal or of a read the session started was adopted since | no | those bring blocks and no page id |
| a page this device made, as above, and none of the three rows above holds; while its read was out a pull brought another device's page of that title | yes | nothing tells the tab of the pull |

One that is refused gives the click a single empty block, and `seedTemplate`
writes nothing. The marker is dropped either way, so a template refused is not
written later.

What moves `lacksKnown`:

| Case | `lacksKnown` |
|---|---|
| a batch that concerns the page is heard while the tree is not `current`, or before an outline has mounted on it | set |
| a batch moves in a block the `current` tree does not hold | set |
| an answer is adopted that lacks a batch heard since it was sent | set |
| a repair's answer is adopted, and a write an earlier page load left moves a block here from another page | set |
| an answer that is behind is adopted, and lacks a block the tree had | set |
| an answer that is behind is adopted otherwise | unchanged |
| any other answer is adopted | cleared |

What moves `tree`:

| Case | `tree` |
|---|---|
| a view's read is adopted | `current` |
| a read the session started is adopted | `current` if it was already, or an outline is mounted; else `behind` |
| the last outline, or the last view, goes | `current` becomes `behind`; `unread` stays |
| a repair's answer is offline and not shown | unchanged |
| the last waiting write settles | unchanged; one read is asked for |

What the page shows:

| Case | Shown | Can it be edited? |
|---|---|---|
| `unread` | "Loading…" | no |
| a view's own read failed | the error, until the view reads again | no |
| `unread` or `behind`, and the session's own read failed | "Could not load", with "Try again" | no |
| `behind`, on a journal day | its old blocks | no |
| `behind`, on a page or a sidebar panel opened again | "Loading…" | no |
| `current` and empty | "Click to start writing…" | yes |
| `current` | its blocks | yes |

## A page renamed elsewhere

Where the tab takes what it has under a title to, as each window of the feed
comes. "Had" blocks are those the tab last read the page with and those the feed
has put on it since. "At the head" is a window with nothing after it:

| Case | The title goes | Reason |
|---|---|---|
| the page's row comes with another title, and the same `id` and `created_at` | there | |
| it was renamed several times within the window | to the last | |
| it was renamed and is back at the title the tab has | nowhere | |
| a row comes with its `id` and another `created_at` | as for a page that is gone | the id was given again |
| the page is gone, and more than half of the blocks it had are on one other page | to that page | a merge moves every block, and the page may have lost a few before |
| the page is gone, and its blocks are not, or are on several pages with no more than half on any | nowhere | it was deleted |
| the page is gone and had no blocks | nowhere | nothing tells a merge from a deletion |
| a day's page, whatever became of it | nowhere | a day cannot be renamed |
| a merge is cut in two by a window's end, in either order | to the page it went to, once both parts are told | |
| another page comes under the title, and the tab's page has left it | with the tab's page; the new one is not followed from there until the tab reads it | |
| two pages swap titles | each to the other's, in one step | |
| the new title is that of another page the tab has, and the feed is not at the head | once that page has left it, or at the head | the feed has yet to say where that one went |
| a page this tab made and has not heard of from the server | with the row that first has its title | |
| a read of the page has a title the feed has not told of | there, for what was read under both | |
| a page is renamed in this tab | there at once; the feed's row for it moves nothing | |
| a snapshot of the same database comes | as for a window at the head, and a page that it lacks is gone | |
| the database is another one | nowhere, and every page is forgotten | its ids are of other pages |

What the tab has under a title that goes:

| Of it | Becomes |
|---|---|
| a waiting write | one to the new title, in its scope, its ops and its replay |
| the session, with views on it | out of the registry. It reads nothing more, and still shows this tab's and other devices' writes |
| the session, with none | dropped |
| a view with no draft open and no write of this tab to the page out | replaced by one of the new title, with the caret and the scroll offset |
| a view with a draft open | the same once the draft is saved, or is as the block was, and no write is out |
| a view with a write out, made before the move or since | the same once each is delivered, refused or discarded, and no draft is open |
| a view with a write out that an earlier page load left | as for any other; or once the replica is gone (`forgetLeftoverWrites`) |
| a view with a write out that is stored in a replica that is gone | stays until the page load ends, since a new view would read the page from the replica alone |
| a view whose user has gone to another page, on screen or only in the address | left where the user went |
| a "not found" for the old title, over a page on screen | shown after `TOLD_WITHIN_MS`, unless the page has moved by then |

## Rules an edit must not break

`hidesChildren` (`outline/tree.ts`) decides what hides, for
`EditableBlockTree`, `visibleUids`, `selectableUids` and
`validateOutlineFocus` alike.

A block's text is a table macro (`tableMacroOptions` in
`grammar/macroOptions.ts`) when, trimmed, it is the whole of one of two
spellings, optionally carrying a saved view's options:

| Text | A table macro? | Reason |
|---|---|---|
| `{{table}}` | yes | the spelling `/table` writes |
| `{{[[table]]}}` | yes | the spelling Roam imports hold |
| either, in another letter case (`{{TABLE}}`, `{{[[Table]]}}`) | yes | |
| either, with spaces or a newline around it | yes | |
| either, followed by options before its `}}` (`{{table \| sort: Lab desc}}`, `{{[[table]] \| filter: x \| view: cards}}`) | yes | a saved view; the options never change which children are rows |
| either, followed by spaces and then options (`{{table  \| sort: A asc}}`) | yes | the options start at the first ` \| ` |
| either, with other text beside it (`{{table}} x`) | no | |
| either, with options and then other text (`{{table \| view: cards}} notes {{toc}}`, `{{table \| a}} {{query: {and: [[B]]}}}`, `{{table \| filter: a}} b}}`) | no | the text's opening `{{` must close, braces counted, on its last character; else the trailing text would read as option text, and a rewrite of the options would drop it |
| either, with a `\|` not spaced as ` \| ` (`{{table\|sort: A asc}}`) | no | only ` \| ` starts an option |
| either, with other text before the first ` \| ` (`{{table [[a \| b]]}}`) | no | the head must be the bare name |
| a near spelling: `{{tables}}`, an unclosed `{{[[table]]`, a bare `table` | no | |

| A block whose text is a table macro | A valid Roam table (`roamTableRows` returns rows)? | Reason |
|---|---|---|
| with no children | no | |
| whose children each start a row, every cell of a row holding at most one child (the next cell) | yes | |
| with a cell, anywhere in a row, holding two or more children | no: it is an ordinary block | a grid has no place for the branch, and an ordinary block keeps it on screen |

Which children are rows, judged top-down:

| Block | Its children | Reason |
|---|---|---|
| a valid table, the focus on it or in its subtree (`focusChain`) | rows, collapsed or not: the raw outline, each cell an ordinary block | a cell is edited in its own row's textarea |
| a valid table, the focus elsewhere or none | not rows: the table is one row that draws the grid (`RoamTable`) | |
| a collapsed block with children | hidden (`hidesChildren`) | |
| any other block | rows | |

| Case | Outcome | Reason |
|---|---|---|
| a cell of a valid table whose children are rows | judged as any block: a collapsed cell with a child hides the rest of its row | |
| a heading (`heading` 1 to 3), or any `view_type` (`numbered`, `document`, unset) | the same rows as without it | a heading and a view type change how a row draws, never which rows show |

| Reader | Lists | Reason |
|---|---|---|
| `EditableBlockTree` (`.block-row`, in order) | the rows above, for the focus it is given | |
| `visibleUids` | the rows above, every valid table's children among them, wherever the focus is | a focus can sit in any cell, and arrows step through a table's cells once the focus is inside it |
| `selectableUids` | the rows above, no valid table's children among them: a table is one stop and its cells never one, collapsed or not | a selection clears the focus, so every table draws as its grid |

| Focus | `validateOutlineFocus` returns | Reason |
|---|---|---|
| a uid not in the tree | null | |
| a block under an ancestor that hides its children | that ancestor, the outermost if several, with the caret at the end of its text | it is the row on screen |
| a block in a collapsed valid table's subtree | the focus | a valid table hides nothing |
| a collapsed block itself | the focus | only its children hide |
| a block on screen, the caret past the end of its text | the caret clamped to the text's length | undo restores a caret recorded on other text |
| a block on screen, the caret between the halves of a surrogate pair | the caret moved to the pair's start (`snapCaret`) | typing there would leave two lone halves, saved as U+FFFD |
| a block on screen, the caret inside its text | the same object | |

Deleting a block selection (`deleteSelection` in `outline/edits.ts`), row
by row:

| Row | Outcome | Reason |
|---|---|---|
| selected | deleted | |
| hidden under a selected collapsed block | deleted with it | it was part of the row the reader selected |
| a cell of a selected valid table | deleted with it | the table was one row while selecting |
| on screen, unselected, its parent selected | kept with its subtree, at its own depth or one under the row on screen just above the selection, whichever is less | a delete takes only what was selected; a row moves no further than the tree needs |
| that, at that row's depth plus one | a child of that row, after its children above the selection, before its children below | |
| that, at a lesser depth | a child of that row's ancestor one depth up, after the ancestor's children above the selection, before its children below | |
| that, with no row above the selection | kept, top-level, first on the page | |
| that, a child of a collapsed row above with children | kept; the row above is expanded | an edit never places a block under a collapsed row |
| that, the row above a valid table | kept, at the table's depth at most | a table's children are its cells |

## Drafts and commit points

| Event | The draft |
|---|---|
| plain typing | debounces (`TEXT_DEBOUNCE_MS` in `useOutline.ts`) |
| a structural edit, blur, undo, tab hide (`visibilitychange`), or in-editor navigation (`onFlushDraft`) | flushes first |
| the caret inside a half-typed `[[ref` or `#tag` | is held |
| a reload or closing the tab (`beforeunload`), its copy on the device holding its text | stays pending, held or not, and nothing is asked |
| the same, no such copy and none can be written, the session keeping up and [no batch waiting](sync-recovery.md#the-copy-on-the-device) (`storesAtOnce`) | flushes, held or not, and nothing is asked |
| the same, `storesAtOnce` false | stays pending, and the browser asks |
| the same, the draft sending nothing (`draftSends`) | stays pending, and nothing is asked |
| the same, the draft linking to a title the server refuses, with a copy or without | stays pending, and the browser asks |
| the same, a refused draft listed in `DroppedDraftNotice` | stays listed, and the browser asks until each is dismissed |

The draft's copy is an entry of its own
([contracts/sync-recovery.md § The copy on the device](sync-recovery.md#the-copy-on-the-device)):

| The draft | Its copy |
|---|---|
| changes, held or not, or the tree changes under it | holds the text a flush would send, with its `base` (`keepDraftCopy`) |
| would send nothing | is removed, and comes back if the tree moves on |
| changes, and the write fails | stays as it was. The write is tried again when the draft or the tree next changes, at `beforeunload`, and as a refused draft goes to its notice |
| had one when the page lost its lock, and changes once the page has it again | stays as it was, or stays removed. Another page load may have sent it, and the server answers a batch id once, so a later text under the same id would be dropped |
| flushes, and the batch's entry is written | is removed after that write. The batch's entry names the draft (`takesIn`), so a death between the two brings the text back once |
| flushes, the batch's entry cannot be written, and the copy holds the text sent | stands in for the batch's entry, and goes when that would have gone |
| the same, and a later batch that has an entry was typed over exactly that text (`base_text_hash`) | is removed then: drafts are put back after every batch, so the older text would win |
| flushes, the batch's entry cannot be written, and the copy holds an older text | is removed |
| flushes in a batch over a text limit, or sends nothing | is removed |
| goes to `DroppedDraftNotice` | stays until the notice is dismissed |

| Case | Rule | Reason |
|---|---|---|
| the draft's `base` | the text the textarea showed before the clean draft's first edit (`onDirty`). It is not the tree's text when the tree changed and the textarea has not adopted it yet | |
| a flush's `base_text_hash` | hashes `base`, never the tree's text | |
| the textarea, a draft pending | shows the draft; text that lands on the tree is not adopted | |
| the textarea, no draft pending | adopts the tree's text each time it changes | |
| the textarea, an IME composition in progress | adopts nothing; at `compositionend` it adopts the tree's text if no draft is pending | replacing the value mid-composition disturbs the native composition UI |

## The undo history

Each entry is on the undo stack, the redo stack or neither, since the moment
it got there. A press takes the entry that came last to its stack.

| Event | The entry | The others |
|---|---|---|
| A change is made | on undo, since now | all on redo are on neither |
| Cmd-Z, or Shift-Cmd-Z | to the other stack, since now, at the press | |
| Cmd-Z on an edit that uploaded files | on neither: undoing it deletes them | all on redo are on neither |
| That undo sends nothing (`restoreCleared`) | as for any other | those go back on redo, below what was undone after it. Not if a change was made after the press, nor one that was put back, dropped or pressed for meanwhile |
| The same with nothing on that stack | | nothing happens |
| The Undo of a list change's notice | as Cmd-Z, however many came after it | |
| That Undo when `HISTORY_CAP` took the change off undo | to redo, since now; on neither again if the undo is refused, and its notice can still undo it | |
| That Undo when the change is not on undo for another reason | nothing happens | |
| A replay is sent | stays where the press put it | |
| An undo is refused, could not read what it needs, or could not be queued | back on undo, since when it was there before | keep their places |
| The same for a redo | back on redo, since when it was there before; on neither if a change was made after the press | keep their places |
| Either of these when a later press has taken the entry | stays where that press put it | |
| A replay's turn comes, or it has read its page, and its change is as it would leave it, since the replay before it sent nothing or was refused by the server | stays where it is; the replay does not run | |
| The server refuses an undo and the redo that was pressed after it, in either order | stays where it is, and counts as made, so it can be undone again | |
| A list change's replay finds nothing left to undo or redo | on neither | keep their places |
| An outline edit's replay finds one of its words changed again since | on neither | keep their places, those on redo made after it too: each is judged when it is replayed |
| The server refuses a list's change, or all its parts | on neither | |

What an entry holds once a replay of it was sent (`replayedEntry`; for a list's
change, `made` in `useTodoWrites`), and so what the next one of it goes by:

| Of the entry | Is then |
|---|---|
| A text | the one that the replay found and the one that it left, as before and after for an undo's redo, and the other way round for a redo's undo |
| A block that it took out | put back by the next one as it was found, whoever wrote in it, with the blocks that were under it |
| A block that it put back | taken out by the next one, with all that is under it by then |
| A block that it moved | as recorded: it goes by the block it is in front of |
| The caret | at the same words of the text that it is for |
| A text, when the page lacked another block that the replay changes | the same as when it had every one |
| The rest, when the page lacked a block that the replay changes | as it was before that replay |
| All of it, when the page could not be read | as it was before that replay |
| All of it, when the server refused the replay | the same as when it took it: the page goes back to the text that the replay found |
| A list's change | those of its todos that the replay changed, each between the two texts. One that it left alone is not in it any more |

A replay starts once the one before it is over, in the order of the presses.
The Undo of a notice that says the server refused an undo is not a press: it
sends that undo again at once and moves no entry.

What an outline edit's replay is planned on and hashed against. "Waiting"
writes are this tab's, to the page and not yet delivered or refused:

| Case | The page as |
|---|---|
| A session holds the page | the session has it |
| None does, and no write is waiting | the server has it |
| None does, every waiting write is stored, and the replica can answer | the replica has it |
| None does, and one is in memory only, or no replica can answer | the server has it, with the waiting writes put on it in their order. The replay does not wait for them to be delivered |
| The same, and one of them creates, moves or deletes a block | the same, but the server is asked only once every such write is delivered or refused, or `REFRESH_WAIT_MS` after the first wait of this replay began |
| One is refused before the server answers | the same without that write |
| One that places nothing is delivered before the server answers | the same with that write, since the answer may be from before it |
| One that creates, moves or deletes is delivered while the server is asked, after that time | read again |
| Such a write is still waiting when the server answers | put on the answer. If the server had it and had not said so, blocks after the one it places may be one place off |
| A write is made while the page is read, or waited for, even if it is delivered by then | read again |
| The page is renamed elsewhere since the edit was made, or while the replay waits | under its new title, and so are the writes waiting for it, the replay, and what it says |
| The page is renamed while it is read, even if it has the title back by the answer | read again |

What an outline edit's replay does to a block's text. Words are as `carryEdit`
splits them:

| Case | Outcome |
|---|---|
| The block reads as the edit left it, or as the replay before this one did | the text from before that edit or replay, exactly |
| Other words were changed since | the edit's words go back, and the others stay as they are |
| A word is already as the replay would make it | it stays. With another word beside it than there was, it may be told as `CHANGED_SINCE`, which leaves the same text |
| The words beside a word that the edit changed were changed since, and it was not | it is changed back |
| A word that the edit changed was changed again since | `CHANGED_SINCE`: nothing is sent, and the block keeps the later text |
| Words were put in at the gap between two words where the replay would put words in | the same, since nothing says which come first |
| The words on both sides of where the replay would put words in are gone | the same |
| Those words are in another order, as when undos beside another change put them back | the words go in beside one that they were beside, or the same |
| Words went on one side of a word that the edit changed, or of the word beside it, and came on the other, so that another word is where it was | the same where that leaves in doubt which word is which, else the edit's words go back |
| The word to take out is not where it was, and is there in another place | the same |
| The word to take out is the only one that is left of the text | the same, since the one space there was may have gone with either |
| Cuts on both sides of a space left two spaces, or one at an end of the text | as for the words around it, or the same |
| A word is there twice, and it is in doubt whether the one that the edit changed was changed again | the same |
| A word is there twice, and it is in doubt which of the two an edit's words go beside | the same |
| Two words would touch where neither text had either of them touch a word on that side | the same. A mark may still touch a word that it touched in one of them |
| One text of a step with several is `CHANGED_SINCE` | none of the step is sent |
| The block already reads as the step would leave it, as when the server refused the step | it stays, however many edits of it the step has |
| A step edits one text twice | each edit is judged on the text that the one before it leaves. Once a replay has run on a page that lacked another block of the step, the two count as one |
| A block of a step is gone from the page, and others of it are not | the others are judged and changed as if it were not in the step |
| The page cannot be read | the recorded text, hashed on the text that the edit or its last replay left. If the block has another by then, the server keeps a copy of it |
| The block is gone from the page, moved by another device to another one | the same. The copy names the page that the block is on |
| The block is gone from the server | the same. The server puts the recorded text, unless it is blank, [on the daily note](write-path.md#conflicts), naming the page that was undone |
| The caret | goes to the words it was at, wherever they are now |
| A redo | as an undo, with before and after exchanged |

A replay that deletes a block goes ahead whatever the block holds by then, and
whether the page is read, cannot be read or lacks the block. It sends no
`base_subtree_hash`. [Block authors](write-path.md#block-authors) has which
blocks the server keeps a copy of:

| Case | `copy_unless` |
|---|---|
| The undo of a block's making | `made_here` |
| The redo of a block's deletion | `placed_here` |

Where an outline edit's replay puts a block that the edit moved:

| Case | The block goes |
|---|---|
| An undo | in front of the block that it was in front of before the move, wherever that is now |
| A redo | in front of the block that the move put it in front of |
| It was, or was put, last | last |

Where `CHANGED_SINCE` is told, as "Nothing to undo: it has changed since." or
"Nothing to redo: it has changed since.":

| Case | The notice |
|---|---|
| The page has an outline open | in that outline |
| It has none | in the page's outline, once the replay has brought the user there |
| The next replay, pressed before this one was over, leads to another page | there and not here, as "Nothing to undo on "Page": it has changed since." |
| A change is made, or an undo or redo is pressed while none is out and more than `UNREAD_MS` after it was told | gone, from every outline, with any other reason that an undo or redo was refused for |
| An undo or redo is pressed while one is out, or sooner | stays, so that the second of two quick presses does not hide what the first one said |

What a list's change does to its todo:

| Case | Outcome |
|---|---|
| The change would leave the text as it is | nothing is sent or said, and there is no entry |
| An undo, and the block reads as the change left it | the text from before the change |
| An undo, and the block was edited since | each of the status, date and topic that the change altered goes back, if it is still what the change made it. All else stays |
| The same, and none of them is still that | nothing left to undo |
| An undo, and the block has no marker now, or is gone | nothing left to undo |
| A redo | as an undo, with before and after exchanged |

## When a draft flushes

| When | Rule |
|---|---|
| A clean draft's first edit | `onDraftStart` opens the draft on the shown text, its `base`. `onDraftChange` only changes `text` |
| Undo, redo, or an upload that fills the focused (empty) block | the textarea adopts the tree's new text as [above](#drafts-and-commit-points). When a draft was pending, its end (`subscribeDraftEnd`) re-runs adoption even if the tree's text ends where it started |
| Focus or a new draft moves to another block | the old draft flushes first. A block a remote batch removes unmounts with no blur, so nothing else would flush it |
| A remote batch reparents the block or an ancestor | the textarea remounts with no blur. `BlockInput` reads `handlers.pendingDraft(uid)` at mount and resumes it dirty with its base, and restores the selection the old textarea reported (`onInputUnmount`) |

`pendingTextOps` decides what the flush sends:

| Draft at flush | Flush sends |
|---|---|
| `text === base`, or the tree already holds `text` | nothing |
| block in the tree, text changed | `update_text` with `base_text_hash` of `base`, plus `page_title` |
| block gone (remote delete, cross-page move) | the same op. The server applies it on the block's new page, or lands an edit to a deleted block on today's daily note |

## Keyboard policy

A keydown the IME owns (`useBlockDraft.imeOwns`) decides `none`, whatever the
key:

| Keydown | Owned by the IME |
|---|---|
| `isComposing`, or between `compositionstart` and `compositionend` | yes (Chromium sends the committing Enter this way) |
| the first after a `compositionend`, with keyCode 229, within `IME_COMMIT_WINDOW_MS` | yes (WebKit ends the composition before sending its committing keydown) |
| any other, keyCode 229 included | no |

A keydown the IME does not own, with no autocomplete row or date picker
open, is decided by `decideEditorKey` (`outline/keyboardPolicy.ts`):

| Keydown | Decision | Reason |
|---|---|---|
| Enter with no modifier, keyCode 229 included, the block editable | `split` at `selStart`: the block becomes two | |
| Escape, with or without a modifier, read-only included | `blur`: the block leaves edit mode, and the blur flushes its draft ([Drafts and commit points](#drafts-and-commit-points)) | |

## The table view

What `stepView` (`tables/viewState.ts`) does. The view is dirty when `isDirty`
finds a field of the live view that differs from the saved view's (`sameView`).
It compares the fields, not the macro text; a filter is compared as the macro
stores it, so padding alone is not a change. Reset and Save show only while it
is dirty.

| Event | Saved view | Live view | Held rows | Reason |
|---|---|---|---|---|
| a filter typed | unchanged | that filter | released | a view change asks for the rows that view gives |
| a click on the header of a column the view is not sorted by | unchanged | sorted by it, ascending | released | |
| a click on the header of the column sorted ascending | unchanged | sorted by it, descending | released | |
| a click on the header of the column sorted descending | unchanged | unsorted | released | |
| a view switched, or columns hidden, added or moved | unchanged | that view or those columns | released | |
| a cell written, no rows held | unchanged | unchanged | the rows on screen, in order | |
| a cell written, rows held | unchanged | unchanged | unchanged | the first edit's rows stay |
| Reset | unchanged | the saved view | released | |
| Refresh's records landed | unchanged | unchanged | released | the reader asked for what the query matches now |
| Save, written | the live view | unchanged | unchanged | |
| a refetch, the view dirty | the macro's options | unchanged | unchanged | a refetch must not lose the reader's changes |
| a refetch, the view clean | the macro's options | the macro's options | unchanged | a Save on another device must not leave this one offering Reset |
| the block unmounted and mounted again | the macro's options | the saved view | none | |

What a query block shows (`showQuery`). A field follows the defaults when
the macro's options leave it out. The first edit is the first cell write
since the rows were last released. A live view the reader changes while
rows are held releases them, so what the first edit saw is never older
than the reader's own changes.

| Case | Shows | Reason |
|---|---|---|
| no rows held | the live view, its columns, and the current records through the live filter and sort, none stale | |
| no rows held, a column's key | the key the current key stats give it, by label and then as a key; else the label | |
| rows held, the view following the defaults | the view shown at the first edit | a refetch whose records hold no `::` line makes blocks the default |
| rows held, the view not following the defaults | the live view | a view the macro sets is not a default |
| rows held, the columns following the defaults | the column labels shown at the first edit, in that order | a refetch whose records no longer hold a key drops its column from the defaults |
| rows held, the columns not following the defaults | the live view's columns | columns the macro sets are not defaults |
| rows held, a column's key | the key the current key stats give it, else the one the first edit's stats give it, each by label and then as a key; else the label | a held row's cell must read and write its own line |
| rows held, the rows | the first edit's rows, in order, each from the current records or else from its last record; one the current records lack is stale | |
| a second edit while rows are held | what the first edit saw, unchanged | |
| Refresh clicked, before records requested since the click land | as before the click | rows move once, onto new records, not against the ones on screen |
| Refresh clicked, then records requested since the click land | as with no rows held | the reader asked for what the query matches now |
| Refresh clicked, then its records fail | as before the click, and the next records that land release the rows | |
| Refresh clicked, then a cell written while no rows are held | the Refresh is cancelled: the rows that edit holds, as after any edit | the refreshed records were requested before the edit, and would move or drop the row just written |
| Refresh clicked, then a cell written while rows are held | the Refresh stays pending: records requested since the click release the rows | the reader asked for the held rows to go before this edit |

## What a query block fetches

When a query block reads `/api/query` for the blocks view
(`groupsFetchDue`, `tables/queryBlock.ts`); the principle is in
[frontend-rendering.md § Query blocks](../frontend-rendering.md#query-blocks).
A load is one records request: the mount, a resync, or a new expression. A
stay runs from a step that shows the blocks view to the step that leaves it.
Before the first records land, the macro's saved view counts as the shown
one.

| Case | `/api/query` | Reason |
|---|---|---|
| fetch-unwanted: the blocks view not shown | not started; an answer still out is dropped | |
| saved: the macro saves `view: blocks`, the blocks view shown | started with each load's records request | one round trip, not two in turn |
| fetch-early: the macro does not save `view: blocks`, the blocks view shown, this load's records still out | not started yet | the records may carry the groups |
| settled: the same, this load's records landed without groups, or failed | started | |
| fetch-carried: this load's records carried the groups | not started; an answer still out is dropped, for this load or an older one | the records are as new as any answer |
| fetch-twice: one already started for this load in this stay, still out or failed | not started again | |
| retry: the reader leaves the blocks view and returns | a new stay, so a failed load is fetched again | |
| an answer to the last fetch started in this stay | its groups shown, clearing the groups error; or its error shown | |
| an answer to an earlier fetch | dropped (`useStaleGuard` for one this stay started over, the reducer for one from an earlier stay) | |
| groups-replaced: an answer for a load older than the shown groups', or the same load | never replaces them | |
| stall: nothing out, the blocks view shown | this load's groups, or the error of this stay's fetch for it | a block must not wait on a fetch nobody started |

## The cell editor

`stepEditor` (`tables/cellEditor.ts`) holds at most one open cell, with
the value it opened with and the reader's draft. Closing a cell writes its
draft, outer whitespace trimmed, unless that equals the opening value
trimmed; then it writes nothing. "Writes the draft" below means that rule.

| Event | Open cell after | Writes | Reason |
|---|---|---|---|
| a click on a cell, none open | that cell, its draft its stored value | nothing | |
| a click on the open cell | unchanged | nothing | reopening would drop the draft |
| a click on another cell | that cell | the draft | |
| typing | unchanged, with the new draft | nothing | |
| Enter, or a click outside any cell | none | the draft | |
| Esc | none | nothing | |
| Tab | the next editable cell in row-major order, or none past the last | the draft | |
| Shift-Tab | the previous editable cell, or none before the first | the draft | |
| anything but a click on a cell, none open | none | nothing | |
