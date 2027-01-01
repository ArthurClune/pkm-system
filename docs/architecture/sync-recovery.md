# Sync failure modes and recovery

This doc covers what each guard on the sync path does when a hop fails. The
normal path, including how a window is applied over pending edits, is in
[sync-and-offline.md](sync-and-offline.md). Every case and outcome the
property models encode sits under the same section names in
[contracts/sync-recovery.md](contracts/sync-recovery.md).

## Failure modes at a glance

| Failure | Response | Section |
|---|---|---|
| A replica write fails (`SQLITE_CANTOPEN`, `IOERR`, a dead worker) | The op is kept in the in-memory lane; only `ReplicaError.rejected` discards | [A local write fails](#a-local-write-fails) |
| Lane entries and durable rows are both waiting | `headPrecedes` orders them by batch identity | [The in-memory fallback lane](#the-in-memory-fallback-lane) |
| The OPFS file cannot be opened | Up to the attempt limit, then `unusable` for the session | [When the replica cannot be opened](#when-the-replica-cannot-be-opened) |
| The worker RPC breaks | `unreachable`: ops kept, barrier held; the next replica call sets mode `no-replica` | [Availability](#availability), [Replica mode](#replica-mode) |
| The replica opens, then fails every write | The offline banner names the unsent changes, and says which a reload would lose | [What the UI shows](#what-the-ui-shows) |
| The page goes with text the replica has not stored | A later page load puts it back from `localStorage` | [The copy on the device](#the-copy-on-the-device) |
| A window was read before an ack deleted its row | Refetched; `PullStarvedError` after the cap | [Windows and the pending queue](sync-and-offline.md#windows-and-the-pending-queue) |
| A pull or a first bootstrap keeps failing | Backoff; `stalled` after `STALL_AFTER_FAILURES` | [A pull that keeps failing](#a-pull-that-keeps-failing) |
| Two repairs or a recovery overlap | Each holds its own barrier owner and releases only that | [The recovery barrier](#the-recovery-barrier) |
| The server answers a terminal 4xx | Row poisoned, delivery paused, snapshot repair drops it | [A batch the server rejects](#a-batch-the-server-rejects) |
| Schema, generation, cursor, FK, title, corruption or repeated window failure | `reset` or `rebase` through `runRecovery` | [Rebootstrap triggers](#rebootstrap-triggers) |
| A rebuild meets page-level file damage, or `pending_ops` cannot be read | The file is replaced; the queue rides in the carry | [Reset, rebase and file replacement](#reset-rebase-and-file-replacement) |
| Pending rows change while recovery runs | Recovery aborts before anything is destroyed | [runRecovery](#runrecovery) |
| A recovery's snapshot download outlasts the lease, or goes silent | Progress renews the lease; a silent download is abandoned and frees the gate | [The recovery lease](#the-recovery-lease) |

## A local write fails

`opQueue` treats a failed replica RPC as a temporary local-persist failure
and keeps the op, unless the replica rejected the op itself
([contract](contracts/sync-recovery.md#a-local-write-fails)). The check is
that one-entry blocklist on `ReplicaError.rejected`, not the availability
type. A starved pool's `SQLITE_CANTOPEN` is neither `unusable`
nor `unreachable`, so a type check would let it reach `onDesync`, whose
repair (`outline/repairEpochs.ts`) wipes the active outline back to the
server's edit-less state. A full disk arrives the same way: the opfs-sahpool
VFS reports `QuotaExceededError` as a bare `SQLITE_IOERR`.

Kept ops join an ordered in-memory fallback lane.

### The in-memory fallback lane

Order between the lane and durable rows is decided by batch identity in one
predicate, `headPrecedes` (`sync/outbox.ts`)
([contract](contracts/sync-recovery.md#the-in-memory-fallback-lane)). Every
path that posts durable rows asks the queue first. A path that skips it can
post a move ahead of the create it depends on.

`opQueue.enqueue` sets the `follows` mark before the persist RPC, because a
reply that times out does not stop the worker storing the row later, and an
unmarked row would go ahead of the whole lane.

### The copy on the device

A page that goes takes its memory with it: the lane, every batch the replica
has not stored, and the draft being typed. A batch can wait there for long,
because the queue sends one only once the last is stored, and a replica that is
opening, or held by a recovery, stores nothing.

So the page keeps a copy of each in `localStorage`
(`sync/unstoredStore.ts`) until the replica or the server has it, and a later
page load puts back what a dead one left
([contract](contracts/sync-recovery.md#the-copy-on-the-device)). The write is
made as the text changes, not as the page goes. iOS kills an app it has frozen
without running any event, and a write to `localStorage` needs no worker.

**Holding a page load's Web Lock is the only licence to touch its entries.**
Each page load holds a lock named after its `clientId` for its whole life, and
the browser frees it however the page goes. That is how a dead page's text is
told from a live tab's. An entry is therefore never written before the
writer's own lock is granted. The browser can refuse the lock, or take it back,
and a page without it keeps nothing. It asks again when it is next shown and
not at once, since a browser that goes on refusing would be asked for ever.

Chromium restored a bare page that held a lock from its back/forward cache, and
loaded it afresh when another page had asked for the lock meanwhile.

| Rule | Why |
|---|---|
| A stored batch behind a lane entry keeps its entry | which of the two goes first is known only from `follows`, which dies with the page |
| A page load without a replica leaves the entries of one that had it | such a batch can build on rows that wait in that replica, which this page can neither see nor send. The text would reach the server before the line it is in |
| Entries go back in the order the edits were made, among the rows already stored | a stored batch can follow one that was only in the lane, so `putBackBatches` cannot append |
| A put-back batch keeps the guards it was made with, and `enqueueBatch` is not used | `enqueueBatch` fills a missing base hash from the replica's text, which can be newer than what the user saw. The server would then overwrite it with no conflict copy |
| A batch with no position of the replica's own generation goes out without `seen_seq` | a wrong position could make the server drop a good edit. The cost is that such a batch can bring back a page renamed or deleted since |
| Startup's put-back runs after the retained poison marks and before discovery | it gives stored rows new ids, and both name rows by id |
| Startup waits for the locks no longer than `CLAIM_LIMIT_MS` | every edit of this page load waits behind the put-back |

`createPutBackFlow` (`sync/putBackFlow.ts`) must give back each claim it does
not finish. A claim it forgot would keep that text from every other page load
for as long as this page lives. For the same reason a page load with no replica
does not ask for a lock whose entries it could only leave. The tab that was
reloaded would be refused it, and start without its own text.

A reload asks about a batch only when it has no entry: the storage was full or
refused, the browser has no Web Locks, or the page did not have its lock.
When it asks about a draft, a refused one included, is in
[contracts/frontend-editor.md § Drafts and commit points](contracts/frontend-editor.md#drafts-and-commit-points).
For a batch, `useUnloadGuard` asks unless `SyncSession.keepsUp`, which is true
for the moment every ordinary edit takes to be stored. That silence is a judgement, not a
promise. Chromium's worker stores a batch it has been sent even as the page
goes. WebKit can end the worker first, and a worker blocked for seconds can lose
a draft in any browser. The header of `sync/unloadGuard.ts` gives the guard's
limits, including the iOS standalone PWA, where it does not hold.

### Rows left in a replica that died

Once the replica is gone for the session, the lane goes out without the rows
stored before. Those wait for the next page load
([contract](contracts/sync-recovery.md#a-local-write-fails)). This order is an
accepted limit. Sending the rows from memory instead would change the order of
sending, for a death that no ordinary cause is known to bring about.

| Typed after the death, into | After the reload |
|---|---|
| an old line whose row waits | [the older text has the line](contracts/sync-recovery.md#an-older-text-that-lands-last) |
| a new line whose row waits | the older text has the line. The newer is on the day's note, since the server had no such block to edit |
| another new line | the line is kept |
| an old line whose row an earlier page load left | as the first row. The page showed the line without that row's text, so the newer text was typed onto what it had before |
| a new line whose row an earlier page load left | **the keys are lost**: the line leaves the page with the replica, and they are neither queued nor copied to the device |

In the last two the page is read from the server as the replica goes
(`forgetLeftoverWrites`), and the server has not had those rows. A page with a
row of this page load's own cannot be opened again before the reload
([why](frontend-editor.md#per-title-outline-sessions)).

## When the replica cannot be opened

Both failure paths are races between an outgoing worker and its replacement.
`openWithRetry` (`replica/openRetry.ts`) and `ensureMinimumCapacity`
(`replica/poolCapacity.ts`) hold the policies.

```mermaid
flowchart TD
    W([replica worker starts])
    B["attempt — up to the attempt limit, with backoff"]
    I["installOpfsSAHPoolVfs, once per worker<br/>(forceReinitIfPreviouslyFailed: true)"]
    C{"pool capacity ≥ MIN_POOL_CAPACITY?"}
    A["addCapacity up to MIN_POOL_CAPACITY<br/>(fresh random filenames)"]
    O["open /pkm-replica.sqlite3"]
    R{"SyncAccessHandle contention,<br/>and attempts left?"}
    OK([replica ready])
    X(["unusable — latched<br/>for the session"])
    W --> B --> I --> C
    C -->|"no: a sibling worker was<br/>mid-create, so capacity is 1"| A --> O
    C -->|yes| O
    O --> OK
    I -.->|throws| R
    A -.->|throws| R
    O -.->|throws| R
    R -->|yes| B
    R -->|no| X
```

`forceReinitIfPreviouslyFailed` must stay in `SAH_POOL_INSTALL_OPTIONS`, and
the top-up to `MIN_POOL_CAPACITY` must run before the open; the comments on
both constants say why. `MIN_POOL_CAPACITY` covers `PEAK_POOL_FILES`, the
most a [file replacement](#reset-rebase-and-file-replacement) holds.

### Availability

The worker decides `ReplicaAvailability` and latches it. `db()` in
`workerHandlers.ts` wraps the first `openDb()` failure in a
`ReplicaUnusableError`, and every later handler call throws it. The latch
lasts the worker's life, because lifting the barrier would start a drain
against a reopened, unexamined database. Only the `close` handler re-arms it,
and only `dispose()` sends `close`, just before it terminates the worker.

| `ReplicaAvailability` | Evidence | Keep the op? | May lift the barrier? |
|---|---|---|---|
| `unusable` | the worker's own `openDb()` failed (`unusable: true` on the wire) | yes | yes |
| `unreachable` | the RPC broke (`RpcLifecycleError`) | yes | no |

A broken RPC tells the client nothing about poisoned rows, so `unreachable`
never lifts the barrier. `availabilityOf()` (`replica/errors.ts`) turns the wire
boolean and the client-side error into one type. `isSessionFatal()` says
whether a consumer may latch it: yes for everything but a bare timeout.

### What the UI shows

`sync/syncState.ts` keeps one slot per source of trouble, and `shownProblem`
ranks them, so a problem behind another shows once what outranks it has gone.
The `replica-unusable` banner's action is Reload, not Retry, because the
failed open or dead worker is latched for the session.

A poison problem without its repair outranks an outline one, because its
Retry is what lifts `poison`. With the replica gone, a banner is kept only
while its action still works
([contract](contracts/sync-recovery.md#what-the-ui-shows)).

`OfflineIndicator.tsx` holds the wording of the `replica-unusable` banner,
which must stay true of unsent work. It tells the lane entries that a reload
loses (`unsentInMemory`) from those with
[a copy on the device](#the-copy-on-the-device) (`keptOnDevice`). Neither counts
a durable row, which survives a reload, nor a batch that waits for the replica,
which would flash the sentence at every edit.

## A pull that keeps failing

A failed pull, and a failed `start()` (init, schema recovery or the first
bootstrap), reach `noteFailure`, which retries whichever of the two is still
owed on one [backoff](contracts/sync-recovery.md#replica-mode). A first
bootstrap that fails with the socket up must not wait for the next reconnect,
which on a desktop can be hours away. One that failed offline is left to the
reconnect, and so waits with it behind a poison repair that fails again.

`isStallShaped` (`sync/syncFailures.ts`) decides whether a failure counts
towards `STALL_AFTER_FAILURES`:

| Failure | Counts? | Why |
|---|---|---|
| `ApiError`, `ReplicaError`, `PullStarvedError` | yes | the replica cannot make progress |
| `OfflineError`, a raw `fetch` rejection | no | the offline banner owns network-down |
| `StalledReadError` | no | the link went silent; the server refused nothing |
| anything `availabilityOf()` classifies | no | `stalled` would take editing from a session already known to have no replica |

`WINDOW_STRIKES` equals `STALL_AFTER_FAILURES` so that a window failing
identically rebases before the [`stalled`](#replica-mode) banner can show.

## Replica mode

`ReplicaState.mode` is what `computeEditability` and the offline gateway read
([contract](contracts/sync-recovery.md#replica-mode)). `sync/replicaMode.ts`
decides it, with the backoff retry; `replicaSync` runs the passes, judges
their errors and keeps the timer.

**A session-fatal error ends replica mode for the session.** A dead worker
leaves its RPC client terminal and a failed open is latched, so every later
call fails the same way. In a session that has a replica, `noteUnavailable` is
the one writer of `no-replica`, and no mode is reported after it. The queue's
latch sees only the queue's own calls, so `replicaSync` and `clientRuntime`
report the death at theirs.

## The recovery barrier

The queue delivers nothing while its barrier has a holder. **Each owner
releases only its own claim**, so one repair finishing never lifts a barrier
another still needs. Who claims and releases each `BarrierOwner`
(`sync/queueState.ts`), and which POSTs each holds back, is in the
[contract](contracts/sync-recovery.md#the-recovery-barrier).

A recovery's leased flush posts while `lane` holds. The claim only orders
the ordinary drain behind the outline repair, which touches the queue only
through `resume("lane")` and never cancels, rewrites or re-plans a queued
op. So a row's outcome is the same posted then or later; a repair that
changed queued ops would need the flush to stop for `lane` too. An acked
leased POST settles no ticket, so the repair still replays the write it covers.
`poison` stops the flush, because a rebase that posts nothing would replay
posted rows over its commit.

`OpQueue.onRelease` and `OpQueue.onBarrier` fire synchronously, so what the
banner last read is what the queue holds. The drain checks the barrier again
after each `nextBatch()` read, since a pause can land while the read waits on
the worker's gate.

### Calls that arrive during a run

`coalesce` (`sync/coalesce.ts`, whose header states the rule) serves the
single-flight sites in the table: a call that arrives during a run joins it
while the site's `joinable()` holds, and is otherwise owed one run.

| Site | A late call joins until | Then owed | Decided by |
|---|---|---|---|
| `start` (`replicaSync.ts`) | always: the run's own pull follows | nothing | `joinable: () => true` |
| `pull` (`replicaSync.ts`) | never: a pass may be past its fetch | a pass of its own | `joinable` omitted |
| reconnect completion (`reconnectFlow.ts`) | the resync decision | a completion of its own | `deciding` |
| poison repair (`clientRuntime.ts`) | the delete loop reads its targets | a repair, with the events merged | `deleting` |
| outline repair (`outlineRepair.ts`) | `onStable`: a later run read too early | a run, under the latest error | `stable` |

The flag that decides must flip in the same step as the read it guards, or
a call can still land between the read and the flip. A site whose calls can
be owed checks its owner is still live at the top of its run, because an
owed run can start after the session is disposed. `opQueue.drain` keeps its
own rule (`drainAgain`), because it reruns only on some outcomes and never
over an armed retry.

## A batch the server rejects

`isTerminalRejection` (`sync/rejection.ts`) decides at every delivery site
whether a failure means the batch itself is bad
([contract](contracts/sync-recovery.md#a-batch-the-server-rejects)). A batch
can meet a 400 its replica could not foresee, such as two devices' edits
stacking past the [depth cap](write-path.md#work-bounds-under-the-write-lock).
The repair then drops its valid ops with the deep one.

A poisoned row pauses delivery, and `clientRuntime.ts` runs
`rebaseAuthoritative`: a `rebase` with flush `"skip"` over a fresh snapshot,
then deletes the poisoned row by id. It never resets, which would drop the
valid rows behind the poisoned one, and never posts them first. It gets past a
damaged file by [file replacement](#reset-rebase-and-file-replacement).

Since it posts nothing, no normal flush may post past the poisoned row, or the
rebase would replay those rows over their commits:

| Guard | Where |
|---|---|
| `claimRejectedBatch` pauses `poison` synchronously, before the durable mark | `opQueue.ts` |
| A pull or a manual reset starts no recovery while `holds("poison")` | `replicaSync.ts` (`recoverInPass`, `resetLocalData`) |
| A preemptible flush asks `holds("poison")` before every POST it makes: each lane entry ahead of a leased batch, then the batch. The claim can land while any of them is out | `replicaSync.ts` (`flushLease`), `deliverLeased` |
| Startup repairs poisoned rows left by an earlier page load before `replicaSync.start()` | `clientRuntime.ts` |

`deliverLeased` cannot await the mark of a batch it saw rejected. The mark
passes the worker gate, which the run's own recovery lease holds, so it lands
once the run aborts.

A failed repair usually failed offline, so every socket connect retries it
too. A drain observed while connected does not, so a repair that fails
again waits for the next connect instead of looping.

Mark intents live in `localStorage` (`sync/poisonIntentStore.ts`,
`pkm.poison-mark-intents.v1`), so they survive an unopenable database.

## Rebootstraps

A rebootstrap rebuilds the replica from a server snapshot through
`runRecovery`.

### Rebootstrap triggers

Each trigger, what detects it and whether it takes a `reset` or a `rebase`
is a row in the [contract](contracts/sync-recovery.md#rebootstrap-triggers).
Corruption takes a `reset`, because a rebase would replay through the same
corrupt FTS index. The poison repair and the user's Reset local data also
rebootstrap.

Corruption that a first bootstrap meets is not a trigger, and that is intended.
`doStart` retries on the same file until the session is `stalled`, and then the
rebuild waits for the user to press Reset local data.

### runRecovery

`runRecovery` (`sync/replicaSync.ts`) is the single lifecycle behind every
rebootstrap:

```mermaid
flowchart TD
    P["queue.pause('recovery')"] --> AW{"awaitInFlightPull?"}
    AW -->|yes| WP["await the start and the pull in flight"] --> L
    AW -->|no| L
    subgraph G["worker gate held: every other replica call waits"]
        L["replica.prepareRecovery()<br/>pending rows fingerprinted<br/>deadline: call time + RECOVERY_LEASE_MS"]
        L --> F["flushLease: skip · preemptible · blocking<br/>each ack held as { id, batch_id, seq }<br/>progress renews the lease"]
        F --> S["GET /api/sync/snapshot<br/>progress renews the lease"]
        S --> C{"commitRecovery:<br/>lease live, pending rows unchanged?"}
        C -->|"yes, reset"| RB["rebuildOrReplaceFile"]
        C -->|"yes, rebase"| RS["rebaseOrReplaceFile<br/>acked rows deleted in the snapshot's transaction"]
    end
    X(["no renewal for RECOVERY_LEASE_MS:<br/>the worker frees the gate"]) -.-> G
    RB --> OK["adoptCursor(snapshot.seq)"]
    RS --> OK
    C -.->|no| AB["abortRecovery(token), rethrow"]
    F -.->|"throws, or a renewal was refused"| AB
    S -.->|"SNAPSHOT_STALL_MS of silence,<br/>throws, or a renewal was refused"| AB
    OK --> R["finally: queue.resume('recovery')"]
    AB --> R
```

| `RecoveryOptions` | schema / feed recovery | poison repair | manual reset |
|---|---|---|---|
| `flush` | `"preemptible"`: abandon if a poison mark claims recovery | `"skip"`: never post valid rows ahead of a refused batch | `"blocking"`: a failed flush raises `ResetBlockedError`, unless the lease was lost, since discarding the queue would not win it back, or a poison claim landed, which refuses as "rejected-batch repair in progress"; `"skip"` if the user discards pending changes |
| `reportReplicaFailure` | yes, mode `recovery-failed` | no | no |
| `awaitInFlightPull` | no | yes | yes |
| `forceReadyOnSuccess` | no | no | yes |

These guards keep a recovery from destroying an edit enqueued while it runs:

| Guard | Where |
|---|---|
| A worker-owned FIFO recovery gate that every database-mutating RPC passes, so no enqueue lands mid-rebuild. A lease that expires frees the gate, and its commit is refused | `recoveryLease.ts` |
| `prepareRecovery` fingerprints the durable pending rows; `commitRecovery` re-reads them before the destructive step and aborts if they changed | `workerHandlers.ts` |

A pull in flight must finish before the database is torn down, or its stale
window lands after the snapshot and moves the cursor back. Feed recovery cannot
await it, since `pullLoop` calls it from inside that pull; it runs through
`recover()`, which turns a `rebase` failing on fresh corruption into a
`reset`.

A reset tells the queue which rows it dropped (`settleDiscarded`), because the
queue takes any other row that goes missing for one the server has. Whoever
waits on a discarded write takes the change back without a message: the user
asked for the discard ([contract](contracts/sync-recovery.md#reset-rebase-and-file-replacement)).

**Within a session, a rebase never replays a batch its flush got an ack for.**
The server's result can differ from the wire op. The next pull starts at the
snapshot's seq, so nothing would correct a replay of the wire text.
`flushBatches` holds each ack in `heldAcks` (`replicaSync.ts`), across runs
until a commit takes them. `splitAckedRows` (`replica/ackedRows.ts`) deletes
the matching rows in the snapshot's transaction. Held acks are memory only, so
after a reload the rows replay once and the stored ack deletes them.

### The recovery lease

The lease bounds the gate span in the diagram above
([contract](contracts/sync-recovery.md#the-recovery-lease)). The header of
`replica/recoveryLease.ts` draws its states.

**The lease is renewed on progress, never on a timer.** A flush POST that
hangs is never aborted, so a heartbeat would hold the gate for as long as the
hung POST lasts.

A client abandons a stalled snapshot download within the lease, so a live
client gives the gate back before the worker has to. `replicaSync.test.ts`
pins that inequality, and `recoveryLease.props.test.ts` holds the lease call
cases.

An edit made during the gate span waits behind it. Its enqueue times out into
the [in-memory lane](#the-in-memory-fallback-lane), which the `recovery`
barrier also holds, so until the gate frees the page's memory and its
[copy on the device](#the-copy-on-the-device) are all that hold the edit.

### Reset, rebase and file replacement

A `reset` rebuilds the tables inside the file in one transaction. Damage to
the file itself survives that, so a corruption error replaces the file. A
`rebase` meets the same damage when its snapshot deletes rows, and takes the
same escape but keeps the queue. Each damage and its escape is a row in the
[contract](contracts/sync-recovery.md#reset-rebase-and-file-replacement).

**The carry commits before the damaged file is unlinked.** It keeps each
row's id and `poisoned` mark, because the runtime deletes the poisoned row
by id afterwards. It is discarded as soon as the new file has imported its
rows, because a carry kept past a failed snapshot would later bring back
batches acked since. Every replacement that keeps the queue goes through
`moveQueue` (`replica/workerHandlers.ts`), and `queueMove.test.ts` stops it at
each step.

Adoption of a leftover carry comes first in every queue handler, because
otherwise an edit reaching a restarted worker would take the carried ids, and
the by-id import would drop those rows. The recovery internals skip it,
because mid-replacement the carry is the rows' only copy.
`adoptLeftoverCarry`'s docstring covers adoption's failure cases.

An unreadable queue takes the same escape, because without it init,
`prepareRecovery` and the drain's `nextBatch` fail on every page load, and
neither Reset local data nor the lane gets past them.

Corruption must reach `isCorruptionError` with its own message, so
`wrapSqlite`'s `transaction` and `rollbackToSavepoint` (`replica/db.ts`) raise
the original error when SQLite has already rolled back. A masked message
looks like an unappliable window, which triggers a rebase over the same
damaged file.
