---
# pkm-yfv1
title: A put-back that fails is not tried again until the next page load
status: todo
type: task
priority: low
created_at: 2026-12-30T00:23:48Z
updated_at: 2026-12-30T00:23:48Z
---

At startup the page puts back text that an earlier page load kept in localStorage. When the replica refuses that write or does not answer in time, the entries are left for the next page load, and this one goes on without them. Two things follow:

- The text is not shown until the app is opened again.
- Edits stored behind it, or typed meanwhile, are sent first. The older text then lands after the newer, takes the line, and the newer goes to a conflict copy. Neither is lost.

Holding back the rows behind it was rejected: one write that keeps failing would stop everything from being sent.

A second try before the first drain would cover a failure that passes. After a timeout the first try may still be stored, which a second must allow for (a batch that has a row is not stored again).

- [ ] Try again once before the first drain, and decide whether to try again later in the page load
- [ ] The sync and unstored properties: a second failure must still be reachable
