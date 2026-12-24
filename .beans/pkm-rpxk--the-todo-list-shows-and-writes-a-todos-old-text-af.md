---
# pkm-rpxk
title: The todo list shows and writes a todo's old text after a reload with an edit still queued
status: completed
type: bug
priority: normal
created_at: 2026-12-24T01:44:30Z
updated_at: 2026-12-24T17:56:24Z
parent: pkm-1aqj
---

## Symptom

Type more words into a todo on a slow connection, and reload or reopen the app before they are delivered. The Todos page and the due strip show the todo without the new words. Ticking it there writes the old text, so the block ends up as the old text ticked and the new words are in a copy under a `[[conflict]]` header. It lasts until the queued edit is delivered and the feed has loaded again.

Reproduced in Chromium: with every delivery failing, the Todos page showed the old text for as long as the edit waited.

## Cause

The first load reads the server, which does not have the edit. A batch left in the queue from before the reload is never told to the feed (`subscribeLocal` in `web/src/sync/session.ts`), so nothing is replayed over the answer (`readTodos` in `web/src/todos/feedStore.ts`).

## Likely fix

Read the todos from the replica while this tab has writes waiting, which is the rule pkm-adur gives to the reading of a page. The replica already holds them.

## Checklist

- [x] Reproduce with a held delivery and a reload (web/e2e/todo-leftover.spec.ts)
- [x] The feed holds the edits still queued as soon as local storage has listed them
- [x] The contract, and a property. No load rule changed, so the sync suite has the property rather than the store's model

## Summary of Changes

The queue gives each batch an earlier page load left undelivered a ticket at startup (`adoptLeftovers` in `web/src/sync/opQueue.ts`), and the session tells `subscribeLocal` of them before any can be delivered. The todo feed replays them over the server's answer, as it does any edit of this page load.

Not the replica read suggested above: the feed already knows how to hold an undelivered edit, and only had to hear of it.

- The sync property suite checks that every leftover is told of once, in order, and that its ticket ends as the batch does.
- Rules: `docs/architecture/frontend.md` § The todo feed, and `docs/architecture/contracts/frontend.md` § The todo feed.
- A leftover goes before every edit of this page load, even one told of first: the replica can take a second or more to open, and a todo can be ticked by then. The feed's property suite draws this.
- Left as it is: until the replica has opened, the list still shows the server's old text, and a tick made then starts from it.
- The same fault in an ordinary page is pkm-3xp1.
