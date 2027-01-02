# The write path

This doc follows a write from `POST /api/ops` to its commit and the nudge
after it. It covers the ops a batch carries, the lock every write route takes,
how an op is planned, and what a batch meets when the tree changed after the
client planned it. The routes, the schema, the ref grammar, titles and auth
are in [backend.md](backend.md); how a client queues, pushes and pulls is in
[sync-and-offline.md](sync-and-offline.md). Every case, outcome and exact
string sits under the same section names in
[contracts/write-path.md](contracts/write-path.md), which the ops property
model is written from.

`POST /api/ops` applies an `OpBatch`. `OpBatch.expect`, which only the
assistant's approval card sets
([assistant.md](assistant.md#the-write-approval-card)), is checked after the
dedupe read and before any op runs. An entry that no longer holds refuses the
whole batch with 412. The dedupe comes first so that a retried batch that
already applied replays its ack, instead of failing a check its own apply made
false.

```mermaid
flowchart LR
    C[Client batch] --> JB["ops_core.judge_batch (Core, threadpool)<br/>text limits, then titles → 400"]
    JB --> R
    subgraph TX["one transaction: BEGIN IMMEDIATE before the dedupe read"]
        R["routes_ops.py (Shell)<br/>idempotency check"] --> E["ops_expect.unmet_expectation (Core)<br/>expect check → 412, nothing written"]
        E --> CTX["ops_apply._context_for (Shell)<br/>read SQLite, classify once → per-kind context"]
        CTX --> P["ops_core.plan_op (Core)<br/>pure: op + context → effect tuples"]
        P --> X["ops_apply._execute (Shell)<br/>effects → SQL"]
    end
    X --> J["change journal<br/>(triggers, plus JournalBlock)"]
    X --> B["WS broadcast + seq nudge<br/>(after commit)"]
```

## Ops

| Op | Does |
|---|---|
| `create` | insert a block |
| `update_text` | replace a block's text. `page_title` only labels a missing block's conflict header |
| `move` | reposition or reparent |
| `delete` | remove a block and its subtree |
| `set_heading`, `set_view_type`, `set_collapsed` | set a block attribute; collapse is view state only |
| `create_page` | ensure a page exists, so that an empty page made offline reaches the server |

A batch applies whole or not at all, because a client keeps or
[discards](sync-recovery.md#a-batch-the-server-rejects) it whole.
`page_title` names the page of a top-level `create` or `move`. A blank one is
filed under `UNTITLED_PAGE_TITLE` rather than refused, since a 400 would lose
the rest of an offline client's batch.
[contracts/write-path.md § Ops](contracts/write-path.md#ops) has each op's
cases.

## The write lock

The routes below take `BEGIN IMMEDIATE` before their first read, so no
concurrent commit lands between that read and the write it justifies. A new
route whose decision rests on what it reads joins them.

**Every one takes the lock through `pkm.server.db.write_txn`.** A lock the
busy timeout could not take is a 503 with `Retry-After`. A lock holder must
never await the event loop before its commit. Another request on the loop
would block it in `BEGIN IMMEDIATE`, the holder could not resume to commit,
and every write would stall and then 503.

`test_write_txn.py` enforces both rules. It allow-lists only `upload_asset`,
because `assets` is not journalled. That route has no busy branch, so a lock
held past `BUSY_TIMEOUT_MS` reaches an upload as a 500, and blocks the event
loop until then.

A read of several statements, such as a sync payload or the assistant's
card, takes one snapshot through `db.read_txn`, without the write lock.
Otherwise a write committed between its statements would reach half of the
payload.

| Route | Lock taken before |
|---|---|
| `POST /api/ops` | the dedupe read and every op's context read; the text and title judges run before it, in the threadpool |
| `POST /api/page/{title}/rename` | the snapshot of referencing blocks, so no batch commits an unrewritten `[[Old]]`; a title race cannot reach the `UPDATE` |
| `DELETE /api/page/{title}` | the snapshot of referencing blocks |
| `DELETE /api/assets/{sha256}` | the strip's read of each referencing block, or with `if_unreferenced=true` the reference check |
| `POST /api/journal/cleanup` | the emptiness and link checks, so a block created on the day cannot go with the page |
| `POST /api/sidebar` | the uniqueness check and `max(order_idx) + 1`, so a same-title race is a 409 |
| `PUT /api/sidebar` | the read of `existing_ids` the order is validated against, so an entry added or removed meanwhile cannot slip past the check |
| `DELETE /api/sidebar/{entry_id}`, `POST /api/pages` | the write itself |
| `GET /api/page/{title}` and `GET /api/journal` | on the miss path only: a read of today's page runs unlocked, and a miss takes the lock and reads again before creating |
| `POST /api/migrations/title-canonicalization` | the re-inventory |

## Planning

`ops_apply._context_for` reads what one op needs and classifies the op once
(`classify_skip`, and `stale_text.classify_text_edit` for a hashed edit). It
returns the context type that classification calls for, such as
`TextConflictContext` or `StuckMoveContext`. `ops_core.plan_op` turns the op
and that context into effect tuples, and `apply_batch` reads the ack's skip
and what the edit is charged (`TextEditOutcome`) off the same context. A
context that does not fit its op is an `AssertionError`, a 500 the client
retries, never a 400 that would make the client drop its batch over a server
bug.

- **Ordering.** An insert or move emits `ShiftSiblings`, which makes room
  at the target `order_idx` and never closes gaps
  ([contract](contracts/write-path.md#ordering)).
- **Refs.** Every text change emits `ReindexRefs`
  (`store.reindex_refs_for_text`, the only way a server write path changes
  `refs`). The schema's triggers keep `blocks_fts` and `changes` current but
  never `refs`, so a direct SQL `UPDATE blocks SET text` that adds or changes
  a link leaves backlinks stale. Edit linking text through the ops path
  (`pkm batch`).
- **Timestamps.** `blocks.updated_at` means last changed, so
  `set_collapsed` stamps neither block nor page; the journal still carries
  the collapse.
- **Idempotency.** A retried `batch_id` with a matching hash replays the
  stored ack with no effects; with other ops it is a 409. `ops_hash.py`
  holds both hashes, and says which fields each leaves out. A change to what
  either covers re-hashes every stored batch of that kind, and a retry across
  the deploy then 409s, so
  [`op_hashes.json`](backend.md#generated-artifacts-and-parity-fixtures) pins
  both. Its `replay_excluded` list names the guard fields the worker fills.
- **Well-formed text.** `WellFormedModel` turns lone surrogates into U+FFFD
  ([Hostile input](request-boundary.md#hostile-input)). The rule is to
  normalise, never reject: SQLite cannot bind a surrogate, a 5xx is retried
  forever and a 4xx loses the batch. `text_hash` hashes the well-formed form,
  as the web does.
- **Judging first.** `ops_core.judge_batch` judges every op's text against
  the [text limits](#work-bounds-under-the-write-lock), then its titles, so
  `extract` never scans an over-long text. A refused batch already in
  `applied_batches` replays its stored ack, so a tightened limit never 400s
  the retry of a batch whose ack was lost. Only `judge_batch` may make the
  `JudgedBatch` that `apply_batch` takes; nothing checks that.
- **Title reader.** `apply_batch` reads the title flag once
  (`title_reader`) and passes that one reader to every title the batch
  resolves or follows. An event holds its titles as stored, so a title must be
  read that way to be found in one: under plain-space canonicalisation a
  `[[ Old ]]` the client added offline is the page `Old`, and would make it
  again if the rename were not found.

## Post-commit nudges

**Every route whose commit touches a journalled table (`blocks`, `pages`,
`sidebar_entries`) sends a WS `{type:"seq", seq}` nudge right after that
commit.** `seq` is the real journal maximum. A metadata or generation change
that may not advance `changes.seq` adds `force:true` and the new
`generation`, which makes a client pull at its own cursor without advancing
it.

`POST /api/ops` also echoes the applied ops, in a frame sent just before its
nudge. No other frame may come between the two, so `post_ops` must not yield
the event loop there. The web takes a nudge with no echo just before it for a
write by another route, such as a page rename or delete, which only the nudge
reports (`subscribeOtherWrites` in `sync/session.ts`).

An echoed `create` or `update_text` carries the text as stored, once it is
[brought up to date](#bringing-a-text-up-to-date), not as sent. An open page
shows that text without reading the block, and hashes its next edit on it.

A route under [`write_txn`](#the-write-lock) nudges after its `with` block:
`notify.nudge_threadpool` from a sync-def route, `await nudge(request, db)`
from `post_ops`. `test_journal_advancing_contract.py` asserts the nudge only
for the routes on its hand-kept list, so a new journal-advancing route adds
its own case there.

```mermaid
flowchart LR
    B["Hub.broadcast()"] --> Q["per-client queue<br/>(QUEUE_SIZE)"]
    Q --> D["drain task,<br/>one per connection"]
    D -->|"send_json under SEND_TIMEOUT"| C([client])
    Q -.->|"queue full, or send times out"| X([disconnect and close])
```

`Hub.broadcast()` (`ws.py`) never awaits a send, so a stalled client blocks
neither the write path nor other clients. A client receives frames in call
order only while its `_drain` task is the sole consumer of its queue.
Dropping a client closes the socket (`_safe_close`), or `onclose` never fires
and the client never resyncs.

## Conflicts

Conflicts, missing targets, stale batches and concurrent structure edits are
what a batch meets when the tree changed after it was planned. None rejects
the batch.

`update_text` may carry `base_text_hash`, the sha256 of the text it was
based on. A hash, unlike a version counter, ignores structural change. When
the hash no longer matches, the incoming edit wins, and the text it overwrites
lands under a `[[conflict]]` header on the day's daily page
([contract](contracts/write-path.md#conflicts)). When the block is gone, the
edit's own text lands there.

`delete` may carry `base_subtree_hash`. On a mismatch the delete still wins,
after copying the subtree's text into a conflict entry. Order and nesting are
not hashed, so a reorder does not diverge it. Nor does what a rename or page
delete made of the subtree's links: the server compares the hash with the texts
it [takes back](contracts/write-path.md#what-a-deleting-device-showed) as well.
No word that the device did not show goes without a copy, nor a link to another
page than it showed, though the words are the same. Anything in doubt keeps one.

The `page_title` hint never changes whether or where an edit applies, and
`find_op_title_violation` never reads it. A header never links a page that
does not exist, or the ref indexer would create it (`conflict_notes.py`).
Every header starts with `HEADER_START`, which is how the todo list
[knows the copies below it](backend.md#breadcrumbs-and-recursive-traversal).

### Bringing a text up to date

An edit made before a page was renamed, merged or deleted lands as it would
have when its device last synced, and its links then go where the block's own
did. Otherwise a stale edit would make the old page again, or bring back a
`((ref))` to a gone block. Two records serve this:

| Record | Says |
|---|---|
| the block's steps (`block_rewrites`): each time the server turned a text that the block held, or that a client sent, into another | how old the edit's text is, whether the server's own rewrites lead from it to the text the block holds, and what stands in for a `((ref))` to a deleted block |
| the events (`page_renames` and `page_deletions`) | where a title went |

**Only the events say where a title went.** A step tells of one text, which the
block held or a client sent, so it knows nothing of a link that was not in that
text. The edit can add one, or a user can have typed over it before the rename.
An event holds for any text. The steps still give the age, because a text can be
older than its device's last sync: an open editor keeps its draft while renames
arrive.

The client hashes its next edit from the text it sent, not the text the server
wrote. So an op whose text the server changed
[leaves a step too](contracts/write-path.md#the-step-an-op-leaves), and the next
edit's walk begins with it.

### The walk

A hashed edit walks the block's steps from the text it was made on
(`stale_text.RewriteHistory.walk`). If the walk ends at the text the block
holds, the server's own rewrites lead there from the edit's text. Someone can
still have typed in the block and [put a text back](#a-link-typed-back). The
contract has [what each end leads to](contracts/write-path.md#conflicts), and
[which steps a walk takes](contracts/write-path.md#the-walk), with why it only
goes forward in time.

It stops at the block's current text, though steps can lead on from there. A
block can come back to an old text: a user types it back, a second rename undoes
the first, or a delete is undone. Those steps are from before it came back, and
would make the edit look older than it is.

### A link typed back

A page is deleted, someone types its link into the block again, and then an
edit from before the delete arrives. Its own link goes plain, and would take the
typed one with it. The sender never saw that link, so the overwritten text is
kept as a conflict's is.

The server finds such a link by following the walk: what the events in it made
of the block's links is what the block should still hold. That works for a step
that a rename or delete left, since it moved the block's own links. An op's step
moved the links of the text its client sent, so it can leave the walk in doubt.
The contract [lists when](contracts/write-path.md#a-link-typed-back); two cases
show why:

| Step | Why it does not tell whose link the block has |
|---|---|
| one that another client left | the same words can have meant other pages to that client |
| one whose text has two ages, by which a title is to two pages | the block held the words at one age, and the client meant them as of the other |

**With a walk in doubt, the overwritten text is kept whenever a link would
go.** Often the sender took that link out, and the copy is needless. But a
needless copy is deleted in a moment, and a link lost with no copy is not
noticed.

The same goes for a link that someone typed in the place of one the edit takes
out. Its sender saw another page's link go. The block can be in the very words
the edit was made from, so neither the hash nor the walk shows it. Only an event
outside the walk does: one that took the title would have rewritten the block
([contract](contracts/write-path.md#a-link-typed-in-place-of-another)).

Two ages come from an op that was made before a rename or delete, sends the text
the block held until then, and ends at the text that one made. The op's step
replaces that one. It has to keep the age of the block's text, because another
device's draft can have been read then. It keeps the age of the text it sent as
well (`own_base_seq`), because the same client's next edit is made on that text
and not on the block's. Read by the wrong one of the two, an edit's link would
be followed to another page
([contract](contracts/write-path.md#the-step-an-op-leaves)).

## Missing targets

An op whose block, or create or move parent, is gone is skipped and reported
in the ack ([contract](contracts/write-path.md#missing-targets)). A batch is
atomic, so a 400 for one such op would take every valid op down with it. A
skipped op resolves no `page_title`, which would create a page for an op
that never applied. `UID_RE` still refuses a skipped op's malformed uid,
which keeps arbitrary strings out of the journal.

`JournalBlock` writes the row a trigger would, straight into `changes`, so
FTS and refs stay untouched. It marks a uid with no block row `deleted`,
because the feed ships a block tombstone only from a delete row.

The `move` of a gone block shifted its destination siblings in the client's
optimistic apply but not on the server. Nothing else would re-ship them, so
the server journals them to bring the client back.

## Stale batches

An offline device that never pulled a page's rename or delete still holds
edits against the page. A batch's `seen_seq` says when its device last synced,
and `apply_batch` loads the events after it (`rewrite_log.load_events`). The
rest of the record loads only for an edit whose walk takes a step, or a copy,
from before that position (`rewrite_log.load_older_events`).

**An event has the journal position of its page's own row**, so it is recorded
before the change writes anything after that row, such as the sidebar entry's.
A pull can stop at any row. An event recorded later would count as unseen by a
device that has the change, and one recorded earlier as seen by a device that
does not.

A batch without `seen_seq` loads no events as it begins. Only the walk of a
hashed edit can tell its age, and the first that takes a step loads the whole
record. The CLI and the MCP server send none, and neither does the web for a
batch that has [no position to
give](sync-and-offline.md#an-online-edit-end-to-end).

### How old a text is

An op's `page_title` is as old as the batch's `seen_seq`. Its text is as old as
that or as the first step of its walk, whichever is older
([contract](contracts/write-path.md#how-old-a-text-is)).

**A step that another client's op left does not make a text older.** This device
can have read the same words from the block itself, after that client did. A
rename or delete that found the block with the words is different: a draft on
them can be from before it. That holds though another client has sent them
since, if its text was from before it too.

Some cases cannot be told apart. Nothing says which of two times a block held a
text was the one a device read, for example. The contract lists each that is
accepted.

### Where a title went

**The page an op names is the one that had the title when its device last
synced**, wherever renames took it since
([contract](contracts/write-path.md#where-a-title-went)). A line added offline
lands on the renamed page, and does not make the old one again. Asking only
whether a page has the title now would not do, since another page may have
taken it.

A title that no page had then stays as sent if a page has been renamed to it
since. The sender meant a page of their own by it, not the one that borrowed the
name. So a page made offline keeps its name and its lines, though another page
took the name for a while and was deleted under it.

A page *made* under the title since cannot be told from the sender's, because
the record has no event for a page being made. If that page was then deleted or
renamed, an offline page of the same title goes the same way
([contract](contracts/write-path.md#where-a-title-went)).

Links to a deleted page are made plain or fenced, never resolved
([contract](contracts/write-path.md#links-in-a-stale-batch)). A fenced
link stops resolving, and every character the user wrote stays.

## Concurrent structure edits

A create or move under a live parent follows the parent's page, whatever
its `page_title` says, because another device may have moved the parent. A
move into its own subtree is skipped as a cycle
([contract](contracts/write-path.md#concurrent-structure-edits)).

## Block authors

An undo of a new block, or a redo of a delete, takes out whole blocks that
another device may have written in. The tab
[cannot judge that](frontend-editor.md#the-undo-history), but the server gets
every write with its `client_id`. So it records whose words each block holds,
and such a delete asks for a copy unless they are all the sender's
(`copy_unless`, [contract](contracts/write-path.md#block-authors)).

**Where the record is in doubt it says nobody, which keeps a copy.** A copy
that nobody needs is deleted in a moment, and lost words are not found again.
So a line that another device changed and changed back counts as shared, as
does one with a deleted block's text copied in.

`made_by` and `placed_by` differ because an undone delete puts back whatever
was there, another device's words included. The redo may take those again:
whoever deleted the block had seen its words or had a copy kept. It may also
take a word that this client replaced and then put back, as a notice's Undo
does, since its user had that word on screen. The undo of the block's create may
take neither, since the words are still another device's.

A `client_id` lasts as long as a page load, and so does the undo history that
sends these deletes. A new tab is another client, whoever holds it.

A trigger (`blocks_authors_ad`) gives every deleted block a row, whichever
route deletes it. Without one, putting back a block older than the table would
look like making a new one. For the same reason the rows are never pruned.

## Page mutations and the sidebar

`page_changes.py` page mutations never commit; routes own the transaction.
Rename rewrites every referencing block through `rename.py` and, with
`allow_merge`, merges by concatenating blocks. `DELETE /api/page/{title}` runs
`page_changes.delete_page_unlinking`, which plans with `unlink.plan_page_delete`
before any write. Links to the page become plain text and `((uid))` refs to
its blocks become copies. A reference the delete cannot remove refuses it
whole, with `blockers`
([contract](contracts/write-path.md#page-mutations-and-the-sidebar)).
A leading `Title:: v` refuses, because the block's next edit would recreate
the page.

`cleanup_journal` spares any daily note with an incoming link, so a link to a
journal day cannot dangle.

## Work bounds under the write lock

`apply_batch` runs on the event loop and holds the write lock until the
commit, so its work stalls every other request. That work is linear in the
request and in the rows and subtrees of the blocks the batch touches. What it
derives from the server's history is charged to the batch's history budget.
Each bound, its constant, where it is judged and what happens past it is a
row in the [contract](contracts/write-path.md#work-bounds-under-the-write-lock).

The text limits exist because export holds a whole block in memory and the
web tokenizer recurses once per nested run. The depth cap exists because the
page, block and journal reads answer 500 on an outline 255 levels deep:
pydantic-core's serialiser has a fixed recursion guard, so one bound on
writes protects every reader.

**A 400 is only ever over what the client sent.** A client's own text,
titles and placements are refused whole. Text and placement the server makes
for a batch (a text brought up to date, a conflict header, a diverged delete's
copies) are never refused, because a 400 discards the client's whole offline
batch. A text that a rename would take past a limit, or past the budget, lands
with the links that would have moved made plain
([contract](contracts/write-path.md#a-text-past-a-limit-or-the-budget)). Left as
links, they would make the old pages again. Text the server makes passes a
limit only by copying a stored row that predates the limits, or by the two
backticks of an unlink's fence ([Stale batches](#stale-batches)).

A route's own rewrite can grow stored text too: a longer title per link, a
copy per `((uid))`, a stripped asset token that joins `[` to `[`. The route
refuses one that goes past a limit. A stored row already over a limit may stay
level or come down, never go further over. Level is allowed so that the page a
legacy row links stays renamable and deletable.

A depth violation is a 400 for the whole batch, not a skip like
`move_cycle` (`ops_core._check_depth` says why). The
[design](../superpowers/specs/2026-10-24-outline-depth-cap-design.md)
accepts the cost: a web offline batch is
[discarded](sync-recovery.md#a-batch-the-server-rejects) when two devices'
edits, each legal alone, stack past the cap. The web refuses what it can see
first ([frontend-editor.md](frontend-editor.md#rules-an-edit-must-not-break)).

### The history budget

The budget is counted in characters. A block can hold millions of rewrite
rows, and without the budget a batch of tiny edits could hold the write lock
for minutes.

| Work | Charge |
|---|---|
| reading the rows from one base hash (`rewrite_log.rewrites_within`) | each row's titles in bytes, plus `ROW_CHARS`, sized before any text loads (`_CHARGED_REWRITES`) |
| making a text's links plain (`link_moves.move_links`) | the passes it takes, times the greatest length the text has on the way |
| renaming them | the text it reads plus the text it makes, since a longer title grows every link |
| putting in the copies for `((ref))`s (`stale_text._fill_refs`) | each text read or built, once for each time it is gone through |
| the [step](#bringing-a-text-up-to-date) an op leaves (`stale_text._op_step_chars`) | each row's uid and copy, plus `ROW_CHARS` |
| a deleted subtree [taken back](contracts/write-path.md#what-a-deleting-device-showed) (`rewrite_log.rewrites_of_blocks`) | `ROW_CHARS` for each row of its blocks, and the length of its texts |
| the block's text, read for [a link typed since](#a-link-typed-back), where an event came after the edit's text | its length |
| finding a text's titles and following them | nothing; a title needs an event of its own to join a long chain, so the renames people make bound the work |
| a move or delete of a large subtree, which rewrites or hashes every descendant | nothing |
| the event loads (`rewrite_log.load_events`, `rewrite_log.load_older_events`), each at most once per batch | nothing; linear in the renames and deletes on record, which are pruned after `BLOCK_REWRITE_RETENTION_MS` |

The uncharged costs grow with stored data, and a batch can repeat them
([SECURITY.md § Known limitations](../SECURITY.md#known-limitations)).
Beyond its charge, no op's work may grow with the block's rows or a step's
copies. The docstrings of `ops_apply.BatchHistory`, `link_moves.move_links` and
`stale_text._fill_refs` say how each row and each pass is charged.
