"""`PageLinks.judge` on histories where a stale edit's link could open a
page that took the title since. Unmarked: these run in the default suite.
`typed_back` draws two of the three too rarely to rely on."""
from collections.abc import Sequence, Set as AbstractSet
from dataclasses import dataclass, replace
from itertools import pairwise
from typing import Literal

import pytest

from pkm.contracts.ops import BlockUid, ClientId, SyncSeq, text_hash
from pkm.contracts.titles import CanonicalTitle
from pkm.server import stale_text
from pkm.server.page_events import Fate, PageEvents, Window
from pkm.test_data.ids import client_id_of, order_idx_of, raw_title_of, uid_of
from props.harness import (FreshApp, fresh_app, read_db,
                           template_db_path)
from props.model import CLIENT, MBlock
from props.page_links import Draft, PageLinks, link_pairs
from props.strategies import PAGES, TITLES
from props.test_ops_state import (UIDS, Edit, OpsMachine, _head,
                                  _untracked_texts, judge_edit,
                                  no_link_lost_unseen)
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


def _edit(base: str, text: str) -> Edit:
    """The edit that makes `text` of `base`, with one token out at most."""
    had, has = base.split(" "), text.split(" ")
    for dropped in (None, *range(len(had))):
        kept = [token for i, token in enumerate(had) if i != dropped]
        if has[:len(kept)] == kept:
            return Edit(base, text, dropped)
    raise AssertionError((base, text))


Step = tuple[str, ...]


def _play(steps: Sequence[Step], read_at_sync: bool = False,
          dated: bool = True) -> tuple[str, list[str]]:
    """Run `steps` on the server, and judge each device's edits as
    `typed_back` does. The text they leave, and the texts kept.

    ("type", text), ("page", title), ("rename", old, new), ("delete",
    title) and ("block", page, text), a block `REF` refers to, are a user's,
    elsewhere. ("read", device) reads the block;
    ("sync", device) has the device keep its draft. ("send", device, base,
    *texts) is a queue of edits, one request each, and "batch" the same in
    one request, whose sender is not judged. "d2@2" is the device "d2" with
    what it queued after a later sync. With `read_at_sync` the
    judge is told that a device read the block as it last synced, so its
    draft is no older. Not `dated`: no edit says when its device synced."""
    app = fresh_app(template_db_path())
    try:
        client = app.client
        links = PageLinks(app, uid_of("uid_b1"))
        # the journal head a device knows, and the moments it read the block
        # and last synced
        devices: dict[str, tuple[SyncSeq, int, int]] = {}
        # the moment each device, as of one sync, last typed in the block
        typed_at: dict[str, int] = {}

        def post(sender: str, ops: list[dict], seen: SyncSeq | None) -> None:
            r = client.post("/api/ops", json={
                "client_id": sender, "seen_seq": seen, "ops": ops,
                "batch_id": f"batch_{len(links.moments):04}"})
            assert r.status_code == 200, r.text

        for step, *names in steps:
            if step == "type":
                post("a user", [{"op": "update_text", "uid": links.uid,
                                 "text": names[0]}], None)
                links.saw(sent=(names[0],))
                typed_at["a user"] = len(links.moments) - 1
            elif step == "page":
                post("a user", [{"op": "create_page",
                                 "page_title": names[0]}], None)
                links.saw()
            elif step == "block":
                post("a user", [{"op": "create", "uid": UIDS[1],
                                 "page_title": names[0], "parent_uid": None,
                                 "order_idx": 0, "text": names[1]}], None)
                links.saw()
            elif step == "rename":
                _rename(client, *names, allow_merge=True)
                links.saw(moved=(names[0], names[1]))
            elif step == "delete":
                assert client.delete(f"/api/page/{names[0]}"
                                     ).status_code == 200
                links.saw(died=names[0])
            elif step in ("read", "sync"):
                [device] = names
                now = len(links.moments) - 1
                read = now if step == "read" else devices[device][1]
                devices[device] = _latest_seq(client), read, now
            elif step == "batch":
                device, *texts = names
                seen, _, synced = devices[device]
                asof = links.taken_from(Draft(
                    client_id_of(device), (texts[0],), synced, synced,
                    len(links.moments), dated=True))
                assert dated
                post(client_id_of(device), [
                    {"op": "update_text", "uid": links.uid, "text": text,
                     "base_text_hash": text_hash(base)}
                    for base, text in pairwise(texts)], seen)
                links.saw(sent=tuple(texts[1:]), by=client_id_of(device),
                          asof=asof)
                typed_at[device] = len(links.moments) - 1
            else:
                device, *texts = names
                seen, read, synced = devices[device]
                read = synced if read_at_sync else read
                sender, until = client_id_of(device.split("@")[0]), len(links.moments)
                since = max(read, typed_at.get(device, 0))
                alone = all(at <= since for at in typed_at.values())
                for n, text in enumerate(texts[1:], start=1):
                    bases = tuple(texts[:n])
                    before, was = _untracked_texts(app, ML), _ml_texts(
                        client)[0]
                    asof = links.taken_from(Draft(
                        sender, bases[-1:], synced, synced, len(links.moments),
                        dated=dated))
                    post(sender, [{
                        "op": "update_text", "uid": links.uid, "text": text,
                        "base_text_hash": text_hash(bases[-1])}],
                        seen if dated else None)
                    after, now_reads = _untracked_texts(app, ML), _ml_texts(
                        client)[0]
                    judge_edit(links, _edit(bases[-1], text), sender,
                               alone or n > 1, [read], synced, before, after, was, now_reads, dated)
                    links.saw(sent=(text,), by=sender, asof=asof)
                    draft = Draft(sender, bases, read, synced, until,
                                  dated=dated)
                    for name, end in link_pairs(text, now_reads):
                        links.judge(name, end, draft, after.values())
                typed_at[device] = len(links.moments) - 1
        kept = _untracked_texts(app, ML)
        # the texts parked, not the headers they are under
        return _ml_texts(client)[0], [
            text for text in kept.values() if "conflict" not in text
            and text in {m.text for m in links.moments}]
    finally:
        app.close()


BOTH, D, REF = "[[Aa]] [[Bb]]", "d2", f"(({UIDS[1]}))"


@dataclass(frozen=True)
class Limit:
    """A history that ends in an accepted case, the text and copies it
    leaves, and the allowance of `PageLinks` that lets it."""
    steps: tuple[Step, ...]
    now: str
    copies: list[str]
    allowance: str
    # whether what lands is wrong for a draft read at its device's last sync
    kept_draft: bool = False
    # whether its edits say when their device synced
    dated: bool = True
    # another allowance that lets it too
    also: str | None = None


# A device adds a link by a title no page had when it synced, and one has
# taken it by the time the edit lands. The block holds the edit as sent.
AHEAD: tuple[Step, ...] = (
    ("type", "k"), ("read", D), ("page", "Aa"), ("rename", "Aa", "Bb"),
    ("send", D, "k", "k [[Bb]]"))
AHEAD_NEXT: Step = ("send", D, "k [[Bb]]", "k [[Bb]] x")
# A later edit, its text sent again by another device.
SENT_AGAIN: tuple[Step, ...] = (
    ("type", "k [[Aa]]"), ("read", "d1"), ("rename", "Aa", "Bb"),
    ("read", D), ("page", "Ee"),
    ("send", "d1", "k [[Aa]]", "k [[Aa]]"), ("rename", "Bb", "Cc"),
    ("type", "k [[Aa]]"), ("type", "over"), ("rename", "Aa", "Bb"),
    ("send", D, "k [[Bb]]", "k [[Aa]]", "k [[Aa]] x"))
# An edit back to words that the block held for a later page, whose rename
# left the text that the edit's own page's does.
TWO_AGES: tuple[Step, ...] = (
    ("type", "[[Aa]] k"), ("read", D), ("rename", "Aa", "Cc"),
    ("page", "Aa"), ("type", "[[Aa]]"), ("rename", "Aa", "Bb"),
    ("delete", "Bb"), ("type", "[[Cc]] k"), ("rename", "Cc", "Bb"),
    ("send", D, "[[Aa]] k", "[[Aa]]"))
TWO_AGES_NEXT: Step = ("send", D, "[[Aa]]", "[[Aa]] x")
# contracts/write-path.md § How old a text is has a row for each. The gate's
# own runs seldom draw some and cannot draw others, so an allowance that
# nothing needs any more would not show there.
LIMITS = {
    "the same text before, typed back": Limit((
        ("type", "[[Aa]] k"), ("rename", "Aa", "Bb"), ("type", "[[Aa]] k"),
        ("read", D), ("type", "over"), ("rename", "Aa", "Cc"),
        ("send", D, "[[Aa]] k", "[[Aa]] k x")),
        "[[Bb]] k x", ["over"], "_same_text_before"),
    "the same text before, sent by the device": Limit((
        ("type", "k [[Bb]]"), ("page", "Aa"), ("read", D),
        ("rename", "Aa", "Cc"), ("send", D, "k [[Bb]]", "k [[Aa]]"),
        ("page", "Aa"), ("type", "k [[Aa]]"), ("read", D), ("type", "over"),
        ("send", D, "k [[Aa]]", "k [[Aa]] x")),
        "k [[Cc]] x", ["over"], "_same_text_before"),
    "the same text before, sent again within a batch": Limit((
        ("type", BOTH), ("read", "d1"), ("rename", "Aa", "Dd"),
        ("type", BOTH), ("read", D), ("delete", "Aa"),
        ("batch", "d1", BOTH, BOTH, "[[Bb]]"),
        ("send", D, BOTH, f"{BOTH} x")),
        "[[Dd]] [[Bb]] x", ["[[Bb]]"], "_same_text_before"),
    "the same text since": Limit((
        ("type", "[[Aa]] k"), ("read", D), ("rename", "Aa", "Bb"),
        ("page", "Aa"), ("type", "[[Aa]] k"), ("sync", D),
        ("rename", "Aa", "Cc"), ("send", D, "[[Aa]] k", "[[Aa]] k x")),
        "[[Cc]] k x", [], "_same_text_since"),
    "typed over": Limit((
        ("type", "[[Aa]] k"), ("read", D), ("type", "over"),
        ("rename", "Aa", "Bb"), ("page", "Aa"), ("sync", D),
        ("send", D, "[[Aa]] k", "[[Aa]] k x")),
        "[[Aa]] k x", ["over"], "_typed_over", kept_draft=True),
    "another device sends the text again": Limit((
        ("type", "k [[Aa]]"), ("read", D), ("rename", "Aa", "Bb"),
        ("page", "Aa"), ("read", "d1"), ("rename", "Aa", "Cc"), ("sync", D),
        ("send", "d1", "k [[Bb]]", "k [[Aa]]"),
        ("send", D, "k [[Aa]]", "k [[Aa]] x")),
        "k [[Aa]] x", ["k [[Cc]]"], "_typed_over"),
    "a link added to a title that moved on": Limit((
        ("type", "[[Cc]]"), ("page", "Aa"), ("read", D),
        ("rename", "Cc", "Dd"), ("rename", "Aa", "Bb"), ("sync", D),
        ("send", D, "[[Cc]]", "[[Cc]] [[Aa]]")),
        "[[Dd]] [[Bb]]", [], "_link_added"),
    "the same, the text typed back": Limit((
        ("type", "[[Cc]]"), ("page", "Aa"), ("read", D), ("type", "over"),
        ("rename", "Aa", "Bb"), ("page", "Aa"), ("type", "[[Cc]]"),
        ("rename", "Cc", "Dd"), ("rename", "Aa", "Ee"), ("sync", D),
        ("send", D, "[[Cc]]", "[[Cc]] [[Aa]]")),
        "[[Dd]] [[Ee]]", [], "_link_added"),
    "the same, no page having the title then": Limit((
        ("type", "[[Cc]]"), ("read", D), ("rename", "Cc", "Dd"),
        ("page", "Aa"), ("rename", "Aa", "Bb"), ("sync", D), ("page", "Ee"),
        ("rename", "Ee", "Aa"), ("send", D, "[[Cc]]", "[[Cc]] [[Aa]]")),
        "[[Dd]] [[Bb]]", [], "_link_added"),
    "a needless copy, and the wrong page": Limit((
        ("type", BOTH), ("read", D), ("rename", "Aa", "Dd"),
        ("rename", "Bb", "Aa"), ("sync", D), ("rename", "Aa", "Bb"),
        ("rename", "Dd", "Aa"), ("rename", "Aa", "Dd"),
        ("send", D, BOTH, f"{BOTH} x")),
        "[[Bb]] [[Bb]] x", ["[[Dd]] [[Bb]]"], "reopened", kept_draft=True,
        also="taken_since"),
    "a kept link goes plain": Limit((
        ("type", BOTH), ("read", D), ("rename", "Aa", "Dd"), ("sync", D),
        ("page", "Aa"), ("delete", "Aa"), ("rename", "Dd", "Aa"),
        ("send", D, BOTH, f"{BOTH} x")),
        "Aa [[Bb]] x", [BOTH], "came_back", kept_draft=True),
    "a later edit's link goes plain": Limit((
        ("type", BOTH), ("read", D), ("rename", "Bb", "Cc"), ("sync", D),
        ("type", f"{BOTH} river"), ("delete", "Bb"), ("rename", "Cc", "Bb"),
        ("send", D, BOTH, BOTH, f"{BOTH} x")),
        "[[Aa]] Bb x", ["[[Aa]] Bb river", BOTH], "_later_edit",
        kept_draft=True),
    "a later edit's link opens the wrong page": Limit((
        ("type", BOTH), ("read", D), ("rename", "Bb", "Cc"), ("sync", D),
        ("type", f"{BOTH} river"), ("rename", "Bb", "Dd"),
        ("rename", "Cc", "Bb"), ("send", D, BOTH, BOTH, f"{BOTH} x")),
        "[[Aa]] [[Dd]] x", ["[[Aa]] [[Dd]] river", BOTH], "_later_edit",
        kept_draft=True),
    "a later edit, its text sent again by another device": Limit(
        SENT_AGAIN,
        "k [[Cc]] x", ["over", "k [[Bb]]"], "_step_outlasts_the_sync"),
    "a needless copy, by the same later edit": Limit(
        SENT_AGAIN,
        "k [[Cc]] x", ["over", "k [[Bb]]"], "read_two_ways"),
    "a link goes plain, a draft's page back and the other gone": Limit((
        ("type", BOTH), ("read", D), ("rename", "Aa", "Dd"),
        ("rename", "Bb", "Aa"), ("sync", D), ("rename", "Aa", "Bb"),
        ("rename", "Dd", "Aa"), ("delete", "Bb"),
        ("send", D, BOTH, f"{BOTH} x")),
        "Bb [[Bb]] x", ["[[Aa]] Bb"], "came_back", kept_draft=True),
    "the same, its page merged into the title's next one": Limit((
        ("type", BOTH), ("read", D), ("rename", "Aa", "Dd"), ("sync", D),
        ("page", "Aa"), ("delete", "Aa"), ("page", "Aa"),
        ("rename", "Dd", "Aa"), ("send", D, BOTH, f"{BOTH} x")),
        "Aa [[Bb]] x", [BOTH], "came_back", kept_draft=True),
    "a link taken out, a title taken between two syncs": Limit((
        ("type", "k [[Aa]]"), ("page", "Cc"), ("read", D),
        ("rename", "Aa", "Bb"), ("rename", "Cc", "Dd"), ("read", "d2@2"),
        ("delete", "Dd"), ("send", D, "k [[Aa]]", "k [[Aa]] [[Dd]]"),
        ("send", "d2@2", "k [[Aa]] [[Dd]]", "k [[Aa]] [[Dd]] x",
         "k [[Dd]] x")),
        "k Dd x", ["k [[Bb]] [[Dd]]", "k [[Bb]] Dd x"], "taken_between"),
    "a title taken before one sync and left before the next": Limit((
        ("type", "[[Aa]] k"), ("page", "Ee"), ("read", D),
        ("rename", "Aa", "Cc"), ("rename", "Ee", "Bb"), ("sync", D),
        ("read", "d2@2"), ("send", D, "[[Aa]] k", "[[Aa]] k [[Bb]]"),
        ("rename", "Bb", "Dd"), ("sync", "d2@2"),
        ("send", "d2@2", "[[Aa]] k [[Bb]]", "[[Aa]] k [[Bb]] x")),
        "[[Cc]] k [[Bb]] x", [], "_same_text_before"),
    "a link typed to a title no page had": Limit((
        ("type", "[[Dd]] [[Aa]]"), ("page", "Cc"), ("read", D),
        ("rename", "Aa", "Bb"),
        ("send", D, "[[Dd]] [[Aa]]", "[[Dd]] [[Aa]] [[Bb]]"),
        ("rename", "Bb", "Cc"),
        ("send", D, "[[Dd]] [[Aa]] [[Bb]]", "[[Dd]] [[Aa]] [[Bb]] x")),
        "[[Dd]] [[Cc]] [[Bb]] x", ["[[Dd]] [[Cc]] [[Cc]]"],
        "taken_since"),
    "the same, the block holding the text as sent": Limit((
        ("type", "k"), ("page", "Cc"), ("read", D), ("page", "Aa"),
        ("rename", "Aa", "Bb"), ("send", D, "k", "k [[Bb]]"),
        ("rename", "Bb", "Cc"), ("send", D, "k [[Bb]]", "k [[Bb]] x")),
        "k [[Bb]] x", ["k [[Cc]]"], "taken_since"),
    "a device that cannot say when it synced": Limit((
        ("type", "[[Aa]] k"), ("read", D), ("rename", "Aa", "Cc"),
        ("page", "Aa"), ("type", "[[Aa]]"), ("rename", "Aa", "Bb"),
        ("delete", "Bb"), ("type", "[[Cc]] k"), ("rename", "Cc", "Bb"),
        ("send", D, "[[Aa]] k", "[[Aa]]", "[[Aa]] x")),
        "Bb x", ["[[Bb]]"], "read_two_ways", dated=False),
    "a link added to such a title, then another taken out": Limit((
        ("type", "[[Aa]] [[Cc]]"), ("read", D), ("rename", "Aa", "Bb"),
        ("send", D, "[[Aa]] [[Cc]]", "[[Aa]] [[Cc]] [[Bb]]",
         "[[Aa]] [[Bb]]")),
        "[[Bb]] [[Bb]]", ["[[Bb]] [[Cc]] [[Bb]]"], "taken_since"),
    "the same words for a later page, then another link taken out": Limit((
        ("type", "[[Aa]] [[Dd]] k"), ("read", D), ("rename", "Aa", "Cc"),
        ("type", "[[Aa]] [[Dd]]"), ("rename", "Aa", "Bb"),
        ("delete", "Bb"), ("rename", "Cc", "Bb"),
        ("send", D, "[[Aa]] [[Dd]] k", "[[Aa]] [[Dd]]", "[[Aa]]")),
        "[[Bb]]", ["Bb [[Dd]]", "[[Bb]] [[Dd]]"], "read_two_ways"),
    "no sync position, the page meant deleted too": Limit((
        ("type", "[[Aa]] k"), ("read", D), ("rename", "Aa", "Cc"),
        ("type", "[[Aa]]"), ("rename", "Aa", "Bb"), ("delete", "Bb"),
        ("type", "[[Cc]] k"), ("rename", "Cc", "Bb"), ("type", "over"),
        ("delete", "Bb"), ("send", D, "[[Aa]] k", "[[Aa]]", "[[Aa]] x")),
        "Bb x", ["over", "[[Bb]]"], "read_two_ways", dated=False),
    "a link added, a page merged into its title": Limit((
        ("type", "[[Aa]] k"), ("page", "Bb"), ("read", D), ("delete", "Bb"),
        ("page", "Bb"), ("rename", "Aa", "Bb"),
        ("send", D, "[[Aa]] k", "[[Aa]] k [[Bb]]")),
        "[[Bb]] k Bb", ["[[Bb]] k"], "merged_into"),
    "the same, in place of the link it had": Limit((
        ("type", "[[Aa]] k"), ("page", "Bb"), ("read", D), ("delete", "Bb"),
        ("page", "Bb"), ("rename", "Aa", "Bb"),
        ("send", D, "[[Aa]] k", "k [[Bb]]")),
        "k Bb", ["[[Bb]] k"], "merged_into"),
    "a link added, a copy linking the page that took its title": Limit((
        ("type", f"[[Dd]] {REF}"), ("page", "Bb"),
        ("block", "Ee", "see[[Aa]]"), ("read", D), ("delete", "Bb"),
        ("rename", "Aa", "Bb"), ("delete", "Ee"),
        ("send", D, f"[[Dd]] {REF}", f"[[Dd]] {REF} [[Bb]]")),
        "[[Dd]] see[[Bb]] Bb", ["[[Dd]] see[[Bb]]"], "came_with_a_copy"),
}

# A user types the block's words again after the device's first edit: the
# steps, the text its next edit leaves, the copy, and whether it is dated.
TYPED_BY_A_USER: dict[str, tuple[tuple[Step, ...], str, str, bool]] = {
    "typed ahead, in place of another link": ((
        ("type", "[[Dd]] [[Aa]]"), ("page", "Cc"), ("read", D),
        ("rename", "Aa", "Bb"),
        ("send", D, "[[Dd]] [[Aa]]", "[[Dd]] [[Aa]] [[Bb]]"),
        ("rename", "Bb", "Cc"), ("type", "over"),
        ("type", "[[Dd]] [[Cc]] [[Cc]]"),
        ("send", D, "[[Dd]] [[Aa]] [[Bb]]", "[[Dd]] [[Aa]] [[Bb]] x")),
        "[[Dd]] [[Cc]] [[Bb]] x", "[[Dd]] [[Cc]] [[Cc]]", True),
    "the block holding the text as sent": ((
        *AHEAD, ("rename", "Bb", "Cc"), ("type", "over"),
        ("type", "k [[Cc]]"), AHEAD_NEXT),
        "k [[Bb]] x", "k [[Cc]]", True),
    "the same after a merge": ((
        *AHEAD, ("page", "Cc"), ("rename", "Bb", "Cc"), ("type", "over"),
        ("type", "k [[Cc]]"), AHEAD_NEXT),
        "k [[Bb]] x", "k [[Cc]]", True),
    "the same, the user's link to another page": ((
        *AHEAD, ("rename", "Bb", "Cc"), ("type", "over"),
        ("rename", "Cc", "Ee"), ("page", "Cc"), ("type", "k [[Cc]]"),
        AHEAD_NEXT),
        "k [[Bb]] x", "k [[Cc]]", True),
    "the same, the page deleted": ((
        *AHEAD, ("rename", "Bb", "Cc"), ("delete", "Cc"),
        ("type", "k [[Cc]]"), AHEAD_NEXT),
        "k [[Bb]] x", "k [[Cc]]", True),
    "the same words for a later page, then renamed": ((
        *TWO_AGES, ("rename", "Bb", "Ee"), ("type", "[[Bb]]"),
        TWO_AGES_NEXT), "[[Ee]] x", "[[Bb]]", True),
    "the same words for a later page, both pages deleted": ((
        *TWO_AGES, ("delete", "Bb"), ("type", "[[Bb]]"), TWO_AGES_NEXT),
        "Bb x", "[[Bb]]", True),
    "no sync position": ((
        *TWO_AGES, ("type", "over"), ("type", "[[Bb]]"), TWO_AGES_NEXT),
        "Bb x", "[[Bb]]", False),
    "no sync position, the link to another page": ((
        *TWO_AGES, ("type", "over"), ("rename", "Bb", "Ee"), ("page", "Bb"),
        ("type", "[[Bb]]"), TWO_AGES_NEXT),
        "Bb x", "[[Bb]]", False),
}
JUDGED_IN = {"reopened": "own_edits_never_conflict",
             "came_back": "own_edits_never_conflict",
             "merged_into": "own_edits_never_conflict",
             "taken_between": "own_edits_never_conflict",
             "came_with_a_copy": "own_edits_never_conflict",
             "taken_since": "own_edits_never_conflict",
             "read_two_ways": "own_edits_never_conflict"}


@pytest.mark.parametrize("name", LIMITS)
def test_each_limit_ends_as_the_contract_says(name: str) -> None:
    text, copies = _play(LIMITS[name].steps, dated=LIMITS[name].dated)
    assert text == LIMITS[name].now
    assert sorted(copies) == sorted(LIMITS[name].copies)


@pytest.mark.parametrize("steps,now", [
    ([("type", "[[Aa]] k"), ("read", D), ("read", "d2@2"),
      ("rename", "Aa", "Cc"), ("sync", "d2@2"), ("rename", "Cc", "Aa"),
      ("rename", "Aa", "Dd"),
      ("send", D, "[[Aa]] k", "[[Aa]] k x", "[[Aa]] k"),
      ("send", "d2@2", "[[Aa]] k", "[[Aa]] k z")], "[[Dd]] k z"),
    ([("type", "[[Aa]] k"), ("read", D), ("read", "d2@2"),
      ("rename", "Aa", "Cc"), ("page", "Aa"), ("type", "[[Aa]]"),
      ("sync", "d2@2"),
      ("rename", "Aa", "Bb"), ("delete", "Bb"), ("type", "[[Cc]] k"),
      ("rename", "Cc", "Bb"), ("send", D, "[[Aa]] k", "[[Aa]]"),
      ("send", "d2@2", "[[Aa]]", "[[Aa]] x")], "[[Bb]] x"),
])
def test_an_edit_on_the_devices_own_older_text_follows_its_link(
        steps, now) -> None:
    """The device sends words that the block held for a later rename, from
    before it. After a sync it goes on from those words."""
    assert _play(steps) == (now, [])


@pytest.mark.parametrize("first", [(), (f"[[Aa]] {REF}",)],
                         ids=["one edit", "an edit of no change first"])
def test_a_dead_ref_that_stays_says_nothing_of_a_texts_age(first) -> None:
    """Another device's batch sends the draft's text as it was, with a
    `((ref))` that no copy goes in for. The draft is read as it is without
    that edit: the same text before."""
    text = f"[[Aa]] {REF}"
    assert _play([
        ("type", text), ("block", "Ee", "copied"), ("rename", "Aa", "Bb"),
        ("read", "d1"), ("delete", "Ee"), ("delete", "Bb"),
        ("type", f"[[Bb]] {REF}"), ("rename", "Bb", "Aa"), ("read", D),
        ("batch", "d1", text, *first, f"{text} k"),
        ("send", D, text, f"{text} x")]) == (f"Bb {REF} x", [f"{text} k"])


def test_a_dated_link_that_goes_plain_with_a_later_page_is_caught(
        monkeypatch: pytest.MonkeyPatch) -> None:
    """The limit is of an edit that does not say when its device synced."""
    limit = LIMITS["a device that cannot say when it synced"]
    *before, (_, _, first, second, third) = limit.steps
    steps = [*before[:2], ("read", "d2@2"), *before[2:5], ("sync", "d2@2"),
             *before[5:], ("send", D, first, second),
             ("send", "d2@2", second, third)]
    assert _play(steps) == ("[[Bb]] x", [])
    monkeypatch.setattr(stale_text.RewriteStep, "age_for",
                        lambda step, _: step.base_seq)
    expect_caught(lambda: _play(steps), "no_link_lost_unseen")


def test_an_undated_queue_is_as_old_as_each_edits_own_text() -> None:
    """The first edit sends a text that the block held after its base, and
    the page linked there has been renamed since."""
    text, copies = _play([
        ("type", "[[Bb]] [[Cc]]"), ("read", D), ("rename", "Cc", "Dd"),
        ("delete", "Bb"), ("type", "[[Bb]] [[Dd]]"), ("delete", "Bb"),
        ("rename", "Dd", "Bb"),
        ("send", D, "[[Bb]] [[Cc]]", "[[Bb]] [[Dd]]", "[[Bb]] [[Dd]] x")],
        dated=False)
    assert text == "Bb [[Bb]] x"
    assert sorted(copies) == ["Bb [[Bb]]", "Bb [[Dd]]"]


@pytest.mark.parametrize("name", TYPED_BY_A_USER)
def test_a_link_a_user_typed_where_the_senders_is_unsure_is_kept(
        monkeypatch: pytest.MonkeyPatch, name: str) -> None:
    """Without the condition that keeps it, the check sees it go."""
    steps, now, kept, dated = TYPED_BY_A_USER[name]
    assert _play(steps, dated=dated) == (now, [kept])
    _trusting(monkeypatch, "unnamed" if "[[Bb]]" in steps[-1][2]
              else "own_base_seq")
    expect_caught(lambda: _play(steps, dated=dated), "no_link_lost_unseen")


def _trusting(monkeypatch: pytest.MonkeyPatch,
              what: Literal["unnamed", "own_base_seq"]) -> None:
    """A walk is not in doubt for `what`."""
    real = stale_text._in_doubt

    def in_doubt(asked: Sequence[stale_text._Asked],
                 steps: Sequence[stale_text.RewriteStep],
                 age: stale_text.TextAge, events: PageEvents,
                 client_id: ClientId) -> bool:
        if what == "unnamed":
            asked = [one for one in asked if one.fate.kind != "unnamed"]
        else:
            steps = [replace(step, own_base_seq=None) for step in steps]
        return real(asked, steps, age, events, client_id)

    monkeypatch.setattr(stale_text, "_in_doubt", in_doubt)


# A user types a link in the place of one that the device goes on to take out,
# in the same words: the steps, and what the block then has.
IN_ITS_PLACE: dict[str, tuple[tuple[Step, ...], str]] = {
    "its page renamed": ((
        ("type", "[[Aa]] k"), ("read", D), ("rename", "Aa", "Bb"),
        ("type", "[[Aa]] k")), "[[Aa]] k"),
    "its page deleted": ((
        ("type", "[[Aa]] k"), ("read", D), ("delete", "Aa"),
        ("type", "[[Aa]] k")), "[[Aa]] k"),
    "the new page renamed too": ((
        ("type", "[[Aa]] k"), ("read", D), ("rename", "Aa", "Bb"),
        ("type", "[[Aa]] k"), ("rename", "Aa", "Cc")), "[[Cc]] k"),
    "the words a rename left": ((
        ("type", "[[Aa]] k"), ("read", D), ("rename", "Aa", "Bb"),
        ("rename", "Bb", "Cc"), ("type", "[[Bb]] k")), "[[Bb]] k"),
}


@pytest.mark.parametrize("name", IN_ITS_PLACE)
def test_a_link_typed_in_place_of_one_taken_out_is_kept(
        monkeypatch: pytest.MonkeyPatch, name: str) -> None:
    steps, had = IN_ITS_PLACE[name]
    steps = (*steps, ("send", D, "[[Aa]] k", "k"))
    assert _play(steps) == ("k", [had])
    monkeypatch.setattr(stale_text, "may_be_typed_since", lambda *_: False)
    expect_caught(lambda: _play(steps), "no_link_typed_in_place_goes_unseen")


def test_a_link_typed_in_place_goes_with_a_draft_kept_through_a_sync() -> None:
    """An accepted limit (contracts/write-path.md § How old a text is): the
    edit's `seen_seq` is from after the rename that its words are older
    than."""
    assert _play([("type", "[[Aa]] k"), ("read", D), ("rename", "Aa", "Bb"),
                  ("sync", D), ("type", "[[Aa]] k"),
                  ("send", D, "[[Aa]] k", "k")]) == ("k", [])


# A device alone takes its own link out: the renames before, and whether an
# event outside the walk was of the title that the block has by then.
ITS_OWN_LINK: dict[str, tuple[tuple[Step, ...], bool]] = {
    "renamed": ((("rename", "Aa", "Bb"),), False),
    "renamed and back": (
        (("rename", "Aa", "Bb"), ("rename", "Bb", "Aa")), True),
    "a title another page had": (
        (("page", "Bb"), ("rename", "Bb", "Cc"), ("rename", "Aa", "Bb")),
        True),
    "a title a deleted page had": (
        (("page", "Bb"), ("delete", "Bb"), ("rename", "Aa", "Bb")), True),
    "merged with the page that had the title": (
        (("page", "Bb"), ("rename", "Bb", "Aa"), ("rename", "Aa", "Bb")),
        True),
}


@pytest.mark.parametrize("name", ITS_OWN_LINK)
def test_a_device_alone_takes_out_its_own_link_with_no_copy(
        monkeypatch: pytest.MonkeyPatch, name: str) -> None:
    """A rule that any event of the title outside the walk tells of a link
    typed since would keep a copy of most."""
    turns, had_events = ITS_OWN_LINK[name]
    steps = (("type", "[[Aa]] k"), ("read", D), *turns,
             ("send", D, "[[Aa]] k", "k"))
    assert _play(steps) == ("k", [])

    def any_event(titles: AbstractSet[CanonicalTitle],
                  steps: Sequence[stale_text.RewriteStep],
                  age: stale_text.TextAge, events: PageEvents) -> bool:
        walked = stale_text._walked(steps)
        return any(event.old in titles and not walked.holds(event.seq)
                   for event in events.after(age.since))

    monkeypatch.setattr(stale_text, "may_be_typed_since", any_event)
    if had_events:
        expect_caught(lambda: _play(steps), "own_edits_never_conflict")
    else:
        assert _play(steps) == ("k", [])


@pytest.mark.parametrize("name", LIMITS)
def test_each_limit_holds_for_the_queues_next_edit(name: str) -> None:
    """The next edit is judged as well, and goes on from the same reading."""
    *before, queue = LIMITS[name].steps
    text, copies = _play([*before, (*queue, f"{queue[-1]} z")],
                         dated=LIMITS[name].dated)
    assert text == f"{LIMITS[name].now} z"
    assert sorted(copies) == sorted(LIMITS[name].copies)


def test_a_link_taken_out_past_another_devices_edit_leaves_a_copy() -> None:
    """The one limit of the contract with no allowance: the sender is not
    alone. The same edit with no link taken out leaves none."""
    text = f"{BOTH} k"
    before = [("type", BOTH), ("page", "Cc"), ("read", "d1"), ("read", D),
              ("rename", "Aa", "Dd"), ("send", "d1", BOTH, text)]
    assert _play([*before, ("send", D, text, "[[Aa]] k x")]) == (
        "[[Dd]] k x", ["[[Dd]] [[Bb]] k"])
    assert _play([*before, ("send", D, text, f"{text} x")]) == (
        "[[Dd]] [[Bb]] k x", [])


@pytest.mark.parametrize("name", LIMITS)
def test_each_limit_is_needed(monkeypatch: pytest.MonkeyPatch, name: str
                              ) -> None:
    limit = LIMITS[name]
    for allowance in filter(None, (limit.allowance, limit.also)):
        monkeypatch.setattr(PageLinks, allowance, lambda *_: False)
    expect_caught(lambda: _play(limit.steps, dated=limit.dated), JUDGED_IN.get(
        limit.allowance, "links_open_their_pages"))


def test_the_same_text_read_at_the_sync_needs_no_limit(
        monkeypatch: pytest.MonkeyPatch) -> None:
    limit = LIMITS["the same text since"]
    monkeypatch.setattr(PageLinks, limit.allowance, lambda *_: False)
    assert _play(limit.steps, read_at_sync=True)[0] == limit.now


@pytest.mark.parametrize(
    "name", [name for name, limit in LIMITS.items() if limit.kept_draft])
def test_no_limit_covers_a_draft_as_new_as_its_sync(
        monkeypatch: pytest.MonkeyPatch, name: str) -> None:
    if other := LIMITS[name].also:
        monkeypatch.setattr(PageLinks, other, lambda *_: False)
    expect_caught(lambda: _play(LIMITS[name].steps, read_at_sync=True),
                  "own_edits_never_conflict", "links_open_their_pages")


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


def test_the_machine_sends_a_text_again_from_after_a_routes_step() -> None:
    """The page that took the name went the way the first did, so the op's
    step is between the same two texts as the first rename's, and must not
    take its age. `typed_back` hardly ever draws this."""
    machine, uid = OpsMachine(), UIDS[0]
    a, b, c = (raw_title_of(t) for t in TITLES if t != PAGES[0])
    text = f"see [[{a}]]"

    def send(sent: str, base: str | None = None, seen: SyncSeq | None = None
             ) -> tuple[str, ...]:
        op = {"op": "update_text", "uid": uid, "text": sent}
        if base is not None:
            op["base_text_hash"] = text_hash(base)
        return machine._send([op], seen).paths

    try:
        machine.seed([MBlock(
            uid=uid, page=PAGES[0], parent=None, order_idx=order_idx_of(0),
            text=text, heading=None, collapsed=False, view_type=None)])
        assert machine.app is not None
        machine._rename_page(a, b)
        machine._rename_page(b, c)
        send(text)
        send("typed over")
        seen = _head(machine.app)
        machine._rename_page(a, b)
        assert "text: sent again, from later" in send(
            text, "typed over", seen)
        send(f"{text} x", text, seen)
        assert machine.model.blocks[uid].text == f"see [[{b}]] x"
        machine.model_agrees()
        machine.deletes_agree()
        machine.no_text_lost()
    finally:
        machine.teardown()


def _stored(app: FreshApp, uid: BlockUid) -> str:
    with read_db(app.config.db_path) as con:
        [row] = con.select("SELECT text FROM blocks WHERE uid = ?", (uid,))
    return row["text"]


def _typed_back_where_a_copy_had_a_link(gone: bool, check: str) -> None:
    """A block refers to one that links another page. The page of that block
    is deleted, and the linked one is deleted or renamed. Someone types the
    link back, and an edit from before it all arrives. `check` judges what
    it leaves."""
    machine, (uid, ref) = OpsMachine(), UIDS[:2]
    source, linked, new = [
        raw_title_of(t) for t in TITLES if t != PAGES[0]][:3]
    text, base = f"see [[{linked}]]", f"(({ref}))"
    edit = Edit(f"{base} k", f"{base} k x", None)
    try:
        machine.seed([MBlock(
            uid=u, page=page, parent=None, order_idx=order_idx_of(0),
            text=held, heading=None, collapsed=False, view_type=None)
            for u, page, held in ((uid, PAGES[0], edit.base),
                                  (ref, source, text))])
        app = machine.app
        assert app is not None
        seen = _head(app)
        machine._delete_page(source)
        if gone:
            machine._delete_page(linked)
        else:
            machine._rename_page(linked, new)
        was = f"{text} k"
        machine._send([{"op": "update_text", "uid": uid, "text": was}], None)
        machine._send([{"op": "update_text", "uid": uid, "text": edit.sent,
                        "base_text_hash": text_hash(edit.base)}], seen)
        now = _stored(app, uid)
        assert now == f"see {linked if gone else f'[[{new}]]'} k x"
        if check == "no_link_lost_unseen":
            no_link_lost_unseen(edit, was, now,
                                _untracked_texts(app, "").values())
        else:
            getattr(machine, check)()
    finally:
        machine.teardown()


@pytest.mark.parametrize("gone", [True, False], ids=["deleted", "renamed"])
@pytest.mark.parametrize("check", ["no_link_lost_unseen", "no_text_lost",
                                   "model_agrees"])
def test_a_link_typed_back_where_a_copy_had_one_is_kept(
        monkeypatch: pytest.MonkeyPatch, gone: bool, check: str) -> None:
    """`typed_back` draws this in few runs. Each check passes, and two see
    it when neither the copies' links nor one typed in place of another is
    asked about."""
    _typed_back_where_a_copy_had_a_link(gone, check)
    if check == "model_agrees":
        return
    real = stale_text.land_text
    monkeypatch.setattr(
        stale_text, "land_text",
        lambda *a, **k: real(*a, **k)._replace(brought=frozenset()))
    monkeypatch.setattr(stale_text, "may_be_typed_since", lambda *_: False)
    expect_caught(
        lambda: _typed_back_where_a_copy_had_a_link(gone, check), check)
