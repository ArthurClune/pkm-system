---
# pkm-q7w3
title: Undo treats a Japanese or Chinese sentence as one word, so it is refused more often
status: scrapped
type: feature
priority: deferred
created_at: 2026-12-27T21:07:57Z
updated_at: 2027-01-01T10:29:11Z
parent: pkm-1aqj
---

Undo and redo of a text edit go by whole words, and a word ends at a space (`wordsOf` in `web/src/outline/carryEdit.ts`). Japanese and Chinese are written without spaces, so a whole sentence is one word.

## What someone sees

Change a Japanese or Chinese sentence, and let a list, a query cell or another device change another part of it. Cmd-Z says "Nothing to undo: it has changed since." In an English sentence the same undo goes through. No text is lost.

## Figures

How often two random changes to one sentence fall in the same word, over three invented sentences for each language:

| Words split at | Japanese | Chinese | English |
|---|---|---|---|
| spaces (today) | 100% | 100% | 3% |
| spaces and punctuation | 31% | 37% | 3% |
| `Intl.Segmenter`'s words | 1% | 0% | 3% |

## Not checked

- Safari: whether its `Intl.Segmenter` splits these languages as well, and the same way after an update. An undo compares texts split in one go, so two devices need not agree.
- The time it takes on a long block.
- Links and tags have to stay whole, as they do now.

- [ ] Check the three above, Safari on the iPad first
- [ ] Split runs without spaces in `wordsOf`, with a test for each language
- [ ] `carryEdit.props.test.ts` still holds


## Deferred

Arthur decided to defer this: nobody who uses the app writes Japanese or Chinese.

## Reasons for Scrapping

Accepted by Arthur on 2027-01-01, in a pass over the deferred beans. Nobody who uses the app writes Japanese or Chinese, and no text is lost. Take it up again if that changes.
