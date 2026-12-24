---
# pkm-g6r2
title: Check theme grouping on real notes before building it
status: completed
type: task
priority: normal
created_at: 2026-12-23T10:00:05Z
updated_at: 2026-12-24T20:04:07Z
parent: pkm-1aqj
blocked_by:
    - pkm-n7ur
---

Read-only. Run the proposed grouping over several recent weeks and judge the groups by eye with Arthur. Real page names and note text stay out of this repo; record only what the rule got right and wrong.

Rule to test: on a daily note, a line takes its theme from its outermost block (usually a meeting line that links a project). That is how those pages are structured. Pages group by the links between them. Whatever joins no group is listed as such, never dropped.

- [x] Script the grouping
- [x] Review the groups for several separate weeks
- [x] Record the rule that worked, or why none did

## Results so far

Run read-only over five separate weeks from February to December 2026.

| Rule | Result |
|---|---|
| A daily line takes its theme from its outermost block, the project first when it links one | right for the lines that link a project |
| Pages group by the links between them, followed as a chain | fails: one hub joins unrelated pages, so a busy week was mostly one group of 75 pages, and a project meeting landed in a reading group |
| A page joins only the page that most of the week's other edited pages link to, one hop | sensible reading groups, once pages that work as tags are left out. Up to two thirds of a week's pages join none |
| A meeting that links no project takes the project its other names last went with | tested by hiding known projects: right 21 times, wrong 5, no guess 21 |

Daily notes are mostly meetings, so few themes a week come from them: three to five. Most edited pages are reading, and they join no project.

## Decided with Arthur, 2026-12-24

- A project can hold any type of page, reading included: a body of notes on one subject is a project too. Not only meetings and project pages.
- The app does not guess or suggest a project for a page that names none. He gives that context himself, so the last rule in the table is dropped.

## Rules tried after that

| Rule | Result |
|---|---|
| A marked page is a project, and every page that links to it belongs | good for a work project (12 pages at most). A broad subject brings in over a hundred pages and still misses most of its own. A page being written gets almost nothing: its material is what it links to |
| A marked page, with the pages tagged with it and the pages it links to | gathers too little: 6 of 13 edited pages in the best week, 2 to 12 pages in the others |
| The same, but only its links under a "Sources" or "See also" heading | 4 pages at most; few pages have such a section |
| **Clusters: pages edited in the window that link to each other, with no marking** | the one that worked |

## The rule that worked

Agreed with Arthur on 2026-12-24, the range of cluster sizes included. What he wants is elastic groups, so that whatever he is working on shows up.

- Take the blocks edited in the window, on pages other than daily notes, and the links in them. Two pages edited in the window are joined when one of those blocks links one to the other. A cluster is everything joined that way.
- A page that more than 30 others link to joins nothing. Without that, broad subjects tie unrelated work together.
- Edits made in a minute that changed more than 20 pages are left out. They are bulk edits (one put 171 pages in one cluster). With them out, the largest weekly cluster of the year is 23 pages, and the largest over 28 days is 66.
- Pages that work as tags or lists (the todo page, a reading list) are left out.
- About 40% of a week's edited pages join a cluster, and half over 28 days. The rest are listed, never dropped.
- Over the last 28 days, 6 of 11 top-level daily lines link to a clustered page, and none link to two clusters. Only 2 of 23 open todos do.

A block keeps only its last edit time, so a past window shows less than was edited in it. The current window is not affected.
