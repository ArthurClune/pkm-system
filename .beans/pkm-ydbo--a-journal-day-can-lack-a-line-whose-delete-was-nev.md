---
# pkm-ydbo
title: A Journal day can lack a line whose delete was never delivered
status: completed
type: bug
priority: low
created_at: 2026-12-27T11:17:01Z
updated_at: 2026-12-27T11:17:01Z
---

## Symptom

After a reload with an undelivered delete, a day of the Journal can show
without the line, though the server still has it. It takes a local store that
is lost, or a delete that is refused, while the Journal's days are being read
from that store because the server cannot be reached. The line comes back with
the next read of the day.

## Cause

A request for several days is judged when it answers: a day is read again if a
write that an earlier page load left has ended meanwhile and is about that day.
A delete names only its block. The day came without the block, so nothing showed
that the delete was about it, and the day was taken as it was.

## Checklist

- [x] A day is read again if such a write was refused, or the store lost
- [x] The property suite reaches the case

## Summary of Changes

`captureActiveOutlineReads` (web/src/outline/outlineSessions.ts) tells a
refused leftover from a delivered one. A refused one sends every day that had
no session back, as a single page already did. With the replica lost and no
server in reach, those days show "Could not load" until the resync after the
reconnect. Found by the page-read property
suite: "shown: expected".

Rule: the contract docs/architecture/contracts/frontend-editor.md, "What else
asks for a read".
