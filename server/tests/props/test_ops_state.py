"""Stateful property test of `POST /api/ops`: random batches against a fresh
app, each checked against the reference model in `props.model`, with replays,
batch_id reuse, page deletes (`DELETE /api/page/{title}`), renames and merges
mixed in. A batch may carry a `seen_seq` from before one of those, so that the
pages it names have moved or gone. After every step the database must agree
with the model on every generator-pool block, on which pool pages exist (so no
stale batch re-creates a page its ops name), on the recorded rewrites, renames
and deletions, keep sibling keys unique and the tree well formed, hold every
text the conflict rules say to keep, and carry exactly the refs its block texts
derive.

`typed_back` holds one block to the same model through renames, page
deletes, texts typed back and the queues of devices that missed them."""
from __future__ import annotations

import copy
from collections.abc import Collection, Sequence
from dataclasses import dataclass
from datetime import timedelta
from typing import Any

import pytest
import time_machine
from httpx2 import Response
from hypothesis import given, settings, strategies as st
from hypothesis.stateful import (RuleBasedStateMachine, initialize, invariant,
                                 precondition, rule,
                                 run_state_machine_as_test)
from hypothesis.vendor.pretty import RepresentationPrinter

from conftest import SEED_BLOCKS
from hostile import count, event
from pkm.contracts.ops import (NO_SEQ, BlockUid, ClientId, PageId, SyncSeq,
                               subtree_hash, text_hash)
from pkm.contracts.titles import RawTitle
from pkm.refs import canonicalize_title, extract, is_blank_title
from pkm.server.sync_meta import plain_space_title_canonicalization_active
from props.harness import (DAILY_TITLE, FROZEN_NOW, FreshApp,
                           assert_unique_keys, assert_well_formed, examples,
                           fresh_app, merge_floors, read_db, seed_ops,
                           template_db_path)
from props.model import (CLIENT, Event, MBlock, Model, Outcome, link_counts,
                         retitle)
from props.limit_texts import (AT_NESTING_LIMIT, COPIES_PAST_CAP, EMOJI_AT_CAP,
                               LONG_WITHIN_CAP, NEST_IN_CODE, PAST_LIMIT_TEXTS)
from props.page_links import (COPIED, WITHIN, Draft, PageLinks, carried,
                              link_pairs)
from props.strategies import (PAGES, TITLES, batch_for, seed_tree, texts,
                              uid_pool)
from pkm.test_data.ids import (client_id_of, order_idx_of, raw_title_of,
                               seq_of, uid_of)

pytestmark = pytest.mark.proptest

UIDS = uid_pool(8)
OTHER = client_id_of("another")
NO_DEVICE = client_id_of("no device")
CONFLICT_PREFIX = "[[conflict]]"
# The conftest seed rows were inserted by hand with a partial refs index
# (uid_b1's `Tags::` attribute has no row), and no generated op touches
# them, so the derived-refs invariant covers only rows the write path made.
HAND_SEEDED = frozenset(row[0] for row in SEED_BLOCKS)


def _hash_events(model: Model, ops: list[dict],
                 seen_seq: SyncSeq | None) -> list[str]:
    """How each hashed op's base hash compares with the block as the
    earlier ops in its batch leave it: matching, stale, absent, aimed at a
    block that is gone, or the base of a recorded rewrite of a text the
    block no longer holds (rewritten). A delete with `copy_unless` is not
    judged by its hash."""
    sim = copy.deepcopy(model)
    labels: list[str] = []
    for op in ops:
        kind, uid = op["op"], op.get("uid")
        if kind in ("update_text", "delete") and "copy_unless" not in op:
            field = "base_text_hash" if kind == "update_text" else "base_subtree_hash"
            base = op.get(field)
            if base is None:
                label = "absent"
            elif uid not in sim.blocks:
                label = "block gone"
            else:
                current = (text_hash(sim.blocks[uid].text) if kind == "update_text"
                           else subtree_hash((u, sim.blocks[u].text)
                                             for u in sim.subtree(uid)))
                rewritten = kind == "update_text" and any(
                    r.base_hash == base for r in sim.rewrites.get(uid, ()))
                label = ("match" if base == current
                         else "rewritten" if rewritten else "stale")
            labels.append(f"{kind} hash: {label}")
        sim.apply([op], seen_seq)
    return labels


def _limit_events(ops: list[dict]) -> set[str]:
    """Which of the strategies' texts at or past the write-time limits a
    batch's creates and edits carry: one the server must refuse, the
    deepest nest it stores, a deeper one hidden in a fence, or the longest
    text it stores, in two-unit code points."""
    sent = {op["text"] for op in ops if op["op"] in ("create", "update_text")}
    labels: set[str] = set()
    if sent.intersection(PAST_LIMIT_TEXTS):
        labels.add("text: past a limit")
    if AT_NESTING_LIMIT in sent:
        labels.add("text: at the nesting limit")
    if NEST_IN_CODE in sent:
        labels.add("text: nest hidden in code")
    if EMOJI_AT_CAP in sent:
        labels.add("text: astral at the length cap")
    return labels


CLIP_OVER = 200
CLIP_TO = 40


class ClippedOps(list):
    """A batch's ops, shown in a falsifying example with each text past
    200 characters cut to its first 40 and its length: a text at the
    length cap would otherwise print a megabyte."""

    def _repr_pretty_(self, p: RepresentationPrinter, cycle: bool) -> None:
        p.pretty([{**op, "text": f"{op['text'][:CLIP_TO]}…"
                   f" ({len(op['text'])} characters)"}
                  if len(op.get("text", "")) > CLIP_OVER else op
                  for op in self])


def status_matches_model(r: Response, outcome: Outcome) -> None:
    """The server's status for a batch is the one the model predicts."""
    assert r.status_code == outcome.status, r.text


def skips_match_model(skipped: tuple[Any, ...], outcome: Outcome) -> None:
    """The ack lists the ops the model says are skipped, and why."""
    assert skipped == outcome.skipped


def echo_has_the_text_stored(app: FreshApp,
                             echo: list[dict[str, object]]) -> None:
    """A page open elsewhere shows a batch's echo and does not read the
    blocks again: each block the batch wrote and left has, stored, the text
    of the last op on it that has one."""
    last = {uid_of(str(op["uid"])): op["text"] for op in echo if "text" in op}
    with read_db(app.config.db_path) as con:
        stored = {r["uid"]: r["text"] for r in con.select(
            "SELECT uid, text FROM blocks")}
    for uid, text in last.items():
        assert uid not in stored or stored[uid] == text, (uid, text)


def _snapshot(app: FreshApp) -> tuple[Any, ...]:
    """Every table an op or a page delete can write, plus the journal
    head."""
    with read_db(app.config.db_path) as con:
        return tuple(
            con.select(sql) for sql in (
                "SELECT * FROM blocks ORDER BY uid",
                "SELECT id AS page_id, title, created_at, updated_at"
                " FROM pages ORDER BY id",
                "SELECT src_block_uid, target_page_id, kind AS ref_kind"
                " FROM refs ORDER BY 1, 2, 3",
                "SELECT * FROM block_refs ORDER BY 1, 2",
                "SELECT uid, base_hash, after_hash, old_title AS rewrite_old_text,"
                " new_title AS rewrite_new_text,"
                " created_at AS rewrite_created_at, kind AS rewrite_kind,"
                " base_seq, after_seq, copy_seq, sent_by, own_base_seq"
                " FROM block_rewrites ORDER BY rowid",
                "SELECT * FROM page_deletions ORDER BY rowid",
                "SELECT * FROM page_renames ORDER BY rowid",
                "SELECT * FROM block_authors ORDER BY uid",
                "SELECT COALESCE(MAX(seq), 0) AS latest_seq FROM changes"))


def _head(app: FreshApp) -> SyncSeq:
    with read_db(app.config.db_path) as con:
        return con.select(
            "SELECT COALESCE(MAX(seq), 0) AS latest_seq FROM changes"
        )[0]["latest_seq"]


def _page_id(app: FreshApp, title: RawTitle) -> PageId | None:
    with read_db(app.config.db_path) as con:
        row = con.select_one(
            "SELECT id AS page_id FROM pages WHERE title = ?", (title,))
        return None if row is None else row["page_id"]


def _page_changed_at(app: FreshApp, page_id: PageId) -> SyncSeq:
    """Where the journal last has the page's own row changed or removed."""
    with read_db(app.config.db_path) as con:
        return con.select(
            "SELECT seq FROM changes WHERE kind = 'page' AND entity_id = ?"
            " ORDER BY seq DESC LIMIT 1", (str(page_id),))[0]["seq"]


def _untracked_texts(app: FreshApp, page: str) -> dict[BlockUid, str]:
    """The text of every block the model does not track (conflict
    entries, seed rows) that is off `page`."""
    with read_db(app.config.db_path) as con:
        return {r["uid"]: r["text"] for r in con.select(
            "SELECT b.uid, b.text FROM blocks b"
            " JOIN pages p ON p.id = b.page_id"
            f" WHERE p.title <> ? AND b.uid NOT IN ({','.join('?' * len(UIDS))})",
            (page, *UIDS))}


class OpsMachine(RuleBasedStateMachine):
    def __init__(self) -> None:
        super().__init__()
        self.app: FreshApp | None = None
        self.clock: Any = None
        self.traveller: Any = None
        self.model = Model()
        # (batch_id, payload, ack) for every batch the server applied
        self.sent: list[tuple[str, dict, dict]] = []
        # texts that must now sit under a conflict header on DAILY_TITLE
        self.kept: set[str] = set()
        # the journal head just before each page delete that applied: a
        # batch sent with one is stale for that delete and every later one
        self.before_deletes: list[int] = []
        # the same, before each rename and merge too
        self.before_events: list[int] = []
        self.batches = 0
        self.turns = 0
        # the scenes this example has, by the turn each takes
        self.planned: dict[int, str] = {}

    def _batch_id(self) -> str:
        self.batches += 1
        return f"batch{self.batches:06d}"

    def _note_head(self) -> None:
        assert self.app is not None
        self.model.head = _head(self.app)

    def _post(self, payload: dict) -> Response:
        assert self.app is not None
        # Each request a second later, so a replayed ack carrying a
        # freshly minted ts could never pass for the stored one.
        self.clock.shift(timedelta(seconds=1))
        return self.app.client.post("/api/ops", json=payload)

    @initialize(rows=seed_tree(UIDS))
    def seed(self, rows: list[MBlock]) -> None:
        count("example")
        self.traveller = time_machine.travel(FROZEN_NOW, tick=False)
        self.clock = self.traveller.start()
        self.app = fresh_app(template_db_path())
        # The seed always goes up as one batch, led by a create_page so it
        # is never empty: `replay` and `reuse` then have a batch to address
        # from the first step, rather than Hypothesis discarding examples
        # whose first draws pick a rule whose precondition fails.
        payload = {"client_id": CLIENT, "batch_id": self._batch_id(),
                   "ops": seed_ops(PAGES[0], rows)}
        r = self._post(payload)
        assert r.status_code == 200, r.text
        assert r.json()["skipped"] == []
        self.sent.append((payload["batch_id"], payload, r.json()))
        self.model = Model.from_rows((PAGES[0],), rows)
        self._note_head()
        gapped = any(b.order_idx > 0 for b in rows)
        event(f"seed: {'gapped' if gapped else 'dense or empty'}")

    def teardown(self) -> None:
        if self.app is not None:
            self.app.close()
        if self.traveller is not None:
            self.traveller.stop()

    def _plays_a_scene(self, data: st.DataObject) -> bool:
        """Every rule asks this first, and ends there when its turn went to
        a scene. Most examples have one or two, at drawn turns. They hang on
        no rule, since Hypothesis turns rules off for a whole example, half
        of them on average, and then runs up to six variants of it: a case
        that one rule reaches is missing from many examples in a row."""
        if self.turns == 0:
            scene = st.sampled_from(("none", "attribute", "written in",
                                     "below", "moved page", "over the cap",
                                     "refused rename", "past a limit"))
            self.planned = {
                data.draw(st.integers(first, first + 3), label="turn"):
                data.draw(scene, label="planned scene") for first in (0, 4)}
        self.turns += 1
        match self.planned.get(self.turns - 1):
            case "attribute":
                self._delete_an_attributes_page(data)
            case "written in":
                self._delete_anothers_words(data, below=False)
            case "below":
                self._delete_anothers_words(data, below=True)
            case "moved page":
                self._lines_for_a_moved_page(data)
            case "refused rename":
                self._rename_refused(data)
            case "past a limit":
                self._submit(data, None, past_limit=True)
            case "over the cap" if 0 < len(self.model.blocks) < len(UIDS):
                self._over_the_cap(data, "river")
            case _:
                return False
        return True

    @rule(data=st.data())
    def submit(self, data: st.DataObject) -> None:
        """A batch with no `seen_seq` or the journal head's: stale for
        nothing."""
        if self._plays_a_scene(data):
            return
        assert self.app is not None
        if data.draw(st.integers(0, 7), label="scene") == 7:
            self._delete_anothers_words(
                data, below=data.draw(st.booleans(), label="below"))
            return
        current = data.draw(st.booleans(), label="seen_seq is the head")
        self._submit(data, _head(self.app) if current else None)

    def _delete_anothers_words(self, data: st.DataObject, below: bool
                               ) -> None:
        """A client makes a block, another puts one below it or writes in
        it (one time in four the client does so itself), and the first,
        which may write in it again, deletes its own as an undo or redo
        does. Built here, since the pool seldom holds such words when a
        delete is drawn."""
        while len(free := [u for u in UIDS if u not in self.model.blocks]
                  ) < 1 + below:
            self._send([{"op": "delete", "uid": data.draw(st.sampled_from(
                sorted(self.model.blocks)), label="makes room")}], None)
        root, *rest = data.draw(st.permutations(free), label="uids")
        maker, other = data.draw(st.permutations((CLIENT, OTHER)),
                                 label="clients")
        page = data.draw(st.sampled_from(PAGES), label="page")

        def create(uid: BlockUid, parent: BlockUid | None) -> dict:
            return {"op": "create", "uid": uid, "page_title": page,
                    "parent_uid": parent, "order_idx": 0,
                    "text": data.draw(texts(UIDS), label="text")}

        def write() -> dict:
            text = data.draw(texts(UIDS), label="text")
            if text == self.model.blocks[root].text:
                text += " river"
            return {"op": "update_text", "uid": root, "text": text}

        self._send([create(root, None)], None, maker)
        writer = data.draw(st.sampled_from((other, other, other, maker)),
                           label="writer")
        self._send([create(rest[0], root) if below else write()], None, writer)
        if data.draw(st.integers(0, 3), label="maker writes again") == 3:
            self._send([write()], None, maker)
        unless = data.draw(st.sampled_from(("made_here", "placed_here")),
                           label="unless")
        outcome = self._send(
            [{"op": "delete", "uid": root, "copy_unless": unless}],
            None, maker)
        if (not below and writer == other
                and "delete unless: another's words" in outcome.paths):
            event("delete unless: another client wrote in it")

    @rule(data=st.data())
    def stale_submit(self, data: st.DataObject) -> None:
        """A batch built before a page delete, rename or merge it never
        saw: its `seen_seq` is the journal head just before that one, so it
        missed every later one too. Until one applies it sends the journal
        head instead; a precondition would make Hypothesis discard the
        examples whose rule draws keep missing it. A head past the
        journal's is never drawn."""
        if self._plays_a_scene(data):
            return
        assert self.app is not None
        if data.draw(st.integers(0, 7), label="scene") == 7:
            self._lines_for_a_moved_page(data)
            return
        self._submit(data, seq_of(data.draw(st.sampled_from(self.before_events),
                                     label="seen_seq")
                     if self.before_events else _head(self.app)))

    def _lines_for_a_moved_page(self, data: st.DataObject) -> None:
        """A page is renamed or merged, then perhaps deleted, renamed again
        or its old title taken. A device that missed it all adds a line with
        a child to the page it knew, and moves a block onto it. Built here,
        since a batch seldom holds an op that lands on a page moved since
        its `seen_seq`."""
        pages = sorted(self.model.pages & set(TITLES))
        if not pages:
            return
        old = data.draw(st.sampled_from(pages), label="old")
        assert self.app is not None
        seen = _head(self.app)
        new = data.draw(st.sampled_from([t for t in TITLES if t != old]),
                        label="new")
        self._rename_page(raw_title_of(old), raw_title_of(new), merge=True)
        then = data.draw(st.sampled_from(
            ("nothing", "deleted", "renamed", "title taken")), label="then")
        if then == "deleted":
            self._delete_page(raw_title_of(new))
        elif then == "renamed":
            self._rename_page(raw_title_of(new), raw_title_of(data.draw(
                st.sampled_from([t for t in TITLES if t != new]),
                label="again")), merge=True)
        elif then == "title taken":
            others = sorted(self.model.pages & set(TITLES) - {new})
            if others:
                self._rename_page(
                    raw_title_of(data.draw(st.sampled_from(others),
                                           label="taker")),
                    raw_title_of(old))
        free = [u for u in UIDS if u not in self.model.blocks][:2]
        live = sorted(self.model.blocks)
        ops: list[dict] = [
            {"op": "create", "uid": uid, "page_title": old,
             "parent_uid": parent, "order_idx": 0,
             "text": data.draw(texts(UIDS), label="text")}
            for uid, parent in zip(free, (None, *free))]
        if live:
            ops.append({"op": "move", "page_title": old, "parent_uid": None,
                        "uid": data.draw(st.sampled_from(live), label="moved"),
                        "order_idx": data.draw(st.integers(0, 2))})
        self._send(ops, seen)

    @rule(data=st.data())
    def offline_edit(self, data: st.DataObject) -> None:
        """Another device writes a live block online, then an edit from a
        device that missed something arrives:

        - "conflict": the edit is of the text the block held before a
          recorded rewrite (a page delete's or an earlier edit's), hashed on
          it. The rewrite changes the edit, which then conflicts with the
          online write, and the steps it took are recorded.
          Then a user types that old text back, and the same edit arrives
          again. It is now of the current text, so it applies as sent and
          it takes no step.
        - "stale identical": the online write is `D w` for a deleted title
          D, and the edit, stale for every delete, is `[[D]] w` (or `#D w`,
          or `D:: w` against `` `D`:: w ``). Its unlink makes it identical
          to the block, and it still records that unlink, so the device's
          next edit lands on the block's text.
        - "queue": a stale edit links two deleted titles, which records one
          unlink of both. The device's next edit, hashed on what it sent,
          links only one, and the one after, hashed on that, both again,
          in a batch with no `seen_seq`: the rows it walks still unlink
          both, so neither page comes back.
        - "over the cap": a page delete inlines a long block into one that
          linked the page, and a device that missed it sends the old text
          with more refs to that block, so following the delete's rewrite
          passes the length cap. The edit lands as a conflict entry, and
          must land with the deleted titles plain, or it re-creates them.

        With none possible it does nothing."""
        if self._plays_a_scene(data):
            return
        assert self.app is not None
        live = sorted(self.model.blocks)
        rewritten = [(uid, step) for uid, steps
                     in sorted(self.model.rewrites.items())
                     if uid in self.model.blocks for step in steps]
        deleted = sorted({e.old for e in self.model.events
                          if e.new is None})
        # Offered whenever possible, its page deletes would drop enough pool
        # blocks to halve other paths' shares (`skip: cycle`), so a coin
        # gates it.
        over = (bool(live) and len(live) < len(UIDS)
                and data.draw(st.booleans(), label="over the cap offered"))
        kinds = ([*(["conflict"] if rewritten else []),
                  *(["stale identical"] if live and self.before_deletes
                    else []),
                  *(["queue"] if live and len(deleted) > 1 else []),
                  *(["over the cap"] if over else [])])
        if not kinds:
            return
        word = data.draw(st.sampled_from(("apple", "river")), label="word")
        kind = data.draw(st.sampled_from(kinds), label="offline")
        if kind == "over the cap":
            self._over_the_cap(data, word)
            return
        if kind == "queue":
            uid = data.draw(st.sampled_from(live), label="block")
            first, second = data.draw(st.lists(
                st.sampled_from(deleted), min_size=2, max_size=2,
                unique=True), label="deleted")
            sent = f"[[{first}]] [[{second}]] {word}"
            self._send([{"op": "update_text", "uid": uid, "text": sent}],
                       seq_of(self.before_deletes[0]))
            dropped = f"[[{first}]] {word}"
            self._send([{"op": "update_text", "uid": uid, "text": dropped,
                         "base_text_hash": text_hash(sent)},
                        {"op": "update_text", "uid": uid, "text": sent,
                         "base_text_hash": text_hash(dropped)}], None)
            event("offline: a queued edit links a dropped title again")
            return
        if kind == "conflict":
            uid, step = data.draw(st.sampled_from(rewritten), label="rewrite")
            text = step.before
            if data.draw(st.booleans(), label="extend"):
                text += " " + word
            for online in (data.draw(texts(UIDS), label="online"),
                           step.before):
                self._send([{"op": "update_text", "uid": uid,
                             "text": online}], None)
                self._send([{"op": "update_text", "uid": uid, "text": text,
                             "base_text_hash": step.base_hash}], None)
            return
        uid = data.draw(st.sampled_from(live), label="block")
        title = data.draw(st.sampled_from(deleted), label="deleted")
        online, offline = data.draw(st.sampled_from((
            (f"{title} {word}", f"[[{title}]] {word}"),
            (f"{title} {word}", f"#{title} {word}"),
            (f"`{title}`:: {word}", f"{title}:: {word}"))), label="form")
        self._send([{"op": "update_text", "uid": uid, "text": online}], None)
        self._send([{"op": "update_text", "uid": uid, "text": offline,
                     "base_text_hash": text_hash(offline)}],
                   seq_of(self.before_deletes[0]))

    def _over_the_cap(self, data: st.DataObject, word: str) -> None:
        """The "over the cap" kind of `offline_edit`."""
        uid = data.draw(st.sampled_from(sorted(self.model.blocks)),
                        label="block")
        home = self.model.blocks[uid].page
        title = data.draw(st.sampled_from([p for p in PAGES if p != home]),
                          label="page")
        copied = data.draw(st.sampled_from(
            [u for u in UIDS if u not in self.model.blocks]), label="copied")
        past = data.draw(st.booleans(), label="past")
        form = data.draw(st.sampled_from(("[[{}]]", "#{}")), label="form")
        self.edit_over_the_cap(
            uid, title, copied, form, past,
            word if data.draw(st.booleans(), label="extend") else None)

    def edit_over_the_cap(self, uid: BlockUid, page: str, copied: BlockUid,
                          form: str, past: bool, word: str | None) -> None:
        """An offline edit whose copies of a deleted block's text pass the
        length cap. With `past`, the block also links a page deleted after
        the first, so the chain has a step beyond the one over the cap,
        whose title the landing must make plain too."""
        home = self.model.blocks[uid].page
        later = next(p for p in PAGES if p not in (home, page))
        before = (form.format(page) + (f" [[{later}]]" if past else "")
                  + f" (({copied}))")
        self._send([{"op": "create", "uid": copied, "page_title": page,
                     "parent_uid": None, "order_idx": 0,
                     "text": LONG_WITHIN_CAP}], None)
        self._send([{"op": "update_text", "uid": uid, "text": before}], None)
        if self._delete_page(raw_title_of(page)) != 200:
            event("offline over the cap: first delete refused")
            return
        if past and self._delete_page(raw_title_of(later)) != 200:
            event("offline over the cap: second delete refused")
            return
        sent = before + f" (({copied}))" * (COPIES_PAST_CAP - 1)
        if word is not None:
            sent += " " + word
        event(f"offline over the cap: {'two steps' if past else 'one step'}")
        self._send([{"op": "update_text", "uid": uid, "text": sent,
                     "base_text_hash": text_hash(before)}], None)

    def _submit(self, data: st.DataObject, seen_seq: SyncSeq | None,
                past_limit: bool = False) -> None:
        """One batch in 24, or this one, ends in a create past a text limit:
        some runs seldom draw one among a batch's own texts."""
        ops = data.draw(batch_for(self.model, UIDS, seen_seq).map(ClippedOps),
                        label="ops")
        if past_limit or data.draw(st.integers(0, 23),
                                   label="ends past a limit") == 23:
            uid = next((u for u in UIDS if u not in self.model.blocks),
                       UIDS[0])
            ops += data.draw(st.sampled_from(PAST_LIMIT_TEXTS).map(
                lambda text: ClippedOps([{
                    "op": "create", "uid": uid, "page_title": PAGES[0],
                    "parent_uid": None, "order_idx": 0, "text": text}])),
                label="last op")
        self._send(ops, seen_seq, data.draw(
            st.sampled_from((CLIENT, OTHER)), label="client"))

    def _send(self, ops: list[dict], seen_seq: SyncSeq | None,
              client_id: ClientId = CLIENT) -> Outcome:
        """Post one batch and check the ack against the model's outcome,
        which it returns. The invariants check the database."""
        assert self.app is not None
        for label in _hash_events(self.model, ops, seen_seq):
            event(label)
        for label in sorted(_limit_events(ops)):
            event(label)
        payload: dict[str, Any] = {"client_id": client_id,
                                   "batch_id": self._batch_id(), "ops": ops}
        if seen_seq is not None:
            payload["seen_seq"] = seen_seq
        if self.model.since(seen_seq):
            event("batch: stale")
        rewrites = self.model.rewrite_rows()
        outcome = self.model.apply(ops, seen_seq, client_id)
        if self.model.rewrite_rows() != rewrites:
            event("batch: records a rewrite")
        for path in outcome.paths:
            event(path)
        before = _snapshot(self.app)
        self.app.echoes.clear()
        r = self._post(payload)
        status_matches_model(r, outcome)
        event(f"status: {r.status_code}")
        if r.status_code != 200:
            assert _snapshot(self.app) == before
            return outcome
        self._note_head()
        ack = r.json()
        assert ack["applied"] == len(ops)
        skipped = tuple((s["index"], s["op"], s["uid"], s["reason"])
                        for s in ack["skipped"])
        skips_match_model(skipped, outcome)
        for s in skipped:
            event(f"skip: {s[3]}")
        if outcome.kept_texts:
            event("kept texts")
        self.sent.append((payload["batch_id"], payload, ack))
        self.kept.update(outcome.kept_texts)
        [echo] = self.app.echoes
        echo_has_the_text_stored(self.app, echo)
        return outcome

    @rule(data=st.data())
    def delete_page(self, data: st.DataObject) -> None:
        """`DELETE /api/page/{title}`, through the route itself, so a page
        whose blocks it cannot rewrite is refused as in production. Three
        times in four the title is a page that exists. Today's daily page
        is never drawn: deleting it would take the conflict entries
        `no_text_lost` checks with it, and a date title records no
        `page_deletions` row, so it never makes a batch stale."""
        if self._plays_a_scene(data):
            return
        assert self.app is not None
        title = data.draw(st.sampled_from(self._pages(data)), label="title")
        self._delete_page(raw_title_of(title))

    def _delete_an_attributes_page(self, data: st.DataObject) -> None:
        """A block gets an attribute, whose page is then deleted, perhaps
        after a rename: refused. Perhaps the attribute is then taken out
        and the page deleted after all. Built here, since free draws seldom
        delete the page of an attribute some block has."""
        uid = data.draw(st.sampled_from(UIDS), label="block")
        block = self.model.blocks.get(uid)
        page = data.draw(st.sampled_from(PAGES), label="page") \
            if block is None else block.page
        away = [t for t in TITLES if t != page]
        title = data.draw(st.sampled_from(away), label="attribute")
        form = data.draw(st.sampled_from(("{}:: ", "[[{}]]:: ")), label="form")
        body = data.draw(texts(UIDS), label="body")
        text = form.format(title) + body
        self._send([{"op": "update_text", "uid": uid, "text": text}
                    if block is not None else
                    {"op": "create", "uid": uid, "page_title": page,
                     "parent_uid": None, "order_idx": 0, "text": text}], None)
        if data.draw(st.integers(0, 3), label="renamed first") == 3:
            new = data.draw(st.sampled_from([t for t in away if t != title]),
                            label="new")
            if self._rename_page(raw_title_of(title), raw_title_of(new),
                                 merge=True) == 200:
                title = new
        self._delete_page(raw_title_of(title))
        if data.draw(st.booleans(), label="taken out"):
            self._send([{"op": "update_text", "uid": uid, "text": body}], None)
            self._delete_page(raw_title_of(title))

    def _pages(self, data: st.DataObject) -> list[str]:
        """The pool pages that exist, or once in four every pool title."""
        live = sorted(self.model.pages & set(TITLES))
        return (live if live and data.draw(st.integers(0, 3)) < 3
                else list(TITLES))

    @rule(data=st.data())
    def rename_page(self, data: st.DataObject) -> None:
        """A rename, to a title no page has two times in three, else to a
        page's: then it is a merge, or refused."""
        if self._plays_a_scene(data):
            return
        old = data.draw(st.sampled_from(self._pages(data)), label="old")
        others = [t for t in TITLES if t != old]
        free = [t for t in others if t not in self.model.pages]
        new = data.draw(st.sampled_from(
            free if free and data.draw(st.integers(0, 2)) < 2 else others),
            label="new")
        self._rename_page(raw_title_of(old), raw_title_of(new),
                          merge=data.draw(st.booleans(), label="merge"))

    def _rename_refused(self, data: st.DataObject) -> None:
        """A rename or merge of a page that is not there, or a rename to
        another page's title. Drawn only by a rule, they are missing from
        the examples that have that rule off or all their pages."""
        pages = sorted(self.model.pages & set(TITLES))
        missing = [t for t in TITLES if t not in pages]
        if missing and (len(pages) < 2 or data.draw(st.booleans(),
                                                    label="no such page")):
            old = data.draw(st.sampled_from(missing), label="old")
            new = data.draw(st.sampled_from([t for t in TITLES if t != old]),
                            label="new")
            merge = data.draw(st.booleans(), label="merge")
        else:
            old, new = data.draw(st.permutations(pages), label="taken")[:2]
            merge = False
        self._rename_page(raw_title_of(old), raw_title_of(new), merge)

    def _delete_page(self, title: RawTitle) -> int:
        assert self.app is not None
        others = _untracked_texts(self.app, title)
        head = _head(self.app)
        before = _snapshot(self.app)
        page_id = _page_id(self.app, title)
        self.clock.shift(timedelta(seconds=1))
        r = self.app.client.delete(f"/api/page/{title}")
        seq = (seq_of(0) if page_id is None
               else _page_changed_at(self.app, page_id))
        outcome = self.model.delete_page(title, others, seq)
        assert r.status_code == outcome.status, r.text
        event(f"delete page: {r.status_code}")
        if r.status_code != 200:
            assert _snapshot(self.app) == before
            if r.status_code == 409:
                blockers = r.json()["detail"]["blockers"]
                assert {b["uid"]: b["reason"] for b in blockers} == \
                    outcome.blockers
                for reason in {b["reason"] for b in blockers}:
                    event(f"delete page blocker: {reason}")
            return r.status_code
        self._note_head()
        self.before_deletes.append(head)
        self.before_events.append(head)
        # the blocks the model does not track are rewritten as the pool's
        # are: conflict entries and the kept texts among them included
        assert _untracked_texts(self.app, title) == {
            u: outcome.rewrite(t)[0] for u, t in others.items()}
        self.kept = {outcome.rewrite(t)[0] for t in self.kept}
        return r.status_code

    def _rename_page(self, old: RawTitle, new: RawTitle,
                     merge: bool = False) -> int:
        """`POST /api/page/{old}/rename`, with `allow_merge` for `merge`."""
        assert self.app is not None
        head = _head(self.app)
        others = _untracked_texts(self.app, "")
        page_id = _page_id(self.app, old)
        self.clock.shift(timedelta(seconds=1))
        r = self.app.client.post(f"/api/page/{old}/rename",
                                 json={"new_title": new,
                                       "allow_merge": merge})
        seq = (seq_of(0) if page_id is None
               else _page_changed_at(self.app, page_id))
        status = self.model.rename_page(old, new, merge, seq)
        assert r.status_code == status, r.text
        event(f"{'merge' if merge else 'rename'} page: {r.status_code}")
        if r.status_code == 200:
            self._note_head()
            self.before_events.append(head)
            assert _untracked_texts(self.app, "") == {
                u: retitle(t, {old: new}) for u, t in others.items()}
            self.kept = {retitle(t, {old: new}) for t in self.kept}
        return r.status_code

    @precondition(lambda self: self.sent)
    @rule(data=st.data())
    def replay(self, data: st.DataObject) -> None:
        if self._plays_a_scene(data):
            return
        _, payload, ack = data.draw(st.sampled_from(self.sent), label="earlier")
        assert self.app is not None
        before = _snapshot(self.app)
        r = self._post(payload)
        assert r.status_code == 200, r.text
        assert r.json() == ack
        assert _snapshot(self.app) == before
        event("replay")

    @precondition(lambda self: self.sent)
    @rule(data=st.data())
    def reuse(self, data: st.DataObject) -> None:
        if self._plays_a_scene(data):
            return
        batch_id, _, _ = data.draw(st.sampled_from(self.sent), label="earlier")
        assert self.app is not None
        before = _snapshot(self.app)
        # No generated batch names this page, so the payload differs from
        # whatever the batch_id first carried.
        r = self._post({"client_id": CLIENT, "batch_id": batch_id,
                        "ops": [{"op": "create_page",
                                 "page_title": "Reused batch id"}]})
        assert r.status_code == 409, r.text
        assert _snapshot(self.app) == before
        event("reuse")

    # --- invariants ----------------------------------------------------------

    @invariant()
    def model_agrees(self) -> None:
        """Every pool block the model holds is in the database exactly as
        the model says, and no pool block the model lacks is."""
        assert self.app is not None
        with read_db(self.app.config.db_path) as con:
            rows = con.select(
                "SELECT b.uid, p.title AS page_title, b.parent_uid,"
                " b.order_idx, b.text, b.heading, b.collapsed, b.view_type"
                " FROM blocks b JOIN pages p ON p.id = b.page_id"
                f" WHERE b.uid IN ({','.join('?' * len(UIDS))})",
                UIDS)
        actual = {r["uid"]: MBlock(
                      uid=r["uid"], page=r["page_title"],
                      parent=r["parent_uid"], order_idx=r["order_idx"],
                      text=r["text"], heading=r["heading"],
                      collapsed=bool(r["collapsed"]), view_type=r["view_type"])
                  for r in rows}
        assert actual == self.model.snapshot()

    @invariant()
    def deletes_agree(self) -> None:
        """Exactly the pool pages the model holds exist, so a page delete
        removes one and only a batch that saw the delete (or a later write
        naming the title) brings it back; `block_rewrites` holds exactly
        the rewrites the model recorded for pool blocks, a route's and an
        op's alike, each row with its positions and its sender, and
        `page_deletions` and `page_renames` together exactly its events.
        One invariant, so one connection per step."""
        assert self.app is not None
        with read_db(self.app.config.db_path) as con:
            pages = {r["title"] for r in con.select(
                f"SELECT title FROM pages WHERE title IN"
                f" ({','.join('?' * len(TITLES))})", TITLES)}
            rows = [(r["uid"], r["base_hash"], r["after_hash"],
                     r["rewrite_kind"], r["rewrite_old_text"],
                     r["rewrite_new_text"], r["base_seq"], r["after_seq"],
                     r["copy_seq"], r["sent_by"], r["own_base_seq"])
                    for r in con.select(
                "SELECT uid, base_hash, after_hash, kind AS rewrite_kind,"
                " old_title AS rewrite_old_text, new_title AS rewrite_new_text,"
                " base_seq, after_seq, copy_seq, sent_by, own_base_seq"
                " FROM block_rewrites"
                f" WHERE uid IN ({','.join('?' * len(UIDS))})", UIDS)]
            events = [Event(r["seq"], r["title"], None) for r in con.select(
                "SELECT title, seq FROM page_deletions")]
            events += [Event(r["seq"], r["old_title"], r["new_title"],
                             bool(r["merged"])) for r in con.select(
                "SELECT old_title, new_title, merged, seq"
                " FROM page_renames")]
        assert pages == self.model.pages & set(TITLES)
        assert sorted(rows, key=repr) == sorted(
            self.model.rewrite_rows(), key=repr)
        assert sorted(events, key=lambda e: e.seq) == self.model.events

    @invariant()
    def authors_agree(self) -> None:
        """Whose words each pool block holds, gone ones included."""
        assert self.app is not None
        with read_db(self.app.config.db_path) as con:
            authors = {r["uid"]: (r["made_by"], r["placed_by"])
                       for r in con.select(
                "SELECT uid, made_by, placed_by FROM block_authors"
                f" WHERE uid IN ({','.join('?' * len(UIDS))})", UIDS)}
        assert authors == self.model.authors

    @invariant()
    def unique_sibling_keys(self) -> None:
        assert self.app is not None
        assert_unique_keys(self.app.config.db_path)

    @invariant()
    def well_formed_tree(self) -> None:
        assert self.app is not None
        assert_well_formed(self.app.config.db_path)

    @invariant()
    def no_text_lost(self) -> None:
        """Each kept text is the text of some block on today's daily page
        with a `[[conflict]]` header among its ancestors."""
        assert self.app is not None
        with read_db(self.app.config.db_path) as con:
            rows = {r["uid"]: (r["parent_uid"], r["text"]) for r in con.select(
                "SELECT b.uid, b.parent_uid, b.text FROM blocks b"
                " JOIN pages p ON p.id = b.page_id WHERE p.title = ?",
                (DAILY_TITLE,))}
        under_header: set[str] = set()
        for parent, text in rows.values():
            cur = parent
            for _ in range(len(rows) + 1):
                if cur is None or cur not in rows:
                    break
                if rows[cur][1].startswith(CONFLICT_PREFIX):
                    under_header.add(text)
                    break
                cur = rows[cur][0]
        missing = self.kept - under_header
        assert not missing, f"kept texts not under a conflict header: {missing}"

    @invariant()
    def refs_derived_from_text(self) -> None:
        """`refs` and `block_refs` hold exactly what each block's text
        extracts to, and no row outlives its source block."""
        assert self.app is not None
        with read_db(self.app.config.db_path) as con:
            plain_space = plain_space_title_canonicalization_active(con)
            texts = {r["uid"]: r["text"]
                     for r in con.select("SELECT uid, text FROM blocks")}
            refs: dict[BlockUid, set[tuple[str, str]]] = {}
            for r in con.select(
                    "SELECT r.src_block_uid, p.title, r.kind AS ref_kind"
                    " FROM refs r JOIN pages p ON p.id = r.target_page_id"):
                refs.setdefault(r["src_block_uid"], set()).add(
                    (r["title"], r["ref_kind"]))
            block_refs: dict[BlockUid, set[BlockUid]] = {}
            for r in con.select("SELECT * FROM block_refs"):
                block_refs.setdefault(r["src_block_uid"], set()).add(
                    r["target_block_uid"])
        assert set(refs) <= set(texts), "refs row without its block"
        assert set(block_refs) <= set(texts), "block_refs row without its block"
        for uid, text in texts.items():
            if uid in HAND_SEEDED:
                continue
            parsed = extract(text)
            want = {(canonicalize_title(r.title, plain_space=plain_space),
                     r.kind) for r in parsed.refs if not is_blank_title(r.title)}
            assert refs.get(uid, set()) == want, uid
            assert block_refs.get(uid, set()) == set(parsed.block_refs), uid


# Floors: well under the lowest share over 52 unseeded merge runs, 2026-12-30
# and 2026-12-31, and most at half of it. The "seed" ones are from 60 runs,
# 2026-12-26 and 2026-12-28: a seed is drawn before any rule. The labels the
# planned scenes reach have half their lowest share over 54 seeds, 2027-01-01.
# No floor, under twelve events in some run:
#   "delete page blocker: limit"
#   "offline over the cap: first delete refused"
#   "offline over the cap: second delete refused"
#   "offline: a queued edit links a dropped title again"
#   "text: a link added after a rename"
#   "text: a link typed back is kept"
#   "text: a rename after a user typed over the block"
#   "text: astral at the length cap"
#   "text: at the nesting limit"
#   "text: nest hidden in code"
#   "text: sent again, from later"
#   "update_text brought up to date: clean"
#   "update_text brought up to date: conflict"
#   "update_text brought up to date: ends part-way, at the current text"
#   "update_text brought up to date: identical"
#   "update_text brought up to date: identical, edit rewritten"
# No floor, a run under half the lowest share is too likely:
#   "delete page blocker: attribute"
#   "update_text brought up to date: clean, edit rewritten"
@merge_floors({
    "batch: records a rewrite": 0.348,
    "batch: stale": 0.665,
    "create: on a page renamed since": 0.083,
    "delete hash: absent": 0.541,
    "delete hash: block gone": 0.804,
    "delete hash: match": 0.136,
    "delete hash: stale": 0.126,
    "delete page blocker: used_as_attribute": 0.153,
    "delete page: 200": 0.67,
    "delete page: 404": 1.086,
    "delete page: 409": 0.335,
    "delete unless: another client wrote in it": 0.101,
    "delete unless: another's words": 0.209,
    "delete unless: another's words below": 0.073,
    "delete unless: own words alone": 0.103,
    "kept texts": 1.372,
    "merge page: 200": 0.505,
    "merge page: 404": 0.055,
    "move: onto a page renamed since": 0.065,
    "offline over the cap: one step": 0.038,
    "offline over the cap: two steps": 0.022,
    "rename page: 200": 0.251,
    "rename page: 404": 0.092,
    "rename page: 409": 0.072,
    "replay": 0.631,
    "reuse": 0.514,
    "seed: dense or empty": 0.026,
    "seed: gapped": 0.367,
    "skip: block_not_found": 7.992,
    "skip: cycle": 0.135,
    "skip: page_deleted": 0.023,
    "skip: parent_not_found": 0.246,
    "skip: text_limit": 0.083,
    "status: 200": 3.546,
    "status: 400": 0.349,
    "text: named no page then": 0.037,
    "text: past a limit": 0.167,
    "text: sent again, as old as the route's": 0.015,
    "update_text brought up to date: conflict, edit rewritten": 0.078,
    "update_text brought up to date: over the length cap, gone titles unlinked": 0.083,
    "update_text hash: absent": 1.502,
    "update_text hash: block gone": 1.726,
    "update_text hash: match": 0.483,
    "update_text hash: rewritten": 0.339,
    "update_text hash: stale": 0.332,
    "update_text: current text a rewrite starts from": 0.069,
    "update_text: identical, its links moved": 0.049,
}, "example")
def test_ops() -> None:
    run_state_machine_as_test(OpsMachine, settings=settings(
        max_examples=examples("ops_state"), stateful_step_count=30))


def no_spurious_copy(before: dict[BlockUid, str], after: dict[BlockUid, str],
                     outcome: Outcome) -> None:
    """A batch the model says keeps no text leaves no conflict entry."""
    if not outcome.kept_texts:
        assert after == before


@dataclass(frozen=True)
class Edit:
    """A device's edit of `base`: the token at `dropped` taken out, if any,
    and tokens added at the end."""
    base: str
    sent: str
    dropped: int | None


def kept_links(edit: Edit, was: str, now: str
               ) -> list[tuple[str, str, str]]:
    """For each token of the base its sender kept: as sent, and what it reads
    as in the block before the edit and after."""
    kept, old = edit.base.split(" "), carried(edit.base, was)
    if edit.dropped is not None:
        del kept[edit.dropped], old[edit.dropped]
    return list(zip(kept, old, carried(edit.sent, now)))


def no_link_lost_unseen(edit: Edit, was: str, now: str,
                        after: Collection[str],
                        misread: Collection[str] = ()) -> None:
    """`edit` takes a block from `was` to `now`. A link the block had, which
    the sender did not take out, goes plain or to another title only where
    `was` is kept whole: someone else can have typed it. Or the block has as
    many links to its title as before, the sender's own in place of it.
    `after` has every text kept. With no copy the block read as the edit's
    base did, but for its links and copies.
    Where the sender's own link ends at a page it did not mean (`misread`),
    the other title is that fault, and `PageLinks.judge` says whether it is
    accepted. That excuses no link that goes plain."""
    if now == was or was in after:
        return
    fewer = link_counts(was) - link_counts(now)
    for sent, a, b in kept_links(edit, was, now):
        if (link_counts(a) - link_counts(b)).keys() & fewer:
            assert link_counts(b) and link_counts(sent).keys() & set(
                misread), (edit, was, now)


def no_link_typed_in_place_goes_unseen(
        links: PageLinks, edit: Edit, moments: Collection[int], was: str,
        now: str, after: Collection[str]) -> None:
    """`edit` takes a block from `was` to `now`. Where the block had a link to
    another page than the sender's words there were to at any of `moments`,
    someone typed it since. It goes only where `was` is kept, or where the
    block has as many links to its title as before. A `((ref))` names no page,
    so what its copy links is not judged. Nor is an edit that does not say
    when its device synced, or a draft from before that: two limits of
    docs/architecture/contracts/write-path.md § How old a text is."""
    if now == was or was in after:
        return
    fewer = link_counts(was) - link_counts(now)
    for sent, had in zip(edit.base.split(" "), carried(edit.base, was)):
        meant = {links.meant(name, at)
                 for name in link_counts(sent) for at in moments}
        typed = (link_counts(had).keys() & fewer.keys()) - meant
        assert sent.startswith("((") or not typed, (edit, was, now, typed)


def own_edits_never_conflict(before: dict[BlockUid, str],
                             after: dict[BlockUid, str],
                             edit: Edit, was: str, now: str,
                             reopened: Collection[str] = (),
                             came_back: Collection[str] = (),
                             merged_into: Collection[str] = (),
                             taken_between: Collection[str] = (),
                             came_with_a_copy: Collection[str] = (),
                             taken_since: Collection[str] = (),
                             read_two_ways: Collection[str] = (),
                             dated: bool = True) -> None:
    """`edit` takes a block from `was` to `now`. If nobody typed in it since
    the edit's device last held its text or sent an edit, it leaves no
    conflict copy, under a new header or an old one, but for the cases below.
    A link the block held and the sender kept goes plain in two alone. A copy
    is always of `was`.
    Renames and page deletes since then are no conflict. Stated without the
    model's rules, which could repeat a mistake in the server's, and by the
    links' places, since a count cannot tell a link the sender took out from
    one the edit cost the block.
    A link the edit adds, to a title whose page has left it, can leave a
    needless copy when a page the block linked was merged into the next page
    of that title (`merged_into`), or a copy for a deleted block brought a
    link to that page (`came_with_a_copy`). The server cannot tell the
    block's link from one typed since.
    A draft can be older than the sync its batch names. A title it links that
    opened another page by then, or none (`reopened`), can leave a needless
    copy. One whose page has it again (`came_back`) can go plain. So can one
    of an edit that does not say when its device synced, by a title of
    `read_two_ways`: the block held the same words later than the client,
    for another page.
    Two cases keep a copy wherever the block loses a link, since the server
    cannot tell whose link goes: an edit with such a title, and one with a
    title that no page had at the sync, and one has been renamed to since
    (`taken_since`).
    An edit that takes a link out can leave a needless copy, where a page took
    a title it links between two syncs of the device, each with an edit after
    it (`taken_between`): the server cannot tell whose link goes."""
    copies = [text for uid, text in after.items() if uid not in before]
    kept = kept_links(edit, was, now)
    for sent, a, b in kept:
        if link_counts(a) and not link_counts(b):
            back = link_counts(sent).keys() & came_back
            newer = not dated and link_counts(sent).keys() & read_two_ways
            assert was in copies and (back or newer), (
                edit, was, now, copies)
            event("own edit: a link kept goes plain, " + (
                "its title back" if back else "its text read as newer"))
    if not copies:
        return
    added = " ".join(edit.sent.split(" ")[len(kept):])
    links = link_counts(edit.sent).keys()
    goes = link_counts(was) - link_counts(now)
    took_out = "" if edit.dropped is None else edit.base.split(" ")[
        edit.dropped]
    why = ("a link added by the title of a page merged into"
           if link_counts(added).keys() & merged_into else
           "a link added by the title of a page a copy links"
           if link_counts(added).keys() & came_with_a_copy else
           "a title moved on by the last sync" if links & reopened else
           "a link taken out, a title taken between two syncs"
           if link_counts(took_out) and links & taken_between else
           "a link goes, a title taken since the sync"
           if goes and links & taken_since else
           "a link goes, a title of two pages by two ages"
           if goes and links & read_two_ways else None)
    assert was in copies and why is not None, (edit, was, now)
    event(f"own edit: a needless copy, {why}")


def judge_edit(links: PageLinks, edit: Edit, client: ClientId, alone: bool,
               reads: Collection[int], synced: int,
               before: dict[BlockUid, str], after: dict[BlockUid, str],
               was: str, now: str, dated: bool, device: bool = True
               ) -> None:
    """One edit by a device that read its base at one of the moments `reads`
    of `links`, and last synced at `synced`. `alone`: nobody typed in the
    block since. `dated`: the edit said when its device had synced. Not a
    `device`: nobody can say what its links meant. Call it before `links` has
    seen the edit."""
    names = link_counts(edit.sent)
    no_link_lost_unseen(edit, was, now, after.values(), [
        name for name, end in link_pairs(edit.sent, now)
        if not device
        or any(links.meant(name, at) != end for at in {*reads, synced})])
    if device and dated and not alone and min(reads) >= synced:
        no_link_typed_in_place_goes_unseen(
            links, edit, {*reads, synced}, was, now, after.values())
    if alone:
        own_edits_never_conflict(
            before, after, edit, was, now,
            [n for n in names
             if any(links.reopened(n, read, synced) for read in reads)],
            [n for n in names
             if any(links.came_back(n, read, synced) for read in reads)],
            [n for n in names if links.merged_into(n, synced)],
            [n for n in names
             if links.taken_between(n, edit.base, client, synced)],
            [n for n in names if links.came_with_a_copy(n, synced)],
            [n for n in names
             if links.taken_since(n, edit.base, client, synced, dated)],
            [n for n in names
             if links.read_two_ways(n, edit.base, client, dated)], dated)


# What `typed_back` draws its turns from.
TURNS = ("rename", "delete", "restore", "take name", "type", "rename",
         "restore", "take name", "lend name", "merge", "edit")


def typed_back(data: st.DataObject, kinds: Sequence[str],
               first_turns: Sequence[str], takes_out: int) -> None:
    """One block on Alpha, which links other pages and a block of Beta's,
    while those pages are renamed, merged and deleted, users type a word in
    it or type back any text it has held, and devices send queues of one to
    three edits.
    Two devices read the block and edit it offline, each on one line of
    time. A device can sync again before it sends, and keep its draft, and it
    can leave out its `seen_seq`. A third client hashes its first edit on any
    text the block has held or a client has sent, with any journal head there
    has been as its `seen_seq`, or none. Each later edit of a queue is hashed
    on the one before it. So a walk can start from the current text, meet it
    part-way or never meet it.

    That client can say that it has seen less than it said before, which no
    real one does. The server then reads the words it sent as older than they
    are, so such an edit is compared with the model and not judged.

    One edit in `takes_out` leaves out a token of its base.
    The turns are `first_turns`, then three to seven of `kinds`. Titles are
    drawn from three names, so renames often undo one another.
    Every turn ends with `OpsMachine`'s invariants, and every edit from a
    device that read the block is judged by the pages its links open
    (`PageLinks.judge`)."""
    block = UIDS[0]
    names = [raw_title_of(t) for t in TITLES if t != PAGES[0]]
    word = st.sampled_from(("apple", "river"))
    form = st.sampled_from(("[[{}]]", "#{}"))
    link = st.tuples(form, st.sampled_from(names)).map(
        lambda t: t[0].format(t[1]))
    token = st.one_of(link, link, word, st.just(f"(({COPIED}))"))
    machine = OpsMachine()

    def text_block(uid: BlockUid, page: str, text: str) -> MBlock:
        return MBlock(uid=uid, page=page, parent=None,
                      order_idx=order_idx_of(0), text=text, heading=None,
                      collapsed=False, view_type=None)

    def rename(old: RawTitle, new: RawTitle, merge: bool = False) -> None:
        if machine._rename_page(old, new, merge) == 200:
            links.saw(moved=(old, new))

    def delete(name: RawTitle) -> None:
        if machine._delete_page(name) == 200:
            links.saw(died=name)

    def settle() -> None:
        for check in (machine.model_agrees, machine.deletes_agree,
                      machine.authors_agree, machine.no_text_lost, machine.refs_derived_from_text):
            check()

    try:
        # links to two pages, so that one can take the other's name
        linked = data.draw(st.permutations(names), label="links")[:2]
        first = " ".join([
            *(data.draw(form, label="form").format(title) for title in linked),
            *data.draw(st.lists(token, max_size=1), label="text")])
        within = data.draw(st.one_of(st.just("within"), link), label="within")
        machine.seed([
            text_block(COPIED, PAGES[1], "copied " + data.draw(st.one_of(
                st.just(f"(({WITHIN}))"), link, word), label="copied")),
            text_block(WITHIN, next(t for t in linked if t != PAGES[1]),
                       within),
            text_block(block, PAGES[0], first)])
        assert machine.app is not None
        app = machine.app
        links = PageLinks(app, block)
        links.saw(sent=(first,))
        # texts the block has held, those a device has sent, and the
        # journal's head before each turn
        held, sent, heads = [first], [first], [_head(app)]
        # what a device that went offline at a turn's end holds, and the
        # moment of `links` it is from; from `typed_over` on, nobody has
        # typed in the block since
        offline: list[tuple[str, SyncSeq | None, int]] = [
            (first, heads[0], 0)]
        typed_over = 0
        # a client is one tab: it reads the block again only after its last
        # edit has landed
        last_edit = {CLIENT: 0, OTHER: 0}
        said_seen = NO_SEQ

        def stored_text() -> str:
            with read_db(app.config.db_path) as con:
                [row] = con.select(
                    "SELECT text FROM blocks WHERE uid = ?", (block,))
            return row["text"]

        def push(ops: list[dict], seen_seq: SyncSeq | None,
                 edit: Edit | None = None,
                 alone: bool = False,
                 client: ClientId = CLIENT,
                 asof: int | None = None,
                 reads: Collection[int] = (),
                 base: str | None = None,
                 device: bool = True) -> None:
            before, was = _untracked_texts(app, ""), stored_text()
            taken = None if base is None or asof is None else links.taken_from(
                Draft(client, (base,), asof, asof, len(links.moments),
                      dated=seen_seq is not None))
            outcome = machine._send(ops, seen_seq, client)
            after = _untracked_texts(app, "")
            if edit is not None and asof is not None:
                judge_edit(links, edit, client, alone, reads, asof, before, after,
                           was, stored_text(), seen_seq is not None, device)
            no_spurious_copy(before, after, outcome)
            links.saw(sent=tuple(op["text"] for op in ops), by=client,
                      asof=taken)
            sent.extend(op["text"] for op in ops)

        def judge(edits: list[Edit], client: ClientId, dated: bool,
                  since: int | None, synced: int, until: int) -> None:
            # a base drawn with any `seen_seq` is no device's, so nobody
            # can say what its links meant
            if since is not None:
                draft = Draft(client, tuple(e.base for e in edits), since,
                              synced, until, dated)
                copies = _untracked_texts(app, "").values()
                for name, now in link_pairs(edits[-1].sent, stored_text()):
                    links.judge(name, now, draft, copies)

        turns = data.draw(st.lists(
            st.sampled_from(kinds), min_size=3, max_size=7), label="turns")
        for turn in [*first_turns, *turns, "edit"]:
            live = sorted(machine.model.pages & set(names))
            gone = [t for t in names if t not in live]
            now = machine.model.blocks[block].text
            # mostly a page the block links
            pages = [*(t for t in live if t in link_counts(now)), *live]
            if turn == "rename" and live and gone:
                rename(
                    raw_title_of(data.draw(st.sampled_from(pages),
                                           label="old")),
                    raw_title_of(data.draw(st.sampled_from(gone), label="new")))
            elif turn == "merge" and len(live) > 1:
                target = raw_title_of(data.draw(st.sampled_from(pages),
                                                label="target"))
                source = raw_title_of(data.draw(st.sampled_from(
                    [t for t in pages if t != target]), label="merged"))
                if data.draw(st.booleans(), label="typed back first"):
                    delete(target)
                    push([{"op": "update_text", "uid": block, "text": now}],
                         None)
                rename(source, target, merge=True)
            elif turn == "take name" and len(live) > 1:
                # another page takes the name of one deleted
                taken = data.draw(st.sampled_from(pages), label="taken")
                other = data.draw(st.sampled_from(
                    [t for t in pages if t != taken]), label="renamed")
                delete(raw_title_of(taken))
                if taken not in machine.model.pages:
                    rename(raw_title_of(other), raw_title_of(taken))
            elif turn == "lend name" and len(live) > 1 and gone:
                # a page is renamed, then another takes its name and is
                # deleted under it
                lent = raw_title_of(data.draw(st.sampled_from(pages),
                                              label="lent"))
                borrower = raw_title_of(data.draw(st.sampled_from(
                    [t for t in pages if t != lent]), label="borrower"))
                rename(lent, raw_title_of(data.draw(
                    st.sampled_from(gone), label="new")))
                rename(borrower, lent)
                delete(lent)
            elif turn == "restore" and live:
                # a delete undone by typing the text back, then maybe a
                # rename
                page = raw_title_of(data.draw(st.sampled_from(pages),
                                              label="restored"))
                delete(page)
                push([{"op": "update_text", "uid": block, "text": now}], None)
                if (gone and page in machine.model.pages
                        and data.draw(st.booleans(), label="then renamed")):
                    rename(page, raw_title_of(data.draw(
                        st.sampled_from(gone), label="new")))
            elif turn == "delete" and live:
                delete(raw_title_of(
                    data.draw(st.sampled_from(pages), label="delete")))
            elif turn == "type":
                text = data.draw(st.just(f"{now} river") | st.sampled_from(
                    [t for t in held if t != now] or held), label="typed")
                push([{"op": "update_text", "uid": block, "text": text}], None)
            elif turn == "edit":
                client = data.draw(st.sampled_from(
                    (CLIENT, OTHER, NO_DEVICE)), label="client")
                device = None if client == NO_DEVICE else data.draw(
                    st.integers(last_edit[client], len(offline) - 1),
                    label="offline since")
                if device is not None:
                    last_edit[client] = len(offline)
                base, seen, since = (
                    offline[device] if device is not None else (
                        *data.draw(st.tuples(
                            st.sampled_from(sorted({*held, *sent})),
                            st.sampled_from([None, *heads])),
                            label="base, seen"), None))
                # it can have synced since, and kept what it was typing
                if device is not None and data.draw(
                        st.integers(0, 2), label="synced since") == 2:
                    _, seen, _ = data.draw(st.sampled_from(offline[device:]),
                                           label="synced")
                asof = next((at for _, head, at in offline if head == seen), 0)
                falls = device is None and seen is not None and seen < said_seen
                if device is None and seen is not None:
                    said_seen = max(said_seen, seen)
                current = device is not None and device >= typed_over
                if device is not None and data.draw(
                        st.integers(0, 4), label="says when it synced") == 4:
                    seen = None
                # titles the text does not link that a page has left or
                # taken since: a link to one is as new as the edit
                known = links.moments[asof].opens.keys()
                moves = [m.moved for m in links.moments[asof + 1:] if m.moved]
                missed = [] if since is None else sorted(
                    ({old for old, _ in moves} & known
                     | {new for _, new in moves} - known)
                    & set(names) - link_counts(base).keys())
                missed_link = st.tuples(
                    form, st.sampled_from(missed or names)).map(
                        lambda t: t[0].format(t[1]))
                ops: list[dict] = []
                edits: list[Edit] = []
                adds_missed = bool(missed) and data.draw(
                    st.integers(0, 2), label="adds a missed one") > 0
                for _ in range(data.draw(st.integers(1, 3), label="queue")):
                    kept = base.split(" ")
                    dropped = None
                    if data.draw(st.integers(1, takes_out),
                                 label="drop one") == takes_out:
                        dropped = data.draw(st.integers(0, len(kept) - 1))
                        kept.pop(dropped)
                    text = " ".join([*kept, *data.draw(
                        st.lists(missed_link, min_size=1, max_size=1)
                        if adds_missed and not edits
                        else st.just([]) | st.lists(token, max_size=2),
                        label="add")])
                    ops.append({"op": "update_text", "uid": block,
                                "text": text,
                                "base_text_hash": text_hash(base)})
                    edits.append(Edit(base, text, dropped))
                    base = text
                until = len(links.moments)
                # when the sender read the block: for one that is no
                # device, any time the block had the text before its sync,
                # unless it had it then too
                held_at = [at for at, m in enumerate(links.moments[:asof + 1])
                           if m.text == edits[0].base]
                reads = ([since] if since is not None else
                         [] if asof in held_at else held_at)
                together = data.draw(st.sampled_from((False, False, True)),
                                     label="one batch")
                if together:
                    push(ops, seen, client=client, asof=asof,
                         base=edits[0].base)
                    judge(edits, client, seen is not None, since, asof,
                          until)
                else:
                    for i, op in enumerate(ops):
                        push([op], seen,
                             edit=None if falls else edits[i],
                             alone=current or i > 0,
                             client=client, asof=asof, reads=reads,
                             base=edits[i].base, device=since is not None)
                        judge(edits[:i + 1], client, seen is not None, since,
                              asof, until)
                        settle()
            settle()
            if turn in ("type", "restore", "merge", "edit"):
                typed_over = len(offline)
            now = machine.model.blocks[block].text
            if now not in held:
                held.append(now)
            heads.append(_head(app))
            offline.append((now, heads[-1], len(links.moments) - 1))
    finally:
        machine.teardown()


# Floors: half the lowest share over 69 unseeded merge runs, 2026-12-31.
# No floor, under ten events in some run:
#   "page links: a later edit of a queue, its text sent again by another client"
#   "page links: a later edit of a queue, read as of the last sync"
#   "page links: added to a title that had moved on, follows the old page"
#   "page links: follows the page of the same text before"
#   "page links: follows the page of the same text since"
#   "page links: moved as far as the block's rewrites say"
#   "page links: stays as of the last sync, the block typed over"
#   "text: a link that may be typed back is kept"
#   "text: a link typed back where a copy had one is kept"
#   "text: a link typed in place of another is kept"
#   "text: sent again, from later"
#   "update_text brought up to date: clean"
#   "update_text brought up to date: conflict"
#   "update_text brought up to date: identical"
#   "update_text: identical, its links moved"
@merge_floors({
    "batch: records a rewrite": 0.385,
    "batch: stale": 0.405,
    "delete page: 200": 0.81,
    "kept texts": 0.144,
    "merge page: 200": 0.081,
    "page links: opens the page meant": 1.026,
    "rename page: 200": 0.697,
    "status: 200": 1.38,
    "text: a link added after a rename": 0.006,
    "text: a link typed back is kept": 0.049,
    "text: a rename after a user typed over the block": 0.047,
    "text: named no page then": 0.057,
    "text: sent again, as old as the route's": 0.06,
    "update_text brought up to date: clean, edit rewritten": 0.124,
    "update_text brought up to date: conflict, edit rewritten": 0.07,
    "update_text brought up to date: ends part-way, at the current text": 0.054,
    "update_text brought up to date: identical, edit rewritten": 0.187,
    "update_text hash: absent": 0.47,
    "update_text hash: match": 0.386,
    "update_text hash: rewritten": 0.443,
    "update_text hash: stale": 0.03,
    "update_text: current text a rewrite starts from": 0.05,
}, "example")
def test_typed_back() -> None:
    settings(max_examples=examples("typed_back"))(
        given(st.data(), st.just(TURNS), st.just(()), st.just(4))(
            typed_back))()


# Floors: half the lowest share over 40 unseeded merge runs, 2027-01-01, of
# what `test_typed_back` reaches less often or not at all.
@merge_floors({
    "kept texts": 1.309,
    "text: a link typed back is kept": 0.236,
    "text: a link typed in place of another is kept": 0.015,
    "update_text brought up to date: conflict, edit rewritten": 0.485,
}, "example")
def test_typed_in_place() -> None:
    """`typed_back` where a link has been typed over one whose page a rename
    or delete took. Drawn freely, an edit seldom then takes that link out."""
    settings(max_examples=examples("typed_in_place"))(
        given(st.data(), st.just(("edit",)), st.sampled_from(
            (("rename", "restore"), ("delete", "restore"))),
            st.just(2))(typed_back))()
