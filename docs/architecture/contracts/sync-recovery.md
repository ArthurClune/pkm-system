# Contract: sync recovery

What each guard on the web sync path does when a hop fails, case by case.
`web/src/props/sync/queueModel.ts`, `web/src/props/sync/bannerModel.ts`, the
sync oracle's order, mode and lease checks (`oracle.ts`, `conflictNoise.ts`,
`settle.ts`), the unstored-text property's rules (`unstoredHarness.ts`,
`namedDelete.ts`), `web/src/sync/replicaMode.props.test.ts`,
`web/src/replica/recoveryLease.props.test.ts` and
`web/src/replica/queueUnreadable.props.test.ts` are written from this file
and never from the code, so a change in behaviour edits the row here and the
model together. Each section's principle, and why it holds, is in
[sync-recovery.md](../sync-recovery.md) under the same section name; a
reason that belongs to one row sits in that row.

## A local write fails

| A replica RPC fails with | `opQueue` |
|---|---|
| `ReplicaError.rejected`: the replica rejected the op itself | discards the op |
| anything else, a starved pool's `SQLITE_CANTOPEN` and a full disk's bare `SQLITE_IOERR` included | keeps the op in the ordered [in-memory fallback lane](#the-in-memory-fallback-lane) |

Once `noteReplicaFailure` latches a non-null `availability` from
session-fatal evidence:

| What | Then |
|---|---|
| the drain | stops calling `nextBatch()` and delivers only the lane |
| durable rows persisted before the latch | wait for a later session, so they reach the server after newer lane ops |
| a deferred op | still carries its base hash, so it lands as a conflict or a [missing target](../sync-and-offline.md#missing-and-overtaken-targets). A newer edit that left the line as the op expects it is the exception in [An older text that lands last](#an-older-text-that-lands-last) |

## The in-memory fallback lane

The lane drains under the same connectivity, backoff and recovery-barrier
policy as durable rows. `headPrecedes` (`sync/outbox.ts`) orders the two:

| Durable batch | Goes |
|---|---|
| enqueued while the lane held entries (a mark in `follows`) | after every lane entry appended before it |
| any other row: a previous session's, the shim's `create_page` | ahead of the lane |
| none left (`nextBatch()` returns null) | the lane goes |

| Situation | Outcome |
|---|---|
| any path that posts durable rows | asks the queue first; the recovery flush does through `OpQueue.deliverLeased`, posting the lane entries a batch follows ahead of it |
| `opQueue.enqueue` | mints the `batch_id` and sets the `follows` mark before the persist RPC |
| a persist reply is lost | the durable row and its lane copy share one id, and whichever arrives second replays, since `batch_replay_hash` leaves out the fields the worker fills ([write-path.md § Planning](../write-path.md#planning), Idempotency) |
| a queue call to the replica times out | each one sent before it has been answered or has timed out, because they all have the one default limit of `createRpcClient`. A `nextBatch()` with a longer limit could answer "none left" from before a [put-back](#putting-it-back) that timed out, and the lane would go ahead of the batches it stored |
| a lane copy posts, one [put back](#putting-it-back) included | without `seen_seq`, so it is never treated as stale |
| a terminal 4xx on a lane entry | discards it and runs `onDesync`'s outline repair (`sync/outlineRepair.ts`) |
| the page goes, by a reload or a kill | the lane goes with it, and so does every batch the replica has not stored. What has [a copy on the device](#the-copy-on-the-device) is put back by a later page load |

## The copy on the device

An entry is the copy in `localStorage` of one batch or one draft, under the
name of the page load that made it (`entryKey` in `sync/unstoredCore.ts`). The
rows for a draft's entry while its page lives are in
[contracts/frontend-editor.md § Drafts and commit points](frontend-editor.md#drafts-and-commit-points).

| A batch | Its entry |
|---|---|
| enqueued | written before `enqueue` returns |
| over a text limit | none is written |
| enqueued before the page's own lock is granted, or when the write fails | none, and it is not tried again |
| enqueued after the browser refused the page its lock or took it back | the same. The page asks for the lock again each time it is shown (`onShown`), unless it is still waiting for an answer, and what is enqueued once it has the lock gets an entry |
| stored, with no mark in `follows` | removed |
| stored behind a lane entry (a mark in `follows`) | stays until the mark goes: the lane is empty, or the batch itself is delivered, refused or gone from the replica |
| in the lane | stays until the server acks or refuses it |
| refused by the replica | removed |
| its stored row dropped by Reset local data | removed; a lane entry's stays |
| held by a queue that is disposed | stays, unless the batch is stored or acked after all |

A batch is at risk (`OpQueue.atRisk`) while a reload would lose something of it.
One with an entry never is. One without counts as having none even while its
draft's entry stands in for it:

| A batch with no entry | At risk |
|---|---|
| enqueued, its persist not finished, the replica still opening included | yes |
| in the lane | until it is acked or discarded |
| in the lane after a lost persist reply, its row stored | yes until the lane copy is answered, though a reload would lose nothing |
| stored behind a lane entry | until its mark goes, since that entry would be put back after it |
| stored otherwise, delivered or not | no |
| refused by the replica or over a text limit | no |

A batch waits (`OpQueue.waiting`) until the replica has stored or refused it, and
while it is in the lane, with an entry or without.

`useUnloadGuard` (`sync/unloadGuard.ts`) is attached exactly while a batch is
at risk. Attached, it asks unless the session keeps up
(`SyncSession.keepsUp`), which counts every batch that waits:

| At a reload, a batch at risk | The browser asks |
|---|---|
| `ReplicaState.mode` is not `ready` | yes |
| the lane holds an entry | yes |
| a recovery holds the replica (the `recovery` claim), though the mode is `ready` | yes |
| `poison` is held and `recovery` is not, as after a failed repair | as if it were not held: the replica stores as usual |
| two or more batches wait for the replica | yes |
| one batch waits, for `KEEPS_UP_MS` or longer | yes |
| one batch waits, for less | no |

### Putting it back

A page load's entries are claimed together, with its lock:

| The page load that made them | Its entries |
|---|---|
| gone, its lock granted within `CLAIM_LIMIT_MS` of this one's startup | put back at startup: once the retained poison marks have succeeded or failed, before poison discovery and the first drain, and ahead of every edit made once `SyncSession.startup` has begun |
| gone, its lock granted later | put back then, behind the edits already made here ([an older text that lands last](#an-older-text-that-lands-last)), and not while `startup`, `poison` or `recovery` is held |
| two of them, each granted later | put back one after the other, in no set order: one that is in line when `startup`, `poison` or `recovery` is claimed waits again, and the other may go first ([the same](#an-older-text-that-lands-last)) |
| alive, with its lock | untouched |
| alive, the browser having taken its lock back | claimed as if it were gone. What it keeps once it has the lock again is claimed in its turn when that is free, unless this page load left one of its entries |
| made any of them with a replica (`EntryBase.replica`), and this one's is `unusable` | all left |
| the same, and this page load knows that already (`noReplica`) | it neither asks for the lock nor stays in line for it. It asks once none of the entries there is marked as made with a replica |
| made them all without one, and this one's is `unusable` | put in the lane |
| any, and the replica's `putBack` fails otherwise or times out | all left, for a later page load to try again. Its batches then land behind the edits made since, and behind the rows stored behind them if those were sent meanwhile ([the same](#an-older-text-that-lands-last)). The batch ids keep what was stored from being stored twice |
| any, and the worker stores them after that time-out | all left, and their rows go out ahead of the edits that follow the call |
| any, and the session ends first | all left |

`EntryBase.replica` is true until the page's queue finds its replica `unusable`,
which re-marks the entries it has. So a page killed while its replica was still
opening, or one whose replica was only `unreachable`, counts as made with one.

The lock goes back once the last of the entries is removed or left. One in the
lane, or a refused draft whose notice is up, holds it until then. So does a late
claim that waits for `startup`, `poison` or `recovery` to be released, and no
other page load can take that text meanwhile. A claim that is all left gives the
lock back at once, whatever holds the queue.

`planPutBack` puts all the claims of one call in one list: the batches in the
order they were made, then the drafts in theirs.

| Entry | What is put back |
|---|---|
| a batch | its ops as enqueued, under its `batch_id` |
| a draft that a claimed batch names (`takesIn`) | nothing, and the entry is removed |
| a draft whose text is its base | the same |
| a draft linking to a title the server refuses | nothing. `DroppedDraftNotice` shows it, and the entry stays until that is dismissed |
| any other draft | the op its flush would have sent, under the draft's own id |
| one that does not parse, or is of another version | nothing, and it is left where it is |

`putBackBatches` (`replica/putBack.ts`) stores the list in one transaction:

| A batch | In the replica |
|---|---|
| has a row in `pending_ops` | keeps it, and marks the place of those before it |
| has no row | goes before the first row known to come after it, else at the end. The rows behind it get new ids |
| was acked since the last window (`ackedInLog`) | is not stored again, though a row stored behind it still places those before it |
| has an op with no base hash | keeps it so |
| goes ahead of one the server turns out to have | is rewound together with that one, whose pre-images hold its effect (`rewind`, `replica/rewind.ts`). A window short of the head that names the other replays it before its own rows and before every batch still pending, then deletes its row (`freezeApplied`). Several such go in queue order |
| is named by a window short of the head, with a `seq` at or before the cursor the window starts from | is not replayed (`appliedPendingRows`, `toReplay`), so the rows of earlier windows show. One with a later `seq`, or none, is, whether the window has its rows or not |
| the same, and it deletes a block | is not replayed either. Where the window with the block's tombstone was short of the head ([block tombstones](sync-and-offline.md#block-tombstones)), and no window has reached the head since, the block shows again until the head, as if the batch had never been put back. Else it stays gone |
| deletes a block, and is replayed so by a window that lacks the row of a line which another device had moved out of it | takes that line with the block, as the replica has it. The line is missing until the window with its row, or, for a line that only moved along with a block above it, until the head. The replica cannot tell it from a line the server deleted with the block, and to hold the delete back would show every deleted block until the head |
| has a row that the drain had read before a late put-back | is posted first, and may be posted once more under its new row id |

| A row known to come after a batch | How |
|---|---|
| that of a batch later in the list, but for a draft's | the list is in the order made. A draft is last in it, and may have been given its row before the others were made |
| one stored behind that batch, or behind a batch later in the list | `enqueue` names the last lane entry that has a copy (`ahead`), and the worker keeps the pair in `sync_client_meta` (`pending_follows`) with the row. It is needed when the row's own batch has no entry |

| A batch put back | Posts |
|---|---|
| into the replica, its position (`EntryBase.seen`) of the replica's generation | with that `seen_seq` |
| into the replica, with no position or one of another generation | without `seen_seq`, so it counts as current, and can bring back a page renamed or deleted since |
| into the lane | the same |

| A batch put back | Its entry goes | It shows |
|---|---|---|
| into the replica at startup | once stored | as a leftover of an earlier page load (`adoptLeftovers`) |
| into the replica later | once stored | at once where the views read the replica, as they do offline: they refetch once it is stored. Else once delivered, by a pull and a refetch |
| into the lane | once acked or refused | once delivered, by a pull and a refetch |

#### An older text that lands last

Both texts reach the server, and the older one takes the line:

| The newer edit had left the line with | The newer text |
|---|---|
| any other text than the older one started from | is in a conflict copy ([write-path](write-path.md#conflicts)) |
| the text that the older one started from | has no conflict copy, since the older finds the base it expects |

### What the copy does not cover

| Case | Outcome |
|---|---|
| The page is killed with text that has no entry: the storage was full, the browser has no Web Locks, or the page did not have its own lock | A batch the replica had not stored is lost, unless its draft's entry stands in for it. A draft comes back as its entry last held it, if it had one |
| A page has an unsent batch with no entry, whether for want of room or of its lock, then one with an entry. It loses its lock and lives on. Another tab takes the second and sends it before the first goes | [An older text that lands last](#an-older-text-that-lands-last) |
| A page loses its lock with a draft open and lives on. Another tab puts the draft back, and the page sends the same line itself | Both land, under two ids. If the page's batch is first, [the older text lands last](#an-older-text-that-lands-last) |
| The same, and the line is then put back to the text the draft started from | The page sends nothing, so the draft's text, undone on the page, ends on the line |
| This page load gets no usable replica | It leaves the entries of one that had a replica, so their text does not show until a page load that has one |
| The replica's file is damaged and replaced between a batch with no entry being stored behind the lane and the put-back | The rows move to the new file, the `pending_follows` pairs do not. The lane's batches go behind that row, and an older text can win the line |
| The device or the browser's storage process dies just after a write | The browser may not have put that write on disk |

The rest need a draft's entry that stands in for its batch's, because the
storage was full at the flush. The app is then killed in one of two states:

- the batch is stored, and the entry not yet removed;
- the batch's write to the replica failed, so it was never stored, and a later
  batch was stored with no entry of its own.

The draft is put back under an id of its own, after every batch:

| The line by then | Outcome |
|---|---|
| still holds the draft's text | the second send changes nothing |
| holds a newer text | the line shows the older text, and the newer is in a conflict copy |
| holds a newer edit that had put it back to the text the draft started from | the older text applies, with no conflict copy |
| was split or deleted by the batch | words can show twice |

The rule that removes a stand-in looks one step back only. Of three texts
flushed in one line, the first two with no room and the third with room, the
third is put back and then the first. The line shows the first, and the third is
in a conflict copy.

## What the UI shows

`SyncState` (`sync/syncState.ts`) has a slot per source: `poison`, `outline`,
`gone` and `stall`. `shownProblem` ranks them in that order.

| Problems at once, replica present | Shown | Reason |
|---|---|---|
| a poison problem without its repair, and an outline problem | the poison problem; the outline problem waits in `outline` | |
| an outline problem without its repair is shown, and a batch's repair succeeds | the outline problem, never the `repaired` notice | the notice asks for nothing, and the outline problem's Retry must stay in reach |
| a `repaired` notice of either kind is shown, and a problem of the other kind begins, in any phase | the new problem; the notice is gone. If the new one cannot show (its repair needs a replica that is gone), so is the notice | a notice asks for nothing |
| an outline repair succeeds behind a poison problem without its repair | the poison problem; the outline's `repaired` notice waits, and goes if the batch's own `repaired` notice comes | one notice at a time |
| a poison problem in any phase, `repaired` included, and a stalled replica, in either order | the poison problem | the stall report is a background one, made again at each failed retry while online (`noteFailure` in `replicaSync.ts`) |
| an outline problem and a stalled replica | the outline problem | the same background stall report |
| a poison problem ends to nothing (a failed mark discarded, a discovery cleared) while the replica is still stalled | `replica-stalled`, idle, with the error in `SyncState.stalled` (`stallBehind`) | the poison problem only outranked the stall, which is still true |
| a `repaired` notice, poison or outline, dismissed while the replica is still stalled | the same (`dismiss`) | the same |
| a `blocked` or `failed` reset outcome dismissed | nothing, until the next stall report, or the end of a later poison or outline problem while the replica is still stalled, brings `replica-stalled` back idle | the user has acknowledged that outcome; the stall is still true, and showing it is the safe side |
| a reset `running`, `blocked` or `failed`, and a poison or outline problem begins | that problem; when it ends while the replica is still stalled, `replica-stalled` idle | the user may start another reset |
| a reset ends `blocked` or `failed` with no poison or outline problem shown | `replica-stalled` with that outcome, even if a ready report or another problem came and went since it started | the user asked for the reset and must learn how it ended |
| the same with one shown | that problem; the outcome is not kept | it outranks the stall |
| a ready report while a reset runs | `replica-stalled` running, until the outcome | the same as the reset's end |

`SyncState.stalled` holds the latest stall report's error whichever problem
shows. A ready or no-replica report and `reset-succeeded` clear it. So the
idle stalled banner goes only when the stall ends or the user dismisses a reset's
outcome, never because another problem came and went.

With the replica gone, a banner is kept only while its action still works:

| Shown problem | With `SyncState.gone` set | Why |
|---|---|---|
| `replica-stalled` | replaced by `replica-unusable` | Reset needs the replica |
| `rejected-batch` running or failed, `poison-discovery` (`needsWorker`) | dropped, which shows the outline problem if there is one, else `replica-unusable` | the repair and discovery run on the worker, so their Retry cannot work and a reload can |
| `rejected-batch` mark-failed | kept | Discard needs no worker, and a replica that never opens fails the same mark after a reload |
| `outline-rejected`, a repaired `rejected-batch` | kept | the outline Retry reads through the server; Dismiss needs nothing |

`gone` stays set, so `replica-unusable` shows when a kept problem ends.

The `replica-unusable` banner's wording (`OfflineIndicator.tsx`):

| State | The banner says |
|---|---|
| `paused`: `heldForPoison` holds, a `poison` or `startup` claim only a reload releases once the replica is gone | changes are paused until a reload, and names the lane's changes whether connected or not |
| `paused` and offline | the same. `ConnectivityBanner` shows too, and leaves out those with a copy on the device, which go out after a reload and not when the server can be reached |
| connected | changes are still being saved |
| offline, the lane holding entries | names them (`unsentSentences`): first those with no copy on the device, which a reload loses, then those with one |
| `unsentInMemory > 0`, in any state | Reload asks to confirm |
| the replica opens, then fails every write | no problem banner mounts; the offline `ConnectivityBanner` gives the same warning |

`unsentInMemory` counts the lane entries with no copy on the device, and
`keptOnDevice` those with one. Both are part of `pending`. A batch waiting for
the replica is in none of the three. The session reads the
claim from the queue (`onBarrier`), not from the problem that took it.

## Replica mode

Offline, only `ready` may edit or serve reads from the replica.

| Mode | Entered when | Left when |
|---|---|---|
| `starting` | the provider mounts | `start()` succeeds (`ready`); a failed start is retried on the backoff and may stall |
| `ready` | `start()` succeeds, or a pull or reset succeeds after a report | a report below |
| `stalled` | `STALL_AFTER_FAILURES` counted failures of a pull or a start | a later pull or start succeeds, or Reset local data |
| `recovery-failed` | a `runRecovery` that reports (`reportReplicaFailure`) throws, unless the error is session-fatal (that is `no-replica`), a poison repair owns the recovery (`poison` is held), or it is a rebase about to be retried as a reset (`wouldEscalateCorruption`) | as `stalled` |
| `no-replica` | `replicaSync.noteUnavailable(error)`, on a session-fatal error at any replica call or the queue's `onUnavailable` latch; or the session's own report when `runtime === null` | never: only a reload brings a new worker |

| Mode | Reported |
|---|---|
| `ready` | by each start that succeeds and each Reset local data that commits (`forceReadyOnSuccess`), `ready` already or not; by a pull that succeeds only after `stalled` or `recovery-failed` |
| `stalled` | by the counted failure that makes `STALL_AFTER_FAILURES` since the last success, and by each counted one after it |
| `recovery-failed` | by each recovery that reports one |
| `no-replica` | once |

One backoff serves pulls and starts:

| Event | The retry |
|---|---|
| a pull or a start fails online, none armed | armed after the current delay, which starts at `RETRY_BASE_MS` and doubles with each one armed, up to `RETRY_MAX_MS` |
| one fails with a retry armed | the armed one stands, and the delay with it |
| one fails offline | none is armed; an armed one stands |
| the same, but not counted towards the stall | as if it counted |
| a pull, a start or Reset local data succeeds | cancelled; the delay and the count of failures start again |
| a recovery reports its failure | as it was; the pull or start it ran in fails too, if there was one |
| the session is torn down (`stop`) | cancelled, and none is armed again |

| After `noteUnavailable` | Outcome |
|---|---|
| retries | an armed one is cancelled, and none is armed |
| a new pass | does not call the replica |
| `appliedVersion()` | reads null, so every reconnect refetches views |
| the worker's death | reported at the next replica call, whoever makes it: the queue's latch (`noteReplicaFailure`, emitted as `onUnavailable`), `replicaSync` or `clientRuntime` |

## The recovery barrier

| Owner | Claimed by | Released by |
|---|---|---|
| `startup` | `clientRuntime.startup()` | `continueStartup`, once discovery answers or finds the replica `unusable`; on poisoned rows, after `repair()` has claimed `poison` |
| `poison` | before any durable row is marked poisoned, and while retained mark intents or rows startup found await a repair (`claimRejectedBatch`, for `rejectDurableBatch` and `deliverLeased`; `markRetainedPoison`; `runRepair`; the queue's construction, from retained intents) | a repair that succeeds (`runRepair`); nothing left to repair, with no repair running (`continueStartup`, `discardPoisonIntents`, `onPoisonMarkUnmatched`); or a discovery that finds the replica `unusable` (`continueStartup`) |
| `recovery` | `runRecovery`, before its lease | the end of that run, whatever its outcome |
| `lane` | a lane entry's terminal rejection (`deliverLaneHead`, `deliverLaneAhead`) | the first outline repair to become stable after it (`laneOwed` in `outlineRepair.ts`) |

| The holders | `onBarrier` |
|---|---|
| gain or lose an owner, by `pause`, by `resume` or by a claim the queue makes itself | fires at once, with `holds()` already new, and after `onRelease` |
| are claimed or released by an owner that already held, or held nothing | does not fire |

| POST | Held back by |
|---|---|
| the ordinary drain, durable rows and lane entries alike | any owner, and a socket that is down |
| the same, when an owner claims or the socket drops while its `nextBatch()` is out | the same, whether the read answers or throws, a worker that dies included |
| a recovery's leased flush (`OpQueue.deliverLeased`, lane entries ahead of the batch included) | `poison` only, and only a preemptible flush asks: the blocking one of Reset local data stops at the rejected batch itself, and a reset replays nothing. It posts while `lane` holds, and a lane entry ahead that the server rejects is discarded as the drain discards one, and the flush goes on |

## A batch the server rejects

`isTerminalRejection` (`sync/rejection.ts`), at each delivery site in
`opQueue.ts`: the drain's durable and lane deliveries, and a recovery's leased
POST (`deliverLeased`, lane entries ahead of its batch included):

| Answer | Terminal? | Outcome |
|---|---|---|
| 4xx other than 401, 403, 408, 429 | yes | durable row poisoned; lane entry discarded |
| 401, 403, 408, 429 | no | retained under backoff: a session expiry or a cleared cookie says nothing about the batch. `apiFetch` still redirects a 401 to `/login` |
| 5xx, network failure, `OfflineError` | no | retained under backoff |

| Poison mark | Outcome |
|---|---|
| `markPoisoned` succeeds | fires `onPoison`, which starts the repair |
| a recovery's leased batch is rejected | `deliverLeased` claims `poison`, starts the mark without awaiting it (the run's own lease holds the worker gate the mark passes, so it lands once the run aborts), and throws: the row's ack never reaches `heldAcks`. A preemptible recovery reports no failure; a blocking reset refuses as "rejected-batch repair in progress", never `ResetBlockedError` |
| the mark RPC fails | the `poison` claim stays, because the row is still unmarked |
| the mark finds no row (`onPoisonMarkUnmatched`) | the claim is released at once; during discovery `continueStartup` releases it, and a running repair keeps it until it succeeds |
| the same for one batch of a round, and another's mark succeeds | the claim is released by the repair of the others. Nothing is left of the one with no row to repair |
| two `markRetainedPoison` calls overlap (a leased rejection's unawaited mark, Retry beside the drain's) | each removes only the intents it took, by `id` and `batch_id` (`withoutIntents`): an intent added while it awaited is unmarked, and Retry needs it |
| `retryPoisonMarks()` fails | the barrier stays, with Retry and "Discard rejected change" (`Sync.discardProblem()`) |
| a pull pass needs a recovery while the claim is held | it leaves the recovery to the repair, and one more pull is owed for the claim's release (`owePoisonPull` in `replicaSync.ts`) |

A failed repair keeps the barrier and a Retry banner:

| Repair | Retried by | Banner |
|---|---|---|
| Poison repair | Retry (`retryPolicy.ts::planRetry`'s `repair-targets`), and each connect's `clientRuntime.retryFailedRepair()` | rejected-batch |
| Lane batch's outline repair | Retry, and each connect's `outlineRepair.retryFailed()` | `outline-rejected` |
| Poison repair rerun by a connect, a first start owed whose last attempt failed offline | the same: `reconnect.begin` stops at the blocked drain, before `start()`, and no backoff timer is armed. The start follows the repair that succeeds | rejected-batch, in mode `starting` |

Only a connect retries, never a drain observed while connected. The targets
of a failed run carry into the next, merged by `orderedPoisonEvents`
(`sync/poisonIntents.ts`).

## Rebootstrap triggers

| Trigger | Detected by | Kind |
|---|---|---|
| A deploy changed the client schema | `SCHEMA_VERSION` (sha256 of base and client DDL) differs from the stored value | `reset` |
| The server DB was rebuilt (import) or restored (`pkm.backup.restore`), or activation rotated the generation | `generation` mismatch in a changes payload (`applyChanges`) | `rebase` |
| Cursor ahead of the journal | `reset: true` from the feed | `rebase` |
| The deferred FK check fails at COMMIT | `applyChanges` returns `needs-bootstrap` | `rebase` |
| A title stays parked after the upserts | `assertNoParkedTitles` throws `StaleTitleHolderError`, then `needs-bootstrap` | `rebase` |
| Corruption (`SQLITE_CORRUPT`, `SQLITE_CORRUPT_VTAB`) applying a window, or a `rebase`'s snapshot | `isCorruptionError`, once per session, after posting `replica.diagnostics()` to `POST /api/client/diagnostics` | `reset` |
| One cursor fails `WINDOW_STRIKES` times with one message | `isWindowFailure`, which counts only a `ReplicaError` that is neither corruption nor availability; once per session (`rebasedForUnappliableWindow`); posted as `window-unappliable` | `rebase`, which keeps the queue |

## The recovery lease

The lease bounds the worker gate span in
[runRecovery's diagram](../sync-recovery.md#runrecovery).

| Situation | Outcome |
|---|---|
| the first deadline | counts from the `prepareRecovery` call, so the wait for the gate counts against it |
| a run whose wait for the gate outlasted `LEASE_RENEW_EVERY_MS` | renews as soon as the gate is granted |
| progress: a flush ack, snapshot bytes | `keepLease` (`replicaSync.ts`) renews through `renewRecovery`, at most once per `LEASE_RENEW_EVERY_MS` |
| no progress: a flush POST that hangs (never aborted), a page that stops running | no renewal; the worker frees the gate a lease-length later |
| a snapshot download silent for `SNAPSHOT_STALL_MS` | the client abandons it and frees the gate itself |
| a lease call once the lease has expired | refused, `LEASE_EXPIRED` |
| a lease call once its commit has begun | refused, `INVALID_TOKEN` |

`SNAPSHOT_STALL_MS + LEASE_RENEW_EVERY_MS` stays under `RECOVERY_LEASE_MS`.

## Reset, rebase and file replacement

| Damage | Escape |
|---|---|
| a `reset`'s rebuild fails | none needed: `rebuildSchema` rebuilds the tables in one transaction, so the old database stays whole |
| a `reset` meets a corruption error | `rebuildOrReplaceFile` (`replica/workerHandlers.ts`) unlinks the file (`discardDbFile`) and rebuilds on a fresh one |
| a `rebase`'s snapshot deletes rows from a damaged file | `rebaseOrReplaceFile` replaces the file and keeps the queue, through the carry |
| a handler's corruption error, when a plain read of `pending_ops` fails too (`withQueue`) | the rows that can still be read are carried (`salvagePendingRows`: the prefix before the damage, merged with any carry), the file is replaced, and the handler runs again. The rows past the damage are lost |
| corruption elsewhere, such as the FTS index | the queue stays readable and the damage keeps its own repair |

The delivery of a row that a committed `reset` dropped
(`OpQueue.settleDiscarded`), its lane copy, if it has one, aside:

| The server | The ticket |
|---|---|
| acked the batch, whichever POST that was | delivered |
| has not answered the drain's POST yet | waits for it: an ack delivers it, a refusal fails it, and any other failure is the next row |
| was not sent it, or its answer was lost | fails with `WriteDiscardedError` |

The carry, `/pkm-replica-carry.sqlite3` (`carryStore.ts`):

| Step | Rule |
|---|---|
| what it holds | the rows no ack covers, verbatim, ids and `poisoned` included |
| its write fails | the old file stays, with its rows. A carry the write created is discarded; one that was there before is kept |
| the damaged file is unlinked | only after the carry commits |
| the new file | imports the rows by id (`importPendingRows`) |
| that import commits | the carry is discarded, before the snapshot applies |
| a queue handler | reaches the database through `queueDb`, which adopts a leftover carry first, then gives a new file its schema and an older one the client tables it lacks |
| `rebuildOrReplaceFile`, `rebaseOrReplaceFile`, `replaceUnreadableQueue`, `diagnostics` | use `db()`, never `queueDb` |
| both files damaged at once | rows neither file can still be read for are lost. No other damage to the carry loses a row |
