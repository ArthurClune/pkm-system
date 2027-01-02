---
# pkm-xupm
title: A quoted attribute line is recorded as a reference to a page named with its > mark
status: completed
type: bug
priority: normal
created_at: 2026-12-26T23:19:47Z
updated_at: 2027-01-02T09:50:52Z
---

## Symptom

Write the block `> Key:: value`. The link drawn goes to the page Key, but the reference is recorded against a page called `> Key`. So the block is missing from Key's linked references, and a page named `> Key` appears. Seen while fixing pkm-zdlp; both extractors, web and server, do it.

## Cause

The attribute name is read from the start of the stored text, quote prefix included, while the renderer takes the prefix off first.

## To decide

Whether a quoted line can be an attribute at all. If it can, both extractors take the prefix off, with a parity fixture, and stored references need a reindex. If not, the renderer should not draw the link.

- [x] Decide: a quoted line is plain text (Arthur, 2027-01-02)
- [x] Refuse a page title that starts with `>` (Arthur, 2027-01-02)
- [x] Web, server and the renderer agree, with a parity case

## Summary of changes

`> Key:: value` is quoted text: no attribute, no link to Key, and no page
named `> Key`. Links and tags elsewhere in the line still count, and a copy of
the block keeps the words `Key::`.

A page title cannot start with `>` at all, the same as the other refused
titles: creating, renaming to, pinning or importing one is refused. In block
text such a ref (`[[> x]]`, `>>> a::b`) is plain text, so the write is never
refused.

The rules are in docs/architecture/titles-and-refs.md (the grammar table and
Refused titles) and docs/architecture/frontend-rendering.md (Quotes).
