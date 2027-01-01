---
# pkm-jpdm
title: Offline, a page can lack a line pulled while it was being read
status: scrapped
type: bug
priority: low
created_at: 2026-12-27T14:08:13Z
updated_at: 2027-01-01T10:24:51Z
---

## Symptom

Offline, a page can lack a line that this device already has. A page whose only
line was deleted here shows as empty, with "Click to start writing…", though
another device's line has been pulled. The line comes with the next reconnect.
Nothing is lost, and no template is put on such a page.

## Steps

1. A page has one line. Delete it, and leave the page before that is delivered.
2. Go offline and open the page again, which asks the replica for it.
3. Before the replica answers, the socket comes up, a pull brings another
   device's line on that page, and the socket goes down again.

All of step 3 has to fit into one read of the replica. That takes milliseconds,
and a reconnect waits seconds, so nobody is expected to meet it.

## Cause

`replicaFetch` (web/src/api/client.ts) asks again if the socket is up when an
answer asked for offline comes. Here it is down both when the replica is asked
and when it answers, so the change in between is not seen.

A fix would compare a count of the socket's changes, or of pulls, instead of the
socket's state at both ends.

## Note for the model

The page-read property suite accepts this: `pageKnown` in
web/src/props/outline/pageReadHarness.tsx judges an offline page by the replica
as it was asked, and says so. A fix takes that out.

## Reasons for Scrapping

Accepted. It puts itself right at the reconnect. It takes a socket that comes up, pulls and goes down within one read of the replica. The page-read property goes on judging an offline page by the replica as it was asked (`pageKnown`).

Decided with Arthur on 2027-01-01, in a pass over the open sync beans. Take it up again if it is seen in use.
