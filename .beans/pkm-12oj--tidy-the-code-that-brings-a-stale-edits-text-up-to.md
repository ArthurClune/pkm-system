---
# pkm-12oj
title: Tidy the code that brings a stale edit's text up to date
status: completed
type: task
priority: low
created_at: 2027-01-01T04:22:22Z
updated_at: 2027-01-01T18:22:19Z
---

Left from the record of renames. Nothing here is a fault a user meets. Each
item stands alone.

- [x] **Modes only tests use.** `replay_core.RewriteHistory(rows)` with
      `_all_read`: the product only calls `lazy()`. `walk`, `walk_to` and
      `next_unread` take `current=None`: the product always has the block's
      hash. `unlink.unlink_stale_refs` takes a `plain_name`: the product never
      passes one, and with one nothing bounds how long the text gets. Tests of
      these modes test what the product never does. Give the tests a helper
      that fills a lazy history, as `replay_cases.NO_BOUND` did for the
      allowance.
- [x] **A test harness patches module globals.** Left as it is: the owner has
      decided against changing it.
      `server/tooling/proptest/sync_server.py` replaces `text_age`,
      `load_events` and `rewrite_effects` in `ops_apply`, and three comments
      there ask for calls by the bare name.
      This is guarded: with a call made through its module instead,
      `test_proptest_sync_server.py` fails for each of the three. What is left
      is taste: pass the three in, and the comments can go.
- [x] ~~**The web's delete-wins check is wide after a `((ref))`.**~~ Moved to
      pkm-1vmm.
- [x] **Old words.** The code says "bring up to date", "walk" and "step", and
      these names still say replay: `replay_core`, `BatchReplay`,
      `ReplayOverLimitContext`, `MAX_REPLAYED_REWRITES`, and many test names in
      `test_ops_core.py`, `test_ops_apply.py` and `test_ops_endpoint.py`.
      Comments and docs cite some of them by name.
- [x] **Who picks the step that tells the age.** `ops_apply` picks
      `newest_route(base_hash)` and hands it to `replay_core.text_age`. The
      choice is part of the age rule, so it belongs in the core: give
      `text_age` the history and the hash.

## Summary of Changes

No user meets any of this, and nothing the server does changes.

- **Who picks the step.** `text_age` takes the block's history and looks up the
  newest route step itself. A text with no walk has its age from
  `age_as_synced`.
- **Modes.** `RewriteHistory` starts empty and is read one hash at a time, a
  walk always has the hash of the block's text, and `unlink_stale_refs` names a
  link as it is written. Tests read a history as a batch does
  (`stale_text_cases.walked`) and ask where an edit lands (`classify`) instead
  of for a landing alone. No test was deleted.
- **Old words.** `replay_core` is `stale_text`, `BatchReplay` `BatchHistory`,
  `ReplayOverLimitContext` `TextOverLimitContext`, `MAX_REPLAYED_REWRITES`
  `MAX_WALK_STEPS`, `MAX_BATCH_REPLAY_WORK` `MAX_BATCH_HISTORY_WORK`, and the
  replay budget the history budget. Kept: the perf scenario
  `ops/edit-rename-replay` (a key of the stored baseline), the sync harness's
  `drop_replayed` (sent by the web's suites), and the `text_limit` wording that
  `render.py` prints and `SkippedOp` describes in the API schema.
- The harness that patches module globals stays as it is, and the web's
  delete-wins check is in pkm-1vmm.

The rules are where they were, in docs/architecture/write-path.md, Bringing a
text up to date, and its contract.
