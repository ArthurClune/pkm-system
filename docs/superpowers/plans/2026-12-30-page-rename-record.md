# A Record of Page Renames: Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** An edit made offline lands as it would have when its device last synced, and its links and its page are then renamed or deleted with everything else.

**Architecture:** The server keeps every rename and merge beside the page deletes it already keeps: together, the events. An edit's own position in the journal, or an older one its block's notes give, says which events count, and only the events say where a title went. The notes (`block_rewrites`) gain journal positions and keep two jobs: how old a text is, and the copies that stand in for `((ref))`s to deleted blocks.

**Tech Stack:** Python 3.12, FastAPI, SQLite, pytest, Hypothesis. Checks on the web's sync property (TypeScript, fast-check). No web product change.

**Spec:** docs/superpowers/specs/2026-12-30-page-rename-record-design.md. Read it whole before any task. Where this plan is silent, the spec decides.

## Global Constraints

- Beans: pkm-tjfz, pkm-7h9s, pkm-qyw6, pkm-0zh1. Each commit names those it serves.
- No edit causes a 400, a refused batch or a lost word because a rename was followed.
- The new table and columns are in `SERVER_DDL` only. `BASE_DDL` and `web/src/replica/baseSchema.gen.ts` do not change.
- All work that grows with history is charged to the batch's budget (`MAX_BATCH_REPLAY_WORK`), or is one load per batch. A batch whose edits take no step makes no more queries than today.
- Cores stay pure; the shell loads the events. Each new file has its FCIS pattern line.
- An existing test may change its outcome only if the spec lists it ("What changes for the user", "Tests"). Any other that changes is a fault in the work: stop and report it.
- Work only in `/Users/arthur/code/llm/pkm/.worktrees/rename-record`. Never stage `web/node_modules`. No bare `git stash`.
- Comments at most 80 columns, with no bean ids and no line numbers. Never write "load-bearing". No session URL in a commit.
- At the end of every task: the task's tests, `uv run pytest -q`, `uv run pyrefly check` and `uv run ruff check` from `server/`, and `PYTHONPATH=server/tooling python3 -m commentlint.run --all` from the root. Before a commit of product code, run the `verify` skill. The master runs the property, web and perf gates.

## Decisions the spec left open

- **Positions of a route's rows.** `base_seq` is the journal head before the route's first write. A delete collects its rows and writes them last, when its `seq` is known. A daily note's delete records no event; its rows carry the head after it.
- **An op's `after_seq`** is the head when the batch began. No event can come inside a batch, so it is as good as a later one and costs no query.
- **An op's step with no title** is one `retitle` row with both titles `''`, plus one `inline` row per copy. An older server reads the first as a step that changes nothing.
- **A copy's own position and the sender** are two more nullable columns, `copy_seq` and `sent_by`.
- **Loading the older events.** The spec allows it when a walk takes a step. We load them only when that step, or a copy in it, is older than the batch's `seen_seq`, or there is no `seen_seq`.
- **A leading attribute keeps brackets** that a name on its way needed, as a tag does. The spec names only the tag, but its reason holds for both.
- **A title renamed away and back** has moved, so its form can change, but an `over_limit` landing leaves its link alone, since the page is there.

## Review Focus

1. A page renamed away and back while the device was offline: its links stay links to it, and the edit applies clean. (Tasks 5 and 7)
2. Two pages that swapped names: `[[A]] [[B]]` becomes `[[B]] [[A]]`, neither link moved twice. (Task 5)
3. A new line and its child, sent together for a renamed page: both land on the new page, the child still under the line. (Task 4)
4. A link spelt with padding, `[[ A ]]`, under plain-space titles: it follows the rename as `[[A]]` does. (Task 5)
5. A device that has seen the rename types `[[A]]` on purpose: it makes a new page A. (Tasks 3 and 7)

## Files

All under `server/src/pkm/` unless said.

| File | Holds after this work |
|---|---|
| `server/store.py` | pages (find, make), refs, block authors |
| `server/page_changes.py` (new, shell) | rename, merge, delete, the sidebar rows |
| `server/rewrite_log.py` (new, shell) | `block_rewrites`, `page_renames`, `page_deletions`: every write, read, charge and prune |
| `server/page_events.py` (new, core) | an event, which events count, where a title went |
| `server/link_moves.py` (new, core) | one pass that changes a text's links |
| `server/replay_core.py` | history, walk, age of a text, landing, classification, rows |
| `rename.py`, `unlink.py` | forms by every name on the way; the last name as plain text |
| `server/ops_apply.py`, `server/ops_core.py` | which op asks what |
| `schema.py`, `server/db.py`, `rows.py`, `brand_registry.py` | the table and columns |

---

### Task 1: Split the store

**Files:** create `server/page_changes.py`, `server/rewrite_log.py`. Modify `store.py`, `replay_core.py`, `ops_apply.py`, `title_migration.py`, `routes_pages.py`, `routes_sidebar.py`, `routes_migrations.py`, `importer/run.py`, `server/tooling/perfcheck/build.py`, `server/tooling/proptest/sync_server.py`, and the tests that import or patch what moves.

**Interfaces, produces:**

- `page_changes`: `RewriteTextLimitError`, `DeleteBlockedError`, `delete_page_rows`, `rewrite_snapshotted_blocks`, `insert_sidebar_entry`, `retitle_sidebar_entry`, `retitle_page_without_rewrite`, `append_page_without_rewrite`, `rename_page_rows`, `merge_page_rows`, `plan_delete`, `delete_page_unlinking`, signatures as now.
- `rewrite_log`: `BLOCK_REWRITE_RETENTION_MS`, `insert_block_rewrites`, `prune_block_rewrites`, `prune_page_deletions`, `stale_titles`, `live_titles`, `older_pages`, and from `ops_apply` `rewrites_within(db, uid, base_hash, allowance)` with its statement and parameters.
- `replay_core`, pure, from the two `_record_*` functions:

```python
def rename_rows(original: str, new: str, replacements: Mapping[str, RawTitle],
                canonical: Callable[[str], str]) -> tuple[BlockRewrite, ...]
def delete_rows(original: str, new: str, title: CanonicalTitle, unlinked: bool,
                copies: Mapping[BlockUid, str]) -> tuple[BlockRewrite, ...]
```

- [ ] **Step 1:** Run `cd server && uv run pytest -q` and note the counts.
- [ ] **Step 2:** Move the code. Bodies do not change. `store.py` imports neither new module; nothing re-exports a moved name. `ops_apply` still calls `stale_titles` and `rewrite_effects` by bare name, since the sync server replaces them there.
- [ ] **Step 3:** Change imports and patch points in tests. `test_block_rewrites_has_one_writer` names `rewrite_log.py`. No assertion changes.
- [ ] **Step 4:** Run the suite. Expected: the counts of Step 1. Run `git diff --no-ext-diff --color-moved=dimmed-zebra main` and check that only imports, names and the two builders are new.
- [ ] **Step 5:** Commit: `refactor: page changes and the rewrite log leave store.py`.

### Task 2: Write the record

**Files:** modify `schema.py`, `db.py`, `rows.py`, `brand_registry.py`, `rewrite_log.py`, `page_changes.py`, `title_migration.py`, `replay_core.py` (`BlockRewrite`), `docs/architecture/contracts/backend.md` § Database, `server/tests/props/model.py`, `server/tests/props/test_ops_state.py`. Regenerate `web/src/replica/columns.gen.ts` and `web/tooling/brandRegistry.gen.json` (backend.md's generated artifacts table has the command). Test: `server/tests/test_page_renames.py` (new), `test_schema_migrations.py`.

**Interfaces, produces:**

```sql
CREATE TABLE IF NOT EXISTS page_renames(
  old_title TEXT NOT NULL, new_title TEXT NOT NULL,
  merged INTEGER NOT NULL CHECK(merged IN (0,1)),
  seq INTEGER NOT NULL, renamed_at INTEGER NOT NULL);
-- indexes on seq and on renamed_at
-- block_rewrites gains, all nullable: base_seq INTEGER, after_seq INTEGER,
-- copy_seq INTEGER, sent_by TEXT
```

```python
# BlockRewrite, after `kind`, each defaulting to None
base_seq: SyncSeq | None; after_seq: SyncSeq | None
copy_seq: SyncSeq | None; sent_by: ClientId | None

# rewrite_log
def journal_head(db: Db) -> SyncSeq
def record_rename(db: Db, old: CanonicalTitle, new: CanonicalTitle, merged: bool, now_ms: int) -> SyncSeq
def record_deletion(db: Db, title: CanonicalTitle, now_ms: int) -> SyncSeq
def write_steps(db: Db, steps: Sequence[tuple[BlockUid, Sequence[BlockRewrite]]], now_ms: int) -> None
```

`record_rename` runs after the page row is retitled or removed, returns the head it stored, and prunes `page_renames`. `write_steps` takes the place of `insert_block_rewrites` as the one writer; a route calls it once for all its blocks. `rename_rows` and `delete_rows` gain `base_seq` and `after_seq`; a delete's `inline` rows have `copy_seq` equal to `after_seq`. Op rows keep NULL positions until Task 7.

- [ ] **Step 1: Failing tests** in `test_page_renames.py`:

```python
def test_a_rename_leaves_one_row_at_the_head_after_the_retitle    # ("A","B",0); before_head < seq <= head
def test_a_merge_leaves_one_row_marked_merged                     # ("A","B",1), seq the head after A's row went
def test_a_rename_that_changes_no_block_still_leaves_a_row
def test_a_refused_rename_leaves_none                             # 409, and a rewrite over a text limit
def test_the_title_migration_leaves_none
def test_a_routes_rows_span_its_event        # rename, merge, delete: base_seq < event seq == after_seq
def test_a_daily_notes_delete_leaves_positions_and_no_event
def test_a_copy_has_the_deletes_position     # inline row: copy_seq == after_seq
def test_the_title_migrations_rows_span_the_migration
def test_rename_rows_past_retention_are_pruned_by_a_rename
def test_no_two_events_share_a_seq           # rename, merge, delete, rename in turn
```

  In `test_schema_migrations.py`: a database from before gains the table and columns, and keeps its rows, with NULL positions.
- [ ] **Step 2:** Run them. Expected: FAIL, no such table or column.
- [ ] **Step 3:** Implement. Register `page_renames`' columns under their own names, and `merged` as `int`.
- [ ] **Step 4:** Contract: the `page_renames` table beside `page_deletions`, and the positions of each route's rows. Model: `rename_page` records `(old, new, merged, seq)`; `deletes_agree` compares it with the table; `_snapshot` reads the table.
- [ ] **Step 5:** Run the task's tests, the suite, and `uv run pytest -q -m proptest tests/props/test_ops_state.py`. Expected: PASS, with no other test changed.
- [ ] **Step 6:** Commit: `feat: renames and merges are recorded with their journal position`.

### Task 3: Where a title went

**Files:** create `server/page_events.py`. Modify `rewrite_log.py`, `rows.py`. Test: `server/tests/test_page_events.py` (new).

**Interfaces, produces:**

```python
# page_events.py
END_OF_JOURNAL: Final = SyncSeq(2**63 - 1)

@dataclass(frozen=True)
class PageEvent:
    seq: SyncSeq
    old: CanonicalTitle
    new: CanonicalTitle | None      # None: deleted
    merged: bool = False

@dataclass(frozen=True)
class Window:                       # the events that count: low < seq <= high, for any span
    spans: tuple[tuple[SyncSeq, SyncSeq], ...]
    def holds(self, seq: SyncSeq) -> bool: ...
    def meet(self, other: Window) -> Window: ...

@dataclass(frozen=True)
class Fate:
    kind: Literal["same", "moved", "gone", "unnamed"]
    title: CanonicalTitle           # where it is now, or the last name it had
    names: tuple[CanonicalTitle, ...]   # each name it took, in order
    seqs: tuple[SyncSeq, ...]       # the events that moved or removed it

class PageEvents:
    def __init__(self, events: Sequence[PageEvent]) -> None
    def follow(self, title: CanonicalTitle, window: Window) -> Fate
    def with_older(self, events: Sequence[PageEvent]) -> PageEvents

# rewrite_log.py
class SeenEvents(NamedTuple):
    since: SyncSeq                  # 0 when seen_seq is beyond the head
    head: SyncSeq
    events: tuple[PageEvent, ...]
def load_events(db: Db, seen_seq: SyncSeq) -> SeenEvents              # one statement
def load_older_events(db: Db, up_to: SyncSeq) -> tuple[PageEvent, ...]
```

`PageEvents` indexes events by the titles they name and remembers each `(title, window)` it has followed, so an op costs its own titles.

- [ ] **Step 1: Failing tests**, one per row of the spec's table in "Where a title went", and:

```python
def test_renames_are_followed_on            # A>B, B>C: moved, C, names (B, C)
def test_away_and_back_has_moved            # A>B, B>A: moved, title A, names (B, A)
def test_renamed_then_deleted_is_gone_under_its_last_name     # gone, title B
def test_a_rename_to_the_title_first_means_it_named_no_page   # X>A, A deleted: unnamed, title A
def test_a_merge_into_the_title_changes_nothing               # X>A merged, A>B: moved, B
def test_a_rename_to_a_title_it_already_left_is_not_its_own   # A>B, X>A, A deleted: moved, B
def test_an_event_at_the_low_end_does_not_count               # seen_seq == the rename's seq: same
def test_a_window_with_a_gap_skips_the_events_in_it
def test_following_costs_the_titles_own_events                # 10,000 others: the same steps
def test_load_events_reads_renames_and_deletes_in_order
def test_a_seen_seq_beyond_the_head_counts_every_event        # since == 0
def test_load_events_is_one_statement
```

- [ ] **Step 2:** Run. Expected: FAIL, no module.
- [ ] **Step 3:** Implement. The load selects under aliases registered in `rows.py`: `event_seq`, `event_from`, `event_to`, `event_merged`, each nullable, since a batch with no event still gets its head back.
- [ ] **Step 4:** Run. Expected: PASS.
- [ ] **Step 5:** Commit: `feat: where a title went, from the renames and deletes that count`.

### Task 4: The page a line goes on

Fixes pkm-0zh1.

**Files:** modify `ops_apply.py`, `ops_core.py` (docstrings only, if the skip kinds stand), `sync_server.py`, `docs/architecture/contracts/write-path.md` (§ Ops, § Missing targets, § Stale batches), `server/tests/props/model.py`, `test_ops_state.py`, `strategies.py`. Test: `server/tests/test_renamed_page_ops.py` (new).

**Interfaces:**
- Consumes: Task 3.
- Produces, in `ops_apply`: `BatchReplay` gains `events: PageEvents`, `seen: SyncSeq | None` (`SeenEvents.since`), `head: SyncSeq | None`. `apply_batch` calls `load_events` by bare name, only with a `seen_seq`, in place of `stale_titles`; until Task 7 the titles deleted since are read from those events. `_page_fate(title: RawTitle, replay, canonical) -> Fate | None`, where a blank title is looked up as `UNTITLED_PAGE_TITLE`.

- [ ] **Step 1: Failing tests** at the endpoint, each with the `seen_seq` from before the rename:

```python
def test_a_new_line_on_a_renamed_page_lands_on_it            # B holds it, no page A
def test_a_line_and_its_child_land_together                  # one batch; child under parent, both on B
def test_a_block_moved_onto_a_renamed_page_lands_on_it
def test_a_new_line_on_a_merged_page_lands_on_the_target
def test_a_new_line_on_a_page_renamed_then_deleted_is_parked # page_deleted; header names A as sent; no A, no B
def test_a_move_onto_a_page_renamed_then_deleted_stays_put   # note names A as sent
def test_create_page_for_a_renamed_page_changes_nothing      # not in skipped, no page A
def test_create_page_for_one_renamed_then_deleted_is_dropped
def test_a_page_made_offline_keeps_its_lines_though_the_name_was_borrowed
    # X renamed to D and deleted; create_page D and a line on D: D exists with the line
def test_a_blank_page_title_follows_untitled
def test_an_edit_of_a_gone_block_names_the_renamed_page      # header [[B]]
def test_a_line_under_a_gone_parent_names_the_renamed_page
def test_the_move_of_a_gone_block_journals_the_new_pages_lines
def test_without_seen_seq_a_new_line_makes_the_old_page      # as today
def test_a_device_that_saw_the_rename_makes_a_new_page
```

- [ ] **Step 2:** Run. Expected: all but the last two FAIL, most with a page A made again.
- [ ] **Step 3:** Implement. A moved title replaces the op's `page_title` before `_context_for`; a gone one leaves the op as sent and sets `page_stale`; a header's hint for a gone title is None. A child op's `page_title` is never looked up.
- [ ] **Step 4:** In `sync_server.py` the "stale" teeth now replace `ops_apply.load_events` and return no events, with the real `since` and `head`. `test_proptest_sync_server.py` passes unchanged.
- [ ] **Step 5:** Contract rows, then the model in its own words: one list of events, and `Model.where(title, since)` written from the contract's table. `OpsMachine` gets a rename rule. New labels, each with a floor set by the recipe in `test_ops_state.py`: `create: on a page renamed since`, `move: onto a page renamed since`.
- [ ] **Step 6:** Run the task's tests, the suite, and the ops property. Then make `follow` return "same" always and check that the ops property fails; add that as a tooth, `test_ops_follows_a_renamed_page`.
- [ ] **Step 7:** Commit: `fix: a line added offline to a renamed page lands on that page`.

### Task 5: One pass over a text's links

**Files:** create `server/link_moves.py`. Modify `rename.py`, `unlink.py`. Test: `server/tests/test_link_moves.py` (new), `test_rename.py`, `test_unlink.py`.

**Interfaces:**
- Consumes: `Fate`.
- Produces:

```python
# rename.py: names the link had on its way, by replacement key
def title_ref_spans(text, replacements, *, normalize=_verbatim,
                    via: Mapping[str, Sequence[RawTitle]] = {}) -> list[Span]
# unlink.py: what a match is written as; the default is its own spelling
def unlink_stale_refs(text: str, is_target: TitleMatch,
                      plain_name: Callable[[str], str] | None = None) -> str

# link_moves.py
Canonical = Callable[[str], CanonicalTitle]
class Moved(NamedTuple):
    text: str | None                      # None: past a limit or the allowance
    lost: frozenset[CanonicalTitle]       # gone, or now under another title
    grew: bool                            # by a longer title, not by a fence
    reads: int
def titles_linked(text: str, canonical: Canonical) -> frozenset[CanonicalTitle]
def move_links(text: str, fate_of: Callable[[CanonicalTitle], Fate], canonical: Canonical,
               allowance: int | None, only: AbstractSet[CanonicalTitle] | None = None) -> Moved
def plain_links(text: str, titles: AbstractSet[CanonicalTitle] | None, canonical: Canonical) -> str
```

How `move_links` makes it one pass: every title is looked up first; then links to gone titles are made plain; then the rest are renamed, in a single splice. In that order no link is read after it was renamed. A link that shows only once another is plain is looked up as sent. If making a link plain leaves a link to the last name just written (`##[[A]]`), and the text as sent had none to that name, it is made plain too. A last name that holds a backtick cannot be fenced, so there the sent spelling is used.

Charges: nothing when no title has an event; `unlink_reads` of the text when one is gone; its length and the projected length when one is renamed. Each is judged before the work, as `_replay_step` does. `lost` is complete even when `text` is None. `only` limits the pass to those titles. `plain_links` with None makes every link plain.

- [ ] **Step 1: Failing tests:**

```python
def test_two_pages_that_swapped_names            # "[[A]] [[B]]" -> "[[B]] [[A]]"
def test_a_new_name_that_is_also_a_gone_title    # A>B live, old B gone: "[[A]] [[B]]" -> "[[B]] B"
def test_a_gone_link_reads_as_its_last_name      # A>B, B gone: "[[A]] #A" -> "B B"
def test_a_gone_link_never_renamed_keeps_its_spelling         # "[[ A ]]" -> " A "
def test_a_padded_link_follows_the_rename        # "[[ A ]]" -> "[[B]]"
def test_a_leading_attribute                     # renamed "A:: v" -> "B:: v"; gone -> "`B`:: v"
def test_a_tag_keeps_brackets_a_name_needed      # A>"Two words">C: "#A" -> "#[[C]]"
def test_a_tag_renamed_away_and_back_over_two_words           # -> "#[[A]]", lost empty
def test_a_tag_over_bare_names_stays_bare        # A>B>C: "#A" -> "#C"
def test_a_link_exposed_by_an_unlink_is_plain    # "##[[A]]", A>B, B gone -> "B"
def test_an_unnamed_title_stays
def test_past_the_length_cap_is_none_and_names_what_is_lost
def test_a_fence_does_not_count_as_growth
def test_exact_charges                           # none, unlink, rename, both; one less stops, spending all
def test_plain_links_of_every_link
```

  Property, plain Hypothesis in the same file: for texts and event lists from three titles, `move_links` equals the text a block would have had, by one `rewrite_title_refs_map` or `unlink_stale_refs` per event, whenever no title is "unnamed" and no new name was linked already.
- [ ] **Step 2:** Run. Expected: FAIL, no module.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run, with the bounds tests (`test_unlink_bounds.py`, `test_bracket_walk_equivalence.py`). Expected: PASS.
- [ ] **Step 5:** Commit: `feat: move or unlink all of a text's links in one pass`.

### Task 6: How a text lands

Pure, beside what it will replace: nothing calls it until Task 7.

**Files:** modify `replay_core.py`. Test: `server/tests/test_replay_landing.py` (new).

**Interfaces, produces:**

```python
@dataclass(frozen=True)
class StepCopy:
    text: str
    seq: SyncSeq

@dataclass(frozen=True)
class NotedStep:                          # takes RewriteStep's name in Task 7
    base_hash: Sha256Hex; after_hash: Sha256Hex
    base_seq: SyncSeq; after_seq: SyncSeq
    sent_by: ClientId | None
    copies: Mapping[BlockUid, StepCopy]

@dataclass(frozen=True)
class TextAge:
    since: SyncSeq
    seen: SyncSeq | None
    until: SyncSeq                        # END_OF_JOURNAL, or with no seen_seq the last step's after_seq
    def window(self, low: SyncSeq) -> Window
def text_age(seen: SyncSeq | None, steps: Sequence[NotedStep], client_id: ClientId) -> TextAge | None

class Landed(NamedTuple):
    text: str | None
    lost: frozenset[CanonicalTitle]
    reads: int
def land_text(text: str, steps: Sequence[NotedStep], age: TextAge | None, events: PageEvents,
              canonical: Canonical, allowance: int | None) -> Landed
def drops_typed_link(sent: str, current_text: str, steps: Sequence[NotedStep], age: TextAge | None,
                     events: PageEvents, canonical: Canonical) -> bool
def op_step(sent: str, stored: str, base_seq: SyncSeq, after_seq: SyncSeq,
            steps: Sequence[NotedStep], client_id: ClientId) -> tuple[BlockRewrite, ...]
```

Rules a signature does not show:

- `text_age`: None with neither a `seen_seq` nor a step. With a `seen_seq`, the first step lowers `since` only if its `sent_by` is None or this client.
- A title "unnamed" at `since` is followed again from `seen` when `since` is lower.
- Copies go in grouped by `StepCopy.seq`, lowest first, each with its links moved from its own position. A title that the spliced text links and neither the text before nor any copy did was formed across an edge, and is moved last, from that position (`only`).
- Limits: `spliced_length` before building, `unlink_refused` after a copy goes in, `text_limit_violation` at the end only if a title or copy made the text longer.
- A changed text is charged the rows `op_step` writes for it, `ROW_CHARS` and its copies.
- `drops_typed_link` is the spec's "A link typed back", with the walk's window met with the age's.
- `op_step`: none when `sent == stored`. It holds every copy of its steps, as stored and with its own position, though the text sent has no such `((ref))`.

- [ ] **Step 1: Failing tests**, on hand-written steps and events: each sentence above, each row of "What changes for the user" and each case of "A link typed back" as text in and text out, and:

```python
def test_a_copy_holding_a_ref_a_later_copy_fills
def test_a_copys_link_moves_from_its_own_position    # A>B before the copy, B>C after: "[[C]]"
def test_a_link_formed_across_a_copys_edge
def test_another_clients_step_does_not_age_the_text
def test_no_seen_seq_counts_the_walks_own_range      # an event after the last step does not count
def test_a_copy_that_nests_the_text_too_deep_is_refused
def test_exact_charges_with_a_copy_and_a_rename
def test_an_op_steps_rows_land_again_as_the_text_stored   # sent + rows -> stored, no event between
```

- [ ] **Step 2:** Run. Expected: FAIL, names not defined.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run. Expected: PASS.
- [ ] **Step 5:** Commit: `feat: a text lands by its age, the events since and its block's copies`.

### Task 7: Every op's text by the rule

Fixes pkm-tjfz, pkm-7h9s, pkm-qyw6. The property suites are red from here to the end of Task 8; do not merge or stop between them.

**Files:** modify `replay_core.py`, `ops_apply.py`, `ops_core.py`, `rewrite_log.py`, `sync_server.py`, `schema.py` (comments), and the tests that name what goes. Test: `test_renamed_page_ops.py`, `test_ops_endpoint.py`, `test_replay_batch_work.py`, `test_replay_step_titles.py`, `test_ops_apply.py`, `test_ops_core.py`.

**Interfaces, produces:**

```python
# replay_core
def classify_text_edit(sent: str, walk: Walk, age: TextAge | None, events: PageEvents,
                       current_text: str, canonical: Canonical,
                       allowance: int | None = None) -> TextEditOutcome
# TextEditOutcome: kind, text, steps, age, reads
# ops_core
def rewrite_effects(uid: BlockUid, sent: str, written: str, base_seq: SyncSeq, after_seq: SyncSeq,
                    steps: Sequence[RewriteStep], client_id: ClientId) -> tuple[Effect, ...]
# ops_apply.BatchReplay
def events_from(self, db: Db, low: SyncSeq) -> PageEvents     # loads the older ones at most once
```

The order of checks in `classify_text_edit`: equal to the current text, `identical`; no text, `over_limit`; the walk short of the current text, or `drops_typed_link`, `conflict`; else `clean`.

- [ ] **Step 1: Failing tests** in `test_renamed_page_ops.py`: the last five rows of the spec's first table (pkm-qyw6 as one batch and as two; pkm-7h9s also as three renames A to B, back, and to B again), each bullet of "What changes for the user" that is about text, and:

```python
def test_a_page_renamed_away_and_back_applies_clean      # no conflict entry, link kept
def test_a_device_that_saw_the_rename_links_a_new_page   # `[[A]]` stays, page A made
def test_a_queue_sent_in_separate_batches_applies_clean
def test_an_edit_of_a_gone_block_lands_with_its_links_moved
def test_a_create_past_the_budget_lands_plain_and_its_next_edit_is_clean   # 200, not skipped
def test_a_create_a_rename_would_take_past_the_cap_lands_plain
def test_without_seen_seq_the_blocks_notes_still_move_a_link
def test_an_old_row_with_no_position_is_not_read
def test_more_than_ten_deletes_leave_no_false_conflict
```

- [ ] **Step 2:** Run. Expected: FAIL with the old title, or a page made again.
- [ ] **Step 3: The walk.** `NotedStep` becomes `RewriteStep`, and `RewriteHistory` builds it from the rows. `newest` takes the `after_seq` of the step before and passes over a step whose `base_seq` is below it. Rows of a pair whose positions differ from its newest row's belong to a step it replaced, and are dropped. The charged read leaves out rows with no `base_seq`.
- [ ] **Step 4: The writer.** `write_steps` deletes the older rows of each pair it writes, in one statement for the whole call. `BatchReplay.recorded` still reads and pays for a hash's rows first; for one too costly to read it writes and does not delete. `not_stored` goes: a repeat replaces.
- [ ] **Step 5: The ops.** A hashed edit of a live block goes through `classify_text_edit`. A create, a hashless edit and a parked text go through `land_text` with no steps, and past a limit or the budget through `plain_links(text, lost)`. An `over_limit` edit lands `plain_links(sent, lost)`, or every link plain when the walk was blind. Only text written to its own block records a step; with no `seen_seq` it records the age's `since` and `until`.
- [ ] **Step 6: What goes.** Everything in the spec's "What goes", with `followed_titles`, `StepTitles`, `StepKey`, `_replay_step`, `_cached_step`, `replay`, `over_limit_landing_text`, `SentText`, `sent_text`, `unlink_stale_text`, `stale_titles_linked`, `rewrite_log.live_titles`, `older_pages` and `stale_titles`. `rename_rows` stops writing the row that says a merge's target was linked already. Grep `src`, `tests` and `tooling` for each name.
- [ ] **Step 7: The tests.** Tests of what went go with it, each checked against the new tests for a case it alone held. Budget tests keep their names and assert the new exact charges, with one per new pass over the budget. Of the outcomes that change, exactly these may, and the report lists old and new for each:
  - `test_a_link_typed_back_whose_page_is_then_renamed_follows_the_rename`
  - `test_a_link_to_a_renamed_page_deleted_since_opens_no_other`
  - `test_a_link_to_a_page_renamed_twice_opens_no_other`
  - `test_the_same_edit_sent_again_adds_no_rows_to_a_chain_that_goes_round`
  - `test_an_over_limit_replay_judges_the_nesting_its_copies_join` (a deeper case)

  These must stay green as they are: `test_stale_edit_replays_a_chain_of_renames`, `test_chained_edits_after_a_two_step_rename_replay_apply_clean`, `test_a_replay_whose_splice_reforms_links_fences_what_is_left`.
- [ ] **Step 8:** `sync_server.py`: the "rewrites" teeth wrap the new `rewrite_effects` and record nothing for an edit whose walk took a step.
- [ ] **Step 9:** Run the suite. Then run the reviewer's random histories, `/private/tmp/claude-501/s/084720162713/scratchpad/builder-check/fuzz.py`, against this code (adapt its imports in a copy in the scratchpad). Expected: no failure outside the spec's "Accepted". Report each one there is.
- [ ] **Step 10:** Commit: `fix: a stale edit's links follow every rename and delete since its text`.

### Task 8: The model, the judge and the teeth

**Files:** modify `docs/architecture/contracts/write-path.md` (§ Conflicts, § Stale batches, § Work bounds), `contracts/backend.md` § Database, `server/tests/props/model.py`, `test_ops_state.py`, `page_links.py`, `test_teeth.py`, `test_page_links.py`, `test_model.py`, `strategies.py`.

- [ ] **Step 1: Contracts first.** The two ownership tables go. In: the table of where a title went, which events count, how old a text is, the walk's forward rule, a link typed back, an op's one step, the landing of each op past a limit. A reason that belongs to a row sits in the row.
- [ ] **Step 2: The model from the contract**, not from the code: `Rewrite` holds positions, sender and copies with their positions; `where` from Task 4 moves every link in one pass. `rewrite_rows` compares positions and senders too. `owned_by_the_unlink`, `in_the_base`, `older_pages`, `made`, `died` go.
- [ ] **Step 3: Reach.** `typed_back` sends from two clients. New labels with floors: `text: a link added after a rename`, `text: a rename after a user typed over the block`, `text: a link typed back is kept`, `text: named no page then`. Labels of what went go. Re-derive a floor only for a label this branch's generator change moved.
- [ ] **Step 4: The judge.** `PageLinks.judge` loses its three allowances for an edit with a `seen_seq`; they stay for one without. A page the spec's "Accepted" lets a link open is allowed by the condition stated there, never by a wider one.
- [ ] **Step 5: Teeth**, each a mutant that must be caught, by the invariant named:

| Mutant | Caught by |
|---|---|
| no events are read | `links_open_their_pages`, `model_agrees` |
| the walk may go back in time | `no_spurious_copy`, `model_agrees`: a clean apply where a conflict is due |
| an op's step has the head as its `base_seq` | `links_open_their_pages`, `model_agrees` |
| another client's step ages the text | `model_agrees` |
| copies go in newest first | `model_agrees` |
| a title that named no page is followed | `links_open_their_pages`, `model_agrees` |
| `drops_typed_link` is always False | `no_text_lost` |
| `drops_typed_link` is True whenever a title moved | `own_edits_never_conflict` |

  Where the model would see a mutant first, also run it with `_only_the_check_without_a_model`, so the judge is shown to bite alone. Old teeth that patch what went are replaced by these; the walk's and the echo's stay.
- [ ] **Step 6:** Run `proptest/check.sh server` three times. Expected: PASS each time, with every floor met. A failure is a bug: shrink it, add it as an ordinary test in `server/tests/`, fix it. Never exempt it.
- [ ] **Step 7:** Commit: `test: the ops property models the record of renames`.

### Task 9: The web's sync property

**Files:** modify `web/src/props/sync/deleteWins.ts`, `deleteWins.test.ts`, `oracle.ts`, `serverControl.ts`, `server/tooling/proptest/sync_server.py`, `test_proptest_sync_server.py`, and `conflictNoise.ts` if Step 4 shows it needs it.

The serial replay sends each batch again with a `seen_seq` put at the same place among the deletes (`replaySeenSeq`). Renames now count too, so the place must be among renames and deletes together, or the replay judges other events than the faulted run did. The suite can fail for this reason from Task 4 on.

**Interfaces, produces:** `RenameRecord` gains `seq: number`, the `page_renames` row's own, through the rename log and its route.

- [ ] **Step 1: The place of a `seen_seq`.** Failing tests: `replaySeenSeq` with a rename between two deletes keeps a batch on the same side of each in both runs; the rename log's `seq` equals `page_renames`'. Then `oracle.ts` passes the seqs of both kinds, in commit order.
- [ ] **Step 2: Failing test** in `deleteWins.test.ts`: a page X is renamed to D and then deleted; a batch that had seen neither names D. D exists at the end, and `deleteWins` reports nothing. Beside it: the same batch, with D deleted once before X took the name, is still reported.
- [ ] **Step 3:** In `deleteWins`, a stale batch may make the title if, of the events after its `seen_seq` that name the title, the first is a rename to it. The suite draws no merge.
- [ ] **Step 4:** Read `conflictNoise.ts` against the spec: an edit whose link was typed back now leaves a conflict copy in more cases ("What changes for the user", the first two). Allow exactly those.
- [ ] **Step 5:** `pnpm typecheck`, `lint`, `lint:comments`, `check:fcis`, `test:unit` and `build`, the sync server's own tests, then `PROPTEST_PORT=8992 proptest/check.sh web --file sync`. Expected: PASS, and the "delete wins" and "conflict noise" teeth still caught.
- [ ] **Step 6:** Commit: `test: the sync oracle counts renames, and knows a name that was lent`.

### Task 10: The architecture docs

**Files:** `docs/architecture/write-path.md` (§ Conflicts, Replayed rewrites, links to a deleted title, Stale batches, the budget table), `docs/architecture/backend.md` (the server-only tables, rows with no positions), `schema.py`'s comments if they still tell the old story, and the four beans.

- [ ] **Step 1:** Invoke the `architecture-docs` skill. State what the code cannot: why only the events move a title and the notes only age it; why the walk goes forward; why a title borrowed since is left alone; why another client's step does not age a text; why a create past the budget is made plain and never refused. Link to the contract for the cases.
- [ ] **Step 2:** Check every claim against the code. Grep `docs/architecture` for each name that went in Task 7.
- [ ] **Step 3:** Complete the beans: the symptom as seen, the cause, the doc section with the rule. File one for each limit under "Accepted" that a user could meet only if it is not already in the docs.
- [ ] **Step 4:** Commit: `docs: a stale edit's titles follow the record of renames`.

---

## After the tasks (the master)

One after another, on a quiet machine:

1. Server gate, web gate, `proptest/check.sh server`, `proptest/check.sh web`.
2. `perf/check.sh`. A batch whose edits take no step must make no more queries. A rename makes a few more for its own row and fewer for its blocks' rows; a count that rises over all goes to Arthur with the table.
3. A whole-branch review by the strongest model, pointed at: text charged before it is built, the one place links are looked up twice (`since`, then `seen_seq`), rows deleted by a repeat, and tests that prove nothing since their subject went.
4. Merge `main` in, run what it touched, `git merge --no-ff` into local `main`. Push and deploy only when Arthur says so.
