---
# pkm-xupm
title: A quoted attribute line is recorded as a reference to a page named with its > mark
status: todo
type: bug
priority: normal
created_at: 2026-12-26T23:19:47Z
updated_at: 2027-01-01T10:29:12Z
---

## Symptom

Write the block `> Key:: value`. The link drawn goes to the page Key, but the reference is recorded against a page called `> Key`. So the block is missing from Key's linked references, and a page named `> Key` appears. Seen while fixing pkm-zdlp; both extractors, web and server, do it.

## Cause

The attribute name is read from the start of the stored text, quote prefix included, while the renderer takes the prefix off first.

## To decide

Whether a quoted line can be an attribute at all. If it can, both extractors take the prefix off, with a parity fixture, and stored references need a reindex. If not, the renderer should not draw the link.

- [ ] Decide
- [ ] Web, server and the renderer agree, with a parity case
