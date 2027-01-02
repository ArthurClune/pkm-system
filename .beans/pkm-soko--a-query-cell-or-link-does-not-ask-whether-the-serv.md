---
# pkm-soko
title: A query cell or Link does not ask whether the server would refuse the title it writes
status: completed
type: bug
priority: normal
created_at: 2026-12-28T19:00:05Z
updated_at: 2027-01-02T01:15:00Z
---

Reproduced in unit tests and in the app, both of them.

## Symptom

Type a value into a query cell that links a title the server refuses (one too long, say), or press Link in the unlinked references on such a page. The app would queue the write, the server would refuse it, and the cell would go back with a failure notice. An outline refuses the same text before it is queued, and keeps the draft.

## Cause

`useCellWrites.send` and `UnlinkedSection.linkItem` check only `textLimitViolation`. The outline, undo and the todo lists ask `editRefusal`, which also checks titles.

## Checklist

- [x] Reproduce it in a unit test for each
- [x] Both ask `editRefusal` (perhaps through `queueAndShow`, which both use) and say why nothing was sent
- [x] docs/architecture/frontend-editor.md § Rules an edit must not break: the sentence that states the gap goes

## Summary of Changes

**What a person saw.** A query cell given a link to a title over 1,000
characters, or to one like `[[a#b]]`, showed the value and "… written to …"
with an Undo for a moment. Then the old value came back with "The write to …
failed: ReplicaError: reference title of 1001 characters is over the limit of
1000". Link, on a page stored with a title that is refused now (one ending in
`[`, or longer than the cap), put "ReplicaError: unsupported reference title
syntax" under the row. The typed value was lost.

**Cause.** As above: the two checked only the text limit.

**Now.** `queueAndShow` asks `editRefusal` and throws a `WriteRefusedError`
before anything is queued or shown, so a later caller cannot skip it. The cell
keeps its old value with the editor's own notice ("A page title can't be longer
than 1,000 characters."), and Link shows it under the row. The cell closes as it
does for a text that is too long, so the typed value is still lost there.

The rule is in docs/architecture/frontend-editor.md, "Rules an edit must not
break".
