---
# pkm-16mc
title: test_a_diverged_delete_flattens_copies_below_the_cap fails when a copy's random uid starts with fl_
status: completed
type: bug
priority: normal
created_at: 2026-12-23T13:31:14Z
updated_at: 2026-12-26T20:10:37Z
---

`test_a_diverged_delete_flattens_copies_below_the_cap` in `server/tests/test_outline_depth.py` fails rarely on its `_count(seeded_config, "fl") == 0` assertion.

## Cause

`_count` counts every block whose uid starts with `<prefix>_`, to show that the seeded originals are gone. The delete also makes copies, each with a random uid from `new_uid` (`server/src/pkm/contracts/ops.py`). That alphabet includes `_`, so a copy's uid can itself start with `fl_` and be counted. It has been seen once.

## Fix

Either of:

- seed with uids a random one cannot match. `new_uid` returns 12 characters, so check what length or shape `_uid` and the hand-written `fl_side99` / `fl_side100` would need;
- count the seeded uids by exact value rather than by prefix.

Other tests in the file call `_count` the same way, so change the helper or its seeds rather than this one assertion.

## Summary of Changes

Symptom: `test_a_diverged_delete_flattens_copies_below_the_cap` failed about
once in some thousands of runs, on a count of `fl_` blocks that should have
been 0.

Cause: the test asked whether its blocks were gone by uid prefix, and a uid
the server mints can begin with any prefix. Forcing `new_uid` to return uids
that begin `fl_` made it fail every time; `sk_` did the same to
`test_skipped_ops_are_not_judged`.

Fix: `_count` is now `_stored`, which takes the create ops and matches their
whole uids, so no assertion in the file reads a prefix. Three other files had
the same fault, each shown by forcing the prefix, and now match whole uids:

- `test_skip_reships_siblings.py`, `_block_state` (`sib_`)
- `test_ops_apply.py`, the diverged delete of a cycle (`cycdel`)
- `test_title_routes_props.py`, `state` (`uid_`, `seed_`, `probe_`): a minted
  uid taken for a seeded one was not renamed, so two equal databases differed

The other prefix matches in the server tests run where nothing is minted.
