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
(`classify_skip`, and `replay_core.classify_text_edit` for a hashed edit). It
returns the context type that classification calls for, such as
`TextConflictContext` or `StuckMoveContext`. `ops_core.plan_op` turns the op
and that context into effect tuples, and `apply_batch` reads the ack's skip
and the replay's charge (`TextEditOutcome`) off the same context. A context that does not fit its
op is an `AssertionError`, a 500 the client retries, never a 400 that would
make the client drop its batch over a server bug.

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
  resolves, every replay and every landing. A replay must match titles as the
  rename or delete it replays did: under plain-space canonicalisation a
  `[[ Old ]]` the client added offline is the page `Old`, and left linked it
  re-creates it.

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

An echoed `create` or `update_text` carries the text as stored, after the
stale unlink and the [replay](#replayed-rewrites), not as sent. An open page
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
not hashed, so a reorder does not diverge it.

The `page_title` hint never changes whether or where an edit applies, and
`find_op_title_violation` never reads it. A header never links a page that
does not exist, or the ref indexer would create it (`conflict_notes.py`).
Every header starts with `HEADER_START`, which is how the todo list
[knows the copies below it](backend.md#breadcrumbs-and-recursive-traversal).

### Replayed rewrites

A hashed edit made before a rename, merge or page delete replays the server's
`block_rewrites` rows over its text. That keeps a stale edit from re-creating
a renamed-away or deleted page, or bringing back a `((ref))` to a gone block.
The client hashes its next edit from the text it sent, not the text the
server wrote. So whenever the two differ the server records a rewrite chain
from one to the other, and the next edit replays all of it.

**A replay ends at the block's current text**
(`replay_core.RewriteHistory.walk`), and an edit hashed on that text replays
nothing. Rows can lead on from there, because a block can come back to an old
text: a user types it back, a second rename undoes the first, or a delete is
undone. Those rows are from before it came back, and replaying them would
change links it holds now.

The hash does not say when an edit was made, and no row covers a rename the
block had no link for. So these cases stay open:

- An edit made before the renames looks current once the block is back at the
  text it was made on. A link in it to a title renamed away since re-creates
  that page, empty.
- Two devices edit a text that was typed back. The first edit lands clean. The
  second meets a changed block, so it replays the old rename and conflicts.
- A link keeps a title its page has left, and makes that page again, empty, or
  opens another that has the title now. This happens to a link the edit adds
  to a page renamed since. After a user types over the block, it also happens
  to an older edit's link whose page is then renamed, or is deleted under a
  title that a replayed rename gave the link.

### Links to a deleted title

**A deleted title in a [stale batch](#stale-batches)'s edit names the page
that had it when the edit's base was written.** That need not be the page
deleted: it may have been renamed since, and another page have taken its name.
The block's rewrites say which
([contract](contracts/write-path.md#conflicts)). The replay takes such a link
where the block's own went, and the stale unlink makes plain only the rest.

The rows leave two things in doubt:

- They cannot tell a page renamed away and back from a link typed back. There
  the page's age decides.
- They stop where a user typed over the block. A title deleted since the
  device last synced, or one the block no longer links, can be another page's
  by then, so a link the rows leave at one goes plain. A plain link keeps its
  words in the block, while a link to the wrong page is not noticed.

The unlink can still cost the block a link that someone typed back after the
page's delete. The sender did not take that link out, so the overwritten text
is kept as a conflict's is.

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
edits against the page. `apply_batch` loads the renames, merges and deletes
after the batch's `seen_seq` (`rewrite_log.load_events`); a batch without
`seen_seq` pays no query.

**The page an op names is the one that had the title when its device last
synced**, wherever renames took it since
([contract](contracts/write-path.md#where-a-title-went)). A line added offline
lands on the renamed page, and does not make the old one again. Asking only
whether a page has the title now would not do, since another page may have
taken it.

Links to a deleted page are made plain or fenced, never resolved
([contract](contracts/write-path.md#links-in-a-stale-batch)). A fenced
link stops resolving, and every character the user wrote stays. A hashed edit
asks the block's rewrites first
[which page a title meant](#links-to-a-deleted-title).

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
whoever deleted the block had seen its words or had a copy kept. The undo of
the block's create may not, since the words are still another device's.

A `client_id` lasts as long as a page load, and so does the undo history that
sends these deletes. A new tab is another client, whoever holds it.

A trigger (`blocks_authors_ad`) gives every deleted block a row, whichever
route deletes it. Without one, putting back a block older than the table would
look like making a new one. For the same reason the rows are never pruned.

## Page mutations and the sidebar

`page_changes.py` page mutations never commit; routes own the transaction. Rename
rewrites every referencing block through `rename.py` and, with `allow_merge`,
merges by concatenating blocks. `DELETE /api/page/{title}` runs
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
derives from the server's history is charged to the batch's replay budget.
Each bound, its constant, where it is judged and what happens past it is a
row in the [contract](contracts/write-path.md#work-bounds-under-the-write-lock).

The text limits exist because export holds a whole block in memory and the
web tokenizer recurses once per nested run. The depth cap exists because the
page, block and journal reads answer 500 on an outline 255 levels deep:
pydantic-core's serialiser has a fixed recursion guard, so one bound on
writes protects every reader.

**A 400 is only ever over what the client sent.** A client's own text,
titles and placements are refused whole. Text and placement the server makes
for a batch (a replay, a stale unlink, a conflict header, a diverged delete's
copies) are never refused, because a 400 discards the client's whole offline
batch. Such text passes a limit only by copying a stored row that predates
the limits, or by the two backticks of an unlink's fence
([Stale batches](#stale-batches)).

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

### The replay budget

The budget is counted in characters. A block can hold millions of rewrite
rows, and without the budget a batch of tiny edits could hold the write lock
for minutes.

| Work | Charge |
|---|---|
| reading the rows from one base hash (`rewrite_log.rewrites_within`) | each row's old and new text in bytes, plus `ROW_CHARS`, sized before any text loads (`_CHARGED_REWRITES`) |
| an unlink | what the capped unlink can read (`unlink.unlink_reads`) |
| a rename | the text it scans plus the text it splices, since a longer title grows every link |
| the [rows](#replayed-rewrites) an op records for a step that changed its text (`replay_core._charged`) | each row's old and new text, plus `ROW_CHARS`; an inline row's new text is its copy |
| a move or delete of a large subtree, which rewrites or hashes every descendant | nothing |
| the event loads (`rewrite_log.load_events`, `rewrite_log.older_pages`), each at most once per batch | nothing; linear in the pages renamed and deleted since the batch's `seen_seq`, which the client sends |

The uncharged costs grow with stored data, and a batch can repeat them
([SECURITY.md § Known limitations](../SECURITY.md#known-limitations)).
Beyond its charge, no op's work may grow with the block's rows or a step's
titles. The docstrings of `replay_core._spent`, `replay_core._cached_step`
and `ops_apply.BatchReplay` say how each step and each row is charged once.
