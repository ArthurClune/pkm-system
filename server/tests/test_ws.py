import asyncio
import time
import uuid

import pytest
from starlette.websockets import WebSocket, WebSocketDisconnect

from pkm.database import connect
from pkm.server.notify import SeqFrame
from pkm.test_data.ids import client_id_of, seq_of
from pkm.contracts.ops import ClientId, text_hash


def _frame(n: int) -> SeqFrame:
    return SeqFrame(seq=seq_of(n))


def _wire(n: int) -> dict[str, object]:
    return {"type": "seq", "seq": n}


def _as_ws(fake: object) -> WebSocket:
    # The hub only accepts, sends and closes, and each fake below provides
    # just the calls its test makes, so none is a WebSocket to the checker.
    return fake  # pyrefly: ignore[bad-return]


class _GoodWS:
    def __init__(self):
        self.sent = []
        self.closed = False

    async def accept(self):
        pass

    async def send_json(self, message):
        self.sent.append(message)

    async def close(self):
        self.closed = True


class _RaisingWS:
    def __init__(self):
        self.closed = False

    async def accept(self):
        pass

    async def send_json(self, message):
        raise RuntimeError("client gone")

    async def close(self):
        # A real internal suspension point, like Starlette's actual
        # WebSocket.close() (close() -> send() -> await self._send(...)).
        # Without this, close() completes within a single scheduler step
        # and structurally cannot be interrupted by a pending
        # self-cancellation -- which would make a test using this fake
        # blind to an ordering bug: disconnect()-before-close() lets the
        # drain task's self-cancel land inside this await and cut the
        # close short.
        await asyncio.sleep(0)
        self.closed = True


class _StallingWS:
    def __init__(self):
        self.closed = False

    async def accept(self):
        pass

    async def send_json(self, message):
        await asyncio.sleep(60)

    async def close(self):
        await asyncio.sleep(0)  # see _RaisingWS.close for why
        self.closed = True


class _SlowThenFastWS:
    """Its first send is slow; later sends are instant. Used to prove a
    later broadcast() can't jump ahead of an earlier one still in flight
    to the same client."""

    def __init__(self, first_delay: float):
        self.sent = []
        self._first_delay = first_delay

    async def accept(self):
        pass

    async def send_json(self, message):
        if self._first_delay:
            delay, self._first_delay = self._first_delay, 0
            await asyncio.sleep(delay)
        self.sent.append(message)


class _EventGatedCloseWS:
    """send_json always fails (so _drain enters its except branch and
    starts closing); close() blocks on an asyncio.Event until released,
    letting a test hold a close in flight to probe for a concurrent
    broadcast() cancelling it out from under _drain. Counts close()
    invocations: if the in-flight close gets cancelled, broadcast()'s
    QueueFull branch fires its OWN fire-and-forget close afterwards
    (correctly -- that path is unaffected by this bug), which can
    complete and set `closed = True` on its own, masking a cancelled
    first attempt. Asserting close_calls == 1 is what actually catches
    that -- `closed` alone does not."""

    def __init__(self):
        self.closed = False
        self.close_calls = 0
        self.close_started = asyncio.Event()
        self.release_close = asyncio.Event()

    async def accept(self):
        pass

    async def send_json(self, message):
        raise RuntimeError("client gone")

    async def close(self):
        self.close_calls += 1
        self.close_started.set()
        await self.release_close.wait()
        self.closed = True


async def _until(predicate, timeout=2.0):
    deadline = time.monotonic() + timeout
    while not predicate():
        if time.monotonic() > deadline:
            raise AssertionError("condition not met in time")
        await asyncio.sleep(0.01)


def test_ws_requires_auth(anon_client):
    with pytest.raises(WebSocketDisconnect) as exc:
        with anon_client.websocket_connect("/api/ws") as ws:
            ws.receive_text()
    assert exc.value.code == 4401


def test_ops_broadcast_to_connected_clients(client):
    with client.websocket_connect("/api/ws") as ws:
        r = client.post("/api/ops", json={
            "client_id": "sender-1",
            "batch_id": "ws_broadcast1",
            "ops": [{"op": "set_collapsed", "uid": "uid_b2",
                     "collapsed": True}]})
        assert r.status_code == 200
        msg = ws.receive_json()
        assert msg["client_id"] == "sender-1"
        assert msg["ts"] == r.json()["ts"]
        assert msg["ops"] == [{"op": "set_collapsed", "uid": "uid_b2",
                               "collapsed": True}]


def test_cross_page_move_broadcast_carries_resolved_page_title(client):
    # A parent-based cross-page move sent WITHOUT page_title (legal: the
    # server resolves the target page from the parent). Remote clients can't
    # act on a bare move — the source can't drop the block (parent isn't in
    # its tree) and the target's refetch keys on page_title — so the broadcast
    # is enriched with the resolved target title even though the request omits
    # it. uid_b4 lives on "July 7th, 2026"; uid_b2 lives on "Machine Learning".
    with client.websocket_connect("/api/ws") as ws:
        r = client.post("/api/ops", json={
            "client_id": "sender-1",
            "batch_id": "ws_move_title1",
            "ops": [{"op": "move", "uid": "uid_b4", "parent_uid": "uid_b2",
                     "order_idx": 99}]})
        assert r.status_code == 200
        assert ws.receive_json()["ops"] == [
            {"op": "move", "uid": "uid_b4", "parent_uid": "uid_b2",
             "order_idx": 99, "page_title": "Machine Learning"}]


def test_same_page_move_broadcast_keeps_page_title_null(client):
    # A same-page move stays page_title: null — enrichment only fires when the
    # resolved target page differs from the block's current page.
    with client.websocket_connect("/api/ws") as ws:
        r = client.post("/api/ops", json={
            "client_id": "sender-1",
            "batch_id": "ws_same_page1",
            "ops": [{"op": "move", "uid": "uid_b3", "parent_uid": None,
                     "order_idx": 0}]})
        assert r.status_code == 200
        assert ws.receive_json()["ops"] == [
            {"op": "move", "uid": "uid_b3", "parent_uid": None,
             "order_idx": 0, "page_title": None}]


def test_failed_batch_broadcasts_nothing(client):
    with client.websocket_connect("/api/ws") as ws:
        r = client.post("/api/ops", json={
            "client_id": "sender-1",
            "batch_id": "ws_failed1",
            "ops": [{"op": "create", "uid": "uid_b1", "page_title": "AI",
                     "order_idx": 0, "text": "dup"}]})  # uid exists
        assert r.status_code == 400
        ok = client.post("/api/ops", json={
            "client_id": "sender-2",
            "batch_id": "ws_ok_batch1",
            "ops": [{"op": "set_collapsed", "uid": "uid_b1",
                     "collapsed": True}]})
        assert ok.status_code == 200
        # first message received is the SECOND (successful) batch
        assert ws.receive_json()["client_id"] == "sender-2"


def _ops_frames(frames, client_id: ClientId):
    return [f for f in frames if f.get("client_id") == client_id]


def test_skipped_ops_are_absent_from_the_ws_echo(client):
    # A skipped op reached no row, so other tabs must not replay it from the
    # socket; they pick up its daily-note entry and journal rows through the
    # changes feed. Asserted on the frame a subscriber actually receives.
    with client.websocket_connect("/api/ws") as ws:
        r = client.post("/api/ops", json={
            "client_id": "sender-skip",
            "batch_id": "ws_skipped_echo1",
            "ops": [
                {"op": "set_collapsed", "uid": "ghost_ws1", "collapsed": True},
                {"op": "update_text", "uid": "ghost_ws1", "text": "lost"},
                {"op": "move", "uid": "uid_b3", "parent_uid": "ghost_ws2",
                 "order_idx": 0},
                # uid_b3 is uid_b2's child: this move would make a cycle
                {"op": "move", "uid": "uid_b2", "parent_uid": "uid_b3",
                 "order_idx": 0},
                {"op": "set_collapsed", "uid": "uid_b1", "collapsed": True},
            ]})
        assert r.status_code == 200
        assert [s["uid"] for s in r.json()["skipped"]] == [
            "ghost_ws1", "ghost_ws1", "uid_b3", "uid_b2"]
        frames = _ops_frames(_frames_until_seq(ws), client_id_of("sender-skip"))
        assert [f["ops"] for f in frames] == [
            [{"op": "set_collapsed", "uid": "uid_b1", "collapsed": True}]]


def test_an_all_skipped_batch_puts_no_op_on_the_socket(client):
    with client.websocket_connect("/api/ws") as ws:
        r = client.post("/api/ops", json={
            "client_id": "sender-skip",
            "batch_id": "ws_skipped_echo2",
            "ops": [
                {"op": "update_text", "uid": "ghost_ws1", "text": "lost"},
                {"op": "set_heading", "uid": "ghost_ws1", "heading": 1},
            ]})
        assert r.status_code == 200
        assert len(r.json()["skipped"]) == 2
        frames = _ops_frames(_frames_until_seq(ws), client_id_of("sender-skip"))
        assert all(f["ops"] == [] for f in frames)


def _write(client, ops: list[dict[str, object]], **batch: object) -> None:
    r = client.post("/api/ops", json={
        "client_id": "echo-text", "batch_id": f"echo_{uuid.uuid4().hex}",
        "ops": ops, **batch})
    assert r.status_code == 200, r.text
    assert r.json()["skipped"] == []


@pytest.mark.parametrize("base, renames, deleted, stored", [
    ("see [[AI]]", [("AI", "Cognition")], None, "see [[Cognition]] x"),
    ("see [[AI]] and [[AI2]]", [("AI", "Cognition"), ("AI2", "AI")], "AI",
     "see [[Cognition]] and AI x"),
], ids=["a page renamed", "a page renamed and another deleted"])
def test_the_echo_of_a_stale_edit_has_the_text_stored(
        client, base, renames, deleted, stored):
    """An open page shows the echo and does not read the block again, so the
    text as sent would stay there, and an edit made on it would put the old
    links back."""
    _write(client, [{"op": "update_text", "uid": "uid_b1", "text": base}])
    seen = client.get("/api/sync/changes?since=0&limit=1").json()["latest_seq"]
    for old, new in renames:
        r = client.post(f"/api/page/{old}/rename", json={"new_title": new})
        assert r.status_code == 200, r.text
    if deleted is not None:
        assert client.delete(f"/api/page/{deleted}").status_code == 200

    with client.websocket_connect("/api/ws") as ws:
        _write(client, [{"op": "update_text", "uid": "uid_b1",
                         "text": base + " x",
                         "base_text_hash": text_hash(base)}], seen_seq=seen)
        [frame] = _ops_frames(_frames_until_seq(ws), client_id_of("echo-text"))

    [row] = [b for b in client.get("/api/page/Machine%20Learning").json()[
        "blocks"] if b["uid"] == "uid_b1"]
    assert row["text"] == stored
    assert [op["text"] for op in frame["ops"]] == [stored]


def test_broadcast_drops_bad_connections_and_still_delivers(monkeypatch):
    from pkm.server import ws as ws_module
    monkeypatch.setattr(ws_module, "SEND_TIMEOUT", 0.05)

    async def _run():
        hub = ws_module.Hub()
        good, raising, stalling = _GoodWS(), _RaisingWS(), _StallingWS()
        for conn in (raising, stalling, good):
            await hub.connect(_as_ws(conn))
        await hub.broadcast(_frame(1))
        # delivery now happens on each client's own drain task, not
        # synchronously inside broadcast() -- wait for it to land.
        await _until(lambda: good.sent == [_wire(1)])
        await _until(lambda: set(hub._clients) == {good})
        # Hub-initiated drops (send failure/timeout) must close the
        # socket, or a real client would never see `onclose` fire and
        # reconnect.
        await _until(lambda: raising.closed and stalling.closed)
        assert good.sent == [_wire(1)]
        assert set(hub._clients) == {good}
        assert raising.closed
        assert stalling.closed
        assert not good.closed

    asyncio.run(_run())


def test_broadcast_does_not_block_on_stalled_clients(monkeypatch):
    """Hub.broadcast() must not await each client sequentially with a
    SEND_TIMEOUT-bounded wait -- that would add N * SEND_TIMEOUT of
    latency to every write that broadcasts for N stalled clients. It must
    hand frames off (e.g. to a per-client queue) and return without
    waiting on any client's send, so the cost is independent of how many
    clients are stalled."""
    from pkm.server import ws as ws_module
    monkeypatch.setattr(ws_module, "SEND_TIMEOUT", 0.2)

    async def _run():
        hub = ws_module.Hub()
        stalling = [_StallingWS() for _ in range(10)]
        for conn in stalling:
            await hub.connect(_as_ws(conn))
        start = time.monotonic()
        await hub.broadcast(_frame(1))
        elapsed = time.monotonic() - start
        # sequentially-with-timeout would cost 10 * 0.2s = 2s; a
        # non-blocking hand-off should return in well under one timeout.
        assert elapsed < 0.2, (
            f"broadcast() blocked for {elapsed:.3f}s on stalled clients")

    asyncio.run(_run())


def test_broadcast_preserves_per_client_order_when_first_send_is_slow():
    """A client's still-in-flight first frame must not let a later
    broadcast() call's frame arrive first -- clients must never observe
    seq nudges out of order."""
    from pkm.server import ws as ws_module

    async def _run():
        hub = ws_module.Hub()
        client = _SlowThenFastWS(first_delay=0.1)
        await hub.connect(_as_ws(client))
        # fired concurrently, not awaited one after another, so a naive
        # unordered concurrent fan-out could let seq 2 win the race
        await asyncio.gather(hub.broadcast(_frame(1)),
                             hub.broadcast(_frame(2)))
        await _until(lambda: len(client.sent) == 2)
        assert client.sent == [_wire(1), _wire(2)]

    asyncio.run(_run())


def test_broadcast_disconnects_client_whose_queue_overflows(monkeypatch):
    """A client that isn't draining fast enough (queue full) is dropped
    outright rather than buffered without bound -- and its socket is
    actually closed, so a real client sees `onclose` fire and reconnects
    and resyncs from its cursor, same as any other dropped connection. A
    Hub-initiated drop that never closes the socket would leave a
    healthy-but-slow client wedged until tab reload."""
    from pkm.server import ws as ws_module
    monkeypatch.setattr(ws_module, "QUEUE_SIZE", 2)

    async def _run():
        hub = ws_module.Hub()
        client = _StallingWS()
        await hub.connect(_as_ws(client))
        # No awaits occur between these calls, so the client's drain
        # task never gets a turn to dequeue -- the queue genuinely fills.
        for i in range(5):
            await hub.broadcast(_frame(i))
        assert _as_ws(client) not in set(hub._clients)
        # The close is fired via asyncio.create_task (broadcast()'s
        # enqueue loop can't await it), so give it a turn to run.
        await _until(lambda: client.closed)
        assert client.closed

    asyncio.run(_run())


def test_default_thresholds_keep_a_backlogged_client():
    """The DEFAULT drop thresholds are tuned for flaky links, not a LAN,
    so no monkeypatch here. A client dozens of nudges behind is kept:
    what a backlog costs this single-user server is queued bytes plus
    one drain task, while every drop costs the client a full reconnect +
    changes pull + resyncSeq refetch cycle."""
    from pkm.server import ws as ws_module

    async def _run():
        hub = ws_module.Hub()
        client = _StallingWS()
        await hub.connect(_as_ws(client))
        # Four times the pre-decision bound of 8. broadcast() only ever
        # put_nowait()s, so awaiting it yields no turn to the stalled
        # drain task and the backlog is real -- asserted below rather
        # than argued, since the exact depth depends only on whether the
        # drain task took one frame before blocking on its send.
        for i in range(32):
            await hub.broadcast(_frame(i))
        queued = hub._clients[_as_ws(client)].queue.qsize()
        assert queued > 8, f"backlog never built: {queued} queued"
        assert _as_ws(client) in set(hub._clients)
        assert not client.closed

    asyncio.run(_run())


def test_default_send_timeout_waits_out_a_slow_send():
    """A slow send must be waited out rather than dropped: a slow client
    is far cheaper than a dropped one."""
    from pkm.server import ws as ws_module

    async def _run():
        hub = ws_module.Hub()
        client = _SlowThenFastWS(first_delay=1.2)
        await hub.connect(_as_ws(client))
        await hub.broadcast(_frame(1))
        await hub.broadcast(_frame(2))
        await _until(lambda: client.sent == [_wire(1), _wire(2)],
                     timeout=5.0)
        assert _as_ws(client) in set(hub._clients)

    asyncio.run(_run())


def test_drain_close_survives_concurrent_broadcast_overflow(monkeypatch):
    """While _drain's except branch has a close in flight for a failed
    client, a concurrent broadcast() that hits QueueFull for that SAME
    client must not be able to cancel the in-flight close out from under
    it. _drain forgets the client from the registry before starting the
    close, so a concurrent broadcast() can no longer see it to drop it --
    closing the cross-task version of a self-cancel race that a
    same-task fix alone would miss."""
    from pkm.server import ws as ws_module
    monkeypatch.setattr(ws_module, "QUEUE_SIZE", 1)

    async def _run():
        hub = ws_module.Hub()
        client = _EventGatedCloseWS()
        await hub.connect(_as_ws(client))
        # One message is enough to make the drain task dequeue it, fail
        # on send_json, and start closing.
        await hub.broadcast(_frame(0))
        await client.close_started.wait()
        # The close is now in flight (blocked on release_close). Fire
        # several overlapping broadcasts targeting the same client --
        # with QUEUE_SIZE=1 this reliably hits QueueFull for it, which
        # is exactly the concurrent path that used to reach back in and
        # cancel the drain task mid-close.
        for i in range(5):
            await hub.broadcast(_frame(i))
        client.release_close.set()
        await _until(lambda: client.closed)
        assert client.closed
        # The real assertion: exactly one close(), the one _drain itself
        # started. If the overflow path could still see and drop this
        # client, it would fire its OWN fire-and-forget close on top --
        # which can complete and set `closed = True` on its own even if
        # the first, in-flight close got cancelled part way through, so
        # `closed` alone wouldn't catch a regression here.
        assert client.close_calls == 1

    asyncio.run(_run())


def test_safe_close_swallows_close_errors():
    """_safe_close is used for Hub-initiated drops on connections that
    may already be half-closed; a raising close() must not propagate --
    it's sometimes awaited as a fire-and-forget task, where an unhandled
    exception would surface as "Task exception was never retrieved"."""
    from pkm.server.ws import _safe_close

    class _AlreadyClosedWS:
        async def close(self):
            raise RuntimeError("already closed")

    asyncio.run(_safe_close(_as_ws(_AlreadyClosedWS())))  # no raise


def _frames_until_seq(ws, tries=5):
    frames = []
    for _ in range(tries):
        frames.append(ws.receive_json())
        if frames[-1].get("type") == "seq":
            return frames
    raise AssertionError(f"no seq nudge in {frames}")


def test_ops_commit_emits_seq_nudge_after_batch_frame(client):
    with client.websocket_connect("/api/ws") as ws:
        r = client.post("/api/ops", json={
            "client_id": "n1",
            "batch_id": "ws_seq_nudge1",
            "ops": [{"op": "update_text", "uid": "uid_b1", "text": "x"}]})
        assert r.status_code == 200
        frames = _frames_until_seq(ws)
        assert frames[-1]["seq"] > 0


def test_no_frame_comes_between_a_batch_and_its_nudge(client, monkeypatch):
    """The web reads a seq frame with no ops frame just before it as a write
    by another route. Here another route's nudge is ready to go out as soon as
    post_ops yields the event loop."""
    hub = client.app.state.hub
    broadcast = hub.broadcast
    others = []

    async def broadcast_and_queue_another(message):
        if message.wire().get("ops") is not None:
            others.append(asyncio.create_task(broadcast(_frame(0))))
        await broadcast(message)

    with client.websocket_connect("/api/ws") as ws:
        monkeypatch.setattr(hub, "broadcast", broadcast_and_queue_another)
        r = client.post("/api/ops", json={
            "client_id": "n1",
            "batch_id": "ws_seq_pair1",
            "ops": [{"op": "update_text", "uid": "uid_b1", "text": "x"}]})
        assert r.status_code == 200
        batch, nudge, other = (ws.receive_json() for _ in range(3))
    assert batch["client_id"] == "n1"
    assert nudge["type"] == "seq" and nudge["seq"] > 0
    assert other == _wire(0)


@pytest.mark.parametrize("write", [
    lambda c: c.post("/api/page/AI/rename", json={"new_title": "AI Two"}),
    lambda c: c.delete("/api/page/AI"),
])
def test_page_rename_and_delete_nudge_without_a_batch(client, write):
    with client.websocket_connect("/api/ws") as ws:
        r = write(client)
        assert r.status_code == 200, r.text
        assert [f.get("type") for f in _frames_until_seq(ws)] == ["seq"]


def test_non_op_write_paths_emit_seq_nudge(client):
    # sidebar write and page create commit outside /api/ops -- the exact
    # paths the spec calls out as silent today
    with client.websocket_connect("/api/ws") as ws:
        assert client.post("/api/sidebar",
                           json={"title": "AI"}).status_code == 200
        assert _frames_until_seq(ws)[-1]["type"] == "seq"
    with client.websocket_connect("/api/ws") as ws:
        assert client.post("/api/pages",
                           json={"title": "Nudge Page"}).status_code == 200
        assert _frames_until_seq(ws)[-1]["type"] == "seq"


def test_daily_autocreate_on_get_emits_seq_nudge(client):
    from datetime import date
    from pkm.contracts.daily import title_for_date

    with client.websocket_connect("/api/ws") as ws:
        today = title_for_date(date.today())
        r = client.get(f"/api/page/{today}")
        assert r.status_code == 200
        assert _frames_until_seq(ws)[-1]["type"] == "seq"


def test_seq_frame_is_typed_and_validated():
    """The WS nudge frame is built from a typed model, not an ad-hoc dict
    literal."""

    from pkm.schema import DDL
    from pkm.server.notify import seq_frame

    con = connect(":memory:")
    con.executescript(DDL)
    frame = seq_frame(con)
    assert frame.wire() == {"type": "seq", "seq": 0}
    assert frame.seq == 0
    con.close()
