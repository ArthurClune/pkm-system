---
# pkm-xqld
title: Review the sync design and trim the architecture docs after the bug-fix round
status: in-progress
type: task
priority: normal
created_at: 2026-12-27T21:20:01Z
updated_at: 2026-12-28T15:07:08Z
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

- [ ] Write up the findings by value, each with what it costs today, the simpler shape, its risk, and what the tests already hold. Include what is sound and should be left alone.
- [ ] Arthur picks what to do.
- [ ] Each accepted change gets its own branch, and changes no behaviour. The property suites stay green, and a new state machine follows the property-test rule in AGENTS.md. Changes too large for this bean get their own.

## Part 2: the architecture docs

After the refactors, so that the docs describe the result. Use the `check-arch-docs` and `architecture-docs` skills.

- [ ] Check each claim against the code, in every doc and contract table the fixes touched.
- [ ] Cut length. The editor, write-path and recovery docs and their contracts grew most. Look for a rule stated in both a doc and its contract, prose that a table already says, cases that a test names better, and the story of a bug instead of the rule it left.
- [ ] Keep every rule that nothing enforces, with its reason. A shorter doc that lost one is worse.
- [ ] Check that a newcomer can find the main path (type, queue, store, send, replay, read back) without reading the edge cases first.
- [ ] Report what was corrected, what was cut, and what moved.
