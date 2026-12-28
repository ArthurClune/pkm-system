---
# pkm-fahf
title: An open page shows another device's edit as sent, not as the server stored it
status: completed
type: bug
priority: normal
created_at: 2026-12-28T15:16:19Z
updated_at: 2026-12-28T15:53:02Z
---

## Symptom

A page is open. Another device, which had not yet seen a page rename or delete, sends an edit of a block on it. The server puts the edit right before it stores it, but the open page shows the text as it was sent, until its next read. Editing the block there can then bring an old link back, drop the right one and leave a [[conflict]] copy.

Server half reproduced through /api/ops. AI is renamed to Cognition, AI2 to AI, and AI is then deleted. A device that saw none of it adds x to "see [[AI]] and [[AI2]]":

| | Text |
|---|---|
| Stored | see [[Cognition]] and AI x |
| Sent to the other clients | see AI and [[AI2]] x |
| Stored after another client adds y to what it was sent | see AI and [[AI2]] x y, with the right text only in the conflict copy |

After a single rename the page shows the old title too, but a later edit there is put right by the server.

Web half read from the code, not run: a mounted outline whose tree is current applies the batch and does not read again (remote-ops in web/src/outline/outlineState.ts).

## Cause

_broadcast_op in server/src/pkm/server/ops_apply.py sends the op as it was before the replay. It corrects the page title and not the text. Not the same as pkm-72a0, which is about a batch that arrives late.

## Checklist

- [x] A failing server test: the text sent to other clients is the text stored, for a replayed edit and for one with a stale unlink
- [x] The echo carries the stored text
- [x] An outline test that the open page shows it
- [x] docs/architecture/write-path.md, Post-commit nudges: the echo's text is the stored one

## Summary of Changes

Symptom: a page open on one device shows another device's edit with an old or
wrong link after a page rename or delete, until it is read again. An edit made
there then brings the old link back and leaves a [[conflict]] copy.

Cause: `_broadcast_op` sent a hashed edit's text as it was before the replay.
It now sends the text the edit left in the block. A create and an edit with no
hash already carried the stored text, since the stale unlink runs before the
op is planned.

- `test_the_echo_of_a_stale_edit_has_the_text_stored` covers a replay and a
  stale unlink with a replay.
- The ops state property checks each batch's echo against the stored text, and
  a tooth shows that it catches the old behaviour.
- An outline test pins that an open page shows the echo without a read and
  hashes its next edit on it. The web needed no change.
- The rule is in docs/architecture/write-path.md, Post-commit nudges.
