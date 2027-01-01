---
# pkm-m8rc
title: A page stays on Loading after the local database dies with an edit to it unsent
status: todo
type: bug
priority: normal
created_at: 2027-01-01T14:41:08Z
updated_at: 2027-01-01T14:41:08Z
---

## Symptom

A page opened from a link stays on "Loading…" until the app is reloaded. It happens when this page load made an edit to it that the replica has stored, the server has not had, and the replica's worker then died. The next page load sends the edit.

Text can be lost on a page that is still open: what is typed into that same line after the worker died is gone after the reload. Seen in a browser, with the worker ended by hand. A new line typed then is kept.


## Cause

`readSource` (`web/src/outline/outlineState.ts`) asks the replica alone while every waiting write is stored in it. With the replica gone there is no answer, and the queue leaves the delivery of a stored row unsettled until it is disposed of, so nothing ends the wait. `forgetLeftoverWrites` does end it for the writes an earlier page load left.

Seen in a unit test, not in a browser: a `PageView` of a page with a write that is stored and never delivered, after `forgetLeftoverWrites`, still shows "Loading…" after 3 seconds.

## To settle

- [ ] Why a later edit to the stored line is lost, when a new line is kept
- [ ] Whether the page should be read from the server with those writes put on it, as is done for a query
- [ ] A view whose page was renamed elsewhere is held in this case, because a new one could not load. Once it can, the view should be let go: docs/architecture/contracts/frontend-editor.md, A page renamed elsewhere
