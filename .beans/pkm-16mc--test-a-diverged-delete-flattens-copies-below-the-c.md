---
# pkm-16mc
title: test_a_diverged_delete_flattens_copies_below_the_cap fails when a copy's random uid starts with fl_
status: todo
type: bug
created_at: 2026-12-23T13:31:14Z
updated_at: 2026-12-23T13:31:14Z
---

`test_a_diverged_delete_flattens_copies_below_the_cap` in `server/tests/test_outline_depth.py` fails rarely on its `_count(seeded_config, "fl") == 0` assertion.

## Cause

`_count` counts every block whose uid starts with `<prefix>_`, to show that the seeded originals are gone. The delete also makes copies, each with a random uid from `new_uid` (`server/src/pkm/contracts/ops.py`). That alphabet includes `_`, so a copy's uid can itself start with `fl_` and be counted. It has been seen once.

## Fix

Either of:

- seed with uids a random one cannot match. `new_uid` returns 12 characters, so check what length or shape `_uid` and the hand-written `fl_side99` / `fl_side100` would need;
- count the seeded uids by exact value rather than by prefix.

Other tests in the file call `_count` the same way, so change the helper or its seeds rather than this one assertion.
