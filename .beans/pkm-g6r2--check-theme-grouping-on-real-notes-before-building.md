---
# pkm-g6r2
title: Check theme grouping on real notes before building it
status: in-progress
type: task
priority: normal
created_at: 2026-12-23T10:00:05Z
updated_at: 2026-12-24T17:38:48Z
parent: pkm-1aqj
blocked_by:
    - pkm-n7ur
---

Read-only. Run the proposed grouping over several recent weeks and judge the groups by eye with Arthur. Real page names and note text stay out of this repo; record only what the rule got right and wrong.

Rule to test: on a daily note, a line takes its theme from its outermost block (usually a meeting line that links a project). That is how those pages are structured. Pages group by the links between them. Whatever joins no group is listed as such, never dropped.

- [x] Script the grouping
- [ ] Review the groups for several separate weeks
- [ ] Record the rule that worked, or why none did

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
