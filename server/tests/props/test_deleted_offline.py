"""A guarded delete by a device that missed renames, merges and page deletes.

- It takes no word, and no link to a page, that the device did not show,
  unless the text that had it is kept as a conflict copy.
- Where nobody else typed, it leaves no copy, but for the cases that
  docs/architecture/contracts/write-path.md § What a deleting device showed
  accepts.

Both are stated by the pages that links open (`PageLinks`) and by who typed,
without the model. `OpsMachine` compares the server with the model as well."""
from __future__ import annotations

from collections.abc import Callable, Mapping, Sequence
from dataclasses import dataclass, replace

import pytest
from hypothesis import given, settings, strategies as st

from hostile import event
from pkm.contracts.ops import (BlockUid, ClientId, SyncSeq, subtree_hash,
                               text_hash)
from pkm.contracts.titles import RawTitle
from pkm.test_data.ids import order_idx_of, raw_title_of
from props.harness import examples, merge_floors
from props.model import CLIENT, MBlock, link_counts
from props.page_links import COPIED, PageLinks
from props.strategies import PAGES, TITLES
from props.test_ops_state import (OTHER, UIDS, OpsMachine, _head,
                                  _untracked_texts)

pytestmark = pytest.mark.proptest

# COPIED is one of UIDS, the third
ROOT, CHILD, MADE, ANCHOR = UIDS[0], UIDS[3], UIDS[4], UIDS[5]
NAMES = [raw_title_of(t) for t in TITLES if t != PAGES[0]]
REF = f"(({COPIED}))"
TURNS = ("rename", "rename", "delete", "merge", "take name", "add a word",
         "type back", "type in the copied block")
# Turns that free draws seldom put in this order: a link typed back, and a
# word that only a copy still has.
SCENES: tuple[tuple[str, ...], ...] = (
    (), (), ("rename", "type back"), ("rename", "type back", "rename"),
    ("type in the copied block", "delete the copied block"))


@dataclass(frozen=True)
class Shown:
    """A text a device shows for a block, its links as of the moment `at` of
    `PageLinks`."""
    text: str
    at: int


def unseen(shown: Shown, stored: str, links: PageLinks,
           copied_over: bool) -> str | None:
    """What of `stored` the device did not show, if anything: a word, a link
    to another page than it showed, or what someone typed since in a block
    whose text a page delete copied in (`copied_over`). Every token stays one
    token, but for a copy, which is two."""
    rest = stored.split(" ")
    for token in shown.text.split(" "):
        now, rest = rest[:1], rest[1:]
        if token == REF and now != [REF]:
            rest = rest[1:]
            if copied_over:
                return "a copied word"
            continue
        names = link_counts(token).keys()
        ends = {links.meant(name, shown.at) for name in names} - {None}
        if link_counts(" ".join(now)).keys() - ends:
            return "a link"
        if not names and now != [token]:
            return "a word"
    return "a word" if rest else None


def no_word_goes_unseen(stored: Mapping[BlockUid, str],
                        shown: Mapping[BlockUid, str],
                        missed: Mapping[BlockUid, str],
                        kept: Sequence[str]) -> None:
    """Each text that held more than the device had shown is kept, though
    the whole subtree is in the very words it showed."""
    assert {stored[uid] for uid in missed} <= set(kept), (
        stored, missed, kept)
    if missed and stored == shown:
        event("deleted offline: keeps a link typed since, in the same words")


def own_delete_keeps_nothing(alone: bool, accepted: bool,
                             kept: Sequence[str], case: object) -> None:
    assert not (alone and kept) or accepted, (case, kept)


def deleted_offline(data: st.DataObject, kinds: Sequence[str],
                    first_turns: Sequence[str]) -> None:
    """A device reads a line and its child. It may edit one of them or add a
    line below, and may sync with that still unsent. Meanwhile pages are
    renamed, merged and deleted, and another user may type. Then the device
    deletes the line, by the texts that it shows."""
    form = st.sampled_from(("[[{}]]", "#{}"))
    link = st.tuples(form, st.sampled_from(NAMES)).map(
        lambda t: t[0].format(t[1]))
    line = st.tuples(link, st.sampled_from(("apple", REF, "pear"))).map(
        " ".join)
    machine = OpsMachine()
    # the titles that a page has left, and for which, None where it died
    left: list[str] = []
    went: list[tuple[str, str | None]] = []
    # a page was renamed as one was before, or merged into the next page of a
    # title that one has left
    again = False

    def block(uid: BlockUid, page: str, text: str,
              parent: BlockUid | None = None, at: int = 0) -> MBlock:
        return MBlock(uid=uid, page=page, parent=parent,
                      order_idx=order_idx_of(at), text=text, heading=None,
                      collapsed=False, view_type=None)

    def leaves(name: str, to: str | None = None, merged: bool = False
               ) -> None:
        nonlocal again
        again = (again or to is not None and (name, to) in went
                 or merged and to in left)
        left.append(name)
        went.append((name, to))

    def rename(old: RawTitle, new: RawTitle) -> None:
        merged = new in machine.model.pages
        if machine._rename_page(old, new, merge=True) == 200:
            links.saw(moved=(old, new))
            leaves(old, new, merged)

    def delete(name: RawTitle) -> None:
        if machine._delete_page(name) == 200:
            links.saw(died=name)
            leaves(name)

    def stored(uids: Sequence[BlockUid]) -> dict[BlockUid, str]:
        return {u: machine.model.blocks[u].text for u in uids
                if u in machine.model.blocks}

    def push(ops: list[dict], seen: SyncSeq | None, client: ClientId) -> None:
        assert machine._send(ops, seen, client).status == 200
        links.saw()
        for uid, text in stored(family).items():
            held.setdefault(uid, []).append(text)

    def settle() -> None:
        for check in (machine.model_agrees, machine.deletes_agree,
                      machine.authors_agree, machine.no_text_lost,
                      machine.refs_derived_from_text):
            check()

    def turn(kind: str) -> None:
        nonlocal copied_over
        live = sorted(machine.model.pages & set(NAMES))
        gone = [name for name in NAMES if name not in live]
        linked = {name for text in stored(family).values()
                  for name in link_counts(text)}
        pages = [*(t for t in live if t in linked), *live]
        page = st.sampled_from(pages or NAMES).map(raw_title_of)
        if kind == "rename" and live and gone:
            rename(data.draw(page, label="old"), data.draw(
                st.sampled_from(gone), label="new"))
        elif kind == "merge" and len(live) > 1:
            source, target = data.draw(st.lists(
                st.sampled_from(live), min_size=2, max_size=2, unique=True),
                label="merged into")
            rename(raw_title_of(source), raw_title_of(target))
        elif kind == "take name" and len(live) > 1:
            old = data.draw(page, label="taken")
            delete(old)
            if old not in machine.model.pages:
                rename(raw_title_of(data.draw(st.sampled_from(
                    [t for t in live if t != old]), label="taker")), old)
        elif kind == "delete" and live:
            delete(data.draw(page, label="deleted"))
        elif (kind == "delete the copied block"
              and COPIED in machine.model.blocks):
            delete(raw_title_of(machine.model.blocks[COPIED].page))
        elif kind in ("add a word", "type back"):
            texts = stored(family)
            # what each block has held and no longer has
            other = {uid: [text for text in held[uid] if text != now]
                     for uid, now in texts.items()}
            uid = data.draw(st.sampled_from(
                sorted(uid for uid in texts
                       if kind == "type back" and other[uid])
                or sorted(texts)), label="typed in")
            now = texts[uid]
            text = (f"{now} river" if kind == "add a word" else data.draw(
                st.sampled_from(other[uid] or [now]), label="typed back"))
            if text != now:
                push([{"op": "update_text", "uid": uid, "text": text}], None,
                     OTHER)
                typed.add(uid)
        elif (kind == "type in the copied block"
              and COPIED in machine.model.blocks):
            push([{"op": "update_text", "uid": COPIED,
                   "text": "copied river"}], None, OTHER)
            copied_over = True
        settle()

    try:
        family = [ROOT, CHILD, MADE]
        machine.seed([
            block(ROOT, PAGES[0], data.draw(line, label="line")),
            block(CHILD, PAGES[0], data.draw(line, label="child"), ROOT),
            block(ANCHOR, PAGES[0], "anchor", at=1),
            block(COPIED, PAGES[1], "copied apple")])
        assert machine.app is not None
        app = machine.app
        links = PageLinks(app, ANCHOR)
        links.saw()
        held = {uid: [text] for uid, text in stored(family).items()}
        typed: set[BlockUid] = set()
        copied_over = False
        for kind in data.draw(st.lists(st.sampled_from(("rename", "delete")),
                                       max_size=1), label="before it reads"):
            turn(kind)

        # the device reads the page, and may type
        typed.clear()
        left.clear()
        went.clear()
        copied_over = False
        seen = _head(app)
        shown = {uid: Shown(text, len(links.moments) - 1)
                 for uid, text in stored(family).items()}
        draft: list[dict] = []
        drafted = data.draw(st.sampled_from((None, ROOT, CHILD, MADE)),
                            label="types in")
        if drafted == MADE:
            shown[MADE] = Shown(data.draw(link, label="made") + " new",
                                len(links.moments) - 1)
            draft = [{"op": "create", "uid": MADE, "page_title": PAGES[0],
                      "parent_uid": ROOT, "order_idx": 3,
                      "text": shown[MADE].text}]
        elif drafted is not None:
            was = shown[drafted]
            shown[drafted] = replace(was, text=was.text + " mine")
            draft = [{"op": "update_text", "uid": drafted,
                      "text": shown[drafted].text,
                      "base_text_hash": text_hash(was.text)}]
        drafted_at = seen
        reopened = False

        first_turns = first_turns or data.draw(st.sampled_from(SCENES),
                                               label="scene")
        turns = [*first_turns, *data.draw(st.lists(
            st.sampled_from(kinds), min_size=0 if first_turns else 1,
            max_size=4), label="turns")]
        syncs = data.draw(st.integers(0, len(turns)),
                          label="syncs after") if draft and data.draw(
                              st.booleans(), label="syncs") else None
        for i, kind in enumerate([*turns, None]):
            if i == syncs:
                seen = _head(app)
                # a line still unsent is read as of this sync
                reopened = drafted is not None and any(
                    links.reopened(name, shown[drafted].at,
                                   len(links.moments) - 1)
                    for name in link_counts(shown[drafted].text))
                shown.update({
                    uid: Shown(text, len(links.moments) - 1)
                    for uid, text in stored(family).items()
                    if uid != drafted})
                typed.intersection_update({drafted})
                copied_over = copied_over and drafted is not None
            if kind is not None:
                turn(kind)

        gone = {"op": "delete", "uid": ROOT, "base_subtree_hash": subtree_hash(
            (uid, one.text) for uid, one in shown.items())}
        before = _untracked_texts(app, "")
        together = draft and seen == drafted_at and data.draw(
            st.booleans(), label="one batch")
        if draft and not together:
            push(draft, drafted_at, CLIENT)
            # an edit over what another user typed has kept that already
            typed.discard(drafted)
            settle()
            before = _untracked_texts(app, "")
        now = stored(family)
        # no step then says that the line is older than the sync
        reopened = (reopened and drafted is not None
                    and now.get(drafted) == shown[drafted].text)
        # an edit sent in the same batch keeps what it writes over itself
        missed = {uid: why for uid, text in now.items()
                  if (uid in typed or REF in shown[uid].text)
                  and not (together and uid == drafted)
                  and (why := unseen(shown[uid], text, links, copied_over))}
        copied = any(REF in one.text and REF not in now.get(uid, REF)
                     for uid, one in shown.items())
        # a title that no page had when the device added a link to it, and one
        # has had and left since
        borrowed = MADE in shown and any(
            name in left and name not in links.moments[shown[MADE].at].opens
            for name in link_counts(shown[MADE].text))
        push([*draft, gone] if together else [gone], seen, CLIENT)
        kept = [text for uid, text in _untracked_texts(app, "").items()
                if uid not in before]
        case = (shown, now, missed, links.moments)
        # what the block typed in holds as it is deleted is not known here
        # where both ops came in one batch
        texts = {uid: one.text for uid, one in shown.items()
                 if not (together and uid == drafted)}
        if together and drafted is not None:
            now.pop(drafted, None)
        no_word_goes_unseen(now, texts, missed, kept)
        own_delete_keeps_nothing(
            not typed, again or copied or borrowed or reopened, kept, case)
        settle()
        if now != texts:
            for why in {*missed.values()}:
                event(f"deleted offline: keeps {why} typed since")
        if not typed and now != texts:
            event("deleted offline: " + (
                "a needless copy" if kept else "the server's changes alone"))
    finally:
        machine.teardown()


def scenario(count: int, kinds: Sequence[str] = TURNS,
             first_turns: Sequence[str] = ()) -> Callable[[], None]:
    return settings(max_examples=count)(given(
        st.data(), st.just(kinds), st.just(first_turns))(deleted_offline))


# Floors: half the lowest share over 36 unseeded merge runs, 2027-01-02. No
# floor, under ten events in some run:
#   "delete: the texts the device shows, a link may be to a later page"
@merge_floors({
    "batch: records a rewrite": 0.072,
    "batch: stale": 0.353,
    "delete hash: match": 0.072,
    "delete hash: stale": 0.239,
    "delete page: 200": 0.17,
    "delete: the texts the device showed, a link may be to a later page":
        0.011,
    "delete: the texts the device showed, nothing kept": 0.144,
    "deleted offline: a needless copy": 0.013,
    "deleted offline: keeps a copied word typed since": 0.007,
    "deleted offline: keeps a link typed since": 0.029,
    "deleted offline: keeps a link typed since, in the same words": 0.007,
    "deleted offline: keeps a word typed since": 0.009,
    "deleted offline: the server's changes alone": 0.131,
    "kept texts": 0.1,
    "merge page: 200": 0.441,
    "update_text brought up to date: clean, edit rewritten": 0.029,
}, "example")
def test_deleted_offline() -> None:
    scenario(examples("deleted_offline"))()
