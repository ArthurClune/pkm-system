"""batch_id dedup: a committed-but-unacknowledged batch retried by the
durable client queue must not double-apply (docs/architecture/write-path.md
§ Planning, Idempotency)."""
import json
from pathlib import Path
from typing import assert_type, get_args

import pytest
from pydantic import BaseModel, TypeAdapter

from pkm.contracts.ops import (BlockOp, CreateOp, DeleteOp, OpBatch, SetCollapsedOp,
                               Sha256Hex, SyncSeq, UpdateTextOp, subtree_hash,
                               text_hash)
from pkm.server.db import open_db
from pkm.server.ops_hash import (_canonical_op, _canonical_replay_op, batch_replay_hash,
                                 batch_request_hash)
from pkm.test_data.ids import (batch_id_of, client_id_of, malformed_uid, order_idx_of, raw_title_of,
                               seq_of, sha_of, uid_of)

_BLOCK_OP: TypeAdapter[BlockOp] = TypeAdapter(BlockOp)

CASES = json.loads(
    (Path(__file__).parents[2] / "shared" / "fixtures" / "ops_acks.json")
    .read_text())["cases"]

BATCH = {
    "client_id": "c1",
    "batch_id": "batch-0001-aaaa",
    "ops": [{"op": "create", "uid": "uid_idem1", "page_title": "AI",
             "parent_uid": None, "order_idx": 0, "text": "queued offline"}],
}


def test_hash_fields_are_sha256hex():
    """A hash and a text are both str, so nothing but a distinct type stops
    a caller passing text where a hash belongs. pyrefly checks the
    assert_type call statically; the annotation check is the same guarantee
    read back at runtime."""
    assert_type(text_hash("x"), Sha256Hex)
    assert (UpdateTextOp.model_fields["base_text_hash"].annotation
            == Sha256Hex | None)


def test_replay_returns_stored_ack_and_applies_nothing(client):
    r1 = client.post("/api/ops", json=BATCH)
    assert r1.status_code == 200
    r2 = client.post("/api/ops", json=BATCH)  # retry after lost ack
    assert r2.status_code == 200
    assert r2.json() == r1.json()
    # the create ran once: a second application would 400 (uid exists),
    # and the block must exist exactly once
    page = client.get("/api/page/AI").json()
    uids = [b["uid"] for b in page["blocks"]]
    assert uids.count("uid_idem1") == 1


def test_same_batch_id_different_ops_is_rejected(client):
    r1 = client.post("/api/ops", json=BATCH)
    assert r1.status_code == 200
    evil = dict(BATCH, ops=[{"op": "update_text", "uid": "uid_b1",
                             "text": "different payload"}])
    r2 = client.post("/api/ops", json=evil)
    assert r2.status_code == 409


@pytest.mark.parametrize("i,case", list(enumerate(CASES)),
                         ids=[c["name"] for c in CASES])
def test_stored_ack_replays_through_the_model_as_the_fixture_wire(client, i,
                                                                  case):
    """A row in applied_batches seeded with each fixture shape must replay
    through OpsAck exactly as the fixture's wire value, whatever field the
    stored row predates."""
    batch_id = f"ack-fixture-{i:04d}"
    batch = OpBatch(client_id=client_id_of("c1"), batch_id=batch_id_of(batch_id),
                    ops=[_collapse("uid_b1")])
    replay_hash = batch_replay_hash(batch)
    con = open_db(client.app.state.config.db_path)
    con.execute("INSERT INTO applied_batches VALUES (?,?,?,?)",
                (batch_id, replay_hash, json.dumps(case["stored"]), 1))
    con.commit()
    con.close()

    r = client.post("/api/ops", json=batch.model_dump(mode="json"))
    assert r.status_code == 200
    assert r.json() == case["wire"]
    assert "seq" in r.json()  # null stays on the wire: read as unknown


def test_batch_without_batch_id_is_rejected(client):
    """Id-less batches dedupe nowhere, so replays re-apply; the server
    rejects them outright."""
    body = {"client_id": "c1", "ops": [
        {"op": "set_collapsed", "uid": "uid_b1", "collapsed": True}]}
    assert client.post("/api/ops", json=body).status_code == 422


def test_rejected_batch_is_not_recorded(client):
    bad = {"client_id": "c1", "batch_id": "batch-0002-bbbb",
           "ops": [{"op": "create", "uid": "uid_b1", "page_title": "AI",
                    "order_idx": 0, "text": "dup"}]}  # uid exists: still a 400
    assert client.post("/api/ops", json=bad).status_code == 400
    # the same batch_id with a now-valid payload must not be poisoned
    ok = {"client_id": "c1", "batch_id": "batch-0002-bbbb",
          "ops": [{"op": "update_text", "uid": "uid_b1", "text": "fixed"}]}
    assert client.post("/api/ops", json=ok).status_code == 200


def test_conflicting_batch_id_409_detail_shape_matches_400(client):
    """Both op-route error responses carry a dict detail with a
    'reason' key, so clients parse one shape."""
    r1 = client.post("/api/ops", json=BATCH)
    assert r1.status_code == 200
    evil = dict(BATCH, ops=[{"op": "update_text", "uid": "uid_b1",
                             "text": "different payload"}])
    r2 = client.post("/api/ops", json=evil)
    assert r2.status_code == 409
    detail = r2.json()["detail"]
    assert detail["reason"].startswith("batch_id")
    assert detail["index"] is None


def test_batch_id_insert_race_blocks_on_the_batchs_transaction(client,
                                                               monkeypatch):
    """BEGIN IMMEDIATE now covers the dedupe SELECT through the
    commit, so a second connection trying to insert the same batch_id can
    no longer land inside that window -- it blocks on the write lock the
    batch already holds, and the batch's own effects are unaffected."""
    import json
    import sqlite3

    import pytest

    from pkm.server import routes_ops
    from pkm.server.db import open_db
    from pkm.server.ops_hash import batch_request_hash

    real = routes_ops.apply_batch

    def racing(db, judged, now):
        batch = judged.batch
        con = open_db(client.app.state.config.db_path)
        con.execute("PRAGMA busy_timeout=50")
        with pytest.raises(sqlite3.OperationalError, match="locked"):
            con.execute(
                "INSERT INTO applied_batches VALUES (?,?,?,?)",
                (batch.batch_id, batch_request_hash(batch),
                 json.dumps({"ok": True, "ts": 1, "applied": 99}), 1))
        con.close()
        return real(db, judged, now)

    monkeypatch.setattr(routes_ops, "apply_batch", racing)
    r = client.post("/api/ops", json=BATCH)
    assert r.status_code == 200
    assert r.json()["applied"] == len(BATCH["ops"])  # its own ack, not a fake
    monkeypatch.setattr(routes_ops, "apply_batch", real)
    page = client.get("/api/page/AI").json()
    assert "uid_idem1" in {b["uid"] for b in page["blocks"]}  # unaffected


def _journal_max(client) -> int:
    return client.get("/api/sync/changes?since=0&limit=1").json()["latest_seq"]


def test_ack_carries_the_journal_seq_that_includes_the_batch(client):
    """The ack names the journal max as of the batch's own commit, so a
    replica can tell a sync window that already carries the batch
    (latest_seq >= ack seq) from one that might predate it."""
    before = _journal_max(client)
    ack = client.post("/api/ops", json=BATCH).json()
    after = _journal_max(client)
    assert after > before  # the batch journalled rows
    assert ack["seq"] == after
    # a later batch moves the journal on; the replayed ack still names the
    # seq of the original commit, verbatim
    other = {"client_id": "c1", "batch_id": "batch-0003-cccc",
             "ops": [{"op": "update_text", "uid": "uid_b1", "text": "later"}]}
    assert client.post("/api/ops", json=other).json()["seq"] > after
    assert client.post("/api/ops", json=BATCH).json()["seq"] == after


def _idem_batch(seen_seq: SyncSeq | None = None) -> OpBatch:
    """BATCH as a model."""
    return OpBatch(
        client_id=client_id_of("c1"), batch_id=batch_id_of("batch-0001-aaaa"),
        ops=[CreateOp(op="create", uid=uid_of("uid_idem1"),
                      page_title=raw_title_of("AI"), parent_uid=None,
                      order_idx=order_idx_of(0), text="queued offline")],
        seen_seq=seen_seq)


def _gold_batch(ops) -> OpBatch:
    return OpBatch(client_id=client_id_of("c1"), batch_id=batch_id_of("batch-gold-0001"),
                   ops=ops)


def _update(uid_text: str, text: str, base: str | None = None,
            title_text: str | None = None) -> UpdateTextOp:
    return UpdateTextOp(
        op="update_text", uid=uid_of(uid_text), text=text,
        base_text_hash=None if base is None else sha_of(base),
        page_title=None if title_text is None else raw_title_of(title_text))


def _collapse(uid_text: str) -> SetCollapsedOp:
    return SetCollapsedOp(op="set_collapsed", uid=uid_of(uid_text), collapsed=True)


def _request_hash(ops) -> str:
    return batch_request_hash(_gold_batch(ops))


HINTLESS = [_update("uid_b1", "golden", base="0" * 64)]


def test_hintless_update_text_hash_is_unchanged_across_deploys():
    """applied_batches stores this hash, so a batch committed before a
    deploy and retried after it must hash the same or it 409s. Both values
    were computed with the code before page_title existed (770af38)."""
    assert _request_hash(HINTLESS) == (
        "dad8c889b2956a264f6eb8a10486d50ed0e6d9314b294fdd813988d828cf9e14")
    hashless = [_update("uid_b1", "golden")]
    assert _request_hash(hashless) == (
        "06914b5c0599a33509bbc46f3da86a3e3e931924fdf6121c976738960b28fac1")


def test_page_title_hint_is_part_of_the_request_hash():
    hinted = [_update("uid_b1", "golden", base="0" * 64, title_text="AI")]
    assert _request_hash(hinted) != _request_hash(HINTLESS)


# base_text_hash and page_title are guard/label metadata the worker may
# fill into a durable copy of a batch and not the in-memory
# fallback-lane copy of the same batch_id (a lost enqueue reply). They
# never change which op is applied, so the replay hash must ignore them
# while the strict request hash above stays pinned unchanged.
def _replay_hash(ops) -> str:
    return batch_replay_hash(_gold_batch(ops))


def test_replay_hash_ignores_worker_filled_guard_fields():
    bare = [_update("uid_b1", "golden")]
    hashed = [_update("uid_b1", "golden", base="0" * 64)]
    hashed_and_titled = [_update("uid_b1", "golden", base="0" * 64, title_text="AI")]
    assert (_replay_hash(bare) == _replay_hash(hashed)
            == _replay_hash(hashed_and_titled))


def test_replay_hash_still_differs_for_a_genuinely_different_batch():
    base = [_update("uid_b1", "golden")]
    base_hash = _replay_hash(base)
    assert _replay_hash([_update("uid_b1", "other")]) != base_hash
    assert _replay_hash([_update("uid_b2", "golden")]) != base_hash
    assert _replay_hash([_collapse("uid_b1")]) != base_hash
    assert _replay_hash(base + [_collapse("uid_b1")]) != base_hash


def test_worker_filled_then_bare_replays_with_one_effect(client):
    """(a) post a batch without base_text_hash/page_title, then the same
    batch_id with them filled in -> 200, the stored ack, no second
    effect."""
    bare = {"client_id": "c1", "batch_id": "batch-95ss-0001",
           "ops": [{"op": "update_text", "uid": "uid_b1", "text": "v1"}]}
    r1 = client.post("/api/ops", json=bare)
    assert r1.status_code == 200
    filled = dict(bare, ops=[dict(bare["ops"][0],
                                 base_text_hash=sha_of("0" * 64),
                                 page_title=raw_title_of("AI"))])
    # the posted op really carries the hint: an unknown key would be dropped
    posted = _BLOCK_OP.validate_python(filled["ops"][0])
    assert isinstance(posted, UpdateTextOp) and posted.page_title == "AI"
    assert posted.base_text_hash == sha_of("0" * 64)
    r2 = client.post("/api/ops", json=filled)
    assert r2.status_code == 200
    assert r2.json() == r1.json()  # replayed ack, same seq: no second apply


def test_bare_then_worker_filled_replays_with_one_effect(client):
    """(b) the reverse order: the worker-filled (hashed + titled) copy lands
    first, the original bare copy retries under the same batch_id."""
    from pkm.contracts.ops import text_hash

    filled = {"client_id": "c1", "batch_id": "batch-95ss-0002",
             "ops": [{"op": "update_text", "uid": "uid_b1", "text": "v1",
                      "base_text_hash": text_hash("Tags:: #AI"),
                      "page_title": "AI"}]}
    r1 = client.post("/api/ops", json=filled)
    assert r1.status_code == 200
    bare = dict(filled, ops=[{"op": "update_text", "uid": "uid_b1",
                              "text": "v1"}])
    r2 = client.post("/api/ops", json=bare)
    assert r2.status_code == 200
    assert r2.json() == r1.json()


def test_genuinely_different_payload_still_409s_with_guard_fields(client):
    """(c) a real payload change under the same batch_id must still be
    rejected, even once base_text_hash/page_title are in play."""
    filled = {"client_id": "c1", "batch_id": "batch-95ss-0003",
             "ops": [{"op": "update_text", "uid": "uid_b1", "text": "v1",
                      "base_text_hash": "0" * 64, "page_title": "AI"}]}
    r1 = client.post("/api/ops", json=filled)
    assert r1.status_code == 200
    different = dict(filled, ops=[dict(filled["ops"][0], text="v2")])
    r2 = client.post("/api/ops", json=different)
    assert r2.status_code == 409


def test_pre_deploy_strict_hash_row_still_replays_and_still_409s(client):
    """(d) an applied_batches row written before this change stores the
    strict batch_request_hash. A retry of the identical batch must still
    replay it, and a different payload under the same id must still 409."""
    import json as jsonlib

    from pkm.server.db import open_db
    from pkm.contracts.ops import OpBatch
    from pkm.server.ops_hash import batch_request_hash

    batch = {"client_id": "c1", "batch_id": "batch-95ss-0004",
            "ops": [{"op": "update_text", "uid": "uid_b1", "text": "v1"}]}
    strict = batch_request_hash(OpBatch(
        client_id=client_id_of("c1"), batch_id=batch_id_of("batch-95ss-0004"),
        ops=[_update("uid_b1", "v1")]))
    ack = {"ok": True, "ts": 1, "applied": 1, "seq": 0}
    con = open_db(client.app.state.config.db_path)
    con.execute("INSERT INTO applied_batches VALUES (?,?,?,?)",
                (batch["batch_id"], strict, jsonlib.dumps(ack), 1))
    con.commit()
    con.close()

    r_same = client.post("/api/ops", json=batch)
    assert r_same.status_code == 200
    assert r_same.json() == {**ack, "skipped": []}  # replayed through OpsAck

    different = dict(batch, ops=[dict(batch["ops"][0], text="v2")])
    r_diff = client.post("/api/ops", json=different)
    assert r_diff.status_code == 409


def _delete_batch(base_subtree_hash: Sha256Hex | None = None) -> OpBatch:
    return OpBatch(
        client_id=client_id_of("c"), batch_id=batch_id_of("batch-0001"),
        ops=[DeleteOp(op="delete", uid=malformed_uid("uid_a"),  # the hash was recorded with it
                      base_subtree_hash=base_subtree_hash)])


def test_hashless_delete_keeps_its_pre_field_hash():
    """Recorded on main before base_subtree_hash existed: adding the field
    must not change the hash of a delete that never sends it."""
    expected = "ae9f719e045c92bc33ebf2cee2e26196b8363f1fc021bdff99050199cf36f1ff"
    assert batch_request_hash(_delete_batch()) == expected
    assert batch_replay_hash(_delete_batch()) == expected


def test_delete_replay_hash_ignores_base_subtree_hash():
    filled = _delete_batch(base_subtree_hash=sha_of("a" * 64))
    assert batch_replay_hash(filled) == batch_replay_hash(_delete_batch())
    assert batch_request_hash(filled) != batch_request_hash(_delete_batch())


def test_filled_delete_then_bare_replays_with_one_effect(client):
    """The worker fills base_subtree_hash into the durable copy of a
    delete batch; a lost enqueue reply can leave the client's
    fallback-lane copy of the same batch_id unfilled. Both must replay as
    one effect, whichever arrives first. The filled hash matches the seeded
    block, so the first post is a plain delete and no conflict copy lands."""
    filled = {"client_id": "c1", "batch_id": "batch-95ss-0005",
             "ops": [{"op": "delete", "uid": "uid_b1",
                      "base_subtree_hash": subtree_hash(
                          [("uid_b1", "Tags:: #AI")])}]}
    r1 = client.post("/api/ops", json=filled)
    assert r1.status_code == 200
    bare = dict(filled, ops=[{"op": "delete", "uid": "uid_b1"}])
    r2 = client.post("/api/ops", json=bare)
    assert r2.status_code == 200
    assert r2.json() == r1.json()  # replayed ack, same seq: no second delete


def test_seen_seq_is_not_part_of_the_batch_hashes(client):
    plain = _idem_batch()
    seen = _idem_batch(seen_seq=seq_of(7))
    assert seen.seen_seq == 7 and plain.seen_seq is None
    assert batch_request_hash(plain) == batch_request_hash(seen)
    assert batch_replay_hash(plain) == batch_replay_hash(seen)
    r1 = client.post("/api/ops", json=BATCH)
    assert r1.status_code == 200
    r2 = client.post("/api/ops", json=dict(BATCH, seen_seq=7))
    assert r2.status_code == 200
    assert r2.json() == r1.json()


def test_a_replayed_batch_is_not_rechecked(client):
    body = {"client_id": "c1", "batch_id": "batch-expect-replay",
            "ops": [{"op": "update_text", "uid": "uid_b4", "text": "new"}],
            "expect": [{"uid": "uid_b4", "kind": "text",
                        "shown_hash": text_hash(
                            "Studying [[Machine Learning]] today")}]}
    r1 = client.post("/api/ops", json=body)
    assert r1.status_code == 200
    r2 = client.post("/api/ops", json=body)
    assert r2.status_code == 200 and r2.json() == r1.json()


# Recorded once from the code, never regenerated: a stored batch's hash
# must survive every deploy, so a pin that moved would bless the break.
_OP_HASHES = json.loads(
    (Path(__file__).parents[2] / "shared" / "fixtures" / "op_hashes.json")
    .read_text())
OP_HASH_CASES = _OP_HASHES["cases"]

# Fields `_canonical_op` always hashes, None included.
HASHED_FIELDS: dict[str, frozenset[str]] = {
    "create": frozenset({"op", "uid", "page_title", "parent_uid", "order_idx",
                         "text", "heading", "view_type"}),
    "update_text": frozenset({"op", "uid", "text", "base_text_hash"}),
    "move": frozenset({"op", "uid", "parent_uid", "order_idx", "page_title"}),
    "delete": frozenset({"op", "uid"}),
    "set_collapsed": frozenset({"op", "uid", "collapsed"}),
    "set_heading": frozenset({"op", "uid", "heading"}),
    "set_view_type": frozenset({"op", "uid", "view_type"}),
    "create_page": frozenset({"op", "page_title"}),
}
# Fields added after ops of that kind were stored: hashed only when set.
DROPPED_WHEN_UNSET: dict[str, frozenset[str]] = {
    "update_text": frozenset({"page_title"}),
    "delete": frozenset({"base_subtree_hash", "copy_unless"}),
}
# Fields the worker fills into the durable copy of a batch only; the web
# test replica/opHashesParity.test.ts pins its fill set to the same list.
REPLAY_EXCLUDED: dict[str, frozenset[str]] = {
    kind: frozenset(fields)
    for kind, fields in _OP_HASHES["replay_excluded"].items()}


def _op_members() -> dict[str, type[BaseModel]]:
    union = get_args(BlockOp)[0]
    members: dict[str, type[BaseModel]] = {}
    for member in get_args(union):
        (kind,) = get_args(member.model_fields["op"].annotation)
        members[kind] = member
    return members


def test_every_op_kind_has_pinned_hashes():
    """A batch committed before a deploy and retried after it, its ack
    lost, must hash as it did or it 409s and the client poisons a batch
    the server holds. Each kind is pinned bare and, where it has optional
    fields, with every one of them set. A kind's full case from before a
    field was added stays, as `<kind>-before-<field>`."""
    members = _op_members()
    earlier = [case for case in OP_HASH_CASES if "-before-" in case["name"]]
    names = [case["name"] for case in OP_HASH_CASES if case not in earlier]
    minimal = {name.removesuffix("-minimal") for name in names
               if name.endswith("-minimal")}
    assert minimal == set(members), (
        "pin a <kind>-minimal case in shared/fixtures/op_hashes.json, "
        "with the hashes the code produces when the kind ships")
    full = {kind for kind, member in members.items()
            if any(not f.is_required() for f in member.model_fields.values())}
    assert set(names) == ({f"{k}-minimal" for k in members}
                          | {f"{k}-full" for k in full})
    for case in OP_HASH_CASES:
        op = _BLOCK_OP.validate_python(case["op"])
        fields = members[op.op].model_fields
        if case in earlier:
            added = case["name"].partition("-before-")[2]
            assert getattr(op, added) is None, case["name"]
        elif case["name"].endswith("-minimal"):
            assert set(case["op"]) == {n for n, f in fields.items()
                                       if f.is_required()}, case["name"]
        else:
            assert all(getattr(op, n) is not None for n in fields), case["name"]
        batch = _gold_batch([op])
        assert batch_request_hash(batch) == case["request_hash"], case["name"]
        assert batch_replay_hash(batch) == case["replay_hash"], case["name"]


def test_every_op_field_is_classified():
    for kind, member in _op_members().items():
        dropped = DROPPED_WHEN_UNSET.get(kind, frozenset())
        hashed = HASHED_FIELDS.get(kind, frozenset())
        assert set(member.model_fields) == hashed | dropped, (
            f"{kind}: a new field must be left out of _canonical_op while "
            "it is unset, or the deploy re-hashes every stored op of that "
            "kind; then classify it here and pin it in op_hashes.json")
        assert REPLAY_EXCLUDED.get(kind, frozenset()) <= set(member.model_fields)
    for case in OP_HASH_CASES:
        op = _BLOCK_OP.validate_python(case["op"])
        dropped = DROPPED_WHEN_UNSET.get(op.op, frozenset())
        hashed = HASHED_FIELDS[op.op] | {
            n for n in dropped if getattr(op, n) is not None}
        assert set(_canonical_op(op)) == hashed, case["name"]
        assert (set(_canonical_replay_op(op))
                == hashed - REPLAY_EXCLUDED.get(op.op, frozenset())), case["name"]
