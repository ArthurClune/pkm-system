---
# pkm-nmlq
title: A first todo load that fails just after the connection comes up is not tried again
status: todo
type: bug
priority: low
created_at: 2026-12-24T01:46:40Z
updated_at: 2026-12-24T01:46:40Z
parent: pkm-1aqj
---

## Symptom

The app starts, the live connection comes up while the first `GET /api/todos` is still out, and that request then fails. The nav shows no overdue count and the daily note says "Could not load what is due" until Retry, a visit to a view with todos, or a reconnect. Worked out from the code, not reproduced.

## Cause

`TodoFeedProvider` reloads after a failed load only when the connection's status changes to connected. Here the status had already changed when the load failed.

## Checklist

- [ ] One more try when a first load fails with the connection up, and no more than one, so that a failing server gets no steady stream of requests
- [ ] docs/architecture/contracts/frontend.md, the table of when the feed loads, and the store's property suite
