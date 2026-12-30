"""Each server gate suite's property, run against a mutant of the code it
checks, must fail, and fail in the invariant that mutant breaks: a
property that cannot fail checks nothing, however long it runs.

A mutant is patched onto the module global its callers look up, since a
patch on a name a caller imported directly changes nothing. A teeth run
saves nothing to the example database, or the mutant's failure would
replay into the clean suite's key, and it reports one bug and skips the
shrink, which only costs time here."""
from __future__ import annotations

from collections.abc import Callable, Iterator, Mapping, Sequence
from dataclasses import replace
from datetime import date

import pytest
from hypothesis import Phase, given, settings, strategies as st
from hypothesis.stateful import run_state_machine_as_test

from pkm import batch, planning, unlink
from pkm.assistant.claude_engine import ClaudeConversation
from pkm.contracts.ops import (BlockOp, BlockUid, MoveOp, Sha256Hex,
                               UpdateTextOp, text_hash)
from pkm.contracts.responses import BlockRefText
from pkm.contracts.titles import CanonicalTitle, RawTitle
from pkm.database import Db
from pkm.server import ops_apply, ops_core, replay_core
from pkm.server.ops_apply import BatchReplay
from pkm.server.ops_core import OpContext
from pkm.server.page_events import Fate, PageEvents, Window
from pkm.server.replay_core import RewriteHistory
from pkm.todo import Due, TodoState, Topic
from props import test_ops_state, test_planner_props
from props.test_assistant_turn_props import TurnMachine
from props.test_ops_state import TURNS, OpsMachine, typed_back
from props.test_planner_props import batch_marks, cli_batch_positions
from props.test_unlink_props import delete_rewrite_properties, scenario

pytestmark = pytest.mark.proptest

TEETH = settings(settings.get_profile("merge"), database=None,
                 report_multiple_bugs=False,
                 phases=(Phase.explicit, Phase.generate))


def expect_caught(run: Callable[[], None], *invariants: str) -> None:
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
    class Unrecorded(OpsMachine):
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
        "model_agrees", "deletes_agree", "skips_match_model")


def _walk_ends_at(monkeypatch: pytest.MonkeyPatch,
                  end: Callable[[Sha256Hex, Sha256Hex | None],
                                Sha256Hex | None]) -> None:
    """Every replay walk ends at `end(base, current)`, not at `current`."""
    real = RewriteHistory.walk
    monkeypatch.setattr(
        RewriteHistory, "walk",
        lambda self, base, current: real(self, base, end(base, current)))


def test_ops_replays_nothing_over_the_current_text(
        monkeypatch: pytest.MonkeyPatch) -> None:
    """A walk goes on past the text the block holds, so an edit of that
    text replays the rewrites that start from it."""
    _walk_ends_at(monkeypatch, lambda base, current: None)
    expect_caught(lambda: run_state_machine_as_test(OpsMachine, settings=(
        settings(TEETH, max_examples=600, stateful_step_count=30))),
        "model_agrees", "deletes_agree")


def test_typed_back_echoes_the_text_stored(monkeypatch: pytest.MonkeyPatch
                                           ) -> None:
    """The echo of a replayed edit has the text as sent."""
    real = ops_apply._broadcast_op

    def as_sent(db: Db, op: BlockOp, ctx: OpContext) -> dict[str, object]:
        echoed = real(db, op, ctx)
        return ({**echoed, "text": op.text}
                if isinstance(op, UpdateTextOp) else echoed)

    monkeypatch.setattr(ops_apply, "_broadcast_op", as_sent)
    expect_caught(settings(TEETH, max_examples=200)(
        given(st.data(), st.just(TURNS))(typed_back)),
        "echo_has_the_text_stored")


def test_typed_back_ends_a_walk_part_way(monkeypatch: pytest.MonkeyPatch
                                         ) -> None:
    """A walk ends at the current text only when it starts there, so an
    edit from before it replays on, past it."""
    _walk_ends_at(monkeypatch,
                  lambda base, current: current if base == current else None)
    expect_caught(settings(TEETH, max_examples=600)(
        given(st.data(), st.just(TURNS))(typed_back)),
        "no_spurious_copy", "model_agrees", "deletes_agree")


def test_typed_back_keeps_a_link_a_stale_unlink_drops(
        monkeypatch: pytest.MonkeyPatch) -> None:
    """A stale unlink drops a link typed back since the page's delete, and
    the text that held it is kept nowhere. As few as one example in a
    hundred may reach it, hence the count."""
    monkeypatch.setattr(replay_core, "drops_retyped_link",
                        lambda *_: False)
    expect_caught(settings(TEETH, max_examples=1500)(
        given(st.data(), st.just(TURNS))(typed_back)),
        "no_text_lost")


def test_typed_back_keeps_a_link_a_merge_hides(
        monkeypatch: pytest.MonkeyPatch) -> None:
    """A merge does not say that the block linked its target already, so a
    link typed back to the target is lost unseen when the edit adds one to
    the merged page. The turns are the ones that lead there."""
    real = replay_core._derive

    def derive(*args):
        titles = real(*args)
        return replace(titles, linked=titles.gone)

    monkeypatch.setattr(replay_core, "_derive", derive)
    expect_caught(settings(TEETH, max_examples=1500)(
        given(st.data(), st.just(("merge", "edit")))(typed_back)),
        "no_text_lost", "no_spurious_copy", "model_agrees", "deletes_agree")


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
    delete's hash. As few as one example in forty reaches it, hence the
    count."""
    real = batch._BlockModel.apply

    def no_moves_in(self: batch._BlockModel, op: BlockOp) -> None:
        if not isinstance(op, MoveOp) or op.parent_uid not in self.parents:
            real(self, op)

    monkeypatch.setattr(batch._BlockModel, "apply", no_moves_in)
    expect_caught(settings(TEETH, max_examples=1000)(
        given(st.data())(batch_marks)),
        "every_delete_is_guarded")


def test_unlink_keeps_other_refs(monkeypatch: pytest.MonkeyPatch) -> None:
    """A delete unlinks every title, not only the deleted page's. Unlinking
    `[[embed]]` changes no ref the property counts, but the replay, which
    unlinks only the page, no longer reproduces the rewrite."""
    real = unlink.unlink_title_refs
    monkeypatch.setattr(unlink, "unlink_title_refs",
                        lambda text, is_target: real(text, lambda raw: True))
    expect_caught(settings(TEETH, max_examples=200)(
        given(scenario())(delete_rewrite_properties)),
        "other_refs_survive", "replay_reproduces")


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


def _only_the_check_without_a_model(monkeypatch: pytest.MonkeyPatch) -> None:
    """Off: every check that compares the server with the model, which
    sees these mutants too, and often first."""
    monkeypatch.setattr(test_ops_state, "no_spurious_copy", lambda *_: None)
    for check in ("model_agrees", "deletes_agree", "no_text_lost"):
        monkeypatch.setattr(OpsMachine, check, lambda _: None)


def test_typed_back_sees_the_wrong_page_unlinked(
        monkeypatch: pytest.MonkeyPatch) -> None:
    """The stale unlink takes every link to a deleted title, though the page
    the edit meant was renamed since."""
    _only_the_check_without_a_model(monkeypatch)
    monkeypatch.setattr(ops_apply, "followed_titles", lambda *_: {})
    expect_caught(settings(TEETH, max_examples=1500)(
        given(st.data(), st.just(("lend name", "edit")))(typed_back)),
        "own_edits_never_conflict")


def test_typed_back_sees_a_link_open_another_page(
        monkeypatch: pytest.MonkeyPatch) -> None:
    """A replay that stops short of the block's text is taken to say which
    page has a title deleted since, as one that reaches it does."""
    _only_the_check_without_a_model(monkeypatch)
    real = replay_core.ownership
    monkeypatch.setattr(
        ops_apply, "ownership",
        lambda linked, followed, current, reached, *rest: real(
            linked, followed, current, True, *rest))
    expect_caught(settings(TEETH, max_examples=1500)(
        given(st.data(), st.just(("take name", "type", "edit")))(typed_back)),
        "links_open_their_pages")


def test_typed_back_sees_a_copy_for_a_link_its_sender_added(
        monkeypatch: pytest.MonkeyPatch) -> None:
    """A stale edit whose unlink made a title plain conflicts, though the
    block had no link to it and nothing is lost."""
    _only_the_check_without_a_model(monkeypatch)
    monkeypatch.setattr(
        replay_core, "drops_retyped_link",
        lambda current, replayed, owned, steps, canonical: bool(
            owned.unlinked))
    expect_caught(settings(TEETH, max_examples=1500)(
        given(st.data(), st.just(("delete", "edit")))(typed_back)),
        "own_edits_never_conflict")


def test_typed_back_sees_a_queue_conflict_with_itself(
        monkeypatch: pytest.MonkeyPatch) -> None:
    """A stale edit conflicts whenever the block links the title its unlink
    made plain, though another page took that name and nothing is lost. The
    turns are the ones that lead there, which `test_typed_back` reaches
    under a floor of its own."""
    _only_the_check_without_a_model(monkeypatch)
    followed = replay_core.followed_titles
    monkeypatch.setattr(ops_apply, "followed_titles", lambda *args: {
        title: now for title, now in followed(*args).items()
        if now is not None})
    real = replay_core.drops_retyped_link

    def drops(current, replayed, owned, steps, canonical):
        steps = [replace(step, unlinked=set()) for step in steps]
        return real(current, "", replace(owned, followed=followed(
            owned.unlinked, steps, canonical)), steps, canonical)

    monkeypatch.setattr(replay_core, "drops_retyped_link", drops)
    expect_caught(settings(TEETH, max_examples=1500)(
        given(st.data(), st.just(("take name", "take name", "edit")))(typed_back)),
        "own_edits_never_conflict")


def test_typed_back_sees_a_queue_follow_another_rewrite(
        monkeypatch: pytest.MonkeyPatch) -> None:
    """A stored row is not written again though a later rewrite of the same
    text hides it, so a queue's next edit follows that rewrite. It lands
    with the wrong title, or as a conflict with the queue's own text. The
    turns are the ones that lead there, as above."""
    real = BatchReplay.recorded

    def recorded(self: BatchReplay, *args, **kwargs):
        with monkeypatch.context() as patch:
            patch.setattr(RewriteHistory, "newest", lambda *_: None)
            return real(self, *args, **kwargs)

    monkeypatch.setattr(BatchReplay, "recorded", recorded)
    expect_caught(settings(TEETH, max_examples=1500)(
        given(st.data(), st.just(("restore", "edit")))(typed_back)),
        "own_edits_never_conflict", "model_agrees", "deletes_agree",
        "no_text_lost", "no_spurious_copy")
