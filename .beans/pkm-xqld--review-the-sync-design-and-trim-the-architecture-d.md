---
# pkm-xqld
title: Review the sync design and trim the architecture docs after the bug-fix round
status: completed
type: task
priority: normal
created_at: 2026-12-27T21:20:01Z
updated_at: 2026-12-28T15:27:44Z
blocked_by:
    - pkm-1etf
    - pkm-kf3d
---

The bug fixes merged since 73a391ba changed how edits are queued, stored, replayed, undone and read back, one bug at a time. Each fix was reviewed on its own. Nobody has since looked at the whole: whether the design is still clean, and whether the docs still read well.

Do this once the undo fixes (pkm-kf3d, pkm-1etf, pkm-tj7s) are merged, and before the next work on sync (pkm-rbnt with pkm-jt6q and pkm-iaop; pkm-tjfz with pkm-7h9s and pkm-qyw6), which would build on what is there.

## Part 1: the design

Read the code as it is now, not only the diff from 73a391ba: `web/src/sync`, `web/src/replica`, `web/src/outline`, `web/src/todos`, and on the server `ops_core.py`, `ops_apply.py`, `replay_core.py` and `store.py`. Look for:

- The same question answered in more than one place, or the same thing written twice.
- State held as several flags, counters or maps that must agree, where an explicit state machine would make the wrong state impossible.
- Special cases added for one bug that a simpler rule would cover, and conditions no test or rule needs.
- Code that no longer has a caller or a reason, and modules that now do more than one job.
- Pure logic that has drifted into shell files.

Leads, not findings:

- Which writes are still on their way is tracked by `opQueue` (the lane, `unstored`), the replica's queue, and `outlineSessions` (`unresolvedWrites`, `writesMade`, `settlements`, leftovers).
- "Is it safe to go?" has several forms: `unsentInMemory`, `atRisk`, `keepsUp` and `storesAtOnce`.
- "Read, then read again if something changed meanwhile" appears in `readOwnWrites`, `useOutlinePageLoad`, `parentReadElection` and `todos/feedLoads`.
- `outlineSessions.ts` keeps much of its state in module-level variables, which may be a state machine nobody has written down.
- The stale unlink's cases in `replay_core.py` grew with each review. A record of page renames (see pkm-tjfz) might replace several, so judge them with that in mind.
- An undo that deletes a block needs to know whose words are in it, so each tab keeps a record of the texts it wrote (`ownText.ts`), with rules for renames and page deletes made in the tab. A review found no clearly simpler way, since the journal does not say who wrote each change. One idea to weigh: the delete sends a hash per block and the server follows its `block_rewrites` records, which would take the rename and unlink rules out of the tab.
- A redo can still delete a line that another device has just moved, with no copy (pkm-eca8), because a delete does not say which page it was planned on. Arthur agreed on 2026-12-28 to ship the undo fixes with this open and to settle it here. Until then the undo property can fail on it, about once in 40 million examples. Weigh the three ways in that bean together with who-wrote-what above: both come from the server not being told enough.
- Undo merges text in the browser (`carryEdit`) and the server replays renames over text. Check that the split is deliberate and stated.

- [x] Write up the findings by value, each with what it costs today, the simpler shape, its risk, and what the tests already hold. Include what is sound and should be left alone.
- [x] Arthur picks what to do. 2026-12-28: all of it, in the order that suits. Not what is under Later or Not recommended.
- [x] Each accepted change gets its own branch, and changes no behaviour. The property suites stay green, and a new state machine follows the property-test rule in AGENTS.md. Changes too large for this bean get their own.

## Part 2: the architecture docs

After the refactors, so that the docs describe the result. Use the `check-arch-docs` and `architecture-docs` skills.

- [x] Check each claim against the code, in every doc and contract table the fixes touched.
- [x] Cut length. The editor, write-path and recovery docs and their contracts grew most. Look for a rule stated in both a doc and its contract, prose that a table already says, cases that a test names better, and the story of a bug instead of the rule it left.
- [x] Keep every rule that nothing enforces, with its reason. A shorter doc that lost one is worse.
- [x] Check that a newcomer can find the main path (type, queue, store, send, replay, read back) without reading the edge cases first.
- [x] Report what was corrected, what was cut, and what moved.

## Findings, 2026-12-28

Read as of e9c1416e. The design is sound: judge, plan and execute on the server; one queue, one barrier and one order in the tab; the replica takes pending effects off, lands the server's rows and replays. What has grown is the wiring around it. Prototypes were run against unit tests only, never the property, browser or perf gates.

### Changes in behaviour, each with its own bean

| Bean | What |
|---|---|
| pkm-eca8 | The server records which tab made a block, in place of the tab's own guess. Closes most of pkm-ppws. Design in docs/superpowers/specs/2026-12-28-block-authors-design.md |
| pkm-x25p | Another device's edit can go from an open page just after a reconnect |
| pkm-fahf | The echo of an edit carries its text before the replay |
| pkm-1eg6 | Link does not show in a page open in the sidebar |
| pkm-rn4q, pkm-lpn9, pkm-hyzr | Three rare faults in the queue and the banner |

### Refactors, by value

| # | Area | Today | Simpler | Risk | Held by |
|---|---|---|---|---|---|
| R1 | sync/syncState.ts | the banner keeps the winning problem and four notes of what it hid, with about eleven helpers | one slot per source and one ranking; about 250 lines to 130. A prototype agreed over 26,284 transitions, except in pkm-hyzr's case | low to medium | syncState, session and banner model tests |
| R2 | replica/workerHandlers.ts | "save the queue, replace the file, import it" written three times; the schema asked for in about eight places | one replaceFile, moveQueue and ensureSchema; prototype +65 -113 | low to medium, it is the data-loss path | about 35 carry tests, queueUnreadable props |
| R3 | replica/recoveryGate.ts, workerHandlers.ts | one lease held in two objects | one module: idle, held, committing | low | recoveryLease props |
| R4 | outline/outlineState.ts, outlineSessions.ts | a page's waiting writes in five collections that must agree | one map; prototyped | low to medium | page-read property and teeth, whose field names change |
| R5 | outline, session.ts | each view passes other devices' batches to its session; forgotten once (pkm-n4lk) | session.ts tells the outlines; prototype +24 -46 | low to medium | the same, and a new test for a view that does not subscribe |
| R6 | server ops_apply, replay_core, ops_core | a hashed edit in a stale batch is decided in six places, over three walks | one Walk, one pure "whose link is this"; about -110 +70 | medium | ops props and teeth, exact charge tests; patch points move |
| R7 | sync/replicaSync.ts | the replica's mode and its retry implied by seven variables | a pure replicaMode.ts like queueState.ts | medium | about 115 tests; a property suite may follow |
| R8 | outline callers | "queue it, then show it" written four times | one helper, with pkm-1eg6, after pkm-eca8 | low | each caller's tests |
| R9 | several | small: recoverInPass in pullLoop; one op at a time in applyLocalOps; the split of stale_page; RewriteHistory's three states; idle snapshot steps; dead functions and untrue comments; small outline clean-ups | as in each | low | unit tests |

### Later, or only with something else

- A session's own read as an explicit machine, and the write record in its own file: after R4 and R5.
- store.py in three: just before the record of page renames (pkm-tjfz). R6 comes before that record too, which would then replace one function.
- The path for no replica at all, and the drain's run state: worth little alone.
- A queued write's pages kept with it: changes the replica's tables and some behaviour. Its own bean if wanted.

### Not recommended

- Taking out the foreign-key guard in replayPending. 60,000 random replays with valid data never needed it, but it is the only net under a future bug in the local apply, and without it the replica could be stuck at every window. Its property, "valid ops never dangle", is worth adding.
- One helper for "read, then read again": four different rules.
- One form of "is it safe to go?": three questions and a count.
- Fewer cases in the stale unlink now: each has a contract row and a test.

### Leads answered

- Writes on their way: the queue, the replica and the outline answer different questions. The waste is inside the outline (R4).
- Undo merges text in the browser and the server replays renames: deliberate. The overlap was retitled in ownText.ts, which pkm-eca8 takes out.
- A hash per block in the delete works with the present walk, but does not close pkm-eca8.

## Progress

- [x] pkm-eca8, block authors
- [x] pkm-x25p
- [x] pkm-fahf
- [x] R1 with pkm-hyzr
- [x] R2 and R3
- [x] R4 and R5
- [x] R6
- [x] R7 with pkm-rn4q and pkm-lpn9
- [x] R8 with pkm-1eg6
- [x] R9, each part in the branch that has its files

## Summary of Changes

Part 1: the review's fixes and clean-ups R1 to R9 are done, each in its own branch and checked together. Not done: the server review's F4, and what stands under "Later" and "Not recommended".

Part 2, the docs:

- **Corrected**, the ones most likely to mislead: a batch the server refuses is dropped and delivery goes on, where the docs said that it wedges the queue; an ordinary pull refetches no view, the open ones apply the WebSocket echo; only a todo list asks the server for a block that a late replica lacks, undo does not; `made_by` is lost also when another client puts the block back; file replacement can lose rows past the damage of an unreadable queue. The commits name the rest.
- **Cut**: cases that a doc told and its contract has as rows, reasons that a code header gives, and the walks through single failures.
- **Moved**: Post-commit nudges follows Planning. Block authors follows Concurrent structure edits. Reading a page while a write to it waits follows Applying ops, and starts with the common case.
- The contracts did not get shorter, since each row is a case that a model needs.

Left as it is: `author_effects` counts a block as nobody's after any replayed step that copied a deleted block's text, also when the edit had no such ref. In doubt a copy is kept.

Found and filed: pkm-soko, pkm-dq2a.
