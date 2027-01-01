"""Whether a link in an offline device's edit still opens the page it
opened when the device last read the block. A page is told by its row, so
a rename keeps it, and a page made again under an old title is another.
Where a link should end is stated without the model, whose rules on titles
repeat the server's. How old the server takes a text to be is not: the
limits it accepts are about that, so `_newest_rewrite` and `_taken_from`
restate its rule, by moments and not by steps."""
from __future__ import annotations

from collections.abc import Collection, Iterator
from dataclasses import dataclass, field, replace
from itertools import groupby, pairwise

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

    def _first_opened(self, name: str, start: int, end: int) -> int | None:
        """The first moment from `start` to `end` that a page has `name`."""
        return next((i for i in range(start, end + 1)
                     if name in self.moments[i].opens), None)

    def _renamed_to(self, name: str, start: int, end: int) -> bool:
        """`name` opens no page at `start`, and the next to have it by `end`
        was renamed to it, not made under it."""
        at = self._first_opened(name, start, end)
        if at is None or at == start:
            return False
        moved = self.moments[at].moved
        return moved is not None and moved[1] == name

    def _page(self, name: str, start: int, end: int) -> int | None:
        """The page that a link to `name` written at the moment `start` is to
        at `end`, or was to when it died. None for one that opened no page,
        unless the next page of that name was made, not renamed to it: then
        it was written for that page, for all that anyone can tell."""
        at = self._first_opened(name, start, end)
        if at is None or self._renamed_to(name, start, end):
            return None
        page = self.moments[at].opens[name]
        for i in range(at + 1, end + 1):
            moved = self.moments[i].moved
            if moved and self.moments[i - 1].opens.get(moved[0]) == page:
                page = self.moments[i].opens[moved[1]]
        return page

    def _title(self, name: str, start: int, end: int) -> str | None:
        """What that link is called at `end`: its page's title, None for a
        page deleted since. One that opened no page keeps `name`."""
        page = self._page(name, start, end)
        return name if page is None else next(
            (title for title, opened in self.moments[end].opens.items()
             if opened == page), None)

    def meant(self, name: str, at: int) -> str | None:
        """What a link to `name` written at the moment `at` is called now."""
        return self._title(name, at, len(self.moments) - 1)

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
                   for name in link_counts(text)) or self._copied_into(text, i)

    def _copied_into(self, text: str, i: int) -> bool:
        """Whether the request `i` put a copy of a deleted block in `text`. A
        `((ref))` that the batch's last edit left in the block had none: each
        edit hands the next the copies its walk found."""
        moment = self.moments[i]
        assert moment.asof is not None, "nothing changes a text of no known age"
        return any(f"(({uid}))" in text and f"(({uid}))" not in moment.text
                   for uid in self.moments[moment.asof].live - moment.live)

    def _left(self, text: str, i: int) -> str | None:
        """The text the request `i` made of `text`, which it changed. The block
        shows what the last edit of a batch left; an earlier one's links are
        moved here. None where it copied a block in as well."""
        moment = self.moments[i]
        if not moment.sent or text == moment.sent[-1]:
            return moment.text
        start = moment.asof
        assert start is not None, "nothing changes a text of no known age"
        if self._copied_into(text, i):
            return None
        tokens = text.split(" ")
        for at, token in enumerate(tokens):
            for name in link_counts(token):
                now = self._title(name, start, i)
                tokens[at] = name if now is None else token.replace(name, now)
        return " ".join(tokens)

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
        # text, and elsewhere from its own client alone. That client's text
        # can be from before the block last held it.
        routes = [(i, s) for i, s in rewrites if not self.moments[i].sent]
        same = [(i, s) for i, s in routes
                if self.moments[i].text == self._left(base, at)]
        if draft.dated and self.moments[at].by != draft.client:
            same = same or routes
        if same and start < same[-1][0] and (
                self.moments[at].by != draft.client or not draft.dated
                or same[-1][1] <= start):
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

    def _made_between(self, name: str, start: int, synced: int) -> bool:
        """`name` opened no page at the moment `start`. The next to have it
        was made under it, not renamed to it, and has left it by `synced`."""
        if name in self.moments[start].opens:
            return False
        made = next((m for m in self.moments[start:synced + 1]
                     if name in m.opens), None)
        return (made is not None
                and (made.moved is None or made.moved[1] != name)
                and self.moments[synced].opens.get(name) != made.opens[name])

    def came_back(self, name: str, read: int, synced: int) -> bool:
        """The page `name` opened at `read` was renamed by `synced`, and has
        the name again, or was merged into the page that has it. The page
        `name` opened at `synced`, or the next made under it, was deleted."""
        return (self.reopened(name, read, synced)
                and self.meant(name, read) == name
                and self.meant(name, synced) is None)

    def merged_into(self, name: str, synced: int) -> bool:
        """The page `name` opened at `synced` has left the name. One the block
        linked was merged into the next page to have it, which the block
        links now."""
        then = self.moments[synced].opens.get(name)
        if then is None:
            return False
        linked = {self.moments[-1].opens.get(title)
                  for title in link_counts(self.moments[-1].text)}
        for i in range(synced + 1, len(self.moments)):
            before, moved = self.moments[i - 1], self.moments[i].moved
            if moved is None or moved[1] != name:
                continue
            page = before.opens.get(name)
            if (page not in (None, then) and page in linked
                    and moved[0] in link_counts(before.text)):
                return True
        return False

    def came_with_a_copy(self, name: str, synced: int) -> bool:
        """The page `name` opened at `synced` has left the name, and a page
        delete put a copy in the block that links the next page to have it."""
        then = self.moments[synced].opens.get(name)
        return then is not None and any(
            m.died is not None and m.opens.get(name) not in (None, then)
            and link_counts(m.text)[name] > link_counts(before.text)[name]
            for before, m in pairwise(self.moments[synced:]))

    def taken_between(self, name: str, base: str, client: ClientId,
                      synced: int) -> bool:
        """`client` sent the text `base` before, from an older sync. `name`
        opened no page then and one at `synced`, which has left it since."""
        found = self._newest_rewrite(Draft(
            client, (base,), synced, synced, len(self.moments), dated=True))
        if found is None or found[1] != client:
            return False
        page = self.moments[synced].opens.get(name)
        return (page is not None
                and self.moments[found[0]].opens.get(name) is None
                and self.moments[-1].opens.get(name) != page)

    def _last_counted(self, dated: bool) -> int:
        """The last moment an edit now can know of: one that is not `dated`
        knows nothing past the block's last change."""
        end = len(self.moments) - 1
        while not dated and self.moments[end].text == self.moments[
                end - 1].text:
            end -= 1
        return end

    def taken_since(self, name: str, base: str, client: ClientId,
                    synced: int, dated: bool) -> bool:
        """An edit made on `base`, a text the server has changed since, links
        `name`. No page had that title at the sync, nor when the block last
        held `base`, and the next to have it was renamed to it."""
        draft = Draft(client, (base,), synced, synced, len(self.moments),
                      dated)
        start = self.taken_from(draft)
        if start is None or self._newest_rewrite(draft) is None:
            return False
        return all(self._renamed_to(name, at, self._last_counted(dated))
                   for at in ({start, synced} if dated else {start}))

    def _two_ages(self, base: str, client: ClientId
                  ) -> tuple[int, int] | None:
        """The last change of the text `base` was to an edit of `client`, and
        a rename or delete had made the same change to the block's. The edit
        was from before that one, or from before such an edit in between. So
        its step has two ages: the moments the client's text is from, and the
        block's."""
        if self.moments[-1].text == base:
            return None
        rewrites = list(self._rewrites(base, len(self.moments)))
        if not rewrites or self.moments[rewrites[-1][0]].by != client:
            return None
        left = self._left(base, rewrites[-1][0])
        blocks = ended = None
        for at, start in rewrites:
            if self._left(base, at) != left:
                continue
            if not self.moments[at].sent:
                blocks, ended = start, at
            elif ended is not None and start < ended:
                ended = at
            else:
                blocks = ended = None
        return None if blocks is None else (rewrites[-1][1], blocks)

    def read_two_ways(self, name: str, base: str, client: ClientId,
                      dated: bool) -> bool:
        """`name` is to one page in the text `base` as `client` sent it, and
        to another, or none, in the same words as the block held them."""
        ages = self._two_ages(base, client)
        if ages is None:
            return False
        own, blocks = (self._page(name, at, self._last_counted(dated))
                       for at in ages)
        return own != blocks

    def outlasted(self, base: str, client: ClientId, synced: int
                  ) -> list[int]:
        """An edit `client` sent since its sync had its text `base` changed as
        a rename or delete from before the sync had changed the block's.
        Another client sent that text again in between, so the step of that
        change ends after the sync, and `base` is taken to be from before the
        change: the moments it can be."""
        i = next((i for i in range(synced + 1, len(self.moments))
                  if self.moments[i].by == client
                  and self._changed(base, i)), None)
        if i is None:
            return []
        left = self._left(base, i)
        again = any(self.moments[at].by != client and self._changed(base, at)
                    and self._left(base, at) == left
                    for at in range(synced + 1, i))
        return [start for at, start in self._rewrites(base, i)
                if again and at <= synced and not self.moments[at].sent
                and self.moments[at].text == left]

    # The accepted cases, contracts/write-path.md § How old a text is: each
    # says whether it lets a dated draft's link to `name` end at `now`, and
    # not at the page meant. `copies` are the texts kept as conflicts.

    def _ends_as_taken(self, name: str, now: str | None, draft: Draft) -> bool:
        return now == self._title(name, self._taken_from(draft),
                                  draft.until - 1)

    def _same_text_before(self, name: str, now: str | None, draft: Draft,
                          copies: Collection[str]) -> bool:
        """The text the device read was rewritten before it read it: the block
        had held it, or the device had sent it. When the draft arrives the
        block has another text again, so nothing says which was read. A
        draft kept through a second sync is let by this too: its text is the
        device's last edit, whose step says how old that text was, and not
        when the device had synced."""
        return (self._taken_from(draft) < draft.read
                and self._ends_as_taken(name, now, draft))

    def _link_added(self, name: str, now: str | None, draft: Draft,
                    copies: Collection[str]) -> bool:
        taken = self._taken_from(draft)
        return (not draft.read_link(name)
                and (self.reopened(name, taken, draft.synced)
                     or self._made_between(name, taken, draft.synced))
                and self._ends_as_taken(name, now, draft))

    def _same_text_since(self, name: str, now: str | None, draft: Draft,
                         copies: Collection[str]) -> bool:
        held = [m.text == draft.bases[0]
                for m in self.moments[draft.read:draft.until]]
        return (draft.read_link(name)
                and [value for value, _ in groupby(held)][:3]
                == [True, False, True]
                and self._ends_as_taken(name, now, draft))

    def _typed_over(self, name: str, now: str | None, draft: Draft,
                    copies: Collection[str]) -> bool:
        """No rename or delete found the block with the text, or another
        client sent the text again after the last that did."""
        found = self._newest_rewrite(draft)
        return (draft.read_link(name)
                and self._taken_from(draft) == draft.synced
                and (found is None or found[1] not in (None, draft.client))
                and self._ends_as_taken(name, now, draft))

    def _later_edit(self, name: str, now: str | None, draft: Draft,
                    copies: Collection[str]) -> bool:
        """An edit of the queue stored its text as sent, so nothing says that
        the next one's is older than the sync, nor those after it. The text
        the block then had is kept."""
        return (draft.read_link(name)
                and self.reopened(name, draft.read, draft.synced)
                and now == self._title(name, draft.synced, draft.until - 1)
                and any(self._stored_as_sent(base, draft.until)
                        and base in copies for base in draft.bases[1:]))

    def _step_outlasts_the_sync(self, name: str, now: str | None,
                                draft: Draft, copies: Collection[str]) -> bool:
        """So for an edit whose base is such a text (`outlasted`), and for the
        queue's edits after it, whose steps keep its age."""
        return any(
            now == self._title(name, start, draft.until - 1)
            for base in draft.bases[1:]
            for start in self.outlasted(base, draft.client, draft.synced))

    def _sent_at(self, text: str, start: int) -> int:
        return next(i for i in range(start, len(self.moments))
                    if text in self.moments[i].sent)

    def _stored_as_sent(self, text: str, start: int) -> bool:
        """Whether the edit that sent `text`, from the moment `start` on, left
        the block with it."""
        i = self._sent_at(text, start)
        moment = self.moments[i]
        return (moment.text == text if text == moment.sent[-1]
                else not self._changed(text, i))

    def _partly_moved(self, name: str, now: str | None, draft: Draft) -> bool:
        """What a draft with no sync position may leave of a link: only the
        block's own rewrites say how old it is and how far to follow it. It
        stays as sent when the block has none for it, or did not hold it. Or
        it stops at a name its page had on the way, or goes plain there. Each
        edit of a queue is as old as its own base says, or as the one before
        it."""
        found = self._newest_rewrite(draft)
        if now == name and (found is None
                            or not draft.read_link(name)):
            return True
        ages = [found, *(
            self._newest_rewrite(replace(
                draft, bases=(base,), until=len(self.moments) - 1))
            for base in draft.bases[1:])]
        return any(
            now == self._title(name, age[0], end)
            for age in ages if age is not None
            for end in range(age[0] + 1, draft.until))

    def judge(self, name: str, now: str | None, draft: Draft,
              copies: Collection[str] = ()) -> None:
        """The draft had a link to `name`. In the block it is one to `now`, or
        plain. It is to the page meant, is plain if that page is gone, and
        stays as sent if `name` opened no page then. A link the device read in
        the block means what it did there, and one it added, what it did at
        the device's last sync. `copies` are the texts kept as conflicts."""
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
            misread = [label for accepted, label in LIMITS.items()
                       if getattr(self, accepted)(name, now, draft, copies)]
            links_open_their_pages(bool(misread), case)
            event(f"page links: {misread[0]}")


# Each accepted case of `PageLinks`, and the event that tallies it.
LIMITS = {
    "_same_text_before": "follows the page of the same text before",
    "_link_added":
        "added to a title that had moved on, follows the old page",
    "_same_text_since": "follows the page of the same text since",
    "_typed_over": "stays as of the last sync, the block typed over",
    "_later_edit": "a later edit of a queue, read as of the last sync",
    "_step_outlasts_the_sync":
        "a later edit of a queue, its text sent again by another client",
}


def links_open_their_pages(allowed: bool, case: object) -> None:
    assert allowed, case


def link_pairs(sent: str, stored: str) -> Iterator[tuple[str, str | None]]:
    """The title each token of the text `sent` links, and the one it links in
    the text `stored` for it, None for plain."""
    for a, b in zip(sent.split(" "), carried(sent, stored)):
        for name in link_counts(a):
            yield name, next(iter(link_counts(b)), None)
