---
# pkm-yzer
title: Tests that draw random cases fail by chance when a run draws too few of one kind
status: completed
type: bug
priority: normal
created_at: 2027-01-01T10:24:51Z
updated_at: 2027-01-01T16:19:47Z
---

Six tests each failed once or a few times with the product right. Each counts how
many random examples reach a case, or needs the case to come up to catch a
mutant, and some runs draw too few. A failure like that costs a rerun and hides
a real one.

One cause, so one piece of work: have the generator build the case, and then
measure the floor again over many runs. Do not only lower a floor: without the
case, the test proves nothing about it.

- [x] Each test below reaches its case in every one of many runs, by building it
- [x] Look for other counts in `*.props.test.ts` and in the property suites that
      stand as near to their floor

## test_the_lazy_plan_equals_the_eager_one can miss its own floor for work refusals

`server/tests/test_unlink_plan_oracle.py::test_the_lazy_plan_equals_the_eager_one` fails now and then with `AssertionError: ('work', 18, 2000)`. Its two planners agree. The run drew too few graphs that reach the work refusal, whose floor is a share of 0.01.

Seen once in 150 unseeded runs of the file alone, and once in a run with other tests.

Raise how often the generator reaches that refusal, or measure the floor again over many runs. Do not drop it: without the shape the planners could differ there unseen.

## Two property tests fall under a reach floor by chance

Two suites of the server property gate have each failed once on a reach floor,
with every assertion of the property itself holding:

    test_planner_props.py::test_batch_marks
    delete: after a move into it: 10 of 1056 examples, under the floor 0.013

    test_ops_state.py::test_ops
    delete page blocker: used_as_attribute: 22 of 428 examples, under the
    floor 0.063

The share of one label swings widely from run to run. Neither failure was
reproduced.

| Label | Runs | Lowest | Median | The failing run |
|---|---|---|---|---|
| after a move into it | 120 | .0142 | .0455 | .0095 |
| the same, an older tree | 120 | .0167 | .045 | |
| used_as_attribute | 52 | .195 | .379 | .051 |
| the same, an older tree | 6 | .270 | .508 | |

The second floor is back at .049, which that run would have passed by one or two
examples. Other labels of `test_ops` swing as much: in 52 runs "reuse" went from
1.03 to a median of 2.50.

### To settle

- [x] Why the share swings so much: does Hypothesis stay near one early
      example, or is the path only reached through a rare pair of ops
- [x] Make the strategies draw these two paths more evenly: a delete after a move
      into the block, and a page delete blocked by a page used as an attribute
- [x] Measure the floors again after that. Do not just lower them

## A server property''s mutant survives by chance: another client''s words

`test_ops_notes_another_clients_words` in `server/tests/props/test_teeth.py` failed once in a gate run with "mutant survived". Its 600 random examples had not reached the case that the mutant breaks. Repeats of the same test caught the mutant 48 times out of 48, most of them in under a minute and the slowest after 227 s; all 600 examples take about 320 s.

It is chance and not one change: with 60 examples and the seeds 1 to 20 (`--hypothesis-seed`), the mutant survived 9 times, for the same seeds on two versions of the tree.

A passing run can take over three minutes, so more examples would make the gate slower. The test needs the case to come up more often. `test_ops_asks_about_every_block_that_goes` had the same trouble, and the machine now builds its case itself in some steps.

- [x] Have the machine build the case: one client's block, another client's words in it, then an undo or redo that deletes it
- [x] Give it a floor
- [x] With 60 examples and the seeds 1 to 20 the mutant is caught each time

## The queue property can miss its floor for a discarded failed mark

`web/src/props/sync/queue.prop.ts` fails now and then because the label
"discard of a failed mark, no repair running" misses its reach floor of
0.0007. The queue's rules hold in those runs: the run drew too few sequences
that discard a poison mark which failed while no repair was running.

Seen in 1 of 6 runs of the file alone before the copy of unstored text was
added, with 7 in 10,000. Later runs had 12 or more in each of 30.

Raise how often the generator reaches that shape, or measure the floor again
over many runs. Do not drop it: without the shape, a discarded mark could
leave the queue wrong unseen.

## The surrogate pair test fails by chance: expected 95 to be greater than 100

"autocomplete queries, completions and slash commands" in `web/src/outline/surrogatePairs.props.test.ts` failed once in a unit run: `expected 95 to be greater than 100`. The test counts how many of its 600 random examples have the caret in the middle of a surrogate pair, and wants more than 100.

It is chance: over 200 repeats the count went from 100 to 156, with most near 135, and one of the 200 would have failed.

- [x] Lower the bound to about half the lowest count, as the property suites do for their floors, or fix the seed
- [x] Look for other counts in `*.props.test.ts` that stand as near to their bound

## validateOutlineFocus''s caret test can fail by chance: midPair: expected 8 to be greater than 8

`src/outline/validateOutlineFocus.props.test.ts` failed once in a full `pnpm test:unit` run:

`AssertionError: midPair: expected 8 to be greater than 8`

The test counts how many of its 500 random examples reach each case, and wants more than 8 that put the caret inside a surrogate pair. That run drew exactly 8. The file run alone afterwards passed 60 times out of 60, so it is rare. The floor was set from 26 runs, whose lowest count was 17.

- [x] Make the case common enough to count on, or run more examples; do not only lower the floor

## Summary of Changes

Symptoms, as they were seen: `AssertionError: ('work', 18, 2000)`; `delete:
after a move into it: 10 of 1056 examples, under the floor 0.013`; `delete page
blocker: used_as_attribute: 22 of 428 examples, under the floor 0.063`; `mutant
survived` in `test_ops_notes_another_clients_words`; a missed floor for
`discard of a failed mark, no repair running`; `expected 95 to be greater than
100` in `surrogatePairs.props.test.ts`; `midPair: expected 8 to be greater
than 8` in `validateOutlineFocus.props.test.ts`.

Cause on the server: Hypothesis runs up to six variants of each example that it
draws, so 1,000 examples hold about 200 separate ones, and a label's share
swings with them. In a state machine it also turns each rule off for whole
examples, so a case that one rule owns is missing from many in a row. Cause on
the web: the case needed several independent draws to agree.

Each generator now builds its case in a share of the examples and leaves the
draws around it free. Lowest and median are shares of the examples, or counts
where the test counts.

| Test | Case | Before: lowest, median | After: lowest, median | Seeds before, after | Floor |
|---|---|---|---|---|---|
| unlink oracle | work refusal | .0135, .0245 | .0605, .0950 | 60, 120 | .01 to .03 |
| `test_batch_marks` | after a move into it | .0226, .0471 | .1123, .1633 | 120, 120 | .013 to .056 |
| `test_ops` | used_as_attribute | .195, .379 | .306, .558 | 52, 54 | .049 to .153 |
| `test_ops` | another client wrote in it | no label | .203, .308 | 54 | new, .101 |
| queue property | discard of a failed mark | .0008, .0014 | .0053, .0066 | 59, 39 | .0004 to .002 |
| queue property | retryMarks | .0005, .0014 | .0055, .0063 | 59, 39 | .0003 to .002 |
| surrogate pairs | caret in a pair, of 600 | 115, 134 | 167, 195 | 52, 200 | 100, kept |
| `validateOutlineFocus` | midPair, of 500 | 9, 17 | 42, 56 | 52, 200 | 8 to 15 |
| `visibleUids` | hiddenFocus, of 300 | 16, 33 | 38, 59 | 52, 200 | 12 to 15 |

`test_ops` was measured after the change without its invariants, which leaves
the draws the same. Its "before" figures are the ones above in this bean.

The mutant `test_ops_notes_another_clients_words` survived 5 of the seeds 1 to
20 with 60 examples. It is now caught on all of 1 to 21, in under five seconds.
`test_ops` takes about 7% longer, and that mutant's test seconds, not minutes.

The rule is in docs/architecture/checks.md, Property gate: the generator builds
a case that has a floor, and no single rule of a machine owns it.

`test_typed_back_puts_the_oldest_copy_in_first` failed by chance too, with
`caught outside (...) in no_spurious_copy` (seed 1452959711). The mutant was
caught, by a check that the test did not name. It leaves an older copy's ref
unfilled, so the server misses a link the block shows and keeps a conflict copy
that is not owed. `no_spurious_copy` is now named there. Every teeth test was
then run on 20 seeds, and no other was caught outside its names.

### Counts still near their floor

| Count | Floor | Lowest | Seeds |
|---|---|---|---|
| `test_ops`, update_text hash: stale | .332 | .416 | 54 |
| `test_ops`, update_text: identical, its links moved | .049 | .064 | 54 |
| `localSearch`, hits | 160 | 202 | 52 |
| `localSearch`, astralBefore | 15 | 20 | 52 |
| `pageRead`, an answer that comes after a later edit | .07 | .100 | 3 |
| `assets`, the two nearest | 150, 300 | 217, 463 | 52 |
| `feed`, settled with no load wanted | .057 | .089 | 30 |
| `feed`, typing delivered during a load | .047 | .074 | 30 |
| queue, late claim: while lane is held | .0007 | .0011 | 69 |

`astralBefore` is the likeliest of these to fail by chance. Starting a third of
the slices at an astral character did not help it: over 200 seeds the lowest
was 18. That change was dropped. The suites `ops`, `outline` and `sync` were
not measured, and `draft` and `pageRead` only on three seeds.

### Failures found on the way, not about reach

Four came up. Three are settled: the queue's order failure (pkm-goj1), the undo
property's `copy: none of` (pkm-6lxk) and the queue's poison hold (pkm-7ygk).
One is open, and whether the product or the model is wrong is not settled:

`put back: load 1 is stored, uncalled`, with `put back: sent nothing, and the
claims hold` and `the lock of load 1 is held, left`, from the queue property in
1 of 40 seeds. These nine commands given to `runQueueExample` show it each time,
with or without this change, and none can be left out:

    {"t":"past","loads":[{"replica":true,"sent":0,"fate":"ok","edits":[{"kind":"batch","stored":true,"heard":false,"bad":false},{"kind":"batch","stored":false,"heard":false,"bad":true}]}],"unusable":false,"slow":true}
    {"t":"tabEdit","tab":1,"kind":"refused","bad":true}
    {"t":"tabEdit","tab":0,"kind":"refused","bad":true}
    {"t":"tabDies","tab":1,"fate":"ok"}
    {"t":"retryTimer"}
    {"t":"tabDies","tab":0,"fate":"ok"}
    {"t":"edit","persist":"lostReply","refusal":"none","bad":true,"mark":"unmatched","full":true}
    {"t":"respond","kind":"ack"}
    {"t":"recoveryStart"}
