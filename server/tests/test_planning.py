import itertools
from datetime import date
from functools import partial

import pytest

from pkm import batch
from pkm.batch import (BatchItemError, batch_aliases, referenced_pages,
                       subtree_uids)
from pkm.contracts.ops import (BlockUid, CreateOp, CreatePageOp, DeleteOp,
                               MoveOp, OrderIdx, SetHeadingOp, UpdateTextOp,
                               subtree_hash, text_hash)
from pkm.contracts.responses import (Backlinks, BlockNode, BlockRefText,
                                     PageMeta, PagePayload)
from pkm.planning import (BuildError, NewTodo, Planner, asset_block_text, create_page_ops,
                          order_idx_at_position, parse_outline, plan_mark,
                          plan_save, plan_update, resolve_parent,
                          split_heading)
from pkm.render import render_page
from pkm.test_data.ids import canonical_title_of, order_idx_of, page_id_of, raw_title_of, uid_of
from pkm.todo import NO_DATE, NO_TOPIC, Due, TodoState, Topic

TODAY = date(2026, 12, 23)  # a Wednesday
FRIDAY = date(2026, 12, 25)
plan_batch = partial(batch.plan_batch, today=TODAY)
validate_batch = partial(batch.validate_batch, today=TODAY)


def _node(uid: BlockUid, text, children=(), heading=None,
          order_idx: OrderIdx = order_idx_of(0)) -> BlockNode:
    return BlockNode(uid=uid, text=text, heading=heading, view_type=None,
                     collapsed=False, order_idx=order_idx, created_at=None,
                     updated_at=None, children=list(children))


# The planners take a page's blocks, not a whole payload -- blocks are all
# they read, and a page that doesn't exist yet has nothing else to offer.
# order_idx values are sequential (no gaps), so an append landing one past
# the last sibling's order_idx agrees with the older dense-count numbers
# these tests already assert.
BLOCKS = [
    _node(uid_of("tuid-u1"), "Tags:: #AI", order_idx=order_idx_of(0)),
    _node(uid_of("tuid-u2"), "Papers", heading=2, order_idx=order_idx_of(1),
          children=[_node(uid_of("tuid-u3"), "existing child", order_idx=order_idx_of(0))]),
]

# Same shape as BLOCKS, but with a gap in both the top-level and the child
# order keys -- as a delete leaves behind (ShiftSiblings never renumbers).
# An append must land after the last real order_idx, not at the dense
# position a count would give.
BLOCKS_WITH_GAP = [
    _node(uid_of("tuid-g1"), "Tags:: #AI", order_idx=order_idx_of(0)),
    _node(uid_of("tuid-g2"), "Papers", heading=2, order_idx=order_idx_of(5),
          children=[_node(uid_of("tuid-g3"), "existing child", order_idx=order_idx_of(0)),
                    _node(uid_of("tuid-g4"), "second child", order_idx=order_idx_of(5))]),
]


def uid_gen():
    return (uid_of(f"gen_uid_{i}") for i in itertools.count())


def as_create(op) -> CreateOp:
    """One planned op as the CreateOp it must be. `plan_batch` returns the
    heterogeneous BlockOp union, so reading a create-only field (text,
    parent_uid, order_idx, heading) has to narrow first -- which is the
    point: an op that turned out to be a move or a delete fails here."""
    assert isinstance(op, CreateOp), op
    return op


def creates(ops) -> list[CreateOp]:
    """Same, for a batch the planner should have turned entirely into
    creates."""
    return [as_create(o) for o in ops]


def test_parse_outline_depths():
    assert parse_outline("a\n  b\n    c\nd\n") == [
        (0, "a"), (1, "b"), (2, "c"), (0, "d")]


def test_parse_outline_tabs_and_blank_lines():
    assert parse_outline("a\n\tb\n\n\tc") == [(0, "a"), (1, "b"), (1, "c")]


def test_parse_outline_clamps_depth_jumps():
    assert parse_outline("a\n      too deep") == [(0, "a"), (1, "too deep")]


def _siblings(*pairs: tuple[str, int]) -> list[tuple[str, OrderIdx]]:
    return [(uid, order_idx_of(idx)) for uid, idx in pairs]


def test_order_idx_at_position_returns_the_sibling_at_that_slot():
    siblings = _siblings(("tuid-u1", 0), ("tuid-u2", 5), ("tuid-u3", 6))
    assert order_idx_at_position(siblings, 0) == 0
    assert order_idx_at_position(siblings, 1) == 5
    assert order_idx_at_position(siblings, 2) == 6


def test_order_idx_at_position_past_the_end_appends_after_the_last_key():
    siblings = _siblings(("tuid-u1", 0), ("tuid-u2", 5))
    assert order_idx_at_position(siblings, 2) == 6
    assert order_idx_at_position(siblings, 50) == 6


def test_order_idx_at_position_with_no_siblings_is_zero():
    assert order_idx_at_position([], 0) == 0
    assert order_idx_at_position([], 3) == 0


def test_resolve_parent_forms():
    assert resolve_parent(BLOCKS, None) == (None, None)
    assert resolve_parent(BLOCKS, "((tuid-u3))") == ("tuid-u3", None)
    assert resolve_parent(BLOCKS, "## Papers") == ("tuid-u2", None)
    assert resolve_parent(BLOCKS, "## Notes") == (None, (2, "Notes"))


def test_resolve_parent_unknown_uid_raises():
    with pytest.raises(BuildError, match="not on page"):
        resolve_parent(BLOCKS, "((zzz999))")


def test_resolve_parent_ignores_plain_block_with_matching_text():
    # A plain (non-heading) block whose text happens to equal "Notes" must
    # not be selected for a "## Notes" (level 2) parent spec -- the heading
    # is missing, so the caller should create it, not nest under prose.
    assert resolve_parent([_node(uid_of("tuid-u9"), "Notes")], "## Notes") == \
        (None, (2, "Notes"))


def test_resolve_parent_requires_matching_level():
    # A level-3 heading with matching text must not satisfy a level-2 spec.
    blocks = [_node(uid_of("tuid-u9"), "Notes", heading=3)]
    assert resolve_parent(blocks, "## Notes") == (None, (2, "Notes"))
    assert resolve_parent(blocks, "### Notes") == ("tuid-u9", None)


def test_resolve_parent_duplicate_headings_picks_first_in_document_order():
    # Two level-2 "Notes" headings on the same page, but the first is
    # nested as a child of an earlier top-level block and the second sits
    # at page top level after that block -- pinning pre-order (depth
    # first) document order, not top-level list order, as the tie-break.
    # This matches the in-batch memoization's first-write rule
    # (Planner._headings.setdefault).
    blocks = [
        _node(uid_of("container"), "Some section",
              children=[_node(uid_of("tuid-first"), "Notes", heading=2)]),
        _node(uid_of("second"), "Notes", heading=2),
    ]
    assert resolve_parent(blocks, "## Notes") == ("tuid-first", None)


def test_plan_save_appends_at_end_of_page():
    ops = plan_save(BLOCKS, raw_title_of("Machine Learning"), None, "new note",
                    todo=None, uids=uid_gen())
    assert ops == [CreateOp(op="create", uid=uid_of("gen_uid_0"),
                            page_title=raw_title_of("Machine Learning"), parent_uid=None,
                            order_idx=order_idx_of(2), text="new note")]


def test_plan_save_outline_nests():
    ops = plan_save(BLOCKS, raw_title_of("Machine Learning"), "((tuid-u2))",
                    "item\n  sub item", todo=None, uids=uid_gen())
    assert [o.parent_uid for o in ops] == ["tuid-u2", "gen_uid_0"]
    assert [o.order_idx for o in ops] == [1, 0]


def test_plan_save_todo_marks_top_level_items_only():
    ops = plan_save(BLOCKS, raw_title_of("Machine Learning"), None,
                    "task\n  detail", todo=NewTodo(None, TODAY), uids=uid_gen())
    assert ops[0].text == "{{TODO | due: 2026-12-23}} task"
    assert ops[1].text == "detail"


@pytest.mark.parametrize("text, due, stored", [
    ("x", None, "{{TODO | due: 2026-12-23}} x"),
    ("x", FRIDAY, "{{TODO | due: 2026-12-25}} x"),
    ("x", NO_DATE, "{{TODO}} x"),
    # already a todo: only a date that was given changes its date
    ("{{TODO}} x", None, "{{TODO}} x"),
    ("{{TODO}} x", FRIDAY, "{{TODO | due: 2026-12-25}} x"),
    ("{{TODO | due: 2026-12-01}} x", None, "{{TODO | due: 2026-12-01}} x"),
    ("{{TODO | due: 2026-12-01}} x", NO_DATE, "{{TODO}} x"),
])
def test_a_new_todo_is_dated(text: str, due: Due | None, stored: str):
    todo = NewTodo(due, TODAY)
    [saved] = plan_save([], raw_title_of("P"), None, text, todo,
                        uids=uid_gen())
    placed = Planner(uid_gen()).create_at([], raw_title_of("P"), None, 0,
                                          text, todo)
    assert (saved.text, placed.text) == (stored, stored)


@pytest.mark.parametrize("text, topic, stored", [
    ("x", "Work", "{{TODO | due: 2026-12-23 | topic: Work}} x"),
    ("x", NO_TOPIC, "{{TODO | due: 2026-12-23}} x"),
    ("{{DONE | topic: Home}} x", None, "{{TODO | topic: Home}} x"),
    ("{{DONE | topic: Home}} x", "Work", "{{TODO | topic: Work}} x"),
    ("{{TODO | topic: Home}} x", NO_TOPIC, "{{TODO}} x"),
])
def test_a_new_todo_takes_a_topic(text: str, topic: Topic | None, stored: str):
    todo = NewTodo(None, TODAY, topic)
    [saved] = plan_save([], raw_title_of("P"), None, text, todo,
                        uids=uid_gen())
    assert saved.text == stored


def test_plan_save_creates_missing_heading_first():
    ops = plan_save(BLOCKS, raw_title_of("Machine Learning"), "## Notes", "under it",
                    todo=None, uids=uid_gen())
    assert ops[0] == CreateOp(op="create", uid=uid_of("gen_uid_0"),
                              page_title=raw_title_of("Machine Learning"), parent_uid=None,
                              order_idx=order_idx_of(2), text="Notes", heading=2)
    assert ops[1].parent_uid == "gen_uid_0"
    assert ops[1].order_idx == 0


def test_plan_save_multiple_appends_increment_order():
    ops = plan_save(BLOCKS, raw_title_of("Machine Learning"), None, "a\nb",
                    todo=None, uids=uid_gen())
    assert [o.order_idx for o in ops] == [2, 3]


def test_plan_save_appends_after_the_last_sibling_when_keys_have_a_gap():
    ops = plan_save(BLOCKS_WITH_GAP, raw_title_of("Machine Learning"), None, "new note",
                    todo=None, uids=uid_gen())
    assert ops[0].order_idx == 6


def test_create_page_ops():
    assert create_page_ops([raw_title_of("Brand New Page"),
                             raw_title_of("Another New Page")]) == [
        CreatePageOp(op="create_page", page_title=raw_title_of("Brand New Page")),
        CreatePageOp(op="create_page", page_title=raw_title_of("Another New Page"))]


def test_create_page_ops_empty():
    assert create_page_ops([]) == []


def test_asset_block_text_image_embeds():
    assert asset_block_text("cat.png", "image/png", "/api/assets/1") == \
        "![cat.png](/api/assets/1)"


def test_asset_block_text_pdf_uses_the_pdf_macro():
    assert asset_block_text("report.pdf", "application/pdf",
                            "/api/assets/2") == \
        "{{[[pdf]]: /api/assets/2}}"


def test_asset_block_text_other_mimes_are_a_plain_link():
    assert asset_block_text("notes.txt", "text/plain", "/api/assets/3") == \
        "[notes.txt](/api/assets/3)"


def test_referenced_pages():
    # Reads validated commands: `delete` (like `update`) addresses a block
    # by uid and names no page, so it contributes nothing to fetch.
    cmds = validate_batch(
        [{"command": "create", "params": {"page": "A", "text": "x"}},
         {"command": "delete", "params": {"uid": "tuid-u9"}},
         {"command": "outline", "params": {"page": "B", "items": ["y"]}},
         {"command": "move", "params": {"uid": "tuid-u9", "page": "A"}}])
    assert referenced_pages(cmds) == ["A", "B"]


def test_plan_batch_create_with_alias_parent():
    cmds = [
        {"command": "create",
         "params": {"page": "Machine Learning",
                    "text": "[[Meeting]] notes", "as": "mtg"}},
        {"command": "outline",
         "params": {"page": "Machine Learning", "parent": "{{mtg}}",
                    "items": ["Attendees", "Actions"]}},
    ]
    ops = creates(plan_batch(cmds, {"Machine Learning": BLOCKS}, uid_gen()))
    assert ops[0].text == "[[Meeting]] notes"
    assert ops[1].parent_uid == ops[0].uid
    assert ops[2].parent_uid == ops[0].uid
    assert [o.order_idx for o in ops] == [2, 0, 1]


def test_plan_batch_todo_update_move_delete():
    cmds = [
        {"command": "todo", "params": {"page": "Machine Learning",
                                       "text": "follow up"}},
        {"command": "update", "params": {"uid": "tuid-u3", "text": "edited"}},
        {"command": "move", "params": {"uid": "tuid-u1", "page": "Machine Learning",
                                       "parent": "((tuid-u2))"}},
        {"command": "delete", "params": {"uid": "tuid-u3"}},
    ]
    ops = plan_batch(cmds, {"Machine Learning": BLOCKS}, uid_gen())
    assert as_create(ops[0]).text == "{{TODO | due: 2026-12-23}} follow up"
    assert ops[1] == UpdateTextOp(op="update_text", uid=uid_of("tuid-u3"), text="edited")
    assert ops[2] == SetHeadingOp(op="set_heading", uid=uid_of("tuid-u3"), heading=None)
    assert ops[3] == MoveOp(op="move", uid=uid_of("tuid-u1"), parent_uid=uid_of("tuid-u2"),
                            order_idx=order_idx_of(1), page_title=None)
    assert ops[4] == DeleteOp(op="delete", uid=uid_of("tuid-u3"))


@pytest.mark.parametrize("due, stored", [
    ({}, "{{TODO | due: 2026-12-23}} x"),
    ({"due": None}, "{{TODO | due: 2026-12-23}} x"),
    ({"due": "Friday"}, "{{TODO | due: 2026-12-25}} x"),
    ({"due": "none"}, "{{TODO}} x"),
])
@pytest.mark.parametrize("index", [{}, {"index": 0}])
def test_plan_batch_todo_takes_a_date(due, stored, index):
    ops = creates(plan_batch(
        [{"command": "todo",
          "params": {"page": "P", "text": "x", **due, **index}}],
        {"P": []}, uid_gen()))
    assert [o.text for o in ops] == [stored]


@pytest.mark.parametrize("topic, stored", [
    ({}, "{{TODO | due: 2026-12-23}} x"),
    ({"topic": None}, "{{TODO | due: 2026-12-23}} x"),
    ({"topic": "R&D [core] | ops"},
     "{{TODO | due: 2026-12-23 | topic: R&D core ops}} x"),
    ({"topic": "None"}, "{{TODO | due: 2026-12-23}} x"),
])
def test_plan_batch_todo_takes_a_topic(topic, stored):
    ops = creates(plan_batch(
        [{"command": "todo", "params": {"page": "P", "text": "x", **topic}}],
        {"P": []}, uid_gen()))
    assert [o.text for o in ops] == [stored]


@pytest.mark.parametrize("command", [
    {"command": "todo", "params": {"page": "P", "text": "b", "topic": " | "}},
    {"command": "mark", "params": {"uid": "block001", "topic": " | "}}])
def test_a_bad_topic_word_in_a_batch_names_its_item(command):
    cmds = [{"command": "create", "params": {"page": "P", "text": "a"}},
            command]
    with pytest.raises(BatchItemError) as checked:
        validate_batch(cmds)
    assert checked.value.index == 1
    assert checked.value.problem == (
        'params.topic: " | " is not a topic: use a name or none')


@pytest.mark.parametrize("word", ["soon", "", "2026-02-30"])
def test_a_bad_date_word_in_a_batch_names_its_item(word: str):
    cmds = [{"command": "create", "params": {"page": "P", "text": "a"}},
            {"command": "todo", "params": {"page": "P", "text": "b",
                                           "due": word}}]
    with pytest.raises(BatchItemError) as checked:
        validate_batch(cmds)
    assert checked.value.index == 1
    assert checked.value.problem.startswith(f'params.due: "{word}" is not a')
    with pytest.raises(BatchItemError) as planned:
        plan_batch(cmds, {"P": []}, uid_gen())
    assert str(planned.value) == str(checked.value)


# -- batch `mark` ----------------------------------------------------------

OVERDUE = "{{DOING | due: 2026-12-20 | p: 1}} ring Bob"


def _marked(**texts: str) -> dict[BlockUid, BlockRefText]:
    return {uid_of(uid): BlockRefText(text=text,
                                      page_title=canonical_title_of("P"))
            for uid, text in texts.items()}


def _mark(spec: str, **change: str | None) -> dict:
    return {"command": "mark", "params": {"uid": spec, **change}}


def _edit(uid: BlockUid, before: str, after: str,
          page: str = "P") -> UpdateTextOp:
    return UpdateTextOp(op="update_text", uid=uid, text=after,
                        base_text_hash=text_hash(before),
                        page_title=raw_title_of(page))


@pytest.mark.parametrize("change, after", [
    ({"due": "tomorrow"}, "{{DOING | due: 2026-12-24 | p: 1}} ring Bob"),
    ({"due": "none"}, "{{DOING | p: 1}} ring Bob"),
    ({"mark": "DONE"}, "{{DONE | due: 2026-12-20 | p: 1}} ring Bob"),
    ({"mark": "WAITING", "due": "Fri"},
     "{{WAITING | due: 2026-12-25 | p: 1}} ring Bob"),
    ({"topic": "Work"},
     "{{DOING | due: 2026-12-20 | topic: Work | p: 1}} ring Bob"),
    ({"mark": "TODO", "due": "none", "topic": "Work"},
     "{{TODO | p: 1 | topic: Work}} ring Bob"),
])
def test_a_batch_mark_changes_only_what_it_names(change, after):
    ops = plan_batch([_mark("block001", **change)], {}, uid_gen(),
                     marked=_marked(block001=OVERDUE))
    assert ops == [_edit(uid_of("block001"), OVERDUE, after)]


def test_a_batch_mark_clears_a_topic():
    held = "{{TODO | due: 2026-12-20 | topic: Work}} ring Bob"
    ops = plan_batch([_mark("block001", topic="none")], {}, uid_gen(),
                     marked=_marked(block001=held))
    assert ops == [_edit(uid_of("block001"), held,
                         "{{TODO | due: 2026-12-20}} ring Bob")]


def test_a_batch_mark_makes_a_plain_block_a_todo():
    ops = plan_batch([_mark("block001", mark="TODO"),
                      _mark("block002", mark="DONE"),
                      _mark("block003", topic="Work")], {}, uid_gen(),
                     marked=_marked(block001="one", block002="two",
                                    block003="three"))
    assert ops == [
        _edit(uid_of("block001"), "one", "{{TODO | due: 2026-12-23}} one"),
        _edit(uid_of("block002"), "two", "{{DONE}} two"),
        _edit(uid_of("block003"), "three",
              "{{TODO | due: 2026-12-23 | topic: Work}} three")]


def test_a_batch_mark_applies_to_the_text_an_update_left():
    ops = plan_batch(
        [{"command": "update", "params": {"uid": "block001",
                                          "text": "## {{TODO}} new"}},
         _mark("block001", due="friday")], {}, uid_gen(),
        marked=_marked(block001="old"))
    # the text as stored: the update's hashes are its heading level
    assert ops == [
        UpdateTextOp(op="update_text", uid=uid_of("block001"),
                     text="{{TODO}} new"),
        SetHeadingOp(op="set_heading", uid=uid_of("block001"), heading=2),
        _edit(uid_of("block001"), "{{TODO}} new",
              "{{TODO | due: 2026-12-25}} new")]


@pytest.mark.parametrize("command, stored", [
    ("create", "Plan"), ("todo", "{{TODO | due: 2026-12-23}} Plan")])
def test_a_batch_mark_applies_to_the_text_a_create_stored(command, stored):
    ops = plan_batch(
        [{"command": command, "params": {"page": "Q", "text": "## Plan",
                                         "as": "a"}},
         _mark("{{a}}", mark="DOING", due="2026-12-31")],
        {"Q": []}, uid_gen())
    made = as_create(ops[0])
    assert (made.text, made.heading) == (stored, 2)
    assert ops[1:] == [_edit(made.uid, stored,
                             "{{DOING | due: 2026-12-31}} Plan", page="Q")]


def test_two_batch_marks_on_one_block_both_hold():
    ops = plan_batch([_mark("block001", mark="WAITING"),
                      _mark("block001", due="none")], {}, uid_gen(),
                     marked=_marked(block001=OVERDUE))
    between = "{{WAITING | due: 2026-12-20 | p: 1}} ring Bob"
    assert ops == [
        _edit(uid_of("block001"), OVERDUE, between),
        _edit(uid_of("block001"), between, "{{WAITING | p: 1}} ring Bob")]


def test_a_batch_delete_hashes_the_marked_text():
    ops = plan_batch([_mark("block001", mark="DONE"),
                      {"command": "delete", "params": {"uid": "block001"}}],
                     {}, uid_gen(), marked=_marked(block001="x"),
                     subtrees={"block001": _node(uid_of("block001"), "x")})
    assert ops[1] == DeleteOp(
        op="delete", uid=uid_of("block001"),
        base_subtree_hash=subtree_hash([("block001", "{{DONE}} x")]))


def test_a_batch_mark_after_a_delete_is_sent_as_an_update_is():
    # the server skips it and keeps its text on today's page
    ops = plan_batch([{"command": "delete", "params": {"uid": "block001"}},
                      _mark("block001", mark="DONE")],
                     {}, uid_gen(), marked=_marked(block001="x"))
    assert ops[1] == _edit(uid_of("block001"), "x", "{{DONE}} x")


@pytest.mark.parametrize("before", [
    [], [{"command": "update", "params": {"uid": "gone0001",
                                          "text": "made up"}}]])
def test_a_batch_mark_on_no_block_names_its_item(before):
    # an update of the same missing uid gives it no text: the server skips it
    with pytest.raises(BatchItemError) as caught:
        plan_batch([*before, _mark("block001", mark="DONE"),
                    _mark("gone0001", mark="DONE")], {}, uid_gen(),
                   marked=_marked(block001="x"))
    assert caught.value.index == len(before) + 1
    assert caught.value.problem == 'params.uid: no block has uid "gone0001"'


@pytest.mark.parametrize("change, problem", [
    ({}, "params: "), ({"mark": None, "due": None}, "params: "),
    ({"mark": "LATER"}, "params.mark: "), ({"mark": "done"}, "params.mark: "),
    ({"due": "soon"}, 'params.due: "soon" is not a date'),
    ({"due": ""}, 'params.due: "" is not a date'),
    ({"mark": "DONE", "text": "x"}, "params.text: ")])
def test_a_malformed_batch_mark_names_its_item(change, problem):
    cmds = [_mark("block001", mark="DONE"), _mark("block001", **change)]
    with pytest.raises(BatchItemError) as checked:
        validate_batch(cmds)
    assert checked.value.index == 1
    assert checked.value.problem.startswith(problem)
    with pytest.raises(BatchItemError) as planned:
        plan_batch(cmds, {}, uid_gen(), marked=_marked(block001="x"))
    assert str(planned.value) == str(checked.value)


def test_a_batch_mark_on_an_unknown_alias_is_refused():
    with pytest.raises(BatchItemError, match='unknown alias: "a"'):
        validate_batch([_mark("{{a}}", mark="DONE")])


def test_mark_uids_are_first_seen_without_aliases():
    parsed = validate_batch([
        {"command": "create", "params": {"page": "P", "text": "x", "as": "n"}},
        _mark("{{n}}", mark="DONE"), _mark("b0000002", mark="DONE"),
        {"command": "update", "params": {"uid": "b0000009", "text": "y"}},
        _mark("b0000001", mark="DONE"), _mark("b0000002", due="none"),
    ])
    assert batch.mark_uids(parsed) == ["b0000002", "b0000001"]


def test_only_a_batch_todo_takes_a_date_or_a_topic():
    for name, word in (("due", "today"), ("topic", "Work")):
        with pytest.raises(BatchItemError, match=name):
            validate_batch([{"command": "create", "params": {
                "page": "P", "text": "a", name: word}}])


def test_a_dated_todo_heading_resolves_as_a_later_parent():
    # the memo holds the stored text, as a later fetch would match it
    ops = creates(plan_batch(
        [{"command": "todo", "params": {"page": "P", "text": "## Plan"}},
         {"command": "create", "params": {
             "page": "P", "text": "beneath",
             "parent": "## {{TODO | due: 2026-12-23}} Plan"}}],
        {"P": []}, uid_gen()))
    assert [(o.text, o.heading) for o in ops] == [
        ("{{TODO | due: 2026-12-23}} Plan", 2), ("beneath", None)]
    assert ops[1].parent_uid == ops[0].uid


def test_plan_batch_unknown_command_and_alias():
    with pytest.raises(BuildError, match="unknown command"):
        plan_batch([{"command": "zap", "params": {}}], {}, uid_gen())
    with pytest.raises(BuildError, match="unknown alias"):
        plan_batch([{"command": "create",
                     "params": {"page": "Machine Learning", "text": "x",
                                "parent": "{{nope}}"}}],
                   {"Machine Learning": BLOCKS}, uid_gen())


def test_plan_batch_missing_page_payload():
    with pytest.raises(BuildError, match="page not fetched"):
        plan_batch([{"command": "create", "params": {"page": "X", "text": "x"}}],
                   {}, uid_gen())


def test_plan_batch_reuses_repeated_missing_heading():
    cmds = [
        {"command": "create",
         "params": {"page": "Machine Learning", "parent": "## Notes",
                    "text": "first"}},
        {"command": "create",
         "params": {"page": "Machine Learning", "parent": "## Notes",
                    "text": "second"}},
    ]
    ops = creates(plan_batch(cmds, {"Machine Learning": BLOCKS}, uid_gen()))
    heading_ops = [o for o in ops if o.heading is not None]
    content_ops = [o for o in ops if o.heading is None]
    assert len(heading_ops) == 1
    assert [o.parent_uid for o in content_ops] == [heading_ops[0].uid] * 2
    assert [o.order_idx for o in content_ops] == [0, 1]


def test_plan_batch_move_rejects_wrong_level_heading():
    # A level-3 "Notes" heading on the page must not satisfy a move to
    # "## Notes" (level 2) -- move never creates a missing heading, so
    # this must fail during planning rather than silently landing under
    # the wrong-level block.
    blocks = [*BLOCKS, _node(uid_of("tuid-u9"), "Notes", heading=3)]
    cmds = [{"command": "move",
             "params": {"uid": "tuid-u1", "page": "Machine Learning",
                        "parent": "## Notes"}}]
    with pytest.raises(BuildError, match="move target heading does not exist"):
        plan_batch(cmds, {"Machine Learning": blocks}, uid_gen())


def test_plan_batch_move_under_a_block_created_in_the_same_batch():
    # The move target is a uid created earlier in the same batch, so it is
    # on no fetched page: the append position has to start at 0 instead of
    # asking the page for that block's child count, which would raise.
    cmds = [
        {"command": "create",
         "params": {"page": "Machine Learning", "text": "New home",
                    "as": "home"}},
        {"command": "move",
         "params": {"uid": "tuid-u1", "page": "Machine Learning",
                    "parent": "{{home}}"}},
    ]
    ops = plan_batch(cmds, {"Machine Learning": BLOCKS}, uid_gen())
    home = as_create(ops[0]).uid
    assert ops[1] == MoveOp(op="move", uid=uid_of("tuid-u1"), parent_uid=home,
                            order_idx=order_idx_of(0), page_title=None)


def test_plan_batch_indexed_creates_under_an_off_page_parent_compose():
    # "home" is created earlier in this same batch, so it's on no fetched
    # page -- its children still have to compose like any other parent's:
    # an index counts against what this batch has put under it so far, not
    # an empty group reset on every call.
    cmds = [
        {"command": "create",
         "params": {"page": "Machine Learning", "text": "Home", "as": "home"}},
        {"command": "create",
         "params": {"page": "Machine Learning", "parent": "{{home}}",
                    "text": "second", "index": 0}},
        {"command": "create",
         "params": {"page": "Machine Learning", "parent": "{{home}}",
                    "text": "appended"}},
        {"command": "create",
         "params": {"page": "Machine Learning", "parent": "{{home}}",
                    "text": "first", "index": 0}},
    ]
    ops = creates(plan_batch(cmds, {"Machine Learning": BLOCKS}, uid_gen()))
    home = ops[0].uid
    assert [o.parent_uid for o in ops[1:]] == [home, home, home]
    # The plain append counts the earlier indexed create as a real child --
    # order_idx 1, not 0 as it would if the off-page group reset to empty
    # for this call.
    assert ops[2].order_idx == 1
    # The second indexed create, also at position 0, lands on whatever key
    # is there now (the first indexed create's) rather than restarting
    # from an empty group.
    assert ops[3].order_idx == ops[1].order_idx


def test_plan_batch_create_with_index():
    cmds = [{"command": "create",
             "params": {"page": "Machine Learning", "text": "top",
                        "index": 0}}]
    ops = creates(plan_batch(cmds, {"Machine Learning": BLOCKS}, uid_gen()))
    assert ops[0].order_idx == 0
    assert ops[0].parent_uid is None


def test_plan_batch_todo_with_index_under_parent():
    cmds = [{"command": "todo",
             "params": {"page": "Machine Learning", "parent": "((tuid-u2))",
                        "text": "urgent", "index": 0}}]
    ops = creates(plan_batch(cmds, {"Machine Learning": BLOCKS}, uid_gen()))
    assert ops[0].order_idx == 0
    assert ops[0].parent_uid == "tuid-u2"
    assert ops[0].text == "{{TODO | due: 2026-12-23}} urgent"


def test_plan_batch_indexed_create_composes_with_later_appends():
    # `index` is a position counted against the page as the batch has left
    # it so far: an indexed create's shift is part of that state, so a
    # plain append right after it still lands last -- after the spliced-in
    # block too, not interleaved with it (the old order-key-verbatim bug).
    cmds = [
        {"command": "create",
         "params": {"page": "Machine Learning", "text": "spliced in",
                    "index": 0}},
        {"command": "create",
         "params": {"page": "Machine Learning", "text": "appended first"}},
        {"command": "create",
         "params": {"page": "Machine Learning", "text": "appended second"}},
    ]
    ops = creates(plan_batch(cmds, {"Machine Learning": BLOCKS}, uid_gen()))
    assert [o.parent_uid for o in ops] == [None, None, None]
    # The spliced-in block shifts the page's two blocks (0, 1) to 1, 2, so
    # the appends land at 3 and 4 -- not 2 and 3, mid-list.
    assert [o.order_idx for o in ops] == [0, 3, 4]


def test_plan_batch_create_appends_after_the_last_sibling_when_keys_have_a_gap():
    cmds = [{"command": "create",
             "params": {"page": "Machine Learning", "text": "appended"}}]
    ops = creates(plan_batch(cmds, {"Machine Learning": BLOCKS_WITH_GAP},
                             uid_gen()))
    assert ops[0].order_idx == 6
    assert ops[0].order_idx > max(n.order_idx for n in BLOCKS_WITH_GAP)


def test_plan_batch_move_append_lands_after_the_last_sibling_when_keys_have_a_gap():
    cmds = [{"command": "move",
             "params": {"uid": "tuid-g3", "page": "Machine Learning",
                        "parent": "((tuid-g2))"}}]
    ops = plan_batch(cmds, {"Machine Learning": BLOCKS_WITH_GAP}, uid_gen())
    assert ops[0] == MoveOp(op="move", uid=uid_of("tuid-g3"), parent_uid=uid_of("tuid-g2"),
                            order_idx=order_idx_of(6), page_title=None)


def test_plan_batch_indexed_move_lands_on_the_real_key_not_the_position_when_gapped():
    # Every other move test seeds dense keys, where a position and the
    # sibling's real order_idx happen to be the same number -- this one
    # catches order_idx_at_position minting the raw position (1) instead
    # of looking up tuid-g2's gapped second child's real key (5).
    cmds = [{"command": "move",
             "params": {"uid": "tuid-g1", "page": "Machine Learning",
                        "parent": "((tuid-g2))", "index": 1}}]
    ops = plan_batch(cmds, {"Machine Learning": BLOCKS_WITH_GAP}, uid_gen())
    assert ops[0] == MoveOp(op="move", uid=uid_of("tuid-g1"), parent_uid=uid_of("tuid-g2"),
                            order_idx=order_idx_of(5), page_title=None)


# -- composition: a position/append reads the page as the batch has left
# it so far, not as fetched -- so a move/delete/heading-create earlier in
# the same batch must be fully reflected (both its removal from the old
# group and its landing in the new one) before a later command counts
# siblings there.

def test_plan_batch_move_out_of_a_parent_then_indexed_create_in_the_source():
    # The moved block must stop counting towards its OLD group's
    # positions, not just gain an entry in the new one.
    blocks = [
        _node(uid_of("tuid-m7a"), "A", order_idx=order_idx_of(0)),
        _node(uid_of("tuid-m7b"), "B", order_idx=order_idx_of(1)),
        _node(uid_of("tuid-m7c"), "C", order_idx=order_idx_of(2)),
        _node(uid_of("tuid-m7p"), "P", order_idx=order_idx_of(3)),
    ]
    cmds = [
        {"command": "move", "params": {"uid": "tuid-m7a", "page": "Machine Learning",
                                       "parent": "((tuid-m7p))"}},
        {"command": "create", "params": {"page": "Machine Learning", "text": "X",
                                         "index": 1}},
    ]
    ops = plan_batch(cmds, {"Machine Learning": blocks}, uid_gen())
    # Top level without A is [B@1, C@2]: an indexed create at position 1
    # (after B) lands on C's key -- B, X, C -- not on A's stale key 0,
    # which would still be there if the move's old entry were never
    # dropped.
    assert as_create(ops[1]).order_idx == 2


def test_plan_batch_move_to_index_in_same_parent_then_plain_append():
    blocks = [
        _node(uid_of("tuid-m8a"), "A", order_idx=order_idx_of(0)),
        _node(uid_of("tuid-m8b"), "B", order_idx=order_idx_of(1)),
        _node(uid_of("tuid-m8c"), "C", order_idx=order_idx_of(2)),
        _node(uid_of("tuid-m8d"), "D", order_idx=order_idx_of(3)),
    ]
    cmds = [
        {"command": "move", "params": {"uid": "tuid-m8d", "page": "Machine Learning",
                                       "index": 0}},
        {"command": "create", "params": {"page": "Machine Learning",
                                         "text": "appended"}},
    ]
    ops = plan_batch(cmds, {"Machine Learning": blocks}, uid_gen())
    # D lands at key 0, shifting A, B, C up to 1, 2, 3 -- the plain append
    # must land at 4, one past C's shifted key, not 3 (C's key before the
    # move's shift ran).
    assert as_create(ops[1]).order_idx == 4


def test_plan_batch_cross_parent_move_to_index_then_appends_in_the_destination():
    blocks = [
        _node(uid_of("tuid-m8xa"), "A", order_idx=order_idx_of(0)),
        _node(uid_of("tuid-m8xp"), "P", order_idx=order_idx_of(1),
              children=[_node(uid_of("tuid-m8xe"), "E", order_idx=order_idx_of(0))]),
    ]
    cmds = [
        {"command": "move", "params": {"uid": "tuid-m8xa", "page": "Machine Learning",
                                       "parent": "((tuid-m8xp))", "index": 0}},
        {"command": "create", "params": {"page": "Machine Learning",
                                         "parent": "((tuid-m8xp))",
                                         "text": "appended"}},
        {"command": "create", "params": {"page": "Machine Learning",
                                         "parent": "((tuid-m8xp))",
                                         "text": "spliced", "index": 1}},
    ]
    ops = plan_batch(cmds, {"Machine Learning": blocks}, uid_gen())
    appended = as_create(ops[1])
    spliced = as_create(ops[2])
    # A lands at key 0 under P, shifting E to key 1 -- the plain append
    # must see that shift (key 2), not E's original key (0).
    assert appended.order_idx == 2
    # The indexed create at position 1 (after A, before E) lands on E's
    # shifted key.
    assert spliced.order_idx == 1


def test_plan_batch_missing_heading_composes_with_later_top_level_appends():
    # A missing "## Heading" this batch creates still occupies a slot in
    # the top-level list, so a later top-level append must land after it,
    # not land on top of it.
    blocks = [_node(uid_of("tuid-m10a"), "A", order_idx=order_idx_of(0)),
              _node(uid_of("tuid-m10b"), "B", order_idx=order_idx_of(1))]
    cmds = [
        {"command": "create", "params": {"page": "Machine Learning",
                                         "parent": "## Notes", "text": "x"}},
        {"command": "create", "params": {"page": "Machine Learning", "text": "y"}},
    ]
    ops = creates(plan_batch(cmds, {"Machine Learning": blocks}, uid_gen()))
    heading_op, _x_op, y_op = ops
    assert heading_op.order_idx == 2
    assert y_op.order_idx == 3


def test_plan_batch_move_forward_among_siblings_excludes_the_mover():
    # A's own old slot must not count towards the destination position
    # when it moves within the same top-level list.
    blocks = [
        _node(uid_of("tuid-m3a"), "A", order_idx=order_idx_of(0)),
        _node(uid_of("tuid-m3b"), "B", order_idx=order_idx_of(1)),
        _node(uid_of("tuid-m3c"), "C", order_idx=order_idx_of(2)),
        _node(uid_of("tuid-m3d"), "D", order_idx=order_idx_of(3)),
    ]
    cmds = [{"command": "move", "params": {"uid": "tuid-m3a",
                                           "page": "Machine Learning",
                                           "index": 2}}]
    ops = plan_batch(cmds, {"Machine Learning": blocks}, uid_gen())
    # Among [B, C, D] (A excluded), position 2 is D's key (3): A lands
    # just before D -- B, C, A, D.
    assert ops[0] == MoveOp(op="move", uid=uid_of("tuid-m3a"), parent_uid=None,
                            order_idx=order_idx_of(3), page_title=raw_title_of("Machine Learning"))


def test_plan_batch_delete_then_indexed_create_counts_remaining_siblings():
    blocks = [
        _node(uid_of("tuid-m4a"), "A", order_idx=order_idx_of(0)),
        _node(uid_of("tuid-m4b"), "B", order_idx=order_idx_of(1)),
        _node(uid_of("tuid-m4c"), "C", order_idx=order_idx_of(2)),
    ]
    cmds = [
        {"command": "delete", "params": {"uid": "tuid-m4b"}},
        {"command": "create", "params": {"page": "Machine Learning",
                                         "text": "X", "index": 1}},
    ]
    ops = plan_batch(cmds, {"Machine Learning": blocks}, uid_gen())
    # Position 1 among the survivors [A, C] is C's key (2), not B's old
    # key (1) -- the delete must be reflected before this create counts.
    assert as_create(ops[1]).order_idx == 2


def test_plan_batch_delete_before_the_page_is_otherwise_touched_still_hides_it():
    # A delete that runs before any create/move references the same page
    # must still keep that block out of the model once the page IS
    # touched -- not resurrect it from the fetched snapshot (plan_batch's
    # eager seed_page pass over every fetched page is what makes this so).
    blocks = [_node(uid_of("tuid-m6a"), "A", order_idx=order_idx_of(0)),
              _node(uid_of("tuid-m6b"), "B", order_idx=order_idx_of(1))]
    cmds = [
        {"command": "delete", "params": {"uid": "tuid-m6b"}},
        {"command": "create", "params": {"page": "Machine Learning",
                                         "text": "appended"}},
    ]
    ops = plan_batch(cmds, {"Machine Learning": blocks}, uid_gen())
    assert as_create(ops[1]).order_idx == 1


def test_plan_batch_child_group_follows_its_parent_across_a_page_move():
    # A child group is keyed by its parent's uid alone, matching the
    # server's ShiftSiblings -- it must not fork into a second, empty
    # group when a later command names the parent's new page instead of
    # the one it was created on.
    q_blocks = [_node(uid_of("tuid-q1"), "Other", order_idx=order_idx_of(0)),
                _node(uid_of("tuid-q2"), "Stuff", order_idx=order_idx_of(1))]
    cmds = [
        {"command": "create", "params": {"page": "P", "text": "home",
                                         "as": "c0"}},
        {"command": "create", "params": {"page": "P", "parent": "{{c0}}",
                                         "text": "c1"}},
        {"command": "move", "params": {"uid": "{{c0}}", "page": "Q"}},
        {"command": "create", "params": {"page": "Q", "parent": "{{c0}}",
                                         "text": "c2"}},
    ]
    ops = plan_batch(cmds, {"P": [], "Q": q_blocks}, uid_gen())
    c1_op = as_create(ops[1])
    c2_op = as_create(ops[3])
    # c2 must land after c1 (key 1), not reset to key 0 as if c0's child
    # group were empty under the page it now sits on.
    assert c2_op.order_idx == 1
    assert c2_op.order_idx > c1_op.order_idx


def test_plan_batch_alias_as_uid():
    cmds = [
        {"command": "create",
         "params": {"page": "Machine Learning", "text": "x", "as": "n"}},
        {"command": "move",
         "params": {"uid": "{{n}}", "page": "Machine Learning",
                    "parent": "((tuid-u2))", "index": 0}},
        {"command": "update", "params": {"uid": "{{n}}", "text": "y"}},
    ]
    ops = plan_batch(cmds, {"Machine Learning": BLOCKS}, uid_gen())
    new_uid = as_create(ops[0]).uid
    assert ops[1] == MoveOp(op="move", uid=new_uid, parent_uid=uid_of("tuid-u2"),
                            order_idx=order_idx_of(0), page_title=None)
    assert ops[2] == UpdateTextOp(op="update_text", uid=new_uid, text="y")
    assert ops[3] == SetHeadingOp(op="set_heading", uid=new_uid,
                                  heading=None)


def test_plan_batch_alias_as_uid_unknown_raises():
    with pytest.raises(BuildError, match="unknown alias"):
        plan_batch([{"command": "delete", "params": {"uid": "{{ghost}}"}}],
                   {}, uid_gen())


# -- guarded batch delete: a delete of a fetched block carries the hash of
# that block's subtree, advanced through the batch's earlier ops, so the
# server can tell whether another device edited it since the fetch.

SUBTREE = _node(uid_of("r0000001"), "root", children=[_node(uid_of("c0000001"), "child")])


def _delete_of(ops, uid: BlockUid) -> DeleteOp:
    [op] = [o for o in ops if isinstance(o, DeleteOp) and o.uid == uid]
    return op


def test_batch_delete_is_stamped_from_its_fetched_subtree():
    ops = plan_batch([{"command": "delete", "params": {"uid": "r0000001"}}],
                     {}, uid_gen(), subtrees={"r0000001": SUBTREE})
    assert ops == [DeleteOp(
        op="delete", uid=uid_of("r0000001"),
        base_subtree_hash=subtree_hash([("r0000001", "root"),
                                        ("c0000001", "child")]))]


def test_batch_delete_of_an_alias_hashes_what_the_batch_created():
    cmds = [
        {"command": "create",
         "params": {"page": "Machine Learning", "text": "x", "as": "n"}},
        {"command": "delete", "params": {"uid": "{{n}}"}},
    ]
    ops = plan_batch(cmds, {"Machine Learning": BLOCKS}, uid_gen(),
                     subtrees={"r0000001": SUBTREE})
    made = as_create(ops[0]).uid
    assert ops[1] == DeleteOp(op="delete", uid=made,
                              base_subtree_hash=subtree_hash([(made, "x")]))


def test_batch_delete_without_a_fetched_subtree_is_unhashed():
    # A uid whose fetch 404'd arrives as None; one never fetched is absent.
    cmds = [{"command": "delete", "params": {"uid": "gone0001"}},
            {"command": "delete", "params": {"uid": "never001"}}]
    ops = plan_batch(cmds, {}, uid_gen(), subtrees={"gone0001": None})
    assert ops == [DeleteOp(op="delete", uid=uid_of("gone0001")),
                   DeleteOp(op="delete", uid=uid_of("never001"))]


def test_batch_update_then_delete_hashes_the_updated_text():
    cmds = [{"command": "update",
             "params": {"uid": "c0000001", "text": "edited"}},
            {"command": "delete", "params": {"uid": "r0000001"}}]
    ops = plan_batch(cmds, {}, uid_gen(), subtrees={"r0000001": SUBTREE})
    assert _delete_of(ops, uid_of("r0000001")).base_subtree_hash == subtree_hash(
        [("r0000001", "root"), ("c0000001", "edited")])


def test_batch_create_under_then_delete_includes_the_created_block():
    cmds = [{"command": "create",
             "params": {"page": "Machine Learning", "text": "new",
                        "parent": "((c0000001))", "index": 0}},
            {"command": "delete", "params": {"uid": "r0000001"}}]
    blocks = [*BLOCKS, SUBTREE]
    ops = plan_batch(cmds, {"Machine Learning": blocks}, uid_gen(),
                     subtrees={"r0000001": SUBTREE})
    created = as_create(ops[0])
    assert _delete_of(ops, uid_of("r0000001")).base_subtree_hash == subtree_hash(
        [("r0000001", "root"), ("c0000001", "child"), (created.uid, "new")])


def test_batch_move_into_the_subtree_brings_the_moved_blocks_subtree():
    cmds = [{"command": "move",
             "params": {"uid": "tuid-u2", "page": "Machine Learning",
                        "parent": "((r0000001))", "index": 0}},
            {"command": "delete", "params": {"uid": "r0000001"}}]
    ops = plan_batch(cmds, {"Machine Learning": [*BLOCKS, SUBTREE]},
                     uid_gen(), subtrees={"tuid-u2": BLOCKS[1],
                                          "r0000001": SUBTREE})
    assert _delete_of(ops, uid_of("r0000001")).base_subtree_hash == subtree_hash(
        [("r0000001", "root"), ("c0000001", "child"),
         ("tuid-u2", "Papers"), ("tuid-u3", "existing child")])


@pytest.mark.parametrize("order", [("r0000001", "c0000001"),
                                   ("c0000001", "r0000001")])
def test_batch_overlapping_subtrees_are_one_tree(order):
    # the child leaves its parent, whichever of the two was fetched first
    trees = {"r0000001": SUBTREE, "c0000001": SUBTREE.children[0]}
    cmds = [{"command": "move", "params": {"uid": "c0000001",
                                           "page": "Machine Learning"}},
            {"command": "delete", "params": {"uid": "r0000001"}},
            {"command": "delete", "params": {"uid": "c0000001"}}]
    ops = plan_batch(cmds, {"Machine Learning": [SUBTREE]}, uid_gen(),
                     subtrees={uid: trees[uid] for uid in order})
    assert [o.base_subtree_hash for o in ops if isinstance(o, DeleteOp)] == [
        subtree_hash([("r0000001", "root")]),
        subtree_hash([("c0000001", "child")])]


def test_batch_subtrees_that_contradict_each_other_still_plan():
    # two reads either side of another device's moves, each block under the
    # other: whatever hash is sent, planning must end
    one = _node(uid_of("loop0001"), "one", children=[
        _node(uid_of("loop0002"), "two")])
    two = _node(uid_of("loop0002"), "two", children=[
        _node(uid_of("loop0001"), "one")])
    ops = plan_batch([{"command": "delete", "params": {"uid": "loop0001"}},
                      {"command": "delete", "params": {"uid": "loop0002"}}],
                     {}, uid_gen(),
                     subtrees={"loop0001": one, "loop0002": two})
    assert [type(o) for o in ops] == [DeleteOp, DeleteOp]


def test_batch_move_out_of_the_subtree_drops_it_from_the_hash():
    deep = _node(uid_of("r0000001"), "root", children=[
        _node(uid_of("c0000001"), "child", children=[_node(uid_of("g0000001"), "grand")]),
        _node(uid_of("c0000002"), "other")])
    cmds = [{"command": "move",
             "params": {"uid": "c0000001", "page": "Machine Learning",
                        "parent": "((tuid-u2))", "index": 0}},
            {"command": "delete", "params": {"uid": "r0000001"}}]
    ops = plan_batch(cmds, {"Machine Learning": [*BLOCKS, deep]}, uid_gen(),
                     subtrees={"r0000001": deep})
    assert _delete_of(ops, uid_of("r0000001")).base_subtree_hash == subtree_hash(
        [("r0000001", "root"), ("c0000002", "other")])


def test_batch_move_within_the_subtree_keeps_the_moved_block_in_the_hash():
    deep = _node(uid_of("r0000001"), "root", children=[
        _node(uid_of("c0000001"), "child", children=[_node(uid_of("g0000001"), "grand")]),
        _node(uid_of("c0000002"), "other")])
    cmds = [{"command": "move",
             "params": {"uid": "g0000001", "page": "Machine Learning",
                        "parent": "((c0000002))", "index": 0}},
            {"command": "move",
             "params": {"uid": "c0000001", "page": "Machine Learning",
                        "parent": "((tuid-u2))", "index": 0}},
            {"command": "delete", "params": {"uid": "r0000001"}}]
    ops = plan_batch(cmds, {"Machine Learning": [*BLOCKS, deep]}, uid_gen(),
                     subtrees={"r0000001": deep})
    assert _delete_of(ops, uid_of("r0000001")).base_subtree_hash == subtree_hash(
        [("r0000001", "root"), ("c0000002", "other"),
         ("g0000001", "grand")])


def test_batch_move_of_the_deleted_root_keeps_its_subtree():
    # The root moves with its children wherever it goes, so moving it off
    # the page changes nothing the delete's hash covers.
    cmds = [{"command": "move",
             "params": {"uid": "r0000001", "page": "Machine Learning",
                        "parent": "((tuid-u2))", "index": 0}},
            {"command": "delete", "params": {"uid": "r0000001"}}]
    ops = plan_batch(cmds, {"Machine Learning": [*BLOCKS, SUBTREE]},
                     uid_gen(), subtrees={"r0000001": SUBTREE})
    assert _delete_of(ops, uid_of("r0000001")).base_subtree_hash == subtree_hash(
        [("r0000001", "root"), ("c0000001", "child")])


def test_batch_delete_of_a_child_then_its_parent_hashes_without_the_child():
    child = SUBTREE.children[0]
    cmds = [{"command": "delete", "params": {"uid": "c0000001"}},
            {"command": "delete", "params": {"uid": "r0000001"}}]
    ops = plan_batch(cmds, {}, uid_gen(),
                     subtrees={"r0000001": SUBTREE, "c0000001": child})
    assert ops == [
        DeleteOp(op="delete", uid=uid_of("c0000001"),
                 base_subtree_hash=subtree_hash([("c0000001", "child")])),
        DeleteOp(op="delete", uid=uid_of("r0000001"),
                 base_subtree_hash=subtree_hash([("r0000001", "root")]))]


def test_batch_delete_of_a_block_already_deleted_keeps_its_last_hash():
    # the server skips it, unless another device took it out of the parent
    cmds = [{"command": "delete", "params": {"uid": "r0000001"}},
            {"command": "update", "params": {"uid": "c0000001", "text": "y"}},
            {"command": "delete", "params": {"uid": "c0000001"}}]
    ops = plan_batch(cmds, {}, uid_gen(),
                     subtrees={"r0000001": SUBTREE,
                               "c0000001": SUBTREE.children[0]})
    assert [o for o in ops if isinstance(o, DeleteOp)] == [
        DeleteOp(op="delete", uid=uid_of("r0000001"),
                 base_subtree_hash=subtree_hash([("r0000001", "root"),
                                                 ("c0000001", "child")])),
        DeleteOp(op="delete", uid=uid_of("c0000001"),
                 base_subtree_hash=subtree_hash([("c0000001", "child")]))]


def _upd(spec: str, text: str) -> dict:
    return {"command": "update", "params": {"uid": spec, "text": text}}


def _del(spec: str) -> dict:
    return {"command": "delete", "params": {"uid": spec}}


def _sent(uid: BlockUid, text: str) -> list[UpdateTextOp | SetHeadingOp]:
    return [UpdateTextOp(op="update_text", uid=uid, text=text),
            SetHeadingOp(op="set_heading", uid=uid, heading=None)]


def _gone(uid: BlockUid, *blocks: tuple[str, str]) -> DeleteOp:
    return DeleteOp(op="delete", uid=uid,
                    base_subtree_hash=subtree_hash(list(blocks)))


# A deleted block has two texts: the one a later delete hashes, which the
# server still holds, and the one a later mark goes on from, which the batch
# sent last.

@pytest.mark.parametrize("spec, held", [
    ("r0000001", [("r0000001", "root"), ("c0000001", "child")]),
    ("c0000001", [("c0000001", "child")]),
], ids=["the deleted block", "a block below it"])
def test_an_edit_of_a_deleted_block_reaches_a_mark_and_no_hash(spec, held):
    block, text = uid_of(spec), dict(held)[spec]
    ops = plan_batch(
        [_del("r0000001"), _upd(spec, "new"), _mark(spec, mark="TODO"),
         _mark(spec, mark="DONE"), _del(spec)],
        {}, uid_gen(), marked=_marked(**{spec: text}),
        subtrees={"r0000001": SUBTREE})
    todo = "{{TODO | due: 2026-12-23}} new"
    assert ops[1:] == [
        *_sent(block, "new"), _edit(block, "new", todo),
        _edit(block, todo, "{{DONE | due: 2026-12-23}} new"),
        _gone(block, *held)]


def test_an_edit_of_a_block_created_under_a_deleted_one_reaches_only_a_mark():
    ops = plan_batch(
        [_del("r0000001"),
         {"command": "create", "params": {
             "page": "P", "text": "made", "parent": "((r0000001))",
             "as": "n"}},
         _upd("{{n}}", "new"), _mark("{{n}}", mark="DONE"), _del("{{n}}"),
         _del("r0000001")],
        {"P": [SUBTREE]}, uid_gen(), subtrees={"r0000001": SUBTREE})
    made = as_create(ops[1]).uid
    assert ops[2:] == [
        *_sent(made, "new"), _edit(made, "new", "{{DONE}} new", page="P"),
        _gone(made, (made, "made")),
        _gone(uid_of("r0000001"), ("r0000001", "root"),
              ("c0000001", "child"), (made, "made"))]


def test_an_edit_of_a_block_moved_out_before_the_delete_is_hashed():
    ops = plan_batch(
        [{"command": "move", "params": {"uid": "c0000001", "page": "P"}},
         _del("r0000001"), _upd("c0000001", "new"), _del("c0000001")],
        {"P": [SUBTREE]}, uid_gen(), subtrees={"r0000001": SUBTREE})
    assert ops[-1] == _gone(uid_of("c0000001"), ("c0000001", "new"))


def test_a_marked_block_outside_every_tree_takes_edits_after_a_delete():
    ops = plan_batch(
        [_del("block001"), _upd("block001", "new"),
         _mark("block001", mark="DONE"), _del("block001")],
        {}, uid_gen(), marked=_marked(block001="x"))
    block = uid_of("block001")
    assert ops == [
        DeleteOp(op="delete", uid=block), *_sent(block, "new"),
        _edit(block, "new", "{{DONE}} new"),
        DeleteOp(op="delete", uid=block)]


def test_the_marked_read_wins_over_the_subtrees_for_the_hash_and_the_mark():
    block = uid_of("c0000001")
    ops = plan_batch(
        [_del("c0000001"), _mark("c0000001", mark="DONE")],
        {}, uid_gen(), marked=_marked(c0000001="older"),
        subtrees={"c0000001": SUBTREE.children[0]})
    assert ops == [_gone(block, ("c0000001", "older")),
                   _edit(block, "older", "{{DONE}} older")]


def test_subtree_uids_are_the_deleted_blocks_and_those_moved_before():
    def move(spec: str) -> dict:
        return {"command": "move", "params": {"uid": spec, "page": "P"}}

    def delete(spec: str) -> dict:
        return {"command": "delete", "params": {"uid": spec}}

    create = {"command": "create", "params": {"page": "P", "text": "x",
                                              "as": "n"}}
    update = {"command": "update", "params": {"uid": "b0000009", "text": "y"}}
    assert subtree_uids(validate_batch([
        create, move("{{n}}"), delete("{{n}}"), move("b0000003"),
        delete("b0000002"), update, move("b0000002"), delete("b0000001"),
        delete("b0000002"), move("b0000004")])) == [
        "b0000003", "b0000002", "b0000001"]
    assert subtree_uids(validate_batch([create, update,
                                        move("b0000003")])) == []


# -- validate_batch: schema validation of the raw envelope, before any page
# discovery or I/O. plan_batch runs the same per-item parse internally (see
# tests below), so a malformed batch fails identically whether caught here
# or by calling plan_batch directly -- one stable error contract.

def test_validate_batch_rejects_non_list():
    with pytest.raises(BuildError, match="JSON array"):
        validate_batch("not a list")


def test_validate_batch_rejects_non_object_item():
    with pytest.raises(BuildError, match=r"batch\[0\].*object"):
        validate_batch(["not a dict"])


def test_validate_batch_rejects_missing_command():
    with pytest.raises(BuildError, match=r"batch\[0\].*command"):
        validate_batch([{"params": {}}])


def test_validate_batch_echoes_an_over_range_int_bounded():
    # the CLI and MCP print this refusal whole, so a 4,000-digit index
    # must not come back as 4,000 digits
    with pytest.raises(BuildError) as caught:
        validate_batch([{"command": "create", "params": {
            "page": "P", "text": "t", "index": 10 ** 4000}}])
    message = str(caught.value)
    assert len(message) < 300, len(message)
    assert "… (4,001 characters) is outside the 64-bit integer range" \
        in message


def test_validate_batch_echoes_a_short_over_range_int_whole():
    with pytest.raises(BuildError) as caught:
        validate_batch([{"command": "create", "params": {
            "page": "P", "text": "t", "index": 2 ** 63}}])
    assert '"9223372036854775808" is outside the 64-bit integer range' \
        in str(caught.value)


def test_validate_batch_rejects_unknown_command():
    with pytest.raises(BuildError,
                       match=r'batch\[0\]: unknown command: "zap"'):
        validate_batch([{"command": "zap", "params": {}}])


def test_validate_batch_rejects_non_object_params():
    with pytest.raises(BuildError, match=r"batch\[0\].*params"):
        validate_batch([{"command": "create", "params": "oops"}])


def test_validate_batch_rejects_missing_field():
    with pytest.raises(BuildError, match=r"batch\[0\].*page"):
        validate_batch([{"command": "create", "params": {"text": "x"}}])


def test_validate_batch_rejects_wrong_typed_field():
    with pytest.raises(BuildError, match=r"batch\[0\].*text"):
        validate_batch([{"command": "create",
                         "params": {"page": "A", "text": 123}}])


def test_validate_batch_rejects_negative_index():
    with pytest.raises(BuildError, match=r"batch\[0\].*index"):
        validate_batch([{"command": "create",
                         "params": {"page": "A", "text": "x", "index": -1}}])


def test_validate_batch_rejects_unparseable_index():
    with pytest.raises(BuildError, match=r"batch\[0\].*index"):
        validate_batch([{"command": "create",
                         "params": {"page": "A", "text": "x",
                                    "index": "abc"}}])


def test_validate_batch_rejects_bad_nested_outline_item():
    with pytest.raises(BuildError, match=r"batch\[0\]"):
        validate_batch([{"command": "outline",
                         "params": {"page": "A", "items": ["x", 5]}}])


def test_validate_batch_rejects_empty_outline_items():
    with pytest.raises(BuildError, match=r"batch\[0\].*items"):
        validate_batch([{"command": "outline",
                         "params": {"page": "A", "items": []}}])


def test_validate_batch_rejects_nested_but_empty_outline_items():
    # items=[[]] passes a top-level min_length=1 check but flattens to zero
    # leaf strings -- must be rejected the same as items=[], not silently
    # produce a no-op batch.
    with pytest.raises(BuildError, match=r"batch\[0\].*items"):
        validate_batch([{"command": "outline",
                         "params": {"page": "A", "items": [[]]}}])


def test_validate_batch_rejects_all_empty_nested_outline_items():
    with pytest.raises(BuildError, match=r"batch\[0\].*items"):
        validate_batch([{"command": "outline",
                         "params": {"page": "A", "items": [[], [[]]]}}])


def test_validate_batch_rejects_unknown_param_key():
    # A typo'd/extra key must be caught, not silently ignored.
    with pytest.raises(BuildError, match=r"batch\[0\]"):
        validate_batch([{"command": "create",
                         "params": {"page": "A", "txt": "x"}}])


def test_validate_batch_reports_the_offending_index():
    cmds = [{"command": "create", "params": {"page": "A", "text": "ok"}},
            {"command": "create", "params": {"page": "A", "text": 123}}]
    with pytest.raises(BuildError, match=r"batch\[1\]"):
        validate_batch(cmds)


def test_validate_batch_returns_parsed_commands_for_a_valid_batch():
    cmds = [{"command": "create", "params": {"page": "A", "text": "x"}},
            {"command": "delete", "params": {"uid": "tuid-u1"}}]
    parsed = validate_batch(cmds)
    assert [c.command for c in parsed] == ["create", "delete"]


# -- plan_batch now runs the same schema parse as its first step, so the
# malformed-input cases above must also raise BuildError (never
# AttributeError/KeyError) when plan_batch is called directly.

def test_plan_batch_rejects_non_object_item():
    with pytest.raises(BuildError, match=r"batch\[0\]"):
        plan_batch(["not a dict"], {}, uid_gen())


def test_plan_batch_rejects_missing_field():
    with pytest.raises(BuildError, match=r"batch\[0\].*page"):
        plan_batch([{"command": "create", "params": {"text": "x"}}],
                   {}, uid_gen())


def test_plan_batch_rejects_negative_index():
    with pytest.raises(BuildError, match=r"batch\[0\].*index"):
        plan_batch([{"command": "create",
                    "params": {"page": "Machine Learning", "text": "x",
                               "index": -1}}],
                   {"Machine Learning": BLOCKS}, uid_gen())


def test_split_heading_levels():
    assert split_heading("# One") == ("One", 1)
    assert split_heading("## Two") == ("Two", 2)
    assert split_heading("### Three") == ("Three", 3)


@pytest.mark.parametrize("text", [
    "#Tag",                  # no space after the hash: a tag, not a heading
    "#[[Page]]",
    "#### Four",             # blocks carry levels 1-3 only
    "# ",                    # no body
    "plain text",
    "## Doc\n\nbody line",   # multi-line stays verbatim in one block
])
def test_split_heading_leaves_non_headings_alone(text):
    assert split_heading(text) == (text, None)


def test_plan_save_outline_sets_heading_levels():
    ops = plan_save(BLOCKS, raw_title_of("Machine Learning"), None,
                    "## Overview\n  detail\n### Deeper", todo=None,
                    uids=uid_gen())
    assert [(o.text, o.heading) for o in ops] == [
        ("Overview", 2), ("detail", None), ("Deeper", 3)]


def test_plan_save_todo_marker_rides_on_a_heading():
    ops = plan_save(BLOCKS, raw_title_of("Machine Learning"), None, "## Do it",
                    todo=NewTodo(None, TODAY), uids=uid_gen())
    assert ops[0].text == "{{TODO | due: 2026-12-23}} Do it"
    assert ops[0].heading == 2


def test_plan_batch_create_and_outline_set_headings():
    cmds = [
        {"command": "create",
         "params": {"page": "Machine Learning", "text": "# Top"}},
        {"command": "outline",
         "params": {"page": "Machine Learning",
                    "items": ["## Section", ["body"]]}},
    ]
    ops = creates(plan_batch(cmds, {"Machine Learning": BLOCKS}, uid_gen()))
    assert [(o.text, o.heading) for o in ops] == [
        ("Top", 1), ("Section", 2), ("body", None)]


def test_plan_batch_created_heading_resolves_as_a_later_parent():
    cmds = [
        {"command": "create",
         "params": {"page": "Machine Learning", "text": "## Notes"}},
        {"command": "create",
         "params": {"page": "Machine Learning", "parent": "## Notes",
                    "text": "beneath"}},
    ]
    ops = creates(plan_batch(cmds, {"Machine Learning": BLOCKS}, uid_gen()))
    assert len(ops) == 2                  # no duplicate "Notes" heading
    assert ops[1].parent_uid == ops[0].uid


def test_render_then_save_round_trips_a_heading():
    page = PagePayload(
        page=PageMeta(id=page_id_of(1), title=canonical_title_of("Machine Learning"),
                      created_at=None, updated_at=None),
        blocks=BLOCKS,
        backlinks=Backlinks(groups=[], total_pages=0, offset=0, limit=100),
        block_ref_texts={}, block_ref_counts={})
    line = next(ln for ln in render_page(page).splitlines()
                if "Papers" in ln)
    assert line == "- ## Papers"
    ops = plan_save([], raw_title_of("P"), None, line.removeprefix("- "),
                    todo=None, uids=uid_gen())
    assert (ops[0].text, ops[0].heading) == ("Papers", 2)


def test_plan_update_sets_heading_from_text():
    assert plan_update(uid_of("tuid-u3"), "## Overview", "old text") == [
        UpdateTextOp(op="update_text", uid=uid_of("tuid-u3"), text="Overview",
                     base_text_hash=text_hash("old text")),
        SetHeadingOp(op="set_heading", uid=uid_of("tuid-u3"), heading=2)]


def test_plan_update_clears_heading_for_plain_text():
    ops = plan_update(uid_of("tuid-u3"), "Overview", "old text")
    assert ops[1] == SetHeadingOp(op="set_heading", uid=uid_of("tuid-u3"), heading=None)


def test_plan_update_without_base_text_has_no_hash_guard():
    ops = plan_update(uid_of("tuid-u3"), "edited")
    assert ops[0] == UpdateTextOp(op="update_text", uid=uid_of("tuid-u3"), text="edited")


def test_plan_update_same_plain_text_emits_a_single_op():
    # current_heading=None is a real, meaningful level (plain text), not
    # "unknown" -- the guarded path must still skip set_heading when it
    # matches the new level.
    ops = plan_update(uid_of("tuid-u3"), "same text", "same text", current_heading=None)
    assert ops == [UpdateTextOp(op="update_text", uid=uid_of("tuid-u3"), text="same text",
                                base_text_hash=text_hash("same text"))]


def test_plan_update_same_heading_level_emits_a_single_op():
    ops = plan_update(uid_of("tuid-u3"), "## Overview", "old text", current_heading=2)
    assert ops == [UpdateTextOp(op="update_text", uid=uid_of("tuid-u3"), text="Overview",
                                base_text_hash=text_hash("old text"))]


def test_plan_update_changing_level_still_sets_heading():
    ops = plan_update(uid_of("tuid-u3"), "## Overview", "old text", current_heading=1)
    assert ops[1] == SetHeadingOp(op="set_heading", uid=uid_of("tuid-u3"), heading=2)


def test_plan_update_clearing_heading_still_sets_heading():
    ops = plan_update(uid_of("tuid-u3"), "Overview", "old text", current_heading=2)
    assert ops[1] == SetHeadingOp(op="set_heading", uid=uid_of("tuid-u3"), heading=None)


def test_plan_update_batch_path_omits_current_heading_stays_unconditional():
    # No current_heading passed (the batch path) -- always both ops, even
    # when the text has no heading change at all.
    ops = plan_update(uid_of("tuid-u3"), "same text", "same text")
    assert ops == [
        UpdateTextOp(op="update_text", uid=uid_of("tuid-u3"), text="same text",
                     base_text_hash=text_hash("same text")),
        SetHeadingOp(op="set_heading", uid=uid_of("tuid-u3"), heading=None)]


def test_plan_mark_applies_marker_and_hash_guard_no_heading_op():
    # A bare update_text with the task marker applied plus a base_text_hash
    # guard -- and deliberately no set_heading, since `current_text` is
    # already bare (the heading level lives in its own column).
    ops = plan_mark(uid_of("tuid-u3"), "buy milk", "TODO", None, TODAY)
    assert ops == [
        UpdateTextOp(op="update_text", uid=uid_of("tuid-u3"), text="{{TODO | due: 2026-12-23}} buy milk",
                     base_text_hash=text_hash("buy milk"))]


def test_plan_mark_done_toggles_existing_marker():
    ops = plan_mark(uid_of("tuid-u3"), "{{TODO}} buy milk", "DONE", None, TODAY)
    assert ops == [
        UpdateTextOp(op="update_text", uid=uid_of("tuid-u3"), text="{{DONE}} buy milk",
                     base_text_hash=text_hash("{{TODO}} buy milk"))]


def test_plan_mark_never_emits_set_heading():
    # Even when current_text looks like it has hashes, plan_mark must not
    # interpret them as a heading marker -- it never splits the text at all.
    ops = plan_mark(uid_of("tuid-u3"), "## Overview", "TODO", None, TODAY)
    assert all(op.op != "set_heading" for op in ops)
    assert ops[0].text == "{{TODO | due: 2026-12-23}} ## Overview"


@pytest.mark.parametrize("text, mark, due, stored", [
    ("{{TODO | due: 2026-12-01}} x", "WAITING", None,
     "{{WAITING | due: 2026-12-01}} x"),
    ("{{TODO | due: 2026-12-01}} x", "DONE", NO_DATE, "{{DONE}} x"),
    ("{{TODO}} x", "DONE", FRIDAY, "{{DONE | due: 2026-12-25}} x"),
    ("{{DONE}} x", None, FRIDAY, "{{DONE | due: 2026-12-25}} x"),
    ("{{DONE}} x", "TODO", None, "{{TODO}} x"),
    ("x", "DOING", None, "{{DOING | due: 2026-12-23}} x"),
    ("x", "DONE", None, "{{DONE}} x"),
    ("x", None, FRIDAY, "{{TODO | due: 2026-12-25}} x"),
    ("x", None, NO_DATE, "{{TODO}} x"),
    ("> {{[[TODO]] | a: b | due: 2026-12-01}}  x\n{{TODO}} y ", None, FRIDAY,
     "> {{[[TODO]] | a: b | due: 2026-12-25}}  x\n{{TODO}} y "),
])
def test_plan_mark_sets_status_and_date(
        text: str, mark: TodoState | None, due: Due | None, stored: str):
    assert plan_mark(uid_of("tuid-u3"), text, mark, due, TODAY) == [
        UpdateTextOp(op="update_text", uid=uid_of("tuid-u3"), text=stored,
                     base_text_hash=text_hash(text))]


def test_plan_mark_sets_and_clears_a_topic():
    def after(text: str, topic: Topic, mark: TodoState | None = None) -> str:
        (op,) = plan_mark(uid_of("tuid-u3"), text, mark, None, TODAY,
                          topic=topic)
        return op.text
    assert after("{{TODO}} x", "Work") == "{{TODO | topic: Work}} x"
    assert after("{{TODO | topic: Work}} x", NO_TOPIC) == "{{TODO}} x"
    assert after("{{TODO}} x", "Work", "DONE") == "{{DONE | topic: Work}} x"
    assert after("x", "Work") == "{{TODO | due: 2026-12-23 | topic: Work}} x"


def test_plan_update_carries_page_title_hint():
    ops = plan_update(uid_of("uid_a1"), "x", "y", None, page_title=raw_title_of("AI"))
    assert ops == [UpdateTextOp(op="update_text", uid=uid_of("uid_a1"), text="x",
                                base_text_hash=text_hash("y"),
                                page_title=raw_title_of("AI"))]


def test_plan_mark_carries_page_title_hint():
    ops = plan_mark(uid_of("tuid-u3"), "buy milk", "TODO", None, TODAY,
                    page_title=raw_title_of("AI"))
    assert ops[0].page_title == "AI"


@pytest.mark.parametrize("index", ["2", 1.0, True])
def test_validate_batch_rejects_a_non_integer_index(index):
    # strict models refuse a numeric string, a float and a bool
    with pytest.raises(BuildError, match=r"batch\[0\].*index"):
        validate_batch([{"command": "move",
                         "params": {"uid": "abcdef", "page": "A",
                                    "index": index}}])


@pytest.mark.parametrize("items, parents", [
    ([[""]], [None]),
    (["a", [["b"]]], [None, "a"]),
    ([["a"], "b"], [None, None]),
])
def test_an_outline_item_nested_past_the_stack_is_clamped_not_an_error(
        items, parents):
    cmds = [{"command": "outline",
             "params": {"page": "Machine Learning", "items": items}}]
    ops = creates(plan_batch(cmds, {"Machine Learning": BLOCKS}, uid_gen()))
    by_text = {o.text: o.uid for o in ops}
    assert [o.parent_uid if o.parent_uid is None else
            next(t for t, u in by_text.items() if u == o.parent_uid)
            for o in ops] == parents


# -- aliases: one name once per batch, and only after the command that makes it

def _create(text, **params):
    return {"command": "create",
            "params": {"page": "Machine Learning", "text": text, **params}}


def test_validate_batch_refuses_a_reused_alias():
    cmds = [_create("a", **{"as": "n"}), _create("b", **{"as": "n"})]
    with pytest.raises(BuildError) as exc:
        validate_batch(cmds)
    assert str(exc.value) == 'batch[1]: as "n" already names the block item 0 creates'


def test_plan_batch_refuses_a_reused_alias_identically():
    cmds = [_create("a", **{"as": "n"}), _create("b", **{"as": "n"})]
    with pytest.raises(BuildError) as exc:
        plan_batch(cmds, {"Machine Learning": BLOCKS}, uid_gen())
    assert str(exc.value) == 'batch[1]: as "n" already names the block item 0 creates'


def test_an_alias_used_before_it_is_made_is_refused_upfront():
    cmds = [{"command": "update", "params": {"uid": "{{n}}", "text": "x"}},
            _create("a", **{"as": "n"})]
    with pytest.raises(BuildError) as exc:
        validate_batch(cmds)
    assert str(exc.value) == 'batch[0]: unknown alias: "n"'


def test_a_command_cannot_name_its_own_alias_as_parent():
    with pytest.raises(BuildError) as exc:
        validate_batch([_create("a", parent="{{n}}", **{"as": "n"})])
    assert str(exc.value) == 'batch[0]: unknown alias: "n"'


def test_an_empty_as_is_no_alias():
    validate_batch([_create("a", **{"as": ""}), _create("b", **{"as": ""})])


def test_batch_aliases_maps_each_name_to_its_item():
    cmds = validate_batch([
        _create("a", **{"as": "a"}), _create("x"), _create("b", **{"as": "b"})])
    assert batch_aliases(cmds) == {"a": 0, "b": 2}


@pytest.mark.parametrize("name", ["a}", "{a", "a b"])
def test_alias_names_with_braces_agree_with_the_planner(name):
    cmds = [_create("a", **{"as": name}),
            {"command": "update",
             "params": {"uid": "{{" + name + "}}", "text": "y"}}]
    validate_batch(cmds)
    ops = plan_batch(cmds, {"Machine Learning": BLOCKS}, uid_gen())
    new_uid = as_create(ops[0]).uid
    assert UpdateTextOp(op="update_text", uid=new_uid, text="y") in ops


def test_an_overlong_alias_is_echoed_bounded():
    name = "n" * 10_000
    with pytest.raises(BuildError) as exc:
        validate_batch([_create("a", parent="{{" + name + "}}")])
    assert len(str(exc.value)) < 200
    assert str(exc.value).endswith("\u2026 (10,000 characters)")


def test_validate_batch_echoes_an_extra_param_key_bounded():
    with pytest.raises(BuildError) as info:
        validate_batch([{"command": "delete",
                         "params": {"uid": "A", "k" * 1_000_000: 1}}])
    assert len(str(info.value)) < 200
    assert "… (1,000,000 characters)" in str(info.value)


@pytest.mark.parametrize("spec", ["uid_b4", "((uid_b4))", " uid_b4",
                                  "uid_b4 ", "{{x}}"])
@pytest.mark.parametrize("command", ["update", "mark", "move", "delete"])
def test_uid_specs_the_card_reads_are_the_uids_planned(command, spec):
    """The approval card guards the uid `_target_uid` reads from a spec, and
    the write lands on the uid `plan_batch` puts on the op. Every planned
    op that names an existing block either names the guarded uid, or names
    a block this batch creates (nothing stored to guard), or carries a uid
    no block can have, which `ops_core.impossible_uid_reason` refuses with
    400 before anything is written. A mark of such a uid plans nothing."""
    from pkm.assistant.write_preview import (CheckedWrite, _target_uid,
                                             check_write)
    from pkm.contracts.ops import UID_RE

    params: dict[str, object] = {"uid": spec}
    if command == "update":
        params["text"] = "t"
    if command == "mark":
        params["mark"] = "DONE"
    if command == "move":
        params["page"] = "Machine Learning"
    commands = [
        {"command": "create", "params": {"page": "Machine Learning",
                                         "text": "x", "as": "x"}},
        {"command": command, "params": params}]
    checked = check_write("batch", {"commands": commands}, TODAY)
    assert isinstance(checked, CheckedWrite), checked
    guarded = {_target_uid(entry, validated)
               for entry, validated in checked.ops} - {None}
    marked = {uid: BlockRefText(text="t", page_title=canonical_title_of("P"))
              for uid in batch.mark_uids(validate_batch(commands))}
    if command == "mark" and spec not in ("uid_b4", "{{x}}"):
        with pytest.raises(BuildError, match="malformed uid"):
            plan_batch(commands, {"Machine Learning": BLOCKS}, uid_gen(),
                       marked=marked)
        return
    ops = plan_batch(commands, {"Machine Learning": BLOCKS}, uid_gen(),
                     marked=marked)
    created = {o.uid for o in ops if isinstance(o, CreateOp)}
    named = [o.uid for o in ops if not isinstance(o, (CreateOp,
                                                       CreatePageOp))]
    assert named
    for uid in named:
        assert (uid in guarded or uid in created
                or UID_RE.fullmatch(uid) is None), uid
