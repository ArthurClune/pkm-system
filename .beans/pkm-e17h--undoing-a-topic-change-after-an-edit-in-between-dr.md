---
# pkm-e17h
title: Undoing a topic change after an edit in between drops a ((uid)) from the old topic
status: scrapped
type: bug
priority: normal
created_at: 2026-12-24T15:29:16Z
updated_at: 2026-12-26T19:50:03Z
---

A hand-written `topic:` can hold a block reference, such as `{{TODO | topic: Home ((uid))}}`. Set the topic to Work on the Todos page, edit the block's text, then undo the topic change: the marker comes back as `topic: Home`. An old topic that was only a reference comes back as no topic.

With no edit in between, the undo restores every byte.

## Cause

`web/src/todos/todoWrites.ts` cannot put the old text back once the block has changed, so it writes the old topic with `withTopic`. That cleans the name through `topicValue`, which drops block references. A hand-typed tag mark (`topic: #Home`) loses its `#` the same way.

The reference names nothing in the topic, so what is shown does not change. The loss is of text the user typed.

- [ ] Undo puts the old `topic:` segment back as it was typed
- [ ] Unit test: a topic with a reference, one with a `#`, and one that is only a reference, each undone after an edit


## Reasons for Scrapping

Arthur's ruling, 2026-12-26: needs a hand-typed topic holding a block reference or a tag mark, and an edit between the change and its undo. The topic shown stays the same.
