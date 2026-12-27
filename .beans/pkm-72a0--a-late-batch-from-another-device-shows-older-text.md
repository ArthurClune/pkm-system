---
# pkm-72a0
title: A late batch from another device shows older text until the page is next read
status: todo
type: bug
priority: deferred
created_at: 2026-12-24T05:28:23Z
updated_at: 2026-12-27T12:05:46Z
---

## Symptom

A page is open. Another device's edit to a block is committed, then this device's edit to it is delivered and the page is read. The other device's batch arrives after that, and the block shows its older text until the next read. Editing it then sends the hash of the older text, so the server should keep a conflict copy (from the code). Nothing typed is lost. Reproduced against a fake server.

## Cause

A batch carries nothing that says whether a read already has it, so an open page applies it again.

## Checklist

- [ ] Give page payloads and batches a common sequence, and skip a batch the read already has
- [ ] docs/architecture/frontend-editor.md, and drop the exception for this order from the page-read property suite


## Decision

Deferred by Arthur on 2026-12-27. It is rare: the batch has to be slower than
two round trips from the same device. The harm is an older text until the next
read and one spare conflict copy, while a wrong skip would hide another
device's real edit. It has been reproduced only against a fake server. Take it
up if a block is seen going back to older text while two devices are in use.

The design below is ready to build from. It was read against commit 6b0767b3,
so check the names first. Building it needs Arthur to accept higher perf
baselines on page and journal reads. The brief flash of older text while this
device's own write is still sending is out of scope: it puts itself right.

## Design

Marks: **[code]** read in the code. **[ran]** run in a scratch script against
the outline reducer or a patched copy of it. **[infer]** worked out, not
tested.

### The bad order

```mermaid
sequenceDiagram
    participant T as Other device
    participant S as Server
    participant P as This page
    T->>S: edit block X to "theirs"
    S->>S: commit, seq 10
    S--)P: batch 10, held up on the socket
    P->>S: edit block X to "mine"
    S->>S: commit, seq 11
    S-->>P: ack
    P->>S: read the page
    S-->>P: "mine" (holds everything up to 11)
    Note over P: shows "mine"
    S--)P: batch 10 arrives now
    Note over P: today: shows "theirs", and asks for no read<br/>with the fix: 10 is not above 11, so it is skipped
```

### What happens today

#### How content reaches an open outline

All of these end in `transitionOutline` (`outline/outlineState.ts`). [code]

| Way in | Path | Sequence it carries |
|---|---|---|
| A view's page read | `useOutlinePageLoad` → `readPage` → `GET /api/page/{title}` → `authoritative` | none |
| A read the session starts (after a write settles, or when the tree may lack something) | `requestAuthoritative` → `loadOutlineBlocks` | none |
| The journal | `GET /api/journal` → `captureActiveOutlineReads().receive` | none |
| The replica, while a write waits | `replicaGet` → `localApi/pages.ts` `pagePayload` | none. The replica has a `cursor`, but does not send it |
| The replica, standing in for the server when offline or after a failed fetch | `apiFetch` → `localFetch` | none, and nothing says the replica answered |
| Another device's batch | `OpsFrame` → `session.onBatch` → `hearRemote` → `remote-ops` | none: only `client_id`, `ts`, `ops`. The nudge just after it has a `seq` |
| A resync | `resyncGeneration` bumps, then one of the reads above | none: it is a counter |
| The outline repair | `repairRead` → `authoritative-repair` | none |
| This device's own write | `applyLocal` → `local-ops`, before it is sent | the ack has `seq`. It goes to the queue and replica, and never reaches the outline |
| Undo and redo | `undoManager` sends an ordinary local write | as above |
| A drag's result | `applyOptimistic` → `local-tree` | none |
| A missing daily page | `substituteMissingDaily` gives an empty page | none |

#### Can an existing sequence serve?

Yes: `changes.seq`.

- **It follows commit order.** Triggers write a row for every change to `blocks`, `pages` and `sidebar_entries`. SQLite has one writer at a time and the column is `AUTOINCREMENT`. So a read that sees number N sees every commit numbered N or lower. [code]
- **A batch's number is already worked out.** `post_ops` reads `latest_seq(db)` inside the batch's own transaction, for the ack. It does not put it on the `OpsFrame`. [code]
- **A page read is not one snapshot today.** `get_page` and `get_journal` run several separate SELECTs with no transaction. The sync routes do use `read_txn`. So a number added to a page read needs `read_txn` too, or it could claim a batch the blocks lack. [code]
- **It restarts lower after a restore.** `pkm.backup.restore` says so in its own comment, and mints a new `db_generation` for that reason. The rule below has to allow for it. [code]

#### Which orders go wrong

"Theirs" is 10 and "mine" is 11 throughout.

| When batch 10 arrives | Result today | |
|---|---|---|
| After the read that has 11 is on screen | Older text, and no read is asked for. **This is the bug** | [ran] |
| The same, but the batch is a move | Order looks right, but the hidden order keys drift from the server's. A new line put between two blocks can then land one place too low | keys [ran], landing place [infer] |
| While my write still waits | Older text for a moment. The read after the ack puts it right | [ran] |
| After the ack, while the read is out | Older text for a moment. The read is refused as out of date and asked for again | [ran] |
| Before any outline is mounted on the read | Not applied; the page is read again | [code] |
| Theirs is 11 and mine is 10 | Theirs is newer, so showing it is right | [infer] |
| Two batches from other devices, both already in the read | The first shows old text, the second puts it right | [ran] |

So lasting wrong **text** needs a newer write that will not follow on the socket. That is this device's own write, whose echo it drops, or a rename or delete, which sends only a nudge.

### Recommended design

#### The rule

An outline remembers `holds`: the number its last adopted read gave, or nothing.

> **Skip a batch only when the tree is `current`, both numbers are known, and the batch's number is not above `holds`. Otherwise do what is done today.**

This cannot skip a batch the page lacks, because of five supporting rules:

1. **`holds` comes only from the answer that was adopted.** It is replaced on each adoption, never raised by a batch, an ack or a nudge. An answer with no number clears it.
2. **The server takes the number and the blocks from one snapshot.**
3. **The replica gives no number.** Its cursor is not a safe claim: while it is catching up it holds back block deletes until the last window (`deferred_block_tombstones`). It also does not need one. While connected, a page is read from it on purpose only when a write waits, and the read after that write settles goes to the server.
4. **A skipped batch is still noted as heard.** If a read is out and its answer has no number, or a lower one, the page treats the batch as missing and reads again. This covers a server read that failed and was quietly answered by an older replica.
5. **`holds` is cleared when the socket connects.** After a restore, numbers start lower, and an old `holds` would skip real batches. I reproduced that wrong skip in the patched copy, and clearing it cures it. [ran] A page or journal day rereads after a restore, but a sidebar panel does not answer a resync, so the reread alone is not enough. Clearing costs nothing in practice: a batch heard on a new connection was committed after that connection opened, so an earlier read cannot hold it. [infer]

One existing check gets sharper with the same comparison. `lacksBatch` asks whether an answer may lack a batch heard while it was out. It would leave out batches the answer's number covers. That avoids a needless reread, and never adds one.

#### The harder cases

| Case | What happens |
|---|---|
| A batch that touches several pages | Each page's session compares it with its own `holds`. One may skip it while another applies it |
| A block moved between pages | The same. The page that lacks the move still finds an unknown block and reads again |
| A page read from the replica | No number, so nothing is skipped. Today's behaviour |
| Rename or delete | Both advance the sequence, so a later read's number covers them and any batch before them. A late "create" can no longer put a ghost block on a page that was deleted, made again and read |
| A page the missing-page rule made up | No number, so nothing is skipped |
| The outline repair | Its answer sets `holds` like any other. Waiting writes are replayed on top as now. A skip moves no revision, so it cannot send the repair round again |
| A reset or rebase of the replica | These change the replica, not the open tree. The resync that follows reads again |
| The in-memory lane | It holds only this device's own writes. They are never skipped, because the rule looks only at other devices' batches |
| A batch that changed no rows | Its number equals the one before it. A read with that number skips it, and nothing is lost |

**Not cured:** the moment while your own write is still sending. Their older text can still show until your write settles. It cures itself, and the outline cannot know your write's number before the ack.

#### On the wire

| Message | New field | Value |
|---|---|---|
| `OpsFrame` (websocket) | `seq` | the number already computed in `post_ops`, the same as the ack's |
| `PagePayload` | `seq`, optional | `latest_seq` from the read's own snapshot |
| `JournalPayload` | `seq`, optional, once for all days | the same |

The page and journal fields are `SyncSeq | None = None`, like `OpsAck.seq`. The `pkm` command line parses `PagePayload` too, so a required field would break a newer command line against an older server. `pkm get --json` would print one more key.

| Pairing | Result |
|---|---|
| Old app, new server | Works as today. The old app tells the frames apart by `type` and `ops`, and does not check page payloads for extra fields [code] |
| New app, old server | No numbers, so nothing is skipped [ran, in the patched copy] |

The service worker does not cache `/api`, so it cannot serve an old page payload. [code]

#### Where the code changes

| Side | Files |
|---|---|
| Server | `notify.py`, `routes_ops.py`, `contracts/responses.py`, `routes_pages.py` (put the reads after the page row in `read_txn`; creating today's page stays outside it) |
| Web, the rule | `outline/outlineState.ts`: `holds`, the skip, `lacksBatch`, and a `reconnected` event |
| Web, passing it along | `sync/wire.ts`, `outlineSessions.ts`, `loadOutlineBlocks.ts` (returns blocks and number), `useOutlinePageLoad.ts`, `Journal.tsx`, `undoManager.ts` (takes the blocks from that), `session.ts` and `SyncProvider.tsx` (the reconnect call) |
| Generated | `openapi.json`, `types.d.ts`, `shim_parity.json`. The parity dump must leave `seq` out, since the replica gives none on purpose |

In the patched copy, the rule itself came to 23 changed or added lines. The rest is plumbing.

### What it costs

| Count | Change |
|---|---|
| `statements` on page and journal reads | Rises by three as the gate counts: `BEGIN`, the `MAX(seq)` query and `ROLLBACK`. I confirmed on a scratch database that all three are traced |
| `full_scans`, `index_scans` | No change expected. SQLite plans the query as a `SEARCH` [ran] |
| `bytes` on the same reads | Rises by one small field |
| `api_bytes` in the browser's cold-start scenario | Rises by the same field, if that scenario's reads include a page or the journal [infer] |
| Statements on `POST /api/ops` | No change |
| Page reads by the app | None added; a few fewer |
| Renders | None added. A skipped batch publishes nothing |

The affected backend scenarios are the five `page/*` and two `journal/*`. I have not run the gate.

### Alternatives

**A. Do nothing.** Keep the exception in the property suite and the sentence in `frontend-editor.md`. Reasonable if you have never seen this. The cost is a known hole in a rule that is otherwise checked, and a spare conflict copy now and then.

**B. Client only: read again.** When a batch concerns a page this tab has written to, apply it and then read the page again. No wire change, and it can never lose a batch. But it repairs the bug rather than preventing it: the older text still flashes up, a focused block with no unsaved typing takes that text, and an edit in that moment still makes the conflict copy. It also costs a full page read for every batch while two devices share a page. This is the one to pick if you want no server change.

**C. Client only: infer the numbers.** The nudge after each batch gives an upper bound for the batch, and the acks this tab has seen give a lower bound for a read. That is enough in principle. But each batch must be held until its nudge comes. It is also unsafe unless the app knows who answered: a failed server read answered by an older replica would be credited with a number it does not have, and a real edit would be skipped. A field that says it outright is smaller and safer.

**Not considered further: comparing times.** A batch has `ts` and a block has `updated_at`, but the outline also stamps `updated_at` from this device's clock. A clock that runs fast would skip real edits.

### Contracts, checks and docs

**Contract rows**, in `contracts/frontend-editor.md` § Per-title outline sessions:

| Row | Change |
|---|---|
| the tree is `current`, and its read's number is at or above the batch's | new: not applied, but counts as heard by the reads that are out |
| either number is unknown | new: as the rows below |
| another device's batch that concerns the page was heard since | add: unless the answer's number covers it |
| the same case in the repair table | add the same |
| the socket connects | new: the tree's number is forgotten, because a restored server numbers from lower |

**Docs.**
- `frontend-editor.md`: replace the paragraph that begins "A batch does not say whether a read has it".
- `write-path.md` § Post-commit nudges: the echo carries its commit's number.
- `backend.md`: the page and journal rows of the API table.

**The page-read property** (`props/outline/pageRead*`):
- The model server counts commits. Batches and server answers carry the count; replica answers carry none.
- **Drop the exception.** It is the `if (shown && this.live) continue` line in `hear()`, with the header sentence "The one order left out". `shown` is also used to decide when the page agrees with the server again, so that test moves to the numbers.
- Replica answers still allow a batch to be applied twice until the write settles. I expect the suite to accept that, because it leaves out blocks a waiting write touched. If it does not, the exception should shrink to replica reads, with its reason, and not come back whole. [infer]
- New reach label with a floor: a batch that comes after the read that has it is on screen.
- New mutants: the skip is off; the skip is one too eager, so a batch the page lacks is dropped.

**Other tests.**
- Reducer: each new row, plus equal numbers, a missing number on either side, an older answer after a skip, and a restart from lower numbers.
- Server: the frame's `seq` equals the ack's; a write committed between the number and the blocks reaches neither.
- Browser: hold the websocket with `routeWebSocket`, as `e2e/first-read.spec.ts` already does, and play the bad order.

### Order of building

| Step | What it proves |
|---|---|
| 1. The browser spec, and the property with its exception removed. Both should fail | The bug is real against the real server, not only the fake one. If the spec cannot be made to fail, stop and close the bean |
| 2. Server fields, `read_txn`, regenerated files | The number and the blocks agree; the current app still works against it |
| 3. The rule in `outlineState.ts`, with its unit tests | Every row, with no plumbing in the way |
| 4. The plumbing | The browser spec passes |
| 5. The property's label, floor and mutants | The rule holds in random orders, and the suite can catch it breaking |
| 6. Docs, `pnpm verify`, `proptest/check.sh`, then `perf/check.sh` | The perf table goes to Arthur before any baseline changes |

### Risks

- **A wrong skip hides another device's edit.** This is the one that matters. The five supporting rules are there for it, and the "one too eager" mutant tests it.
- **Someone later gives the replica's answer its cursor.** It looks like an obvious tidy-up and would be unsafe. The contract row and a comment at the shim should say why.
- **`read_txn` around page reads.** It holds a read snapshot for the length of the read. In WAL mode that does not block writers. [infer]
