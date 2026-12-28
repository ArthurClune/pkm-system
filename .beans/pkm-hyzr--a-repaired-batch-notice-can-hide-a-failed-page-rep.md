---
# pkm-hyzr
title: A repaired-batch notice can hide a failed page repair and its Retry
status: todo
type: bug
priority: low
created_at: 2026-12-28T15:17:14Z
updated_at: 2026-12-28T15:17:14Z
---

## Symptom

From the code, not seen in the app. A rejected batch's repair is running, a second one's mark fails and the user dismisses it, and a page's repair then starts and fails. When the first repair succeeds, its notice replaces the failed page repair's banner, with its Retry. The next connect still runs that repair again.

## Cause

transitionSync (web/src/sync/syncState.ts) lets repair-succeeded replace an outline problem that is not repaired. Found by comparing the reducer with one that keeps a slot for each source, over every state it can reach.

## Checklist

- [ ] A failing test in syncState.test.ts with those events
- [ ] The failed page repair stays shown
- [ ] The row in docs/architecture/contracts/sync-recovery.md, What the UI shows
