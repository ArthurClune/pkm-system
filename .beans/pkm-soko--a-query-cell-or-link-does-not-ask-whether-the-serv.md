---
# pkm-soko
title: A query cell or Link does not ask whether the server would refuse the title it writes
status: todo
type: bug
priority: normal
created_at: 2026-12-28T19:00:05Z
updated_at: 2027-01-01T10:29:12Z
---

By reading, not reproduced.

## Symptom

Type a value into a query cell that links a title the server refuses (one too long, say), or press Link in the unlinked references on such a page. The app would queue the write, the server would refuse it, and the cell would go back with a failure notice. An outline refuses the same text before it is queued, and keeps the draft.

## Cause

`useCellWrites.send` and `UnlinkedSection.linkItem` check only `textLimitViolation`. The outline, undo and the todo lists ask `editRefusal`, which also checks titles.

## Checklist

- [ ] Reproduce it in a unit test for each
- [ ] Both ask `editRefusal` (perhaps through `queueAndShow`, which both use) and say why nothing was sent
- [ ] docs/architecture/frontend-editor.md § Rules an edit must not break: the sentence that states the gap goes
