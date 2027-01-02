"""Each server gate suite's property, run against a mutant of the code it
checks, must fail, and fail in the invariant that mutant breaks: a
property that cannot fail checks nothing, however long it runs.

A mutant is patched onto the module global its callers look up, since a
patch on a name a caller imported directly changes nothing. A teeth run
saves nothing to the example database, or the mutant's failure would
replay into the clean suite's key, and it reports one bug and skips the
shrink, which only costs time here."""
from __future__ import annotations

from collections.abc import (Callable, Iterator, Mapping, Sequence,
                             Set as AbstractSet)
from dataclasses import replace
from datetime import date

import pytest
from hypothesis import Phase, given, settings, strategies as st
from hypothesis.stateful import run_state_machine_as_test

from pkm import batch, planning, unlink
from pkm.assistant.claude_engine import ClaudeConversation
from pkm.contracts.ops import (BlockOp, BlockUid, ClientId, MoveOp, PageId,
                               Sha256Hex, SyncSeq, UpdateTextOp, text_hash)
from pkm.contracts.responses import BlockRefText
from pkm.contracts.titles import CanonicalTitle, RawTitle
from pkm.database import Db
from pkm.server import (ops_apply, ops_core, page_changes, rewrite_log,
                        stale_text)
from pkm.server.ops_core import Effect, OpContext, SubtreeRow
from pkm.server.page_events import Fate, PageEvents, Window
from pkm.server.stale_text import (NO_SEQ, BlockRewrite, RewriteHistory,
                                   RewriteStep, StepCopy, TextAge)
from pkm.server.rewrite_log import SeenEvents
from pkm.test_data.ids import seq_of
from pkm.todo import Due, TodoState, Topic
from props import test_ops_state, test_planner_props
from props.test_assistant_turn_props import TurnMachine
from props.test_cut_pull import cut_pull
from props.test_deleted_offline import deleted_offline
from props.test_ops_state import OpsMachine, typed_back
from props.test_planner_props import batch_marks, cli_batch_positions
from props.test_unlink_props import delete_rewrite_properties, scenario
from stale_text_cases import TYPED_SINCE

pytestmark = pytest.mark.proptest

TEETH = settings(settings.get_profile("merge"), database=None,
                 report_multiple_bugs=False,
                 phases=(Phase.explicit, Phase.generate))


def expect_caught(run: Callable[[], object], *invariants: str) -> None:
    """`run` fails an assertion in a function named by one of `invariants`:
    the innermost frame is the one that raised. Any other exception is a
    crash, not the property seeing the bug, and propagates. A function name
    outlives an assertion message's wording. Name every invariant the
    mutant's bug breaks: which fires first depends on the seed."""
    try:
        run()
    except AssertionError as error:
        innermost = pytest.ExceptionInfo.from_exception(
            error).traceback[-1].name
        assert innermost in invariants, (
            f"caught outside {invariants}: {error!r} in {innermost}")
        return
    pytest.fail("mutant survived")


def _typed_back(count: int, kinds: Sequence[str], first_turns: Sequence[str],
                takes_out: int = 4) -> Callable[[], None]:
    """`typed_back` from the turns a mutant needs, and only `kinds` after
    them. Drawn freely, some mutants show once in hundreds of examples."""
    return settings(TEETH, max_examples=count)(
        given(st.data(), st.just(kinds), st.just(first_turns),
              st.just(takes_out))(typed_back))


class SubmitsOnly(OpsMachine):
    """`OpsMachine` with one rule, for a mutant that `submit` or a planned
    scene shows: drawing the others only costs time. An override that is no
    rule takes the rule away."""
    def _never(self, data: st.DataObject) -> None:
        raise AssertionError("not a rule here")

    stale_submit = offline_edit = delete_page = rename_page = _never
    replay = reuse = _never


def test_ops_refuses_text_past_a_limit(monkeypatch: pytest.MonkeyPatch
                                       ) -> None:
    """The server stores a text past a limit, so the status the machine
    expects from the model no longer matches. About one example in fifty
    catches it, hence the count."""
    monkeypatch.setattr(ops_core, "find_op_text_limit_violation",
                        lambda ops: None)
    expect_caught(lambda: run_state_machine_as_test(OpsMachine, settings=(
        settings(TEETH, max_examples=600, stateful_step_count=30))),
        "status_matches_model")


def test_ops_notes_another_clients_words(monkeypatch: pytest.MonkeyPatch
                                         ) -> None:
    """A write leaves the block its maker's, so an undo's or redo's delete
    takes another client's words with no copy."""
    # A subclass, since hypothesis keeps the invariants of a class that has
    # run: with OpsMachine patched, authors_agree fires first.
    class Unrecorded(SubmitsOnly):
        def authors_agree(self) -> None:
            pass

    monkeypatch.setattr(ops_core, "when_written", lambda before, _: before)
    expect_caught(lambda: run_state_machine_as_test(Unrecorded, settings=(
        settings(TEETH, max_examples=600, stateful_step_count=30))),
        "no_text_lost")


def test_ops_asks_about_every_block_that_goes(
        monkeypatch: pytest.MonkeyPatch) -> None:
    """An undo's or redo's delete is judged by its root alone, so what
    another client put below it goes with no copy."""
    real = ops_apply.are_all_from
    monkeypatch.setattr(
        ops_apply, "are_all_from",
        lambda unless, blocks, client_id: real(
            unless, list(blocks)[-1:], client_id))
    expect_caught(lambda: run_state_machine_as_test(OpsMachine, settings=(
        settings(TEETH, max_examples=600, stateful_step_count=30))),
        "no_text_lost")


def test_ops_follows_a_renamed_page(monkeypatch: pytest.MonkeyPatch
                                    ) -> None:
    """No rename moves a title, so an op from before a page's rename goes
    on whichever page has the title now, or makes one. A deleted page's
    title is still gone, or a machine that draws no rename would see it."""
    real = PageEvents.follow

    def deletes_only(self: PageEvents, title: CanonicalTitle,
                     window: Window) -> Fate:
        fate = real(self, title, window)
        return (fate if fate.kind == "gone" and not fate.names
                else Fate("same", title, (), ()))

    monkeypatch.setattr(PageEvents, "follow", deletes_only)
    expect_caught(lambda: run_state_machine_as_test(OpsMachine, settings=(
        settings(TEETH, max_examples=200, stateful_step_count=30))),
        "model_agrees", "deletes_agree", "skips_match_model",
        "authors_agree", "no_text_lost")


def _walk_ends_at(monkeypatch: pytest.MonkeyPatch,
                  end: Callable[[Sha256Hex, Sha256Hex], Sha256Hex]
                  ) -> None:
    """Every walk ends at `end(base, current)`, not at `current`."""
    real = RewriteHistory.walk
    monkeypatch.setattr(
        RewriteHistory, "walk",
        lambda self, base, current: real(self, base, end(base, current)))


def test_ops_walks_nowhere_from_the_current_text(
        monkeypatch: pytest.MonkeyPatch) -> None:
    """A walk goes on past the text the block holds, so an edit of that
    text takes the rewrites that start from it."""
    _walk_ends_at(monkeypatch, lambda base, current: TYPED_SINCE)
    expect_caught(lambda: run_state_machine_as_test(OpsMachine, settings=(
        settings(TEETH, max_examples=600, stateful_step_count=30))),
        "model_agrees", "deletes_agree")


def test_typed_back_echoes_the_text_stored(monkeypatch: pytest.MonkeyPatch
                                           ) -> None:
    """The echo of an edit brought up to date has the text as sent."""
    real = ops_apply._broadcast_op

    def as_sent(db: Db, op: BlockOp, ctx: OpContext) -> dict[str, object]:
        echoed = real(db, op, ctx)
        return ({**echoed, "text": op.text}
                if isinstance(op, UpdateTextOp) else echoed)

    monkeypatch.setattr(ops_apply, "_broadcast_op", as_sent)
    expect_caught(_typed_back(200, ("edit",), ("rename",)),
        "echo_has_the_text_stored")


def test_typed_back_ends_a_walk_part_way(monkeypatch: pytest.MonkeyPatch
                                         ) -> None:
    """A walk ends at the current text only when it starts there, so an
    edit from before it walks on, past it."""
    _walk_ends_at(monkeypatch,
                  lambda base, current: current if base == current
                  else TYPED_SINCE)
    expect_caught(_typed_back(1000, ("edit",), ("rename", "restore")),
        "no_spurious_copy", "model_agrees", "deletes_agree")


# The checks that compare the server with the model.
WITH_THE_MODEL = ("model_agrees", "deletes_agree", "authors_agree",
                  "no_text_lost", "no_spurious_copy")


class _Drifted(Exception):
    """The server is no longer where the model is."""


def _deleted_offline(*first_turns: str) -> Callable[[], None]:
    """`deleted_offline` from the turns a mutant needs, and renames after.
    Where the device's edit and its delete come in one batch, only the model
    can say what that edit's block held: `no_text_lost` sees those."""
    return settings(TEETH, max_examples=300)(
        given(st.data(), st.just(("rename",)), st.just(first_turns))(
            deleted_offline))


def _cut_pull(monkeypatch: pytest.MonkeyPatch) -> Callable[[], None]:
    """`cut_pull` with the model's word on skips and events left out, which
    would see the mutant before the claim does."""
    monkeypatch.setattr(test_ops_state, "skips_match_model", lambda *_: None)
    monkeypatch.setattr(OpsMachine, "deletes_agree", lambda _: None)
    return settings(TEETH, max_examples=200)(given(st.data())(cut_pull))


def test_cut_pull_sees_a_delete_recorded_after_the_sidebars_row(
        monkeypatch: pytest.MonkeyPatch) -> None:
    """A device whose pull stopped at a pinned page's own row has the delete,
    and is read as if it had not."""
    real = page_changes._delete_page_and_blocks

    def and_its_pin(db: Db, page_id: PageId) -> None:
        row = db.select_one("SELECT title FROM pages WHERE id = ?",
                            (page_id,))
        assert row is not None
        real(db, page_id)
        page_changes._delete_sidebar_entry(db, row["title"])

    monkeypatch.setattr(page_changes, "_delete_page_and_blocks", and_its_pin)
    expect_caught(_cut_pull(monkeypatch), "who_was_told_makes_the_page")


def test_cut_pull_sees_a_delete_recorded_before_the_pages_row(
        monkeypatch: pytest.MonkeyPatch) -> None:
    """A device whose pull stopped one row short of the delete has the page
    still, and is read as if it had none."""
    real = rewrite_log.latest_seq
    monkeypatch.setattr(rewrite_log, "latest_seq",
                        lambda db: seq_of(real(db) - 1))
    expect_caught(_cut_pull(monkeypatch), "who_was_told_makes_the_page")


def test_deleted_offline_lets_a_link_typed_since_go(
        monkeypatch: pytest.MonkeyPatch) -> None:
    """A subtree in the device's very words goes, though another user typed
    one of its links since, to another page."""
    monkeypatch.setattr(ops_apply, "may_be_typed_since",
                        lambda *_: False)
    expect_caught(_deleted_offline("rename", "type back", "rename"),
                  "no_word_goes_unseen", "no_text_lost")


def test_deleted_offline_lets_a_link_go_in_the_same_words(
        monkeypatch: pytest.MonkeyPatch) -> None:
    """A hash that matches is taken to say which page each link is to."""
    real = ops_apply._device_showed

    def by_hash(db: Db, base: Sha256Hex, rows: Sequence[SubtreeRow],
                client_id: ClientId, past: ops_apply.BatchHistory,
                canonical: stale_text.Canonical) -> bool:
        return (not ops_core.delete_diverged(base, rows)
                or real(db, base, rows, client_id, past, canonical))

    monkeypatch.setattr(ops_apply, "_device_showed", by_hash)
    expect_caught(_deleted_offline("rename", "type back"),
                  "no_word_goes_unseen", "no_text_lost")


def test_deleted_offline_keeps_a_copy_for_any_page_of_the_title(
        monkeypatch: pytest.MonkeyPatch) -> None:
    """An event of a title outside the steps is taken to tell of a link typed
    since, though it was of another page."""
    def any_event(titles: AbstractSet[CanonicalTitle],
                  steps: Sequence[RewriteStep], age: TextAge,
                  events: PageEvents) -> bool:
        walked = stale_text._walked(steps)
        return any(event.old in titles and not walked.holds(event.seq)
                   for event in events.after(age.since))

    monkeypatch.setattr(ops_apply, "may_be_typed_since", any_event)
    expect_caught(_deleted_offline("take name"), "own_delete_keeps_nothing")


def test_deleted_offline_lets_words_copied_in_go(
        monkeypatch: pytest.MonkeyPatch) -> None:
    """A block is taken back past the copy of a deleted one, in which
    another user typed."""
    real = stale_text.steps_back

    def past_copies(text: str, rows: Sequence[BlockRewrite], seen: SyncSeq,
                    client_id: ClientId) -> tuple[RewriteStep, ...]:
        return real(text, [replace(row, kind="retitle") for row in rows],
                    seen, client_id)

    monkeypatch.setattr(ops_apply, "steps_back", past_copies)
    expect_caught(_deleted_offline("type in the copied block",
                                   "delete the copied block"),
                  "no_word_goes_unseen", "no_text_lost")


def test_deleted_offline_lets_any_words_go(monkeypatch: pytest.MonkeyPatch
                                           ) -> None:
    """A delete whose hash differs is taken to be of the server's changes."""
    monkeypatch.setattr(ops_apply, "_device_showed", lambda *_: True)
    expect_caught(_deleted_offline("add a word"), "no_word_goes_unseen", "no_text_lost")


def test_deleted_offline_keeps_needless_copies(monkeypatch: pytest.MonkeyPatch
                                               ) -> None:
    """The steps are not asked, so each rename leaves a copy."""
    monkeypatch.setattr(ops_apply, "steps_back", lambda *_: ())
    expect_caught(_deleted_offline("rename"), "own_delete_keeps_nothing")


def test_deleted_offline_forgets_a_text_sent_late(
        monkeypatch: pytest.MonkeyPatch) -> None:
    """A client's own step counts only from after its sync, so a line that
    was unsent at the sync leaves a copy."""
    real = stale_text.steps_back

    def since_the_sync(text: str, rows: Sequence[BlockRewrite], seen: SyncSeq,
                       client_id: ClientId) -> tuple[RewriteStep, ...]:
        return real(text, [row for row in rows if row.after_seq is not None
                           and row.after_seq > seen], seen, client_id)

    monkeypatch.setattr(ops_apply, "steps_back", since_the_sync)
    expect_caught(_deleted_offline("rename"), "own_delete_keeps_nothing")


def _alone(monkeypatch: pytest.MonkeyPatch, count: int, kinds: Sequence[str],
           first_turns: Sequence[str], takes_out: int) -> Callable[[], None]:
    """`typed_back` with only the checks that know no model. They have
    judged an edit before the model is compared. Where the model then sees
    the mutant, the queue's next edit is still sent and judged, since one
    wrong step shows only there. The example ends in silence when the same
    comparison fails again: the model could not follow the rest."""
    def ends_the_example(name: str, check: Callable[[OpsMachine], None]
                         ) -> Callable[[OpsMachine], None]:
        def compare(self: OpsMachine) -> None:
            try:
                check(self)
            except AssertionError as error:
                if name in drifted:
                    raise _Drifted from error
                drifted.add(name)
        return compare

    drifted: set[str] = set()

    def until_it_drifts(data: st.DataObject) -> None:
        drifted.clear()
        try:
            typed_back(data, kinds, first_turns, takes_out)
        except _Drifted:
            pass

    monkeypatch.setattr(test_ops_state, "no_spurious_copy", lambda *_: None)
    for name in WITH_THE_MODEL[:-1]:
        monkeypatch.setattr(OpsMachine, name,
                            ends_the_example(name, getattr(OpsMachine, name)))
    return settings(TEETH, max_examples=count)(
        given(st.data())(until_it_drifts))


def _caught_with_and_without_the_model(
        monkeypatch: pytest.MonkeyPatch, count: int, kinds: Sequence[str],
        first_turns: Sequence[str], *alone: str, takes_out: int = 4) -> None:
    """The patched mutant is caught, and again with the model off, by a
    check that knows only pages, or only who typed what."""
    expect_caught(_typed_back(count, kinds, first_turns, takes_out),
                  *WITH_THE_MODEL, *alone)
    expect_caught(_alone(monkeypatch, count, kinds, first_turns, takes_out),
                  *alone)


def test_typed_back_reads_the_record(monkeypatch: pytest.MonkeyPatch) -> None:
    """No rename or delete is read, so every link stays as sent."""
    real = ops_apply.load_events
    monkeypatch.setattr(
        ops_apply, "load_events", lambda db, seen_seq: SeenEvents(
            real(db, seen_seq).since, real(db, seen_seq).head, ()))
    monkeypatch.setattr(ops_apply, "load_older_events", lambda db, up_to: ())
    _caught_with_and_without_the_model(
        monkeypatch, 400, ("edit",), ("rename",), "links_open_their_pages",
        "own_edits_never_conflict")


def test_typed_back_walks_forward_in_time(monkeypatch: pytest.MonkeyPatch
                                          ) -> None:
    """A walk may take a step from before the last it took, so it reaches the
    block's text by a rename from before the edit's, and an edit due a
    conflict applies clean."""
    real = RewriteHistory.newest

    def any_time(self: RewriteHistory, base_hash: Sha256Hex,
                 taken: AbstractSet[int], at: SyncSeq) -> RewriteStep | None:
        return real(self, base_hash, taken, NO_SEQ)

    monkeypatch.setattr(RewriteHistory, "newest", any_time)
    expect_caught(_typed_back(1500, ("edit",), ("rename",) * 4),
                  "no_spurious_copy", "model_agrees", "deletes_agree",
                  "no_text_lost", "links_open_their_pages",
                  "no_link_lost_unseen")


def test_typed_back_leaves_a_step_as_old_as_its_text(
        monkeypatch: pytest.MonkeyPatch) -> None:
    """An op's step starts at the journal head, so the device's next queued
    edit, on the text it sent, is read as new and follows nothing."""
    real = ops_apply.rewrite_effects

    def from_the_head(uid: BlockUid, sent: str, written: str,
                      base_seq: SyncSeq, after_seq: SyncSeq,
                      steps: Sequence[RewriteStep], client_id: ClientId
                      ) -> tuple[Effect, ...]:
        return real(uid, sent, written, after_seq, after_seq, steps, client_id)

    monkeypatch.setattr(ops_apply, "rewrite_effects", from_the_head)
    _caught_with_and_without_the_model(
        monkeypatch, 2000, ("edit",), ("rename",), "links_open_their_pages",
        "own_edits_never_conflict", "no_link_lost_unseen")


def test_typed_back_ages_a_text_by_its_own_clients_step(
        monkeypatch: pytest.MonkeyPatch) -> None:
    """Another client's step makes a text as old as its own does."""
    real = ops_apply.text_age

    def by_any(seen: SyncSeq | None, steps: Sequence[RewriteStep],
               history: RewriteHistory, client_id: ClientId
               ) -> TextAge | None:
        return real(seen, [replace(step, sent_by=None) for step in steps],
                    history, client_id)

    monkeypatch.setattr(ops_apply, "text_age", by_any)
    expect_caught(_typed_back(800, ("edit",), ("delete",)),
                  *WITH_THE_MODEL, "links_open_their_pages",
                  "no_link_lost_unseen")


def test_typed_back_sees_the_blocks_step_past_another_clients(
        monkeypatch: pytest.MonkeyPatch) -> None:
    """Another client sends the text from before two deletes again, and its
    step hides the first delete's from a draft on that text."""
    monkeypatch.setattr(RewriteHistory, "newest_route", lambda *_: None)
    expect_caught(_typed_back(800, ("edit",), ("delete",) * 2),
                  *WITH_THE_MODEL, "links_open_their_pages",
                  "no_link_lost_unseen")


def test_typed_back_puts_the_oldest_copy_in_first(
        monkeypatch: pytest.MonkeyPatch) -> None:
    """Copies go in newest first, so one that an older copy has the
    `((ref))` for never goes in. Each copy's links are still as old as it.
    The server then misses the links of that copy, which the block shows, and
    keeps a conflict copy of a text that lost nothing: the sender's own edit
    conflicts, or, where someone else may have typed, the copy is spurious."""
    real_copy, real_window = stale_text._copy_of, TextAge.window
    real_deleted_at = PageEvents.deleted_at
    last = 2 ** 40

    def turned(seq: SyncSeq) -> SyncSeq:
        return seq_of(last - seq) if seq > last // 2 else seq

    def copy_of(uid: BlockUid, steps: Sequence[RewriteStep]
                ) -> StepCopy | None:
        copy = real_copy(uid, steps)
        return copy and StepCopy(copy.text, seq_of(last - copy.seq))

    monkeypatch.setattr(stale_text, "_copy_of", copy_of)
    monkeypatch.setattr(TextAge, "window", lambda self, low: real_window(
        self, turned(low)))
    monkeypatch.setattr(PageEvents, "deleted_at", lambda self, seq:
                        real_deleted_at(self, turned(seq)))
    expect_caught(_typed_back(1500, ("edit",), ("delete",) * 2),
                  "model_agrees", "deletes_agree", "own_edits_never_conflict",
                  "no_spurious_copy", "no_link_lost_unseen")


def test_typed_back_leaves_a_title_that_named_no_page(
        monkeypatch: pytest.MonkeyPatch) -> None:
    """A link to a title no page had goes on with the page that took it."""
    real = PageEvents.follow

    def borrowed(self: PageEvents, title: CanonicalTitle, window: Window
                 ) -> Fate:
        fate = real(self, title, window)
        while fate.kind == "unnamed":
            taken = next(seq for seq in self._taken[title]
                         if window.holds(seq))
            window = window.meet(Window(((taken, window.spans[-1][1]),)))
            fate = real(self, title, window)
        return fate

    monkeypatch.setattr(PageEvents, "follow", borrowed)
    _caught_with_and_without_the_model(
        monkeypatch, 1500, ("edit",), ("rename",) * 2, "links_open_their_pages",
        "own_edits_never_conflict", "no_link_lost_unseen")


def test_typed_back_keeps_a_link_typed_back(monkeypatch: pytest.MonkeyPatch
                                            ) -> None:
    """An edit from before a rename or delete takes out a link typed back
    since, and the text that held it is kept nowhere."""
    monkeypatch.setattr(stale_text, "drops_typed_link", lambda *_: False)
    _caught_with_and_without_the_model(
        monkeypatch, 600, ("edit",), ("restore",), "no_link_lost_unseen",
        "no_link_typed_in_place_goes_unseen")


def test_typed_back_keeps_a_link_typed_in_place(
        monkeypatch: pytest.MonkeyPatch) -> None:
    """An edit that takes a link out takes the one that someone typed there
    since, to another page, and keeps it nowhere."""
    monkeypatch.setattr(stale_text, "may_be_typed_since", lambda *_: False)
    _caught_with_and_without_the_model(
        monkeypatch, 800, ("edit",), ("rename", "restore"),
        "no_link_typed_in_place_goes_unseen", takes_out=2)


def test_typed_back_makes_no_copy_for_a_moved_link(
        monkeypatch: pytest.MonkeyPatch) -> None:
    """Every edit with a link that moved conflicts, though nobody typed in
    the block and nothing is lost."""
    def any_moved(sent: str, _landed: stale_text.Landed, _current: str,
                  _steps: Sequence[RewriteStep], age: TextAge | None,
                  events: PageEvents, canonical: stale_text.Canonical,
                  _client: ClientId) -> bool:
        return age is not None and any(
            stale_text._fate_as_sent(title, age, events).seqs
            for title in stale_text.titles_linked(sent, canonical))

    monkeypatch.setattr(stale_text, "drops_typed_link", any_moved)
    _caught_with_and_without_the_model(
        monkeypatch, 600, ("edit",), ("rename",), "own_edits_never_conflict")


def test_planner_places_each_index(monkeypatch: pytest.MonkeyPatch) -> None:
    """A CLI index lands one sibling later than `positions_after` says."""
    real = planning.order_idx_at_position
    monkeypatch.setattr(planning, "order_idx_at_position",
                        lambda siblings, position: real(siblings, position + 1))
    expect_caught(settings(TEETH, max_examples=200)(
        given(st.data())(cli_batch_positions)),
        "children_match_positions_after")


def test_planner_marks_the_text_the_batch_left(
        monkeypatch: pytest.MonkeyPatch) -> None:
    """A batch mark goes by the text as fetched or created, whatever the
    batch has written to the block since."""
    real = batch._BlockModel.apply

    def marks_miss_updates(self: batch._BlockModel, op: BlockOp) -> None:
        before = dict(self.texts)
        real(self, op)
        if isinstance(op, UpdateTextOp) and op.uid in before:
            self.texts[op.uid] = replace(self.texts[op.uid],
                                         sent=before[op.uid].sent)

    monkeypatch.setattr(batch._BlockModel, "apply", marks_miss_updates)
    expect_caught(settings(TEETH, max_examples=200)(
        given(st.data())(batch_marks)),
        "marked_text_is_the_fold", "no_live_text_is_kept")


def test_planner_hashes_the_text_a_mark_was_based_on(
        monkeypatch: pytest.MonkeyPatch) -> None:
    """A batch mark writes the right text but hashes the one it writes, so
    the server keeps a conflict copy nobody needs."""
    real = batch.plan_mark

    def rehashed(uid: BlockUid, current_text: str, mark: TodoState | None,
                 due: Due | None, today: date,
                 page_title: RawTitle | None = None,
                 topic: Topic | None = None) -> list[UpdateTextOp]:
        return [UpdateTextOp(op="update_text", uid=op.uid, text=op.text,
                             base_text_hash=text_hash(op.text),
                             page_title=op.page_title)
                for op in real(uid, current_text, mark, due, today,
                               page_title, topic)]

    monkeypatch.setattr(batch, "plan_mark", rehashed)
    expect_caught(settings(TEETH, max_examples=200)(
        given(st.data())(batch_marks)),
        "no_live_text_is_kept", "the_card_reads_marks_as_planned")


def test_planner_sets_a_marks_topic(monkeypatch: pytest.MonkeyPatch) -> None:
    """A batch mark that sets a status or date too loses its topic."""
    real = batch.plan_mark

    def topicless(uid: BlockUid, current_text: str, mark: TodoState | None,
                  due: Due | None, today: date,
                  page_title: RawTitle | None = None,
                  topic: Topic | None = None) -> list[UpdateTextOp]:
        alone = mark is None and due is None
        return real(uid, current_text, mark, due, today, page_title,
                    topic if alone else None)

    monkeypatch.setattr(batch, "plan_mark", topicless)
    expect_caught(settings(TEETH, max_examples=400)(
        given(st.data())(batch_marks)),
        "marked_text_is_the_fold")


def test_planner_guards_every_mark(monkeypatch: pytest.MonkeyPatch) -> None:
    """A batch mark carries no hash, so it overwrites a concurrent edit."""
    real = batch.plan_mark

    def unguarded(uid: BlockUid, current_text: str, mark: TodoState | None,
                  due: Due | None, today: date,
                  page_title: RawTitle | None = None,
                 topic: Topic | None = None) -> list[UpdateTextOp]:
        return [UpdateTextOp(op="update_text", uid=op.uid, text=op.text,
                             page_title=op.page_title)
                for op in real(uid, current_text, mark, due, today,
                               page_title, topic)]

    monkeypatch.setattr(batch, "plan_mark", unguarded)
    expect_caught(settings(TEETH, max_examples=200)(
        given(st.data())(batch_marks)),
        "every_mark_is_guarded")


def test_the_card_follows_a_batchs_updates(monkeypatch: pytest.MonkeyPatch
                                           ) -> None:
    """The approval card reads a mark as if no update came before it."""
    real = batch.mark_changes

    def no_updates(commands: Sequence[batch.BatchCommand],
                   marked: Mapping[BlockUid, BlockRefText], today: date
                   ) -> Iterator[batch.MarkChange]:
        return real([c for c in commands
                     if not isinstance(c, batch.UpdateCommand)],
                    marked, today)

    monkeypatch.setattr(test_planner_props, "mark_changes", no_updates)
    expect_caught(settings(TEETH, max_examples=400)(
        given(st.data())(batch_marks)),
        "the_card_reads_marks_as_planned")


def test_planner_hashes_what_was_moved_into_a_delete(
        monkeypatch: pytest.MonkeyPatch) -> None:
    """A block moved under one the batch deletes is left out of the
    delete's hash."""
    real = batch._BlockModel.apply

    def no_moves_in(self: batch._BlockModel, op: BlockOp) -> None:
        if not isinstance(op, MoveOp) or op.parent_uid not in self.parents:
            real(self, op)

    monkeypatch.setattr(batch._BlockModel, "apply", no_moves_in)
    expect_caught(settings(TEETH, max_examples=200)(
        given(st.data())(batch_marks)),
        "every_delete_is_guarded")


def test_unlink_keeps_other_refs(monkeypatch: pytest.MonkeyPatch) -> None:
    """A delete unlinks every title, not only the deleted page's. Unlinking
    `[[embed]]` changes no ref the property counts, but a stale edit, which
    unlinks only the page, no longer lands as the rewrite."""
    real = unlink.unlink_title_refs
    monkeypatch.setattr(unlink, "unlink_title_refs",
                        lambda text, is_target: real(text, lambda raw: True))
    expect_caught(settings(TEETH, max_examples=200)(
        given(scenario())(delete_rewrite_properties)),
        "other_refs_survive", "a_stale_edit_lands_as")


def test_assistant_sends_one_interrupt(monkeypatch: pytest.MonkeyPatch
                                       ) -> None:
    """Every interrupt the engine sends goes to the CLI twice."""
    real = ClaudeConversation._interrupt

    async def twice(self: ClaudeConversation, why: str) -> bool:
        await real(self, why)
        return await real(self, why)

    monkeypatch.setattr(ClaudeConversation, "_interrupt", twice)
    expect_caught(lambda: run_state_machine_as_test(TurnMachine, settings=(
        settings(TEETH, max_examples=200, stateful_step_count=30))),
        "one_interrupt_per_turn", "at_most_one_interrupt")
