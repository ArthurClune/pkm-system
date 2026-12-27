---
# pkm-nmlq
title: A first todo load that fails just after the connection comes up is not tried again
status: completed
type: bug
priority: low
created_at: 2026-12-24T01:46:40Z
updated_at: 2026-12-26T23:20:09Z
parent: pkm-1aqj
---

## Symptom

The app starts, the live connection comes up while the first `GET /api/todos` is still out, and that request then fails. The nav shows no overdue count and the daily note says "Could not load what is due" until Retry, a visit to a view with todos, or a reconnect. Worked out from the code, not reproduced.

## Cause

`TodoFeedProvider` reloads after a failed load only when the connection's status changes to connected. Here the status had already changed when the load failed.

## Checklist

- [x] One more try when a first load fails with the connection up, and no more than one, so that a failing server gets no steady stream of requests
- [x] docs/architecture/contracts/frontend.md, the table of when the feed loads, and the store's property suite

## Summary of Changes

Reproduced in Chromium: the first GET /api/todos held until the socket had
opened and then answered with an error status was the only one the app ever
sent. A request that fails with no answer at all does not show it, because the
replica then answers. So the symptom ("Could not load what is due", no overdue
count) needs an error status, or a replica that cannot answer.

Cause: as above. The connection's own reload had been and gone before the load
failed, and a failure never led to another request.

The store (feedStore.ts) now loads once more, after the usual wait, the first
time a load fails with the connection up while no load has landed. It does so
once in its life, so a server that goes on failing gets one request more than
before. A failure with the connection down does not use it up: the connection
coming up loads, and if that load fails it has its one more try.

Rule: docs/architecture/frontend.md, "The todo feed", and the table of when the
feed loads in contracts/frontend.md. The store's property suite has the rule in
its model, three reach floors and two new mutants.
