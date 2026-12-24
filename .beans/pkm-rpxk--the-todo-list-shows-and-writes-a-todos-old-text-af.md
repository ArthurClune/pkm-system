---
# pkm-rpxk
title: The todo list shows and writes a todo's old text after a reload with an edit still queued
status: todo
type: bug
priority: normal
created_at: 2026-12-24T01:44:30Z
updated_at: 2026-12-24T01:44:38Z
parent: pkm-1aqj
---

## Symptom

Type more words into a todo on a slow connection, and reload or reopen the app before they are delivered. The Todos page and the due strip show the todo without the new words. Ticking it there writes the old text, so the block ends up as the old text ticked and the new words are in a copy under a `[[conflict]]` header. It lasts until the queued edit is delivered and the feed has loaded again.

Worked out from the code, not reproduced.

## Cause

The first load reads the server, which does not have the edit. A batch left in the queue from before the reload is never told to the feed (`subscribeLocal` in `web/src/sync/session.ts`), so nothing is replayed over the answer (`readTodos` in `web/src/todos/feedStore.ts`).

## Likely fix

Read the todos from the replica while this tab has writes waiting, which is the rule pkm-adur gives to the reading of a page. The replica already holds them.

## Checklist

- [ ] Reproduce with a held delivery and a reload
- [ ] The feed's first answer holds the edits still queued
- [ ] The contract's table of the feed's loads, and the store's property model
