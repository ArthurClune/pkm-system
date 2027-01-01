---
# pkm-2j6h
title: The queue property can miss its floor for a discarded failed mark
status: scrapped
type: bug
priority: low
created_at: 2026-12-29T16:33:00Z
updated_at: 2027-01-01T10:24:51Z
---

`web/src/props/sync/queue.prop.ts` fails now and then because the label
"discard of a failed mark, no repair running" misses its reach floor of
0.0007. The queue's rules hold in those runs: the run drew too few sequences
that discard a poison mark which failed while no repair was running.

Seen in 1 of 6 runs of the file alone before the copy of unstored text was
added, with 7 in 10,000. Later runs had 12 or more in each of 30.

Raise how often the generator reaches that shape, or measure the floor again
over many runs. Do not drop it: without the shape, a discarded mark could
leave the queue wrong unseen.

## Reasons for Scrapping

Merged into pkm-yzer, which has its text.
