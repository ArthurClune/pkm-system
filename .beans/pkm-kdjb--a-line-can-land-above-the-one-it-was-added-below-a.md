---
# pkm-kdjb
title: A line can land above the one it was added below, after a reload with an undelivered move
status: completed
type: bug
priority: low
created_at: 2026-12-27T12:18:38Z
updated_at: 2026-12-27T12:18:38Z
---

## Symptom

A line added below another can land above it. It takes a line that was moved
up while offline, a reload before that move was delivered, and the moved line
deleted, or dragged to another page, just after the reload, before the queue is
up. The page looks right until then, because the moved line is gone from it.

## Cause

A move names only its block. A page finds out that a write from before the
reload is about it by the blocks it shows, and this one no longer showed the
line. So it did not read again, and kept the positions from before the move.
The next line was placed by those.

## Checklist

- [x] A page knows such a write by a line deleted there since it was opened
- [x] The same for a line dragged to another page
- [x] The property suite reaches the case and fails with the bug put back. Its
      drags stay on the page, so unit tests cover the drag to another

## Summary of Changes

The session keeps the blocks deleted here or dragged to another page
(`deletedBy` and `draggedOff` in web/src/outline/outlineState.ts), those below
one included, and matches undelivered writes against them. Found by the
page-read property suite:
"read: expected".

Rule: docs/architecture/frontend-editor.md, "Reading a page while a write to
it waits", and the contract's "Per-title outline sessions".
