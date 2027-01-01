---
# pkm-12oj
title: Tidy the code that brings a stale edit's text up to date
status: todo
type: task
priority: low
created_at: 2027-01-01T04:22:22Z
updated_at: 2027-01-01T04:22:22Z
---

Left from the record of renames. Nothing here is a fault a user meets. Each
item stands alone.

- [ ] **Modes only tests use.** `replay_core.RewriteHistory(rows)` with
      `_all_read`: the product only calls `lazy()`. `walk`, `walk_to` and
      `next_unread` take `current=None`: the product always has the block's
      hash. `unlink.unlink_stale_refs` takes a `plain_name`: the product never
      passes one, and with one nothing bounds how long the text gets. Tests of
      these modes test what the product never does. Give the tests a helper
      that fills a lazy history, as `replay_cases.NO_BOUND` did for the
      allowance.
- [ ] **A test harness patches module globals.**
      `server/tooling/proptest/sync_server.py` replaces `text_age`,
      `load_events` and `rewrite_effects` in `ops_apply`, and three comments
      there ask for calls by the bare name.
      This is guarded: with a call made through its module instead,
      `test_proptest_sync_server.py` fails for each of the three. What is left
      is taste: pass the three in, and the comments can go.
- [ ] **The web's delete-wins check is wide after a `((ref))`.** In
      `web/src/props/sync/deleteWins.ts`, `sentTitles` allows any age for every
      write of a block that ever had a `((ref))` (`hadRef`), not only for the
      write that had it. No contract row is that wide. Add a tally beside
      `lentNamers`, so that its share of the runs is known, then narrow it to
      the writes from the one with the ref on.
- [ ] **Old words.** The code says "bring up to date", "walk" and "step", and
      these names still say replay: `replay_core`, `BatchReplay`,
      `ReplayOverLimitContext`, `MAX_REPLAYED_REWRITES`, and many test names in
      `test_ops_core.py`, `test_ops_apply.py` and `test_ops_endpoint.py`.
      Comments and docs cite some of them by name.
- [ ] **Who picks the step that tells the age.** `ops_apply` picks
      `newest_route(base_hash)` and hands it to `replay_core.text_age`. The
      choice is part of the age rule, so it belongs in the core: give
      `text_age` the history and the hash.
