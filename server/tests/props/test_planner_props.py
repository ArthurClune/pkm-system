"""Property tests of `pkm batch` planning. The first runs against the real
server: a batch of CLI commands on a seeded page, planned by
`pkm.batch.plan_batch` inside the client's `apply_batch` and applied by
`POST /api/ops`, must leave every parent's children in the order the
position contract gives (`props.model.positions_after`). `index` is a
0-based position among the parent's children as the earlier commands in the
batch left them, past the end appends, and an indexed move counts the
destination without the moving block.

Sometimes another device deletes a block the batch names between the
CLI's fetch and its post. The server then skips what it cannot apply; the
groups those skips touch are checked for membership only, every other
group for order too.

The second applies the planned ops to `props.model.Model`: a `mark` changes
the text the batch has left by then, so each block ends with the text
`change_todo` gives folded over the same commands, at the heading level its
last create or update gave it. The model keeps a text only when a guarded
op did not match what it held, or its block or parent was gone, so the
batch must keep none but the texts it sent to blocks it had deleted. Each
`delete` of a live block carries the hash of the subtree the model holds by
then, whatever the batch moved in or out of it. The approval card's reading
of the same marks agrees with the ops planned."""
from __future__ import annotations

import re
from collections.abc import Iterable, Iterator, Mapping, Sequence
from dataclasses import dataclass, field
from datetime import date
from typing import Any

import httpx2
import pytest
import time_machine
from hypothesis import given, settings, strategies as st

from hostile import count, event
from pkm.batch import (BatchCommand, mark_changes, mark_uids, plan_batch,
                       subtree_uids, validate_batch)
from pkm.client.api import PkmClient
from pkm.client.core import CliConfig
from pkm.client.workflows import apply_batch
from pkm.contracts.ops import (BatchId, BlockOp, BlockUid, CreateOp, CreatePageOp,
                               DeleteOp, ExpectedBlock, HeadingLevel, MoveOp,
                               UpdateTextOp, subtree_hash, text_hash)
from pkm.contracts.responses import (BlockNode, BlockRefText, OpsAck,
                                     walk_blocks)
from pkm.planning import BuildError
from pkm.todo import NO_DATE, NO_TOPIC, Due, Topic, change_todo
from props.harness import (FROZEN_NOW, FreshApp, assert_unique_keys,
                           assert_well_formed, examples, fresh_app,
                           merge_floors, seed_ops, template_db_path)
from props.model import Groups, MBlock, Model, Outcome, positions_after
from props.strategies import (DUE_WORDS, MISSING_UID, PAGES, TODO_TEXTS,
                              TOPIC_WORDS, cli_batch, mark_batch, seed_tree,
                              todo_tree, uid_pool)
from pkm.test_data.ids import (batch_id_of, canonical_title_of, raw_title_of,
                               uid_of)

pytestmark = pytest.mark.proptest

UIDS = uid_pool(12)
PAGE = PAGES[0]
_UID_SPEC = re.compile(r"^\(\((.+)\)\)\Z")

AnyOp = BlockOp | Mapping[str, Any]


class Racing(PkmClient):
    """A client through which another device deletes `concurrent` after the
    CLI has fetched its pages and before its batch lands. It also records
    the ops the CLI posts: the uids the planner minted show up only there."""

    def __init__(self, config: CliConfig, http: httpx2.Client,
                 concurrent: BlockUid | None) -> None:
        super().__init__(config, http=http)
        self.concurrent = concurrent
        self.posted: list[AnyOp] = []

    def post_ops(self, ops: Sequence[AnyOp], batch_id: BatchId,
                 expect: Sequence[ExpectedBlock] = ()) -> OpsAck:
        if self.concurrent is not None:
            ack = super().post_ops([{"op": "delete", "uid": self.concurrent}],
                                   batch_id=batch_id_of("concurrent-delete"))
            assert ack.skipped == []
        self.posted = list(ops)
        return super().post_ops(ops, batch_id, expect)


def _groups(pairs: Iterable[tuple[BlockUid | None, BlockUid, int]]) -> Groups:
    """(parent, uid, order_idx) triples as parent -> children in key
    order. Every block gets a (possibly empty) group of its own."""
    groups: Groups = {None: []}
    for parent, uid, _ in sorted(pairs, key=lambda t: (t[2], t[1])):
        groups.setdefault(parent, []).append(uid)
        groups.setdefault(uid, [])
    return groups


def _seed_groups(rows: Sequence[MBlock]) -> Groups:
    return _groups((b.parent, b.uid, b.order_idx) for b in rows)


def _page_groups(nodes: Sequence[BlockNode]) -> Groups:
    top = [(None, n.uid, n.order_idx) for n in nodes]
    below = [(n.uid, c.uid, c.order_idx) for n in walk_blocks(nodes)
             for c in n.children]
    return _groups(top + below)


def _parent(groups: Groups, uid: BlockUid) -> tuple[bool, BlockUid | None]:
    for parent, kids in groups.items():
        if uid in kids:
            return True, parent
    return False, None


def _subtree(groups: Groups, uid: BlockUid) -> list[BlockUid]:
    found = [uid]
    for kid in groups.get(uid, []):
        found.extend(_subtree(groups, kid))
    return found


def _without(groups: Groups, uid: BlockUid) -> Groups:
    """`groups` after `uid` and its subtree are deleted."""
    gone = set(_subtree(groups, uid))
    return {p: [k for k in kids if k not in gone]
            for p, kids in groups.items() if p not in gone}


def _nonempty(groups: Groups) -> Groups:
    return {p: kids for p, kids in groups.items() if kids}


def _named_seed_uids(commands: Sequence[dict], rows: Sequence[MBlock]) -> list[BlockUid]:
    """Seeded uids some command names, as its block or its parent, in
    first-mention order."""
    seeded = {b.uid for b in rows}
    named: list[BlockUid] = []
    for command in commands:
        params = command["params"]
        m = _UID_SPEC.match(params.get("parent") or "")
        for uid in (params.get("uid"), m.group(1) if m else None):
            if isinstance(uid, str) and uid in seeded and uid not in named:
                named.append(uid_of(uid))
    return named


def _gapped(rows: Sequence[MBlock]) -> bool:
    """Some sibling group's keys are not its positions."""
    keys: dict[str | None, list[int]] = {}
    for b in rows:
        keys.setdefault(b.parent, []).append(b.order_idx)
    return any(sorted(ks) != list(range(len(ks))) for ks in keys.values())


def _states(start: Groups, commands: Sequence[dict],
            created: Sequence[BlockUid]) -> list[Groups]:
    """The arrangement before each command, from `start`: entry i is
    `positions_after` over the first i commands."""
    states: list[Groups] = []
    spent = 0
    for i, command in enumerate(commands):
        states.append(positions_after(start, commands[:i],
                                      iter(created[:spent])))
        spent += command["command"] in ("create", "todo")
    return states


def _index_events(commands: Sequence[dict], ops: Sequence[AnyOp],
                  views: Sequence[Groups]) -> None:
    """Where each index fell in the group the planner saw: absent, inside
    (0 through the group's length) or past the end."""
    for command, op, view in zip(commands, ops, views):
        index = command["params"].get("index")
        if not isinstance(op, CreateOp | MoveOp):
            continue
        if index is None:
            event("index: none")
            continue
        group = [k for k in view.get(op.parent_uid, []) if k != op.uid]
        event("index: past end" if index > len(group) else "index: inside")


def children_match_positions_after(expected: Groups, actual: Groups,
                                   excluded: set[str | None]) -> None:
    exp, act = _nonempty(expected), _nonempty(actual)
    assert set(act) == set(exp), (act, exp)
    for parent, kids in exp.items():
        assert sorted(act[parent]) == sorted(kids), (parent, act, exp)
        if parent not in excluded:
            assert act[parent] == kids, (parent, act, exp)


def _check(app: FreshApp, rows: Sequence[MBlock], commands: list[dict],
           concurrent: BlockUid | None) -> None:
    r = app.client.post("/api/ops", json={
        "client_id": "proptest", "batch_id": "seed-batch",
        "ops": seed_ops(PAGE, rows)})
    assert r.status_code == 200, r.text
    assert r.json()["skipped"] == []
    token = app.client.cookies["pkm_session"]
    app.client.cookies.clear()
    client = Racing(CliConfig(url="http://testserver", token=token),
                    app.client, concurrent)
    try:
        ack = apply_batch(client, commands, today=date(2026, 12, 23))
    except BuildError:
        event("build_error")
        return

    # The posted ops: the page's create_page when it was missing, then one
    # op per command (cli_batch never names a `## Heading` parent, the one
    # spec that would make a command plan two creates).
    offset = sum(isinstance(op, CreatePageOp) for op in client.posted)
    ops = client.posted[offset:]
    assert len(ops) == len(commands)
    created = [op.uid for op in ops if isinstance(op, CreateOp)]

    seed = _seed_groups(rows)
    start = seed if concurrent is None else _without(seed, concurrent)
    expected = positions_after(start, commands, iter(created))
    actual = _page_groups(client.get_page_blocks(raw_title_of(PAGE))[0])
    states = _states(start, commands, created)
    views = _states(seed, commands, created)
    _index_events(commands, ops, views)

    # Groups whose order the server may legitimately leave off the
    # contract: the planner placed later commands against keys that a
    # skipped op never shifted, or (concurrent delete) against a sibling
    # that was already gone.
    excluded: set[str | None] = set()
    if concurrent is not None:
        excluded.add(_parent(seed, concurrent)[1])
    for skip in ack.skipped:
        op = ops[skip.index - offset]
        assert isinstance(op, CreateOp | MoveOp | DeleteOp), skip
        assert skip.uid == op.uid, skip
        before = states[skip.index - offset]
        if skip.reason == "cycle":
            assert isinstance(op, MoveOp), skip
            assert op.parent_uid in _subtree(before, op.uid), skip
        else:
            # Only the concurrent delete, or a create it diverted, can
            # leave a block or parent missing: cli_batch names only blocks
            # the batch has not deleted.
            assert concurrent is not None, skip
            if skip.reason == "block_not_found":
                assert not _parent(before, op.uid)[0], skip
            else:
                assert isinstance(op, CreateOp | MoveOp), skip
                assert op.parent_uid is not None, skip
                assert not _parent(before, op.parent_uid)[0], skip
        event(f"skip: {skip.reason}")
        if isinstance(op, CreateOp | MoveOp):
            excluded.add(op.parent_uid)
        for state in (before, views[skip.index - offset]):
            found, parent = _parent(state, op.uid)
            if found:
                excluded.add(parent)
    if not ack.skipped:
        assert concurrent is None
        event("skipped: none")

    children_match_positions_after(expected, actual, excluded)
    assert_unique_keys(app.config.db_path)
    assert_well_formed(app.config.db_path)


def cli_batch_positions(data: st.DataObject) -> None:
    count("example")
    rows = [b for b in data.draw(seed_tree(UIDS), label="seed")
            if b.page == PAGE]
    commands = data.draw(cli_batch(rows, PAGE), label="commands")
    named = _named_seed_uids(commands, rows)
    concurrent = None
    if named and data.draw(st.integers(0, 2), label="race") == 2:
        concurrent = data.draw(st.sampled_from(named),
                               label="concurrent delete")
        event("concurrent delete")
    if _gapped(rows):
        event("seed: gapped")
    if any((c["params"].get("parent") or "").startswith("{{")
           for c in commands):
        event("parent: alias")
    with time_machine.travel(FROZEN_NOW, tick=False):
        app = fresh_app(template_db_path())
        try:
            _check(app, rows, commands, concurrent)
        finally:
            app.close()


# Floors: half the lowest share over 30 unseeded merge runs, 2026-11-10.
@merge_floors({
    "concurrent delete": 0.046,
    "index: inside": 0.619,
    "index: none": 0.365,
    "index: past end": 0.243,
    "parent: alias": 0.066,
    "seed: gapped": 0.233,
    "skip: block_not_found": 0.047,
    "skip: cycle": 0.016,
    "skip: parent_not_found": 0.018,
    "skipped: none": 0.334,
}, "example")
@settings(max_examples=examples("planner"))
@given(data=st.data())
def test_cli_batch_positions(data: st.DataObject) -> None:
    cli_batch_positions(data)


TODAY = date(2026, 12, 23)  # a Wednesday
_DUES: dict[str, Due] = {
    "today": TODAY, "Tomorrow": date(2026, 12, 24), "fri": date(2026, 12, 25),
    "2027-02-01": date(2027, 2, 1), "none": NO_DATE}
assert set(_DUES) == set(DUE_WORDS)
_TOPICS: dict[str, Topic] = {
    "Work": "Work", "R&D [core] | ops": "R&D core ops", "None": NO_TOPIC}
assert set(_TOPICS) == set(TOPIC_WORDS)
_LEVELS: dict[int | None, HeadingLevel | None] = {None: None, 1: 1, 2: 2, 3: 3}
_STORED = {sent: (stored, level) for sent, stored, level in TODO_TEXTS}


@dataclass
class _Folded:
    """What the batch should leave: each block's text and level, and every
    text it sends to a block that is already there, in order."""
    blocks: dict[BlockUid, tuple[str, int | None]]
    sent: list[tuple[BlockUid, str]] = field(default_factory=list)
    labels: set[str] = field(default_factory=set)


def _named(spec: str | None, names: Mapping[str, BlockUid]
           ) -> BlockUid | None:
    """The block a `parent` spec names, None for the top level."""
    if spec is None:
        return None
    return names.get(spec) or uid_of(spec.strip("()"))


def _under(parents: Mapping[BlockUid, BlockUid | None],
           uid: BlockUid) -> set[BlockUid]:
    """`uid` and every block below it."""
    found = {uid}
    while below := {u for u, p in parents.items()
                    if p in found and u not in found}:
        found |= below
    return found


def _over(parents: Mapping[BlockUid, BlockUid | None],
          uid: BlockUid) -> set[BlockUid]:
    """Every block above `uid`."""
    found: set[BlockUid] = set()
    at = parents[uid]
    while at is not None:
        found.add(at)
        at = parents[at]
    return found


def _fold(rows: Sequence[MBlock], commands: Sequence[dict],
          minted: Iterator[BlockUid]) -> _Folded:
    """The commands read one at a time, each on the text the last left.
    A delete changes no text: a later mark of the block goes on from it."""
    out = _Folded({b.uid: (b.text, b.heading) for b in rows})
    names: dict[str, BlockUid] = {}
    last: dict[BlockUid, str] = {}
    parents = {b.uid: b.parent for b in rows}
    # each move that applied, with the blocks above it before; and each one
    # the server skips, by the block whose subtree a wrong reading changes
    moved: list[tuple[BlockUid, set[BlockUid]]] = []
    odd: list[tuple[BlockUid, str]] = []
    for command in commands:
        kind, params = command["command"], command["params"]
        due = _DUES[params["due"]] if params.get("due") else None
        topic = _TOPICS[params["topic"]] if params.get("topic") else None
        if kind in ("create", "todo"):
            uid = names[f"{{{{{params['as']}}}}}"] = next(minted)
            text, level = _STORED[params["text"]]
            if kind == "todo":
                text = change_todo(text, "TODO", due, TODAY, topic)
            out.blocks[uid] = text, level
            parent = _named(params["parent"], names)
            if parent is None or parent in parents:
                parents[uid] = parent
            continue
        uid = names.get(params["uid"]) or uid_of(params["uid"])
        if kind == "move":
            parent = _named(params["parent"], names)
            if uid not in parents:
                if uid == MISSING_UID and parent in parents:
                    odd.append((parent, "a move of a missing uid into it"))
            elif parent is not None and parent not in parents:
                odd.append((uid, "a move under a deleted block"))
            elif parent in _under(parents, uid):
                odd.append((uid, "a move under itself"))
            else:
                was_under = _over(parents, uid)
                parents[uid] = parent
                moved.append((uid, was_under))
            continue
        if kind == "delete":
            if last.get(uid) == "mark":
                out.labels.add("delete: of a marked block")
            gone = _under(parents, uid) if uid in parents else set()
            if any(u in gone and u != uid and uid not in was_under
                   for u, was_under in moved):
                out.labels.add("delete: after a move into it")
            out.labels.update(f"delete: after {what}" for u, what in odd
                              if u in gone)
            for u in gone:
                del parents[u]
            continue
        text, level = out.blocks[uid]
        if kind == "update":
            text, level = _STORED[params["text"]]
        else:
            if uid not in parents:
                out.labels.add("mark: after its block was deleted")
            else:
                if uid in last:
                    out.labels.add(f"mark: after {last[uid]}")
                if uid in names.values():
                    out.labels.add("mark: on an alias")
                if level is not None:
                    out.labels.add("mark: on a heading")
                if topic is not None:
                    out.labels.add("mark: with a topic")
            text = change_todo(text, params.get("mark"), due, TODAY, topic)
        last[uid] = kind
        out.blocks[uid] = text, level
        out.sent.append((uid, text))
    return out


def _nodes(rows: Sequence[MBlock], page: str,
           parent: BlockUid | None = None) -> list[BlockNode]:
    """`parent`'s children on `page` as a page read returns them."""
    return [BlockNode(uid=b.uid, text=b.text, heading=_LEVELS[b.heading],
                      view_type=None, collapsed=False, order_idx=b.order_idx,
                      created_at=None, updated_at=None,
                      children=_nodes(rows, page, b.uid))
            for b in sorted(rows, key=lambda b: b.order_idx)
            if b.page == page and b.parent == parent]


def marked_text_is_the_fold(folded: _Folded, model: Model,
                            ops: Sequence[BlockOp]) -> None:
    assert [(op.uid, op.text) for op in ops
            if isinstance(op, UpdateTextOp)] == folded.sent
    for uid, block in model.blocks.items():
        assert (block.text, block.heading) == folded.blocks[uid], uid


def every_mark_is_guarded(commands: Sequence[dict],
                          ops: Sequence[BlockOp]) -> None:
    """Each update and mark plans one `update_text`; a mark's has a hash."""
    kinds = [c["command"] for c in commands
             if c["command"] in ("update", "mark")]
    edits = [op for op in ops if isinstance(op, UpdateTextOp)]
    assert [op.base_text_hash is not None for op in edits] == [
        kind == "mark" for kind in kinds]


def no_live_text_is_kept(outcome: Outcome, ops: Sequence[BlockOp]) -> None:
    gone = [ops[index] for index, _, _, _ in outcome.skipped]
    assert outcome.kept_texts == tuple(
        op.text for op in gone if isinstance(op, CreateOp | UpdateTextOp))


def every_delete_is_guarded(rows: Sequence[MBlock],
                            ops: Sequence[BlockOp]) -> None:
    """A delete of a live block carries the hash the server compares it
    with, when nobody else has written."""
    model = Model.from_rows(PAGES, rows)
    for op in ops:
        if isinstance(op, DeleteOp) and op.uid in model.blocks:
            assert op.base_subtree_hash == subtree_hash(
                (u, model.blocks[u].text) for u in model.subtree(op.uid))
        model.apply([op.model_dump(mode="json")])


def the_card_reads_marks_as_planned(
        parsed: Sequence[BatchCommand],
        marked: Mapping[BlockUid, BlockRefText],
        ops: Sequence[BlockOp]) -> None:
    """`mark_changes`, which has no page to plan on, finds and leaves the
    text of every mark that the planned op hashes and carries."""
    assert [(text_hash(c.before), c.after)
            for c in mark_changes(parsed, marked, TODAY)] == [
        (op.base_text_hash, op.text) for op in ops
        if isinstance(op, UpdateTextOp) and op.base_text_hash is not None]


def batch_marks(data: st.DataObject) -> None:
    count("example")
    rows = data.draw(todo_tree(UIDS), label="seed")
    commands = data.draw(mark_batch(rows, PAGE), label="commands")
    parsed = validate_batch(commands, TODAY)
    stored = {b.uid: b for b in rows}
    trees = {n.uid: n for page in PAGES
             for n in walk_blocks(_nodes(rows, page))}
    minted = [uid_of(f"made{i:04d}") for i in range(len(commands))]
    marked = {uid: BlockRefText(
                  text=stored[uid].text,
                  page_title=canonical_title_of(stored[uid].page))
              for uid in mark_uids(parsed)}
    ops = plan_batch(
        commands, {PAGE: _nodes(rows, PAGE)}, iter(minted),
        subtrees={uid: trees.get(uid) for uid in subtree_uids(parsed)},
        marked=marked, today=TODAY)
    model = Model.from_rows(PAGES, rows)
    outcome = model.apply([op.model_dump(mode="json") for op in ops])
    assert outcome.status == 200
    folded = _fold(rows, commands, iter(minted))
    every_mark_is_guarded(commands, ops)
    marked_text_is_the_fold(folded, model, ops)
    every_delete_is_guarded(rows, ops)
    no_live_text_is_kept(outcome, ops)
    the_card_reads_marks_as_planned(parsed, marked, ops)
    for label in sorted(folded.labels):
        event(label)


# Floors: half the lowest share over 32 unseeded merge runs, 2026-12-24, and
# that of a delete after a move into it over 120 seeds, 2027-01-01. The three
# labels for a delete after a move the server skips have none: each fell
# under ten events in some run. test_client_workflows.py pins them.
@merge_floors({
    "delete: after a move into it": 0.056,
    "delete: of a marked block": 0.012,
    "mark: after its block was deleted": 0.032,
    "mark: after mark": 0.05,
    "mark: after update": 0.048,
    "mark: on a heading": 0.07,
    "mark: on an alias": 0.05,
    "mark: with a topic": 0.116,
}, "example")
@settings(max_examples=examples("marks"))
@given(data=st.data())
def test_batch_marks(data: st.DataObject) -> None:
    batch_marks(data)
