---
# pkm-2gg3
title: Offline after a flapping link, an open page can lack a change this device has already pulled
status: scrapped
type: bug
priority: low
created_at: 2026-12-27T08:44:32Z
updated_at: 2027-01-01T10:24:51Z
---

## Symptom

Offline, a page that was on screen as the link went can lack a line that
another device added, or show the older text of a line it changed, although
this device has already pulled the change. Reads made elsewhere, such as the
page opened again, show it.

A variant: an edit that an earlier page load made and did not deliver does not
show on such a page, and a line that another device deleted is still there.

## How it is reached

1. A page is on screen and the link goes. Another device writes to the page.
2. The link comes back and the pull brings the change. The batch itself was
   never heard over the socket.
3. The link goes again before the page's own read is answered. In a browser that
   read was sent about 10 ms after the pull, so the link has to fail within that
   one request: a flapping link.

The variant needs a reload with an undelivered edit as well.

## How it ends

- At the reconnect, which reads the page in full.
- When the page is left and opened again, still offline.

The page gets no template meanwhile, since it is marked as one that may lack
something.

An edit made over the older text is not lost, but it is hashed against that
text, so the server takes it as a conflict: the other device's text goes to a
`[[conflict]]` entry on the day's page. In the variant, editing the same line
again puts the user's own earlier text there. With the replica's page on
screen there would be no conflict.

## Cause

`outlasts` in `web/src/outline/outlineState.ts`. A page on screen keeps its
tree when a replica that is late or offline answers, because the tree has every
batch its outline heard and the replica may not. Taking the replica's page
instead took away lines that someone was typing in. The rule cannot tell the
opposite case, in which the replica has a batch that the tree does not. In the
variant, the answer lacks a line that no undelivered write took off the page,
so it is not taken for the undelivered edit either.

Before that rule the replica's page was shown in both cases, so this is a step
back in exchange for keeping lines that are being typed in.

No property measures it: the page-read model skips the comparison offline when
another device has written (`run()` in
`web/src/props/outline/pageReadHarness.tsx`).

## What a fix would need

To know which of the two is ahead, batch by batch. Taking the replica's page
whenever the tree is known to lack a line was tried: it brought deleted lines
back, because nothing records which of the batches heard a full read has
already settled. A fix needs that record for the tree, and to know which
batches the replica's answer holds. Then the answer can be taken when it holds
every batch the tree has.

## Checklist

- [ ] Record which batches a full read has settled
- [ ] Take the replica's page when it holds all that the tree has
- [ ] Lines being typed in still stay when the replica lacks them
- [ ] Remove the skip in the page-read model, for lines and for text

## Reasons for Scrapping

Accepted. It puts itself right at the reconnect, or when the page is opened again. It takes a link that comes and goes within one request.

Decided with Arthur on 2027-01-01, in a pass over the open sync beans. Take it up again if it is seen in use.
