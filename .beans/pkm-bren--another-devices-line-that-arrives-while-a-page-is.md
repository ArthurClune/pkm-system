---
# pkm-bren
title: Another device's line that arrives while a page is being drawn can stay missing, or get a template above it
status: completed
type: bug
priority: low
created_at: 2026-12-24T05:48:08Z
updated_at: 2026-12-27T08:11:11Z
---

## Symptom

Both need a batch from another device to land between a page's read being taken and its outline being drawn. Both reproduced against a fake server.

- The batch is not applied and the page is read again. If that read fails, the other device's edit stays missing until a resync or, from the code, the read after the next write here.
- A page with a template is read as empty and another device's first line arrives in that gap: the template is written above the line.

## Cause

The first: nothing retries a read asked for because the page may lack something (`outlineState.ts`, `remote-ops` with no outline mounted). The second: `EditablePage.tsx` seeds the template although the page is marked as maybe lacking a batch (`mayLack`).

## Checklist

- [x] Do not seed a template while `mayLack` is set
- [x] Try the read again when it fails, with a limit
- [x] A test of the same gap for a sidebar panel

## Summary of Changes

Symptom: another device's line stayed missing from an open page when the read that was to bring it failed, and a page with a template (`Book/`, `Paper/`) got the template above another device's first line. Both on a page and in a sidebar panel.

Cause: a tree marked `mayLack` was read again once, and nothing followed if that read failed. The template was seeded whenever the tree was empty, whatever the mark said.

Fix:

- A page that may lack something is read again after each of `RETRY_DELAYS_MS` (`outlineSessions.ts`, `scheduleRetry`). It stops when the page is read in full, when its last outline goes, while the socket is known to be down and while a repair runs. An answer never replaces text typed since it was asked for.
- `outlineState.ts::mayTakeTemplate` is the one rule for the click and for every route that seeds. A page that may lack blocks gets no template.
- A server read that fails while the socket still counts as connected is answered by the replica. That answer is now marked as offline, for the journal too.
- A page on screen keeps its tree when a replica that is late or offline answers, so a line that came over the socket, and what is being typed in it, stay. Only a write that an earlier page load left has the answer taken, and then only if it lacks no line but those that write took away (`outlineState.ts::outlasts`). So a line whose delete is still queued goes offline too.
- A repair that finds none of the page's blocks leaves a page on screen as it
  is, to be edited, and has it read again. The text box is not taken away while
  someone types in it, so the caret and the focus stay where they are.
- Found by the property suite on the way: a page a repair left without blocks to edit was not read again until its write settled, and a page asked for just before the replica was lost could show a write that went with it.

Rule: docs/architecture/frontend-editor.md, "Reading a page while a write to it waits", and its contract, "Per-title outline sessions".
