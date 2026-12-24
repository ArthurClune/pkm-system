# Clusters on Current Work

Approved by Arthur on 2026-12-24, from the check of the grouping rule on his
notes (pkm-g6r2). First part of pkm-xh42.

## Intent

Current Work is a flat list of pages by the time they changed. Arthur wants
elastic groups: whatever cluster of pages he is working on shows up, without
marking anything.

## Goals

- Current Work groups the pages edited lately by the links between them.
- Nothing is lost: a page in no cluster is listed, and what is left out is
  counted.
- An agent can read the same clusters.

## Non-goals

- "Keep as project" and project pages. They wait until the clusters have been
  used for a while.
- Todos in a cluster: only 2 of 23 open ones linked to a clustered page.
- A week grid, naming or editing a cluster, splitting a large one.

## Anti-goals

- The app never puts a page in a project, or suggests one.
- No page title of Arthur's in the code, as a rule or an exception.

## The rule

Over a window of 7, 14 or 28 days that ends now:

1. **Edits** are the blocks whose last edit is in the window. A minute in which
   more than 20 pages changed is a bulk edit, and its blocks do not count.
2. **Pages** are the pages of those blocks, daily notes aside.
3. **Links:** two of those pages are joined when an edited block of one links to
   the other. An attribute name (`Tags::`) is not a link here; the tags after it
   are.
4. A page that more than 30 other pages link to, daily notes aside, joins
   nothing. It is still listed.
5. A **cluster** is every page joined that way, directly or through others: two
   pages or more.
6. A **line** is a top-level block of a daily note. It is in each cluster that an
   edited block in it (itself included) links to.

| | |
|---|---|
| A cluster's name | its page joined to the most others in it; a tie goes to the latest edited, then the lowest page id |
| Order of clusters | latest edited page first, then the lowest page id |
| Order of pages, in a cluster and in the rest | latest edited first, then the lowest page id |
| Order of lines | latest edited first, then uid |
| Rest | every page of step 2 in no cluster |
| Left out | the number of pages, daily notes aside, changed in the window by bulk edits alone |

30 and 20 were tried on a year of real notes: the largest weekly cluster was 23
pages, and about 40% of a week's pages were in one. A list of tag-like titles was
tried beside the 30 and changed nothing.

A block keeps only its last edit time, and a move or an indent counts as one.

## Approaches

| | Approach | Verdict |
|---|---|---|
| A | The server works the clusters out on each read, with an offline twin | **Chosen.** Current Work already works this way, and the CLI and MCP get it |
| B | The browser works them out from pages and links | Rejected: the CLI and MCP could not use it |
| C | Clusters are stored | Rejected: they would go stale, and are meant to move with the work |

## What he sees

```
Current Work        [Clusters] By time       7 days · 14 days · 28 days

Glaze recipes                                                   5 pages
  Glaze recipes · Kiln schedules · Paper/Slow cooling …
  December 22nd, 2026   Tried the second kiln schedule

Not in a cluster                                               14 pages
  …
3 more pages were changed only by bulk edits. They are under By time.
```

- It opens on Clusters over 14 days. "By time" is today's page, unchanged.
- The view and the window are in the address (`?view=time`, `?days=28`), the
  defaults left out, so a link and Back return to them. An unknown value reads as
  the default.
- With no clusters it says so, and the rest is listed.
- It works offline.

## Interfaces

- `GET /api/current-work/clusters?days=7|14|28` (default 14)
- `pkm current-work [--days 7|14|28] [--json]`
- MCP `current_work(days=14)`, read-only, so the assistant has it too

## Left to the builder

Styling within the existing tokens and control classes; the exact wording of the
CLI and MCP output.
