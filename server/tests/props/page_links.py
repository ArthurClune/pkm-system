"""Whether a link in an offline device's edit still opens the page it
opened when the device last read the block. A page is told by its row, so
a rename keeps it, and a page made again under an old title is another.
Stated without the model, whose rules on titles repeat the server's."""
from __future__ import annotations

from collections.abc import Iterator
from dataclasses import dataclass, field
from itertools import groupby

from hostile import event
from pkm.contracts.ops import BlockUid, ClientId
from pkm.test_data.ids import uid_of
from props.harness import FreshApp, read_db
from props.model import link_counts
from props.strategies import uid_pool

# A page's block that others hold a `((ref))` to, as two tokens, the second
# of which can be a `((ref))` to another page's block, one token long.
COPIED, WITHIN = uid_pool(3)[1:]
_SIZES = {COPIED: 2, WITHIN: 1}


def carried(text: str, rewritten: str) -> list[str]:
    """What each token of `text` reads as in `rewritten`. Renames, unlinks
    and copies keep the tokens in order, and only a copy of the block a
    `((ref))` names is longer than one."""
    rest = rewritten.split(" ")
    out: list[str] = []
    for token in text.split(" "):
        size = (_SIZES[uid_of(token[2:-2])] if token.startswith("((")
                and rest[0] != token else 1)
        out.append(" ".join(rest[:size]))
        rest = rest[size:]
    assert not rest, (text, rewritten)
    return out


@dataclass(frozen=True)
class Moment:
    """The block after one request: its text, the page each title opens, the
    blocks of `_SIZES` that live, and the request: a rename or merge
    (`moved`), a page delete (`died`) or edits by the client `by`, which sent
    the texts `sent`. The server took those to be from the moment `asof`
    (`taken_from`)."""
    text: str
    opens: dict[str, int]
    live: frozenset[str]
    moved: tuple[str, str] | None
    died: str | None
    sent: tuple[str, ...]
    by: ClientId | None
    asof: int | None


@dataclass(frozen=True)
class Draft:
    """The last of a queue of edits a device sent: `bases` are the texts
    each was made on. The device `client` read the block at the moment `read`,
    kept what it was typing through a sync at `synced`, and sent the first
    edit at `until`. `dated`: it said when it had synced."""
    client: ClientId
    bases: tuple[str, ...]
    read: int
    synced: int
    until: int
    dated: bool

    def read_link(self, name: str) -> bool:
        """Whether the link to `name` is one the device read in the block,
        and not one it added."""
        return all(name in link_counts(text) for text in self.bases)


@dataclass
class PageLinks:
    app: FreshApp
    uid: BlockUid
    moments: list[Moment] = field(default_factory=list)
    _pages: dict[int, int] = field(default_factory=dict)
    _made: int = 0

    def saw(self, moved: tuple[str, str] | None = None,
            died: str | None = None, sent: tuple[str, ...] = (),
            by: ClientId | None = None, asof: int | None = None) -> None:
        """Note what one request did. Call it after each: SQLite can give a
        deleted page's row id to the next page made."""
        with read_db(self.app.config.db_path) as con:
            titles = {r["page_id"]: r["title"] for r in con.select(
                "SELECT id AS page_id, title FROM pages")}
            [row] = con.select(
                "SELECT text FROM blocks WHERE uid = ?", (self.uid,))
            live = frozenset(uid for uid in _SIZES if con.select(
                "SELECT uid FROM blocks WHERE uid = ?", (uid,)))
        pages: dict[int, int] = {}
        for key in titles:
            self._made += key not in self._pages
            pages[key] = self._pages.get(key, self._made)
        self._pages = pages
        self.moments.append(Moment(
            row["text"], {name: pages[key] for key, name in titles.items()},
            live, moved, died, sent, by, asof))

    def _title(self, name: str, start: int, end: int) -> str | None:
        """What a link to `name` written at the moment `start` is called at
        `end`: the title of the page it opened then, None for one deleted
        since. One that opened no page keeps `name`, unless the next page of
        that name was made, not renamed to it: then it was written for that
        page, for all that anyone can tell."""
        at = next((i for i in range(start, end + 1)
                   if name in self.moments[i].opens), None)
        if at is None or at > start and (
                (moved := self.moments[at].moved) and moved[1] == name):
            return name
        page = self.moments[at].opens[name]
        for i in range(at + 1, end + 1):
            moved = self.moments[i].moved
            if moved and self.moments[i - 1].opens.get(moved[0]) == page:
                page = self.moments[i].opens[moved[1]]
        return next((title for title, opened in self.moments[end].opens.items()
                     if opened == page), None)

    def _changed(self, text: str, i: int) -> bool:
        """Whether the edit that sent `text` in the request `i` stored another.
        The block shows it for the last edit of a batch. An earlier one's
        text changed if a page it links or a block it refers to did."""
        moment = self.moments[i]
        if moment.asof is None or text not in moment.sent:
            return False
        if text == moment.sent[-1]:
            return True
        start = moment.asof
        return any(self._title(name, start, i) != name
                   for name in link_counts(text)) or any(
            f"(({uid}))" in text
            for uid in self.moments[start].live - moment.live)

    def _rewrites(self, base: str, before: int) -> Iterator[tuple[int, int]]:
        """Each request before the moment `before` that made another text of
        `base`, with the moment `base` is as of there: the one before a rename
        or delete, or the one an edit's text was taken to be from."""
        for i in range(1, before):
            moment = self.moments[i]
            if moment.text == base:
                continue
            if not moment.sent and self.moments[i - 1].text == base:
                yield i, i - 1
            elif moment.asof is not None and self._changed(base, i):
                yield i, moment.asof

    def _newest_rewrite(self, draft: Draft
                        ) -> tuple[int, ClientId | None] | None:
        """The moment the text the draft was made on was last rewritten from,
        and the client whose edit that was, None for a rename or delete; None
        when the block holds the text, or nothing rewrote it."""
        base = draft.bases[0]
        if self.moments[draft.until - 1].text == base:
            return None
        rewrites = list(self._rewrites(base, draft.until))
        if not rewrites:
            return None
        at, start = rewrites[-1]
        # The block itself held the text before a rename or delete. An edit
        # from before that one hides it from nobody where both ended at one
        # text, and elsewhere from its own client alone.
        routes = [(i, s) for i, s in rewrites if not self.moments[i].sent]
        same = [(i, s) for i, s in routes
                if self.moments[i].text == self.moments[at].text]
        if draft.dated and self.moments[at].by != draft.client:
            same = same or routes
        if same and start < same[-1][0]:
            return same[-1][1], None
        return start, self.moments[at].by

    def _taken_from(self, draft: Draft) -> int:
        """The moment the server takes a dated draft's text to be from
        (docs/architecture/contracts/write-path.md § Stale batches, How old a
        text is)."""
        found = self._newest_rewrite(draft)
        if found is None or found[1] not in (None, draft.client):
            return draft.synced
        return min(found[0], draft.synced)

    def taken_from(self, draft: Draft) -> int | None:
        """The same for any draft; None for an undated one that no rewrite
        tells the age of. It is what a step the draft leaves says of its
        text, and not when the device synced, which can be later."""
        if draft.dated:
            return self._taken_from(draft)
        found = self._newest_rewrite(draft)
        return None if found is None else found[0]

    def reopened(self, name: str, read: int, synced: int) -> bool:
        """`name` opened a page at the moment `read`, and at `synced` another
        or none."""
        then = self.moments[read].opens.get(name)
        return then is not None and then != self.moments[synced].opens.get(
            name)

    def came_back(self, name: str, read: int, synced: int) -> bool:
        """The page `name` opened at `read` was renamed by `synced`, and has
        the name again."""
        return (self.reopened(name, read, synced)
                and self.moments[-1].opens.get(name)
                == self.moments[read].opens[name])

    def _misread(self, name: str, now: str | None, draft: Draft
                 ) -> str | None:
        """The accepted case, if any, that lets a dated draft's link to `name`
        end at `now` and not at the page meant. All but one need a draft kept
        through a sync, whose text is older than the batch can say."""
        end = draft.until - 1
        taken = self._taken_from(draft)
        if taken < draft.read and now == self._title(name, taken, end):
            # The block held the text then, it was rewritten, and it came
            # back. When the draft arrives the block has another text again,
            # so nothing says that the device read it once it was back.
            return "follows the page of the same text before"
        if not draft.read_link(name):
            return ("added to a title that had moved on, follows the old page"
                    if self.reopened(name, taken, draft.synced)
                    and now == self._title(name, taken, end) else None)
        if now != self._title(name, taken, end):
            return None
        held = [m.text == draft.bases[0]
                for m in self.moments[draft.read:draft.until]]
        if [value for value, _ in groupby(held)][:3] == [True, False, True]:
            return "follows the page of the same text since"
        found = self._newest_rewrite(draft)
        if taken == draft.synced and (
                found is None or found[1] not in (None, draft.client)):
            # no rename or delete found the block with the text
            return "stays as of the last sync, the block typed over"
        return None

    def _partly_moved(self, name: str, now: str | None, draft: Draft) -> bool:
        """What a draft with no sync position may leave of a link: only the
        block's own rewrites say how old it is and how far to follow it. It
        stays as sent when the block has none for it, or did not hold it. Or
        it stops at a name its page had on the way, or goes plain there."""
        found = self._newest_rewrite(draft)
        if now == name and (found is None
                            or not draft.read_link(name)):
            return True
        return found is not None and any(
            now == self._title(name, found[0], end)
            for end in range(found[0] + 1, draft.until))

    def judge(self, name: str, now: str | None, draft: Draft) -> None:
        """The draft had a link to `name`. In the block it is one to `now`, or
        plain. It is to the page meant, is plain if that page is gone, and
        stays as sent if `name` opened no page then. A link the device read in
        the block means what it did there, and one it added, what it did at
        the device's last sync."""
        case = (name, now, draft, self.moments)
        meant = self._title(name, (
            draft.read if draft.read_link(name)
            else draft.synced), draft.until - 1)
        if now == meant:
            event("page links: opens the page meant")
        elif not draft.dated:
            links_open_their_pages(self._partly_moved(name, now, draft), case)
            event("page links: moved as far as the block's rewrites say")
        else:
            misread = self._misread(name, now, draft)
            links_open_their_pages(misread is not None, case)
            event(f"page links: {misread}")


def links_open_their_pages(allowed: bool, case: object) -> None:
    assert allowed, case


def link_pairs(sent: str, stored: str) -> Iterator[tuple[str, str | None]]:
    """The title each token of the text `sent` links, and the one it links in
    the text `stored` for it, None for plain."""
    for a, b in zip(sent.split(" "), carried(sent, stored)):
        for name in link_counts(a):
            yield name, next(iter(link_counts(b)), None)
