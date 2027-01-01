"""The work one `/api/ops` batch does under the write lock to bring its
texts up to date is bounded however many ops it holds.

The sent op can be a few characters while the copies and titles its walk
and the events give it are a megabyte, so a batch of 500 such ops would do
work set by the server's history, not by the request. Each op's landing is
charged to the batch's `MAX_BATCH_REPLAY_WORK`: the rows its walk reads,
each pass over a text, each text it builds, the block's text where a link
typed back is looked for, and the rows the op records. Past the budget a
batch's remaining texts keep their words with the links that moved made
plain."""
from __future__ import annotations

import time
from collections.abc import Sequence

import pytest
from replay_cases import (NO_BOUND, classify, deleted, renamed, step_row,
                          store_rewrites)
from scaling import loop_steps
from test_text_limits_rewrites import _scalar, _seed, _text

from pkm import refs, spans, text_limits, unlink
from pkm.contracts.ops import (MAX_BLOCK_TEXT_CHARS, BlockUid, RewriteKind,
                               Sha256Hex, SyncSeq, text_hash)
from pkm.refs import normalize_title
from pkm.server import (link_moves, ops_apply, ops_core, replay_core,
                        rewrite_log)
from pkm.server.page_events import PageEvent
from pkm.server.replay_core import (MAX_BATCH_REPLAY_WORK,
                                    MAX_REPLAYED_REWRITES, ROW_CHARS)
from pkm.server.db import open_db
from pkm.test_data.ids import (batch_id_of, client_id_of, order_idx_of,
                               seq_of, uid_of)

MODULES = (unlink, refs, spans, ops_core, replay_core, link_moves,
           text_limits)
SRC = uid_of("rbw_src_001")
COPY = uid_of("rbw_copy_01")
SENT = f"(({COPY})) [[T]] edited offline"
# 20 characters with one link: long texts whose links are few enough to
# count each step of.
_SPARSE = "[[a]]" + "x" * 15
_batch_counter = 0


def _post(client, ops: Sequence[object], seen_seq: SyncSeq | None = None):
    global _batch_counter
    _batch_counter += 1
    return client.post("/api/ops", json={
        "client_id": client_id_of("replaywork"),
        "batch_id": batch_id_of(f"rbw_{_batch_counter:08d}"),
        "ops": ops, "seen_seq": seen_seq})


def _hashes(original: str, steps: int) -> list[Sha256Hex]:
    return [text_hash(original)] + [
        text_hash(f"after step {i}") for i in range(steps)]


def _history(config, copy: str, steps: int, uid: BlockUid = SRC) -> str:
    """`uid` on page Src, and the rows of `steps` page deletes, the first of
    `T`, each of which put a copy in for `((COPY))`. Only the first copy
    goes into an edit, and every one is read. Returns the text the first
    delete started from, the base a stale edit names."""
    original = f"(({COPY})) [[T]]"
    _seed(config, [(uid, "Src", "current")])
    hashes = _hashes(original, steps)
    store_rewrites(config, [
        (uid, step_row(hashes[i], hashes[i + 1], i, i + 1, old, new, kind))
        for i in range(steps)
        for kind, old, new in (("unlink", "T", ""),
                               ("inline", COPY, f"{copy}{i}"))],
        [deleted(1, "T")])
    return original


def _stale_edit(original: str, uid: BlockUid = SRC) -> dict[str, object]:
    return {"op": "update_text", "uid": uid, "text": SENT,
            "base_text_hash": text_hash(original)}


def test_an_edit_pays_for_its_replay_once(client, seeded_config):
    # The classification brings the text up to date, and the rows the op
    # records take that text as they find it, so the route costs about one
    # landing.
    original = _history(seeded_config, "[[a]] " * 30_000, 1)
    con = open_db(seeded_config.db_path)
    try:
        read = rewrite_log.rewrites_within(
            con, SRC, text_hash(original), MAX_BATCH_REPLAY_WORK)
    finally:
        con.close()
    assert read is not None
    once = loop_steps(MODULES, lambda: classify(
        SENT, text_hash(original), "current", read[0], normalize_title))
    got = []
    route = loop_steps(MODULES, lambda: got.append(
        _post(client, [_stale_edit(original)])))
    assert got[0].status_code == 200, got[0].text[:300]
    assert got[0].json()["skipped"] == []
    assert route < 1.6 * once, (once, route)


@pytest.mark.parametrize("blocks", ["one", "each"])
def test_a_batch_stops_replaying_at_its_work_budget(
        client, seeded_config, blocks):
    # Each op puts in a copy of about 400,000 characters. Past the batch's
    # budget the rest keep their ref, so four times the ops cost about the
    # same work, not four times it. On one block the first edit conflicts
    # and the rest are identical to what it left; on a block each, never
    # edited before, every edit conflicts, and reads its own rows.
    uids = [uid_of(f"rbw_blk_{i:03d}") for i in range(20)] \
        if blocks == "each" else [SRC] * 20
    originals = {uid: _history(seeded_config, _SPARSE * 20_000, 3, uid)
                 for uid in dict.fromkeys(uids)}

    def run(first: int, ops: int) -> tuple[int, list[str]]:
        got = []
        work = loop_steps(MODULES, lambda: got.append(
            _post(client, [_stale_edit(originals[uid], uid)
                           for uid in uids[first:first + ops]])))
        assert got[0].status_code == 200, got[0].text[:300]
        return work, [s["reason"] for s in got[0].json()["skipped"]]

    (small, _), (large, skipped) = run(0, 4), run(4, 16)
    assert large < 2 * small, (small, large)
    assert skipped.count("text_limit") > 8


def test_once_the_budget_runs_out_later_edits_splice_nothing(
        client, seeded_config):
    # Eight edits, each with a copy of about 350,000 characters, take the
    # budget. The one that runs it out spends the rest, so later ones stop
    # before reading or splicing theirs: forty edits cost what eight do.
    copy = _SPARSE * 17_500
    uids = [uid_of(f"rbw_deep_{i:03d}") for i in range(48)]
    originals = {uid: _history(seeded_config, copy, 1, uid) for uid in uids}

    def run(first: int, ops: int) -> tuple[int, list[str]]:
        got = []
        work = loop_steps(MODULES, lambda: got.append(
            _post(client, [_stale_edit(originals[uid], uid)
                           for uid in uids[first:first + ops]])))
        assert got[0].status_code == 200, got[0].text[:300]
        return work, [s["reason"] for s in got[0].json()["skipped"]]

    (small, _), (large, skipped) = run(0, 8), run(8, 40)
    # the 32 more edits, together, cost under a quarter of one landing
    assert large - small < small / 8 / 4, (small, large)
    assert skipped.count("text_limit") >= 32


def test_the_reviewed_batch_lands_every_op_in_bounded_time(
        client, seeded_config):
    # The review's shape: 500 tiny stale edits, each walking ten steps with
    # a copy of 900,000 characters nested two deep. Reading the rows leaves
    # enough of the budget to put one in, once. Every other op lands, with
    # its ref and its gone link plain, under today's conflict header.
    copy = ("[[[[a]]]]" + "x" * 991) * 900
    assert refs.link_nesting_depth(copy) * len(copy) <= \
        text_limits.MAX_UNLINK_WORK
    original = _history(seeded_config, copy, MAX_REPLAYED_REWRITES)
    started = time.perf_counter()
    r = _post(client, [_stale_edit(original)] * 500)
    elapsed = time.perf_counter() - started
    assert r.status_code == 200, r.text[:300]
    reasons = [s["reason"] for s in r.json()["skipped"]]
    assert reasons == ["text_limit"] * 499
    assert _text(seeded_config, SRC) == f"{copy}0 T edited offline"
    assert _scalar(seeded_config, "SELECT count(*) AS n FROM blocks"
                   " WHERE text = ?", (f"(({COPY})) T edited offline",)) == 499
    # generous: about 1 s here. The splices past the budget run in C, so
    # this is wall clock, not loop steps: splicing each op's megabyte
    # before judging the budget took about 55 s.
    assert elapsed < 20, elapsed


_RENAMED = "[[A]] " * 1_000
_NAMES = ["A", *(f"r{i:02d}" + "t" * 987
                 for i in range(MAX_REPLAYED_REWRITES))]


def _renames() -> list[PageEvent]:
    return [renamed(i + 1, old, new)
            for i, (old, new) in enumerate(zip(_NAMES, _NAMES[1:]))]


def _retitle_history(config, uid: BlockUid) -> None:
    """`uid` on page Src, and the rows of `_renames`: the text they make of
    `_RENAMED`, an edit of 6,000 characters, is 995,000 long, under the
    cap."""
    _seed(config, [(uid, "Src", "current")])
    hashes = _hashes(_RENAMED, MAX_REPLAYED_REWRITES)
    store_rewrites(config, [
        (uid, step_row(hashes[i], hashes[i + 1], i, i + 1, old, new))
        for i, (old, new) in enumerate(zip(_NAMES, _NAMES[1:]))])


def test_a_batch_of_renamed_edits_stops_at_its_work_budget(
        client, seeded_config):
    # A rename puts no copy in, but a longer title grows each link, so each
    # small edit makes a megabyte. That is charged to the batch's budget
    # like an unlink: four times the ops cost about the same work, and the
    # links of the edits past it are plain.
    uids = [uid_of(f"rbw_ren_{i:03d}") for i in range(100)]
    for uid in uids:
        _retitle_history(seeded_config, uid)
    store_rewrites(seeded_config, [], _renames())

    def run(first: int, ops: int) -> tuple[int, list[str]]:
        got = []
        work = loop_steps(MODULES, lambda: got.append(_post(client, [
            {"op": "update_text", "uid": uid, "text": _RENAMED,
             "base_text_hash": text_hash(_RENAMED)}
            for uid in uids[first:first + ops]])))
        assert got[0].status_code == 200, got[0].text[:300]
        return work, [s["reason"] for s in got[0].json()["skipped"]]

    (small, _), (large, skipped) = run(0, 20), run(20, 80)
    assert large < 2 * small, (small, large)
    assert skipped.count("text_limit") > 60


def _charged(text: str, rows: list[replay_core.BlockRewrite],
             allowance: int = NO_BOUND, current: str = "current"
             ) -> tuple[str, str, int]:
    """How the edit `text`, made on "a", lands on a block holding `current`,
    and what it is charged."""
    outcome = classify(text, text_hash("a"), current, rows, normalize_title,
                       allowance=allowance)
    return outcome.kind, outcome.text, outcome.reads


def _pays(text: str, rows: list[replay_core.BlockRewrite], charge: int,
          current: str = "current") -> str:
    """The text it lands as, charged `charge` exactly: that much pays for
    it, and with less it stops and spends all there was."""
    kind, landed, reads = _charged(text, rows, current=current)
    assert kind != "over_limit"
    assert reads == charge
    assert _charged(text, rows, charge, current) == (kind, landed, charge)
    for less in (charge - 1, charge // 2, 0):
        stopped, _, spent = _charged(text, rows, less, current)
        assert (stopped, spent) == ("over_limit", less)
    return landed


def _step(*rows: tuple[RewriteKind, str, str]) -> list[replay_core.BlockRewrite]:
    """The rows `(kind, old, new)` of one step from "a" to "b"."""
    return [step_row(text_hash("a"), text_hash("b"), 0, 1, old, new, kind)
            for kind, old, new in rows]


def test_a_rename_step_is_charged_what_it_scans_and_splices():
    # The text it scans, the text it builds and the row it leaves. A title
    # renamed and then deleted is charged the unlink's passes, each over the
    # longest the text gets.
    text = "[[A]] " * 10
    renames = _step(("retitle", "A", "Bbbbbbbbbb"))
    landed = "[[Bbbbbbbbbb]] " * 10
    assert _pays(text, renames, len(text) + len(landed) + ROW_CHARS) == landed
    # newest first
    both = _step(("unlink", "Bbbbbbbbbb", ""), ("retitle", "A", "Bbbbbbbbbb"))
    plain = "Bbbbbbbbbb " * 10
    assert _pays(text, both, unlink.unlink_passes(text) * len(plain)
                 + ROW_CHARS) == plain


def test_a_block_read_for_a_link_typed_back_is_charged_its_length():
    # The walk ends at the block's text, and a title of the edit moved, so
    # the whole of that text is read. It can be a megabyte under a tiny edit.
    current = "[[Bb]] " + "x" * 5_000
    rows = [step_row(text_hash("a"), text_hash(current), 0, 1, "A", "Bb")]
    landing = len("[[A]] y") + len("[[Bb]] y") + ROW_CHARS
    assert _pays("[[A]] y", rows, landing + len(current), current) \
        == "[[Bb]] y"
    # and so it is with a step in the walk and no title of the edit moved
    assert _pays("y", rows, len(current), current) == "y"
    # past a walk that ends elsewhere, or with nothing to lose, it is not
    assert _charged("[[A]] y", rows, landing)[0] == "conflict"
    assert _charged("[[A]] " + "x" * 5_000, rows, current=current) == (
        "identical", current, len(current) * 2 - 1 + ROW_CHARS)


def test_a_batch_pays_for_the_blocks_it_reads_for_a_link_typed_back(
        client, seeded_config):
    # Tiny edits of blocks of 900,000 characters. The budget reads seventeen,
    # and the rest keep the block's text and land with their link plain.
    size, ops = 900_000, 30
    current = "[[Bb]] " + "x" * size
    uids = [uid_of(f"rbw_big_{i:03d}") for i in range(ops)]
    _seed(seeded_config, [(uid, "Src", current) for uid in uids])
    store_rewrites(seeded_config, [
        (uid, step_row(text_hash("a"), text_hash(current), 0, 1, "A", "Bb"))
        for uid in uids], [renamed(1, "A", "Bb")])
    r = _post(client, [{"op": "update_text", "uid": uid, "text": "[[A]] y",
                        "base_text_hash": text_hash("a")} for uid in uids])
    assert r.status_code == 200, r.text[:300]
    paid = MAX_BATCH_REPLAY_WORK // size
    assert [s["index"] for s in r.json()["skipped"]] == list(range(paid, ops))
    assert _text(seeded_config, uids[paid - 1]) == "[[Bb]] y"
    assert _text(seeded_config, uids[paid]) == current
    assert _scalar(seeded_config, "SELECT count(*) AS n FROM blocks"
                   " WHERE text = 'A y'") == ops - paid


@pytest.mark.parametrize("shape", ["create", "hashless", "gone block"])
def test_creates_and_edits_with_no_hash_pay_and_are_never_refused(
        client, seeded_config, shape):
    # Each links a page renamed to a long title a thousand times, so it
    # makes a megabyte. Past the budget they are written all the same.
    ops = 40
    uids = [uid_of(f"rbw_new_{i:03d}") for i in range(ops)]
    _seed(seeded_config, [(uid, "Src", "current") for uid in uids]
          if shape == "hashless" else [], pages=("Src",))
    store_rewrites(seeded_config, [], _renames())

    def op(i: int) -> dict[str, object]:
        if shape == "create":
            return {"op": "create", "uid": uids[i], "page_title": "Src",
                    "parent_uid": None, "order_idx": order_idx_of(i), "text": _RENAMED}
        return {"op": "update_text", "uid": uids[i], "text": _RENAMED}

    r = _post(client, [op(i) for i in range(ops)], seen_seq=seq_of(0))
    assert r.status_code == 200, r.text[:300]
    assert {s["reason"] for s in r.json()["skipped"]} == (
        {"block_not_found"} if shape == "gone block" else set())

    def stored(text: str) -> object:
        return _scalar(seeded_config, "SELECT count(*) AS n FROM blocks"
                       " WHERE text = ?", (text,))

    paid = MAX_BATCH_REPLAY_WORK // (
        len(_RENAMED) + 1_000 * 995 + ROW_CHARS)
    assert stored(f"[[{_NAMES[-1]}]] " * 1_000) == paid
    assert stored("A " * 1_000) == ops - paid


def test_once_renames_run_the_budget_out_later_renames_land_as_sent(
        client, seeded_config, monkeypatch):
    # The first edit's renames stop with part of the budget left; that
    # spends it, so the small renames after it, each of which would fit in
    # what was left, have their links made plain.
    monkeypatch.setattr(ops_apply, "MAX_BATCH_REPLAY_WORK", 900_000)
    big = uid_of("rbw_ren_big")
    _retitle_history(seeded_config, big)
    small = [uid_of(f"rbw_ren_s{i:02d}") for i in range(10)]
    _seed(seeded_config, [(uid, "Src", "current") for uid in small])
    text = "[[A]] " * 20
    store_rewrites(seeded_config, [
        (uid, step_row(text_hash(text), text_hash("renamed"), 0, 1, "A"))
        for uid in small], _renames())
    r = _post(client, [
        {"op": "update_text", "uid": big, "text": _RENAMED,
         "base_text_hash": text_hash(_RENAMED)},
        *({"op": "update_text", "uid": uid, "text": text,
           "base_text_hash": text_hash(text)} for uid in small)])
    assert r.status_code == 200, r.text[:300]
    skipped = {s["index"]: s["reason"] for s in r.json()["skipped"]}
    assert skipped == {i: "text_limit" for i in range(11)}


def test_an_edit_of_the_current_text_spends_none_of_the_budget(
        client, seeded_config, monkeypatch):
    # The block was typed back to a text that many rows start from. Its
    # edit takes none of them, so reading them would only take the budget
    # the batch's stale edit needs.
    current, stale = uid_of("rbw_now_001"), uid_of("rbw_old_001")
    _seed(seeded_config, [(current, "Src", "[[A]]"), (stale, "Src", "[[B]]")])
    store_rewrites(seeded_config, [
        *((current, step_row(text_hash("[[A]]"), text_hash(f"after {i}"),
                             0, 1, "A", "B")) for i in range(50)),
        (stale, step_row(text_hash("[[A]]"), text_hash("[[B]]"), 0, 1,
                         "A", "B"))], [renamed(1, "A", "B")])
    monkeypatch.setattr(ops_apply, "MAX_BATCH_REPLAY_WORK",
                        10 * replay_core.ROW_CHARS)

    r = _post(client, [
        {"op": "update_text", "uid": uid, "text": "[[A]] x",
         "base_text_hash": text_hash("[[A]]")} for uid in (current, stale)])

    assert r.status_code == 200, r.text
    assert r.json()["skipped"] == []
    assert _text(seeded_config, current) == "[[A]] x"
    assert _text(seeded_config, stale) == "[[B]] x"


def test_a_replay_reads_no_rows_past_the_current_text(
        client, seeded_config, monkeypatch):
    # One row leads from the edit's base to the current text, and many lead
    # on from there. The walk ends at the current text, so it neither reads
    # nor pays for those.
    uid = uid_of("rbw_mid_001")
    _seed(seeded_config, [(uid, "Src", "[[B]]")])
    store_rewrites(seeded_config, [
        (uid, step_row(text_hash("[[A]]"), text_hash("[[B]]"), 0, 1,
                       "A", "B")),
        *((uid, step_row(text_hash("[[B]]"), text_hash(f"after {i}"), 1, 2,
                         "A", "B")) for i in range(50))],
        [renamed(1, "A", "B")])
    monkeypatch.setattr(ops_apply, "MAX_BATCH_REPLAY_WORK",
                        10 * replay_core.ROW_CHARS)

    r = _post(client, [{"op": "update_text", "uid": uid, "text": "[[A]] x",
                        "base_text_hash": text_hash("[[A]]")}])

    assert r.status_code == 200, r.text
    assert r.json()["skipped"] == []
    assert _text(seeded_config, uid) == "[[B]] x"


def test_the_stale_titles_cost_one_pass_however_many_were_deleted(
        client, seeded_config):
    # Finding the deleted titles a text links took one unlink of it per
    # title deleted since the batch's `seen_seq`, which the client picks:
    # twenty titles cost twenty unlinks of a megabyte. One pass now finds
    # them all.
    text = "[[gone0]] " + "[[x]] " * 30_000
    _seed(seeded_config, [], pages=("Src",))

    def delete(titles: range) -> None:
        con = open_db(seeded_config.db_path)
        try:
            for i in titles:
                con.execute("INSERT INTO page_deletions(title, seq,"
                            " deleted_at) VALUES (?, ?, 0)",
                            (f"gone{i}", i + 1))
            con.commit()
        finally:
            con.close()

    def run(k: int) -> int:
        got = []
        work = loop_steps(MODULES, lambda: got.append(client.post(
            "/api/ops", json={
                "client_id": client_id_of("replaywork"),
                "batch_id": batch_id_of(f"rbw_stale_{k:04d}"),
                "seen_seq": seq_of(0),
                "ops": [{"op": "create", "uid": uid_of(f"rbw_stl_{k:03d}"),
                         "page_title": "Src", "parent_uid": None,
                         "order_idx": order_idx_of(k), "text": text}]})))
        assert got[0].status_code == 200, got[0].text[:300]
        return work

    delete(range(1))
    small = run(1)
    delete(range(1, 20))
    large = run(20)
    assert _scalar(seeded_config, "SELECT count(*) AS n FROM blocks"
                   " WHERE text LIKE 'gone0 [[x]]%'") == 2
    assert large < 1.5 * small, (small, large)


def test_a_stale_edit_costs_its_own_links_however_many_were_deleted(
        client, seeded_config):
    # Each op looks up the titles its own text links, and does not go
    # through every title deleted since the batch's `seen_seq`.
    _seed(seeded_config, [], pages=("Src",))

    def delete(titles: range) -> None:
        con = open_db(seeded_config.db_path)
        try:
            con.executemany(
                "INSERT INTO page_deletions(title, seq, deleted_at)"
                " VALUES (?, ?, 0)", ((f"gone{i}", i + 1) for i in titles))
            con.commit()
        finally:
            con.close()

    def run(k: int) -> int:
        got = []
        work = loop_steps(MODULES, lambda: got.append(client.post(
            "/api/ops", json={
                "client_id": client_id_of("replaywork"),
                "batch_id": batch_id_of(f"rbw_many_{k:04d}"),
                "seen_seq": seq_of(0),
                "ops": [{"op": "create",
                         "uid": uid_of(f"rbw_mny_{k:03d}_{i:02d}"),
                         "page_title": "Src", "parent_uid": None,
                         "order_idx": order_idx_of(i),
                         "text": "[[gone0]] y"} for i in range(20)]})))
        assert got[0].status_code == 200, got[0].text[:300]
        return work

    delete(range(1))
    small = run(1)
    delete(range(1, 20_000))
    large = run(2)
    assert _scalar(seeded_config, "SELECT count(*) AS n FROM blocks"
                   " WHERE text = 'gone0 y'") == 40
    assert large < 1.5 * small, (small, large)


_COPY_UID = uid_of("rbw_copy_02")


def _over_limit_batch(text: str, rows: tuple[replay_core.BlockRewrite, ...],
                      ops: int) -> int:
    """Loop steps of `ops` copies of one stale edit, the batch's budget
    threaded through them as `apply_batch` threads it. Each lands
    `over_limit`, and the budget never goes below 0."""
    def run() -> None:
        allowance = replay_core.MAX_BATCH_REPLAY_WORK
        for _ in range(ops):
            outcome = classify(
                text, text_hash(text), "current", rows, normalize_title,
                allowance=allowance)
            assert outcome.kind == "over_limit"
            allowance -= outcome.reads
            assert allowance >= 0
    return loop_steps(MODULES, run)


def test_a_step_refused_its_unlink_pays_for_the_splice_it_measured():
    # The copy nests the sent link one level deeper, past the unlink's
    # work limit, so the edit is refused after splicing the copy in and
    # measuring its depth. That work is charged, or every op in a batch
    # would do it again.
    copy = ("[[[[a]]]]" + "x" * 91) * 7_000
    text = f"[[x (({_COPY_UID}))]]"
    rows = (step_row(text_hash(text), text_hash("after"), 0, 1, _COPY_UID,
                     copy, "inline"),)
    small, large = _over_limit_batch(text, rows, 8), \
        _over_limit_batch(text, rows, 32)
    assert large < 2 * small, (small, large)


def test_a_rename_then_a_copy_too_long_pays_for_the_rename(monkeypatch):
    # The text's links take a long title, and then the copy would carry the
    # text past the cap. The rename is charged though it is dropped, or
    # every op would build the megabyte again. Loop steps see the scan of
    # each op's own links alike either way; the megabyte is built in C, so
    # the count is the characters spliced.
    text = "[[A]] " * 1_000 + f"(({_COPY_UID}))"
    hashes = (text_hash(text), text_hash("after"))
    rows = (step_row(*hashes, 0, 1, "A", "t" * 990),
            step_row(*hashes, 0, 1, _COPY_UID, "c" * 10_000, "inline"))
    built = [0]

    def counted(text: str, found: list[spans.Span]) -> str:
        out = spans.splice(text, found)
        built[0] += len(out)
        return out

    monkeypatch.setattr(link_moves, "splice", counted)
    monkeypatch.setattr(replay_core, "splice", counted)

    def chars(ops: int) -> int:
        built[0] = 0
        _over_limit_batch(text, rows, ops)
        return built[0]

    small, large = chars(8), chars(32)
    assert small > 0
    assert large < 2 * small, (small, large)


def _stops(text: str, rows: list[replay_core.BlockRewrite],
           charge: int) -> None:
    """The edit stops at a limit, charged for what it scanned and built
    before; given less than that, it spends exactly what it was given."""
    kind, _, reads = _charged(text, rows)
    assert (kind, reads) == ("over_limit", charge)
    for allowance in (5, charge - 1):
        kind, _, reads = _charged(text, rows, allowance)
        assert (kind, reads) == ("over_limit", allowance)


def test_every_exit_of_a_step_charges_what_it_scanned_or_built():
    # A rename over the cap scanned the text; a copy over the cap after a
    # rename read the renamed text too, and the copy; a refused unlink
    # spliced and measured.
    renaming = ("retitle", "A", "t" * 990)
    long_text = "[[A]] " * 2_000
    _stops(long_text, _step(renaming), len(long_text))

    text = "[[A]] " * 1_000 + f"(({_COPY_UID}))"
    copy = "c" * 10_000
    moved = 1_000 * 995 + len(f"(({_COPY_UID}))")
    assert moved < MAX_BLOCK_TEXT_CHARS < moved + len(copy)
    _stops(text, _step(renaming, ("inline", _COPY_UID, copy)),
           len(text) + moved + 3 * moved + 2 * len(": " + copy))

    copy = "[[[[a]]]] " * 70_000
    refused = f"[[x (({_COPY_UID}))]]"
    spliced = f"[[x {copy}]]"
    assert text_limits.unlink_refused(refused, spliced)
    filled = 3 * len(refused) + 2 * len(": " + copy) + 3 * len(spliced)
    _stops(refused, _step(("inline", _COPY_UID, copy)), filled)
    _stops(f"[[A]] {refused}",
           _step(("retitle", "A", "Bb"), ("inline", _COPY_UID, copy)),
           len(f"[[A]] {refused}") + len(f"[[Bb]] {refused}")
           + filled + 6 * len("[[Bb]] "))
