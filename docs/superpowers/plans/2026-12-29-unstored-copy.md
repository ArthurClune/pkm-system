# A Copy of Text Not Yet Stored: Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Text typed in a block survives the page going at any moment, and comes back at the next page load.

**Architecture:** The page writes each batch and each pending draft to `localStorage` as it is made, and removes the entry once the replica or the server has it. A Web Lock per page load says whose entries are free to take. At startup, before the first drain, the queue hands the entries of dead page loads to a new worker call that puts them in the queue in the order they were made.

**Tech Stack:** TypeScript, React, sqlite-wasm in a worker, `localStorage`, Web Locks; vitest, fast-check, Playwright.

**Spec:** docs/superpowers/specs/2026-12-29-unstored-copy-design.md

## Global Constraints

- Beans: pkm-rbnt, pkm-jt6q (fixed), pkm-iaop (settled). Each task's commit names pkm-rbnt.
- Where storage or Web Locks are missing, or a write throws, today's rules stand for that text: the browser asks unless the queue `keepsUp`.
- Only a page load with a usable replica puts back entries that one with a replica made.
- A put-back batch keeps its `batch_id`, its ops byte for byte, and its own `seen_seq` or none. Nothing fills in a missing hash.
- Typing never waits for a lock, the worker or the network. A keystroke adds no render and no query.
- An entry whose version is unknown, or that does not parse, is left in place and skipped.
- FCIS pattern line in each new file. Comments at most 80 columns, with no bean ids. Never write "load-bearing". No session URL in a commit.
- `pnpm typecheck`, `lint`, `lint:comments`, `check:fcis`, `test:unit` and `build` pass at the end of every task. The master runs the full Playwright, property and perf gates.

## Two differences from the spec

- **Entries are not rewritten under the new page load's name.** It holds the dead one's lock until every entry is safe, and removes each entry where it lies. If it dies too, the next page load finds them as they were. This gives the same guarantee with no moment when two copies exist.
- **When a write to storage fails, `keepsUp` still applies,** so a full storage does not make every ordinary reload ask.

## Review Focus

1. Storage is full in mid-typing: typing goes on, and a reload asks as it does today. (Task 3)
2. Another device changed the line before the app is opened again: both texts are kept, one as a conflict copy. (Task 4)
3. The user types in the same line before the old text is back: neither is lost. (Task 4)
4. The app is opened again offline: the text shows, and goes out on reconnect. (Task 6)
5. One entry is damaged: the others come back and the app starts. (Task 1)

## Files

| File | Holds |
|---|---|
| `web/src/sync/unstoredCore.ts` (new, core) | Entry types, key and text form, the put-back plan |
| `web/src/sync/unstoredStore.ts` (new, shell) | `localStorage`, Web Locks, claims |
| `web/src/replica/putBack.ts` (new, shell) | The worker's transaction |
| `opQueue.ts`, `session.ts`, `clientRuntime.ts`, `replicaSync.ts` | Writing, removing and putting back |
| `useOutline.ts`, `draft.ts`, `droppedDrafts.ts` | Drafts |
| `unloadGuard.ts`, `OfflineIndicator.tsx`, `SyncProvider.tsx` | What the user is asked and told |

---

### Task 1: Entries, storage and claims

**Files:** create `web/src/sync/unstoredCore.ts`, `web/src/sync/unstoredStore.ts` and a test for each. Modify `web/src/outline/draft.ts` (`draftOp`) and `web/src/test-helpers.ts`.

**Interfaces, produces:**

```ts
// unstoredCore.ts
interface SeenAt { cursor: SyncSeq; generation: string }
interface EntryBase { id: BatchId; order: number; replica: boolean; seen: SeenAt | null }
interface BatchEntry extends EntryBase { kind: "batch"; ops: BlockOp[]; takesIn: BatchId | null }
interface DraftEntry extends EntryBase { kind: "draft"; uid: BlockUid; text: string; base: string; pageTitle: CanonicalTitle }
type Entry = BatchEntry | DraftEntry
interface PutBackBatch { batchId: BatchId; ops: BlockOp[]; seen: SeenAt | null }
interface PutBackPlan { batches: PutBackBatch[]; refused: DraftEntry[]; drop: BatchId[] }
entryKey(owner: ClientId, id: BatchId): string          // "pkm.unstored.v1.<owner>.<id>"
ownerOf(key: string): ClientId | null
serialiseEntry(e: Entry): string
parseEntry(raw: string | null): Entry | null
planPutBack(entries: readonly Entry[], hasReplica: boolean): PutBackPlan | null

// unstoredStore.ts
interface Claim { entries: readonly Entry[]; release(): void }
interface UnstoredStore {
  putBatch(id: BatchId, ops: BlockOp[], takesIn: BatchId | null): boolean
  putDraft(id: BatchId, draft: { uid: BlockUid; text: string; base: string; pageTitle: CanonicalTitle }): boolean
  remove(id: BatchId): void
  noReplica(): void
  notePosition(seen: SeenAt): void
  hasEarlier(): boolean
  claimEarlier(): Promise<Claim[]>
  onLaterClaim(fn: (claim: Claim) => void): () => void
}
createUnstoredStore(deps: { owner: ClientId; storage: Storage | null; locks: LockManager | null; onStorage(fn: (key: string | null) => void): () => void }): UnstoredStore
```

**Rules the signatures do not say:**
- `putBatch` and `putDraft` return whether the entry is stored. They return false until the page load's own lock (`pkm.unstored.<owner>`) is granted, so no entry is ever seen without its lock held. A second `putDraft` with one id keeps its `order`.
- `order` starts above the highest found in storage when the store is made, and rises by one.
- `replica` is true until `noReplica()`, which rewrites this owner's entries to false.
- The position is kept under `pkm.sync-position.v1`, and `seen` is read from it at each put.
- `remove` finds an entry this owner wrote or has claimed. When a claim's last entry goes, its lock is given back.
- `claimEarlier` asks with `ifAvailable`. `onLaterClaim` waits for the locks that were held, and for those of owners a `storage` event shows later. After `release()`, this page load does not ask for that owner again.
- `planPutBack` sorts by `order`, batches before drafts; drops a draft that a batch `takesIn` and one whose `text === base`; turns the rest into `update_text` through a new `draftOp(draft: { uid; text; base }, pageTitle): UpdateTextOp` in `outline/draft.ts`, which `pendingTextOps` now uses too; puts a draft with a `linkedTitleRefusal` in `refused`. With `hasReplica` false and any entry's `replica` true, it returns null.

- [ ] Core tests: a round trip of each kind; `parseEntry` gives null for damaged JSON, `v: 2` and a missing field; the plan's order; a taken-in draft dropped; an unchanged draft dropped; a half-typed `[[Half ti]]` draft becomes a batch; a refused title goes to `refused`; null for a replica's entries without one
- [ ] Store tests, over a fake `Storage` and a fake `LockManager` in `web/src/test-helpers.ts` (`fakeUnstoredEnv()`, whose `kill(owner)` frees its locks): false before the lock is granted; false when `setItem` throws, and nothing left behind; a live owner's entries are not in `claimEarlier`; they reach `onLaterClaim` after `kill`; two stores waiting get one claim, and the second gets nothing; a damaged entry is skipped, stays in storage, and its neighbours are claimed; the lock is free after the last `remove`; with `locks: null` every put is false
- [ ] Run `pnpm vitest run src/sync/unstoredCore.test.ts src/sync/unstoredStore.test.ts`: fails on import. Write both; passes. Commit

### Task 2: The worker puts batches in their place

**Files:** create `web/src/replica/putBack.ts`, `web/src/replica/putBack.test.ts`; modify `replica/client.ts` (`Replica`, `ReplicaRpc`, `ReplicaInit`), `replica/workerHandlers.ts`, `replica/apply.ts` (export `replayPending`), `sync/session.ts` (`absentReplica`), `sync/memReplica.ts`.

**Interfaces, consumes:** `PutBackBatch`. **Produces:**
- `putBackBatches(db: ReplicaDb, batches: readonly PutBackBatch[], nowMs: number): void`
- `Replica.putBack(batches: readonly PutBackBatch[]): Promise<{ pending: number }>`, through the gate and `withQueue` as `enqueue` goes
- `ReplicaInit.generation: string | null`

**The algorithm,** in one transaction with `defer_foreign_keys` on, as `takeOffRefused` has:
1. Leave out batches that already have a `pending_ops` row. If none is left, change nothing.
2. `rewind(db, "pending")`.
3. Place each missing batch before the first existing row that follows it in `batches`, or else at the end. Rows after an insertion are deleted and inserted again in order, with `poisoned`, `error` and `pending_seen` kept, since ids only rise.
4. `recordEnqueue` for each new batch. Write `pending_seen` only when its `seen.generation` is the replica's.
5. `replayPending` with what `rewind` freed.

- [ ] Tests, over a real test database: a batch on an empty queue is stored with its ops byte for byte, no hash added, and its effect shows; a batch with a row is not added and its text is not applied twice; a create that failed to store goes ahead of the stored edit of its block, and the block shows the edited text; a poisoned row keeps its error and is not replayed; `seen_seq` is kept for the same generation and absent for another; a failure in the middle leaves the queue and the rows as they were; a database never bootstrapped keeps the batch
- [ ] Run `pnpm vitest run src/replica/putBack.test.ts`: fails on import. Write it; passes, with `src/replica` and `src/sync` still green. Commit

### Task 3: The queue keeps a copy of every batch

**Files:** modify `sync/opQueue.ts`, `sync/session.ts`, `sync/SyncProvider.tsx`, `sync/unloadGuard.ts`; tests in `opQueue.replica.test.ts`, `unloadGuard.test.tsx`, `session.test.ts`; `props/sync/queueModel.ts`, `queueHarness.ts`, `queueTeeth.prop.ts`.

**Interfaces, consumes:** `UnstoredStore`. **Produces:**
- `OpQueueDeps.unstored?: UnstoredStore`; absent, no entry is written and every batch counts as not kept
- `OpQueue.enqueue(ops, scope?, takesIn?: BatchId)`, and the same third parameter on `SyncActions.enqueue`
- `OpQueue.waiting(): boolean`: any batch not yet stored, or in the lane. This is what `atRisk()` answers today
- `OpQueue.atRisk(): boolean`: as `waiting()`, counting only batches with no entry
- `storesAtOnce: () => keepsUp() && !queue.waiting()`
- `OpQueue.onUnsentInMemory(fn: (lost: number, kept: number) => void)`: lane entries without and with an entry; `SyncHealth.keptOnDevice: number` beside `unsentInMemory`
- `appUnstored: UnstoredStore`, made once per page load beside `clientId`

**When an entry goes:** stored with no lane entry ahead (`follows` has no mark for it); for a stored batch behind the lane, when the lane empties; a lane entry acked or discarded; refused by the replica; settled by `settleCommitted` or `settleDiscarded`. `dispose()` removes none. An `unusable` latch calls `noReplica()`; `unreachable` does not, since rows may have been stored.

The id is now minted in `enqueue`, after the text-limit check, and the entry is written before `enqueue` returns.

- [ ] Tests: the entry is in storage when `enqueue` returns, with the id later posted; gone once stored; kept through a lane stay and gone at the ack; a stored batch behind a lane entry keeps its own until the lane empties; an over-limit batch writes none; a refused one leaves none; `dispose` leaves them; `unusable` marks them, `unreachable` does not
- [ ] Tests: with a kept batch waiting, `atRisk()` is false, `waiting()` true, and `beforeunload` is not prevented. With `setItem` throwing, `enqueue` still delivers, `atRisk()` is true, and `beforeunload` asks as it does today (Review Focus 1)
- [ ] See them fail; write it; they pass. Commit
- [ ] Queue property: the model's `tabOnly` splits into kept and not kept, with a drawn storage failure. Mutant: the entry removed at enqueue. Run `proptest/check.sh web --file sync/queue`; floors reached, mutant caught. Commit

### Task 4: Putting back

**Files:** modify `sync/opQueue.ts`, `sync/session.ts`, `sync/clientRuntime.ts`, `sync/replicaSync.ts`, `sync/SyncProvider.tsx`; tests in `session.test.ts`, `opQueue.replica.test.ts`, `clientRuntime.test.ts`.

**Interfaces, consumes:** Tasks 1 to 3. **Produces:**
- `OpQueue.putBack(entries: readonly Entry[]): Promise<{ status: "stored" | "lane"; tickets: WriteTicket[]; refused: DraftEntry[] } | { status: "left" }>`
- `ClientRuntime.startup(after?: Promise<void>)`: claims the startup barrier at once, and waits for `after` before the first replica call
- `OutlineHooks.showRefused(draft: DraftEntry, forget: () => void): void`
- `ReplicaSyncDeps.notePosition?: (seen: SeenAt) => void`, called after `init`, each applied window that moves the cursor and each snapshot

**Rules:**
- When `hasEarlier()` is false, startup is unchanged, with no added await.
- Otherwise the put-back goes first on `persistChain`, so an edit typed meanwhile is stored behind it. `adoptLeftovers` and the first `refreshPending` run after it, so put-back batches are told as leftovers and counted for the first connect.
- `putBack` calls `replica.putBack`. An `unusable` error plans again with `hasReplica` false and appends to the lane under the old ids. Any other error answers `"left"`: the entries stay and the claim is released.
- Nothing already in `pending_ops` or the lane is appended twice.
- A claim that comes later, or went to the lane, asks for `report.resync()` once its tickets are delivered. It is not told as a leftover.
- A refused draft's entry goes only when its notice is dismissed.

- [ ] Tests: a dead page load's edit is stored, shown and posted once, with its first id; its entry and lock are gone; an entry with a row already is posted once; one the server has already applied leaves the replica at the server's newer text after the next pull; an edit typed before the lock is granted is posted second, and both texts are on the server or in a conflict copy (Review Focus 3); an entry for a line changed since gives a conflict copy (Review Focus 2); an edit to a page deleted since does not bring the page back
- [ ] Tests: no replica, entries of one that had a replica: untouched, and nothing posted; no replica, entries of one without: posted from the lane, then one resync; a claim granted mid-session: posted, then one resync; `putBack` timing out: entries stay and startup finishes; no earlier entries: `startup()` makes the same replica calls in the same order as before
- [ ] See them fail; write it; they pass. Commit

### Task 5: Drafts

**Files:** modify `outline/draft.ts`, `outline/useOutline.ts`, `outline/droppedDrafts.ts`, `sync/session.ts` (`SyncActions`), `sync/SyncProvider.tsx`, `test-helpers.ts` (`makeSync`); tests in `draft.test.ts`, `useOutline.draftHold.test.tsx`, a new `useOutline.unstored.test.tsx`; `props/outline/draftModel.ts`, `draftHarness.tsx`, `draftTeeth.prop.ts`.

**Interfaces, produces:**
- `PendingDraft.id: BatchId`, minted in `onDraftStart`; `openDraft(id, uid, shown)`
- `SyncActions.keepDraft(id: BatchId, draft: { uid; text; base; pageTitle }): boolean` and `SyncActions.forgetDraft(id: BatchId): void`
- `DroppedDraft.forget?: () => void`, called by `dismissDroppedDraft`

**Rules:** each `onDraftChange` keeps the draft, held or not. `run()` enqueues with `takesIn` set to the draft's id, then forgets it; with nothing to send it only forgets it. At `beforeunload` a kept draft is neither flushed nor asked about, held or not. One that could not be kept follows today's rule. A refused draft still asks, and its entry stays until its notice is dismissed. Tab hide flushes as today.

- [ ] Tests: each keystroke's text is in storage before the debounce; inside `[[Half ti` too; `beforeunload` leaves the draft pending, sends nothing and asks nothing (pkm-iaop); after a flush only the batch's entry is there, naming the draft; Enter in mid-draft gives one batch that takes the draft in; a draft typed back to its base leaves no entry; a refused draft's entry outlives the outline and goes at Dismiss
- [ ] See them fail; write it; they pass. Commit
- [ ] Draft property: after every step the entry equals what a flush would send, or there is none when it would send nothing; `unload` changes no draft when storage works. Mutant: the held draft not kept. Run `proptest/check.sh web --file outline/draft`. Commit

### Task 6: What the user sees, and the browser tests

**Files:** modify `components/OfflineIndicator.tsx` and its test, `web/e2e/early-typing.spec.ts`; create `web/e2e/unstored-copy.spec.ts`.

**Copy, exact:**
- One kept: `1 unsent change is kept on this device, and is sent when the server can be reached.`
- More: `3 unsent changes are kept on this device, and are sent when the server can be reached.`
- The "only in memory here" sentence and the Reload confirmation stay for `unsentInMemory > 0` alone. When both counts are above zero, the memory sentence comes first.

- [ ] Unit tests for both sentences, both together, and no confirmation when every change is kept. Fail, write, pass
- [ ] `early-typing.spec.ts`: the cases that expected a question with the wasm or a repair held now expect none, and the text on the server after the reload
- [ ] `unstored-copy.spec.ts`: a tab closed with the wasm held, then a new page: the text arrives once; the worker blocked for 2 s at the reload: kept; a tab with no replica closed while offline: the first tab delivers its text; opened again offline: the text shows, and arrives on reconnect (Review Focus 4); `setItem` made to throw: the browser asks; a half-typed `[[link` and a dismissed question: no page is made
- [ ] `pnpm build`, then each spec with `--repeat-each=30` on ports 8986 and 8988. Commit

### Task 7: The sync property

**Files:** modify `props/sync/harnessClient.ts`, `commands.ts`, `settle.ts`, `sync.prop.ts`, `teeth.prop.ts`; create `props/sync/unstored.prop.ts`, `unstoredTeeth.prop.ts`.

- [ ] `harnessClient`: one `fakeUnstoredEnv()` per device that outlives a reload, whose lock is freed when a life ends
- [ ] `Reload` no longer needs an empty lane or an unarmed write failure. `settle.ts` expects no lane batch lost when a dead worker's client reloads. The oracle's delivery rule covers them: each is applied once, or refused
- [ ] `unstored.prop.ts`: one device, two tabs over one storage, only one with the replica, and a second device editing the same lines. Commands: edit in either tab, close, kill between any two awaits of an enqueue or a put-back, open, storage failure, replica write failure, lost reply, offline and online, delete or rename the page elsewhere. At rest: every edit is applied once, refused, or in a conflict copy; the replica equals the server; no live tab's entry was taken; storage holds no entry and no lock of a dead page load
- [ ] Reach floors for: a batch put ahead of a stored row; an entry with a row already; one already applied by the server; a late claim; entries left for want of a replica; a second death during a put-back
- [ ] Mutants, each caught: put back at the end always; the worker's own cursor used; missing hashes filled; a live tab's entries claimed; replica entries put in a lane; the draft named by a batch put back too
- [ ] Run `proptest/check.sh web --file sync`. Fix every failure in the product with its shrunk example as a unit test beside the code. Commit

### Task 8: Documents and beans

**Files:** `docs/architecture/sync-recovery.md`, `sync-and-offline.md`, `frontend-editor.md`, and `contracts/sync-recovery.md`, `contracts/frontend-editor.md`; the header of `unloadGuard.ts`; `docs/keyboard.md` untouched.

- [ ] Invoke the `architecture-docs` skill. State: who keeps a batch or a draft and until when; why a page load without a replica leaves some entries; why put-back keeps its guards; the order rule; what a reload asks now. Correct "A reload destroys the lane" and "A reload loses every batch the page has not yet sent"
- [ ] Complete pkm-rbnt and pkm-jt6q, and pkm-iaop as settled, each with the symptom, the cause and the doc section. Correct pkm-rbnt's and pkm-jt6q's option lists where the tests of 29 December answered them. Commit

## Order

1, then 2. Then 3, 4, 5 in turn, since each changes `session.ts`. 6 and 7 can run side by side. 8 last, then the master's gates: web gate, server gate, all web property suites, `perf/check.sh`, a review of the whole branch, and Arthur on the iPhone.
