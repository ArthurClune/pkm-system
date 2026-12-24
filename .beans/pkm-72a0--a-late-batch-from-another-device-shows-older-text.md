---
# pkm-72a0
title: A late batch from another device shows older text until the page is next read
status: todo
type: bug
priority: low
created_at: 2026-12-24T05:28:23Z
updated_at: 2026-12-24T05:28:23Z
---

## Symptom

A page is open. Another device's edit to a block is committed, then this device's edit to it is delivered and the page is read. The other device's batch arrives after that, and the block shows its older text until the next read. Editing it then sends the hash of the older text, so the server should keep a conflict copy (from the code). Nothing typed is lost. Reproduced against a fake server.

## Cause

A batch carries nothing that says whether a read already has it, so an open page applies it again.

## Checklist

- [ ] Give page payloads and batches a common sequence, and skip a batch the read already has
- [ ] docs/architecture/frontend-editor.md, and drop the exception for this order from the page-read property suite
