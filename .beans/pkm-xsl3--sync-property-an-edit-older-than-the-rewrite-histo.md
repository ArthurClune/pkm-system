---
# pkm-xsl3
title: 'Sync property: an edit older than the rewrite history reads as conflict noise'
status: completed
type: bug
priority: normal
created_at: 2026-12-22T12:57:58Z
updated_at: 2026-12-22T13:15:40Z
---

`proptest/check.sh web --file sync` fails the conflict-noise invariant on
`main`: "batch-B-3 overwrote pt_sec_1 as a conflict (header ...), but only B
wrote its text". Found while running the gate for pkm-maxr (fast-check 5);
the same example fails on `main` with fast-check 4.

Shrunk (3 clients): Edit(B, update_text pt_sec_1 "[[Second]]"; move under
Proptest), Edit(A, move a block to Third), DeletePage(C, Second),
BadBatch(B), Edit(B, update_text pt_sec_1 "#Beta"),
CrossMidnight(2026-10-25), DeletePage(A, Third), Fault(B, dropAck).

Replay (timing-dependent, about half the time): proptest/check.sh web --seed
-222219301 --path '1374:5:4:8:8:9:33:16:30:34:39:29:42:36:46:39:39:25:10:19:22:32:26:32:33:22:31:41:24:22:35:29:31:31:73:61:33:31:68:42:53:66'
--file sync/sync.prop.ts --replay-path '///////V:/D'

- [x] Pin the shape as a fixed scenario and unit tests, failing first
- [x] Excuse only a conflict whose rewrite record had expired
- [x] Contract row for the expiry
- [x] proptest web sync passes, replay included

## Summary of Changes

A wrong property, not a product bug, present on `main` before the fast-check
upgrade. The server replays a stale edit through a recorded rename or page
delete only while the `block_rewrites` row lasts
(`BLOCK_REWRITE_RETENTION_MS`, 30 days). CrossMidnight(2026-10-25) moves the
harness clock from March to October while an edit is still on its way, and
the next page delete prunes the row, so the edit meets the ordinary conflict
path. With only that constant raised, the replay passed 12 of 12; unraised it
failed 4 of 8.

- `props/sync/conflictNoise.ts`: excuses a conflict only when a rename or
  delete of something the block's sent texts name was followed, ahead of the
  conflicting batch, by another rename or delete past the retention. It
  also has to be that long after the edit's base text first landed, so the
  excuse ends once the block is written afresh. sync.prop.ts tallies its use.
- `props/sync/teeth.prop.ts`: the shape as a scenario that fails every time
  without the excuse. The rewrite-teeth scenario still trips the invariant.
- `contracts/write-path.md` § Conflicts: a row for the expired record. The
  server's state machine moves its clock by seconds, so `props/model.py`
  cannot reach the case and is unchanged.
