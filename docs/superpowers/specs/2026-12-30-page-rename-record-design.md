# A record of page renames

Approved by Arthur on 2026-12-30. Fixes pkm-tjfz, pkm-7h9s and pkm-qyw6, and one
fault found on the way, pkm-0zh1: a line added offline to a page renamed
meanwhile.

## Intent

You can rename, merge and delete pages freely, and a device that was offline
cannot undo it when it syncs. An edit lands as it would have had it arrived
when the device last synced. Its links and its page are then renamed or
deleted along with everything else.

Today a rename is noted per block, against the text the block held
(`block_rewrites`). A link the block did not hold at that moment has no note,
so an edit that carries one brings the old title back, with an empty page.
A block's page has no note at all. All of these happen on today's `main`:

| A device goes offline, then elsewhere | It sends | Today | Wanted |
|---|---|---|---|
| A is renamed to B | a new line on page A | A is made again, holding that line alone | the line is on B |
| A is renamed to B | a block moved onto page A | the same | the block is on B |
| A is renamed to B | a new line reading `[[A]]` | A is made again, empty | `[[B]]` |
| A is renamed to B, and B is deleted | a new line on page A | A is made again | the line is in the daily note, as for a deleted page |
| a user types over `[[A]]`, then A is renamed to B (pkm-7h9s) | an edit of the old text | `[[A]]`, and A is made again | `[[B]]` |
| A is renamed to C, a user types over the link, C is deleted (pkm-tjfz) | an edit of the old text | `[[C]]`, and C is made again | plain text |
| A is renamed to C | an edit that takes `[[A]]` out, then one that puts it back (pkm-qyw6) | `[[A]]`, and A is made again | `[[C]]` |

## Goals

- No edit that says when its device last synced re-creates a page renamed,
  merged or deleted since, or opens another page that has taken the title. The
  few cases left are under [Accepted](#accepted).
- One rule for links and for the page a line goes on.
- The rules that guess whose a link is go: the page's age, and whether a page
  holds the title now.

## Non-goals

- Edits with no sync position (`seen_seq`): the CLI, MCP, and batches the web
  sends without one. They get what the block's notes tell, as today, and
  nothing from the record beyond that.
- Text older than the device's sync position, beyond what the block's notes
  cover today. An undo can put back text from before a rename that the device
  has already seen, and that link keeps the old title.
- Any change to the web app or the wire.
- Telling the user that a link or a line followed a rename.

## Anti-goals

- Losing words. Where an edit would take out a link that someone typed since,
  the overwritten text is kept as a conflict, as today.
- A refused batch. Following a rename can make text longer; it must never
  cause a 400.

## Constraints

- `BEGIN IMMEDIATE` is held throughout, so all work that grows with history is
  charged to the batch's replay budget, or is one load per batch.
- The functional core stays pure: the shell loads the record, the core
  decides.
- The new table and columns are server-only. They must not enter the replica's
  schema, whose hash would make every client rebuild.

## Approaches

1. **The block's notes and the record together, each covering what the other
   cannot.** Chosen by Arthur on 2026-12-30. The first draft had both say where
   a link went, merged in time order. Its review found that this carried off a
   link to a page the device had just made, and left false conflict copies
   after more than ten deletes. So the notes now say how old a text is and
   hold the copies, and only the record says where a title went.
2. **The record alone decides titles.** Least code. But a line being typed
   when the rename arrives is older than its device's sync position, and would
   bring the old page back, which works today. Closing that needs the web to
   send when each text was read.
3. **The record as a fallback**, asked only when a link would end at a page
   that does not exist. Smallest change. It adds a layer to the hardest rules
   in the server, and misses a link that opens another page which took the
   title.

## The record

A new server-only table, `page_renames`, beside `page_deletions`:

| Column | Holds |
|---|---|
| `old_title`, `new_title` | the page's stored titles |
| `merged` | whether a page had `new_title` already |
| `seq` | the journal head after the page row was retitled, or, for a merge, removed |
| `renamed_at` | for pruning, on the same 30-day window as `page_deletions` |

A rename writes one row, and so does a merge. The title migration writes none:
it rotates the database generation, and its spellings resolve through the
title reader afterwards. Renames and deletes together are the **events**, in
`seq` order. No two share a `seq`, since each writes to the journal.

## The notes

A `block_rewrites` step still says that the server turned one text of a block
into another. It gains two journal positions:

| | `base_seq`: the titles in the text before it are as of | `after_seq`: and after it, as of |
|---|---|---|
| a rename, merge or page delete | just before the event | the event |
| the title migration | the journal head before it | the head after it |
| an op whose text the server changed | the position the op's text was read at (`since`, below) | the journal head as it was written |

- A copy for a `((ref))` keeps the position its own text is as of, and goes on
  into an op's step with that position.
- An op writes one step from the text sent to the text stored, however many
  events lie between, and no titles. A route's rows keep the titles they have
  today, which only an older server reads.
- An op's step also names the client that sent it.
- One step per pair of texts: a repeat replaces it.
- **The walk goes forward in time.** It takes a step only if its `base_seq` is
  not below the `after_seq` of the step before. Today it can go from the third
  of three renames (A to B, back to A, to B) on to the second, which is the
  other half of pkm-7h9s.

## The rule

**How old a text is (`since`).** The batch's `seen_seq`, or for a hashed edit
the `base_seq` of the walk's first step, if that is older. An op's step makes
only its own client's text older: another device can have had the same text
from the block itself. As now, a `seen_seq` beyond the journal head counts
every event as newer.

**Which events count.** Those after `since`. An edit with no `seen_seq` takes
its age from the walk's first step, whoever sent it, and counts the events
from there to the last step's `after_seq`. Its own step records that range.
With neither a `seen_seq` nor a step, none count.

**Where a title went.** Take the events that count, in order:

| Event | The title |
|---|---|
| a rename or merge away from it | becomes the new one, and is followed on |
| a delete of it | is gone |
| a rename to it that is no merge, before any event above | named no page at `since`. It stays as it is, whatever comes later: the sender meant a page of that name, not the one that borrowed it |
| any other | no change |

When a step has made `since` older than `seen_seq`, a title that named no page
at `since` is looked up again from `seen_seq`: the user can have added it to
the old text after seeing the rename.

**Text.** Every title in the text as sent is looked up, then all its links
change in one pass, so no link is moved twice.

- A link to a page that is gone becomes plain, or fenced for a leading
  attribute. It keeps the spelling sent, or if the page was renamed first, the
  last name the page had.
- A tag that a name on its way needed brackets for (`#[[Two words]]`) keeps
  them, as it does after two renames of the block itself. Otherwise an edit
  that changed nothing would rewrite the block.
- Copies for `((ref))`s to deleted blocks then go in from the walk's steps,
  oldest position first, since a copy can hold a `((ref))` that a later one
  fills. Each has its own titles looked up from its own position.
- A link that forms across the edge of a copy is looked up last, from that
  copy's position.

Where the walk ends still decides between a clean apply and a conflict, as
today.

### Where each op uses it

| Op | Uses |
|---|---|
| top-level `create` or `move` | its `page_title` as a title. A page that is gone: parked or left in place, reported `page_deleted`, as today; the note names the title as sent |
| `create_page` | the same. Gone: dropped, as today. Renamed: the page exists, so nothing changes |
| `create`, `update_text`, hashed or not | its text |
| an `update_text` whose block is gone, and a `create` whose parent is gone | the text that lands, and `page_title` where it only names a page in a header |
| the `move` of a gone block | `page_title`, to find the siblings to journal |

A child `create` or `move` still follows its parent's page and never resolves
its own `page_title`.

### A link typed back

A clean apply can still take out a link that someone typed after the event:
A is deleted, a user types `[[A]]` again, and an old edit makes it plain. The
edit's sender did not remove that link, so the overwritten text is kept as a
conflict.

The sign of it is an event that counts, moved a title of the sent text, and
lies outside every step of the walk. The block was not holding the link then.
Follow the title through the walk's own events only, by the table above. If
the block now links the title that leads to, and the sent link went elsewhere,
the overwritten text is kept. A title that named no page then was not in the
block, so it is passed over. This takes the place of `drops_retyped_link`.

### Limits and work

- The events after `seen_seq` load once per batch, in one query that takes the
  place of today's. A batch loads the rest of the record, once, only when a
  walk takes a step. What an op does with the events depends on its own
  titles, not on how many there are.
- Each pass over a text is charged as a replay step is, for creates and
  hashless edits too.
- A text is judged against the text limits only if a rename or a copy made it
  longer. The two backticks of a fence are allowed past them, as today.
- A hashed edit past a limit or the budget lands `over_limit`, as now.
- A `create`, a hashless edit or a parked text past either is written with
  every link that would have moved made plain. It is never refused and never
  skipped for this. Its step is recorded like any other, so the device's next
  edit applies clean and its links are looked up afresh.

## What changes for the user

Beyond the table at the top:

- **A page is deleted, someone types its link back, and that new page is
  renamed.** Today an old edit's link follows the new page. It will go plain,
  and the overwritten text is kept in the daily note. That is already what
  happens when the new page is not renamed.
- **A page is renamed, and someone types the old link back into the block.**
  Today an old edit applies as sent and its link opens the new page of that
  name. It will follow the rename, and the overwritten text is kept.
- **A link whose page was renamed and then deleted** goes plain under its last
  name. Today it keeps the name the device sent in some cases.
- **A page renamed twice**, the second time after a user typed over the block,
  is followed all the way. Today the link goes plain, as it can for a page
  renamed away and back.
- **A page the device made offline** keeps its name and its lines, though
  another page had that name for a while and was deleted under it. Today its
  lines go to the daily note.
- **A deleted daily note's link** in an old edit stays a link, and makes the
  note again, empty, as opening that day does. Today it goes plain.

### Accepted

In each, the words are kept, in the block or in the daily note.

- A device writes `[[A]]`, meaning a new page, before it has pulled the rename
  of the old A. The link goes to the renamed page.
- A device makes a page A offline while another device makes a page A too and
  renames it. The first device's lines go to the renamed page.
- A device makes a page D offline while another device renames a page to D. The
  lines go on that page, as they do today.
- A text is typed back into a block, a device syncs and edits it offline, and
  someone types over the block before the edit arrives. The edit is read as
  one of the older text, so its link can go plain or open the renamed page.
  Today does the same. The fix would cost a delete on every text write.
- A title named one page when the text was read, and another when the device
  last synced. A link added to the text after that sync is read as the first.

## What goes

`ownership`, `Ownership`, `followed_titles`, `titles_to_look_up`,
`drops_retyped_link`, `rewrite_chain`, the replay of titles from a step and
its memo, the `kept` rows, `store.live_titles`, `store.older_pages`,
`store.stale_titles` in its present form, and the two ownership tables in the
write-path contract. The walk, its bound, the copies and the budget stay.

## Deploy and rollback

- Renames from before the deploy are not in the record, and notes from before
  it have no positions, so neither is read. An edit made on a device before
  the deploy and sent after it can bring back a page renamed in between, or
  leave a conflict copy. No text is lost. It needs an edit still unsent at the
  deploy, and Arthur says there will be none, so the deploy has no extra step.
- Deletes from before the deploy count as they do today.
- An older server ignores the table and the new columns, and works. After a
  rollback the same caution holds as for the deploy.

## Order of work

One branch, each step passing its gates:

1. Split `store.py` in three, with no change in behaviour: pages and refs stay;
   page changes (rename, merge, delete, the sidebar rows) move out; so does
   the rewrite log (its writer, its charged reader from `ops_apply`, the
   prunes, the event loads). The pure builders of `block_rewrites` rows go to
   `replay_core`.
2. The table and the columns, written and pruned, read by nothing.
3. Titles: `page_title` on creates, moves and `create_page`.
4. Text: the rule above for all four text ops, with what goes.
5. The docs, `contracts/write-path.md` and `contracts/backend.md`. The
   contract rows change with the model, in the step that changes them.

## Tests

- Each row of the first table fails first, at the server's endpoint.
- The existing tests whose outcome changes are only those under "What changes
  for the user". Any other that changes is a fault in the work.
- Three others change with the rules here:
  `test_the_same_edit_sent_again_adds_no_rows_to_a_chain_that_goes_round`, since
  the walk goes forward; `test_an_over_limit_replay_judges_the_nesting_its_copies_join`,
  where the edit now fits and needs a deeper case; and those that write or
  count `block_rewrites` rows, or patch what goes.
- The ops property's model gets the record and the rule, written from the
  contract. A line on a renamed page, a moved block, a link added after a
  rename and a rename after a user typed over the block each get a reach
  label with a floor.
- `PageLinks.judge` loses its three allowances for an edit with a sync
  position. They remain only for one without.
- Teeth: the events not read; the walk allowed to go back in time, which shows
  in a clean apply where a conflict is due and not in the links; an op's step
  recorded without the age of its text; one that ages another client's text;
  copies put in out of order; a title that named no page
  followed; a link typed back lost with no copy.
- The web's sync property runs against the real server and draws renames. Its
  oracle's rules for a renamed or deleted page are checked against the new
  rule, "delete wins" above all.
- The work limits, whose tests write rows by hand and were not reached by the
  prototype: exact charges, and a batch over the budget at each new pass.
- The perf gate: a batch whose edits take no step costs no more queries than
  now.

## Left to the builder

The names and homes of new modules, how the events are held in memory, the
indexes, how an op's step with no title is stored in a form an older server
can read, and how the positions reach the rows of a delete, whose own `seq` is
known only after its rows are written.
