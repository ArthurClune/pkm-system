"""`PageLinks.judge` on histories where a stale edit's link could open a
page that took the title since. Unmarked: these run in the default suite.
`typed_back` draws two of the three too rarely to rely on."""
import pytest

from pkm.contracts.titles import CanonicalTitle
from pkm.server.page_events import Fate, PageEvents, Window
from pkm.test_data.ids import order_idx_of, seq_of, uid_of
from props.harness import fresh_app, template_db_path
from props.model import CLIENT, MBlock
from props.page_links import Draft, PageLinks, link_pairs
from props.strategies import PAGES
from props.test_ops_state import (UIDS, Edit, OpsMachine, _untracked_texts,
                                  own_edits_never_conflict)
from props.test_teeth import expect_caught
from test_ops_endpoint import (_chained_push, _latest_seq, _ml_texts, _rename,
                               _type)

ML = "Machine Learning"
BASE = "see [[Aa]]"
LENT = [("rename", "Aa", "Dd"), ("rename", "Bb", "Aa"), ("delete", "Aa")]


follow = PageEvents.follow


def first_event_only(self: PageEvents, title: CanonicalTitle,
                     window: Window) -> Fate:
    fate = follow(self, title, window)
    return (Fate("moved", fate.names[0], fate.names[:1], fate.seqs[:1])
            if fate.names else Fate("same", title, (), ()))


@pytest.mark.parametrize("steps", [
    [("type", "see [[Aa]] and [[Bb]]"), ("delete", "Aa"),
     ("rename", "Bb", "Aa")],
    [*LENT, ("type", "see [[Dd]] and [[Ff]]"), ("delete", "Dd"),
     ("rename", "Ff", "Dd")],
    [*LENT, ("type", "see [[Dd]] typed"), ("rename", "Dd", "Ee"),
     ("rename", "Ff", "Dd")],
], ids=["its own title", "a title renamed to", "a title renamed from"])
def test_a_stale_link_opens_no_page_that_took_its_title(
        monkeypatch: pytest.MonkeyPatch, steps: list[tuple[str, ...]]
        ) -> None:
    def judge() -> None:
        app = fresh_app(template_db_path())
        try:
            client = app.client
            _type(client, "[[Aa]] [[Bb]] [[Ff]]")
            _type(client, BASE)
            seen = _latest_seq(client)
            links = PageLinks(app, uid_of("uid_b1"))
            links.saw(sent=(BASE,))
            for step, *names in steps:
                if step == "type":
                    _type(client, names[0])
                    links.saw(sent=(names[0],))
                elif step == "rename":
                    _rename(client, *names)
                    links.saw(moved=(names[0], names[1]))
                else:
                    r = client.delete(f"/api/page/{names[0]}")
                    assert r.status_code == 200, r.text
                    links.saw(died=names[0])
            until = len(links.moments)
            _chained_push(client, BASE, BASE + " x", seen_seq=seen)
            links.saw(sent=(BASE + " x",))
            for name, now in link_pairs(BASE + " x", _ml_texts(client)[0]):
                links.judge(name, now, Draft(CLIENT, (BASE,), 0, 0, until,
                                             dated=True))
        finally:
            app.close()

    judge()
    # the first of a title's events alone, as a block's own rows give them
    monkeypatch.setattr(PageEvents, "follow", first_event_only)
    expect_caught(judge, "links_open_their_pages")


# A draft of "[[Aa]] [[Bb]]" is kept through the sync, and nobody types in
# the block after.
NEEDLESS = [("rename", "Aa", "Dd"), ("rename", "Bb", "Aa"), ("sync",),
            ("rename", "Aa", "Bb"), ("rename", "Dd", "Aa"),
            ("rename", "Aa", "Dd")]
GOES_PLAIN = [("rename", "Aa", "Dd"), ("sync",), ("page", "Aa"),
              ("delete", "Aa"), ("rename", "Dd", "Aa")]


def _kept_draft(steps: list[tuple[str, ...]], read_late: bool = False
                ) -> tuple[str, list[str]]:
    """Send the draft after `steps`, and judge it as `typed_back` does. The
    text it leaves, and the texts it kept. With `read_late` the judge is told
    that the device read the block at the sync, so the draft is no older."""
    app = fresh_app(template_db_path())
    try:
        client, base = app.client, "[[Aa]] [[Bb]]"
        _type(client, base)
        links = PageLinks(app, uid_of("uid_b1"))
        links.saw(sent=(base,))
        seen, synced = seq_of(0), 0
        for step, *names in steps:
            if step == "sync":
                seen, synced = _latest_seq(client), len(links.moments) - 1
            elif step == "rename":
                _rename(client, *names)
                links.saw(moved=(names[0], names[1]))
            elif step == "page":
                r = client.post("/api/ops", json={
                    "client_id": "other", "batch_id": "makes_a_page", "ops": [
                        {"op": "create_page", "page_title": names[0]}]})
                assert r.status_code == 200, r.text
                links.saw()
            else:
                assert client.delete(f"/api/page/{names[0]}"
                                     ).status_code == 200
                links.saw(died=names[0])
        read, until = synced if read_late else 0, len(links.moments)
        before, was = _untracked_texts(app, ML), _ml_texts(client)[0]
        _chained_push(client, base, base + " x", seen_seq=seen)
        after, now = _untracked_texts(app, ML), _ml_texts(client)[0]
        links.saw(sent=(base + " x",), by=CLIENT, asof=synced)
        reopened, came_back = ([n for n in ("Aa", "Bb") if f(n, read, synced)]
                               for f in (links.reopened, links.came_back))
        own_edits_never_conflict(before, after, Edit(base, base + " x", None),
                                 was, now, reopened, came_back)
        for name, end in link_pairs(base + " x", now):
            links.judge(name, end, Draft(CLIENT, (base,), read, synced, until,
                                         dated=True))
        assert was in after.values()
        return now, [after[uid] for uid in after.keys() - before.keys()]
    finally:
        app.close()


@pytest.mark.parametrize("steps,now", [
    (NEEDLESS, "[[Bb]] [[Bb]] x"), (GOES_PLAIN, "Aa [[Bb]] x"),
], ids=["a needless copy", "a kept link goes plain"])
def test_the_limits_of_a_draft_kept_through_a_sync(
        steps: list[tuple[str, ...]], now: str) -> None:
    """The gate's own runs seldom draw these two, so an allowance for one
    that is no longer needed would not show there."""
    text, copies = _kept_draft(steps)
    assert text == now and copies


@pytest.mark.parametrize("steps", [NEEDLESS, GOES_PLAIN])
def test_no_limit_covers_a_draft_as_new_as_its_sync(
        steps: list[tuple[str, ...]]) -> None:
    expect_caught(lambda: _kept_draft(steps, read_late=True),
                  "own_edits_never_conflict")


@pytest.mark.parametrize("steps,allowance", [
    (NEEDLESS, "reopened"), (GOES_PLAIN, "came_back")])
def test_each_limit_is_needed(monkeypatch: pytest.MonkeyPatch,
                              steps: list[tuple[str, ...]],
                              allowance: str) -> None:
    monkeypatch.setattr(PageLinks, allowance, lambda *_: False)
    expect_caught(lambda: _kept_draft(steps), "own_edits_never_conflict")


@pytest.mark.parametrize("past", [False, True], ids=["one step", "two steps"])
def test_the_machine_takes_an_offline_edit_over_the_cap(past: bool) -> None:
    """`test_ops` seldom draws this kind of offline edit to its end."""
    machine = OpsMachine()
    try:
        machine.seed([MBlock(
            uid=UIDS[0], page=PAGES[0], parent=None, order_idx=order_idx_of(0),
            text="river", heading=None, collapsed=False, view_type=None)])
        machine.edit_over_the_cap(UIDS[0], PAGES[1], UIDS[1], "[[{}]]", past,
                                  "apple")
        [skip] = machine.sent[-1][2]["skipped"]
        assert skip["reason"] == "text_limit"
        machine.model_agrees()
        machine.deletes_agree()
        machine.no_text_lost()
    finally:
        machine.teardown()
