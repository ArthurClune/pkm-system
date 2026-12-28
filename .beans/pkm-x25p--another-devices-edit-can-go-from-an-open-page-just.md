---
# pkm-x25p
title: Another device's edit can go from an open page just after a reconnect
status: completed
type: bug
priority: normal
created_at: 2026-12-28T15:20:55Z
updated_at: 2026-12-28T16:26:16Z
---

## Symptom

A page is open. After a reconnect it is read again. Another device's edit that arrives after the answer and before the page is drawn with it goes from the page again, which then shows the older text until it is next read. The server has the edit. Editing the line meanwhile should leave a conflict copy.

Reproduced twice in unit tests, once through PageView with a fake server. The same edit just after the drawing stays. Not tried in a browser, so how often it happens is not known: the time between the two is short.

## Cause

The effect on initial in web/src/outline/useOutline.ts gives the page's session the tree that the view was drawn with, as a new read. Every view got that tree from the session, so in the app it does nothing, except when the session has moved on since. Then it puts the older tree back.

## Checklist

- [x] A failing test: a remote batch between receiveAuthoritative and the rerender with its tree stays
- [x] The effect goes. initial is for the first mount only
- [x] The two tests in useOutline.reconciliation.test.tsx that give a tree through the prop give it through the session
- [x] The page-read property reaches a batch in that gap, with a floor and a mutant

## Summary of Changes

Symptom: another device's edit goes from an open page that has just been read again, until the next read. Cause: the effect on `initial` in `useOutline.ts` put the tree a view was drawn with back into the session, over a batch heard since the read's answer. The effect is gone, and `initial` is for the first mount only. The rule is in docs/architecture/frontend-editor.md, "Driving a session from a view".

One test changed its claim, since the prop was the only way to it: a page read again no longer flushes a live draft first. No view ever got that flush, because each gave the session's own blocks back. The test now holds what a read through the session does: the draft stays, and its flush names the text it was typed over.

The page-read property has the rule `heard`, a batch between a read and its drawing (with a floor), and the mutant "a view gives the session the page it is drawn with".
