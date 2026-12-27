"""Whether a link in an offline device's edit still opens the page it
opened when the device last read the block. A page is told by its row, so
a rename keeps it, and a page made again under an old title is another.
Stated without the model, whose rules on titles repeat the server's."""
from __future__ import annotations

from collections.abc import Collection, Iterator, Sequence
from dataclasses import dataclass, field
from itertools import pairwise

from hostile import event
from pkm.contracts.ops import BlockUid
from props.harness import FreshApp, read_db
from props.model import link_counts

COPIED = "copied words"


def carried(text: str, rewritten: str) -> list[str]:
    """What each token of `text` reads as in `rewritten`. Renames, unlinks
    and copies keep the tokens in order, and only a copy of the block a
    `((ref))` names is longer than one."""
    rest = rewritten.split(" ")
    out: list[str] = []
    for token in text.split(" "):
        size = (len(COPIED.split(" ")) if token.startswith("((")
                and not rest[0].startswith("((") else 1)
        out.append(" ".join(rest[:size]))
        rest = rest[size:]
    assert not rest, (text, rewritten)
    return out


@dataclass(frozen=True)
class Moment:
    """The block after one request: its text, the page each title opens,
    and the request: a rename or merge (`moved`), a page delete (`died`)
    or edits, the last of which sent the text `sent`."""
    text: str
    opens: dict[str, int]
    moved: tuple[str, str] | None
    died: str | None
    sent: str | None

    @property
    def rewrote(self) -> bool:
        return self.sent is None


@dataclass
class PageLinks:
    app: FreshApp
    uid: BlockUid
    moments: list[Moment] = field(default_factory=list)
    _pages: dict[int, int] = field(default_factory=dict)
    _made: int = 0

    def saw(self, moved: tuple[str, str] | None = None,
            died: str | None = None, sent: str | None = None) -> None:
        """Note what one request did. Call it after each: SQLite can give a
        deleted page's row id to the next page made."""
        with read_db(self.app.config.db_path) as con:
            titles = {r["page_id"]: r["title"] for r in con.select(
                "SELECT id AS page_id, title FROM pages")}
            [row] = con.select(
                "SELECT text FROM blocks WHERE uid = ?", (self.uid,))
        pages: dict[int, int] = {}
        for key in titles:
            self._made += key not in self._pages
            pages[key] = self._pages.get(key, self._made)
        self._pages = pages
        self.moments.append(Moment(
            row["text"], {name: pages[key] for key, name in titles.items()},
            moved, died, sent))

    def _starts(self, name: str, bases: Collection[str], since: int,
                until: int) -> tuple[set[tuple[int, int]], set[int], bool]:
        """Each page a link to `name` can mean, with a moment it was that
        page's; the moments whose rename the replay takes the link through;
        and whether a replay can go on from there, by an older rename of
        the text it should end at. A block back at a text it held is read
        as never having left it (docs/architecture/write-path.md
        § Conflicts), so the link means what the block's did at any moment
        it read so."""
        starts = {(since, self.moments[since].opens.get(name))}
        through: set[int] = set()
        goes_on = False
        led_on = {before.text if after.sent is None else after.sent
                  for before, after in pairwise(self.moments[:until])
                  if after.sent != after.text}
        todo = ([(text, name) for text in bases]
                if all(name in link_counts(t) for t in bases) else [])
        found = set(todo)
        while todo:
            text, now = todo.pop()
            for start in range(until):
                moment = self.moments[start]
                if moment.sent == text:
                    # the text it landed as is the next edit's, too
                    reads = {(moment.text, b) for a, b in link_pairs(
                        text, moment.text) if a == now} - found
                    found |= reads
                    todo.extend(reads)
                if moment.text != text:
                    continue
                starts.add((start, moment.opens.get(now)))
                link, i = now, start + 1
                while i < until and (after := self.moments[i]).rewrote:
                    if after.moved is not None and after.moved[0] == link:
                        link = after.moved[1]
                    if after.died == link:
                        break
                    through.add(i)
                    if (after.text, link) not in found:
                        found.add((after.text, link))
                        todo.append((after.text, link))
                    i += 1
                goes_on |= self.moments[i - 1].text in led_on
        return {(i, p) for i, p in starts if p is not None}, through, goes_on

    def _moves(self, page: int, start: int, until: int,
               ) -> tuple[list[int], int | None]:
        """The moments a rename or merge moved `page` after `start`, and
        the page it is at the end: another after a merge, None once
        deleted."""
        moves = []
        for i in range(start + 1, until):
            moved = self.moments[i].moved
            if moved and self.moments[i - 1].opens.get(moved[0]) == page:
                moves.append(i)
                page = self.moments[i].opens[moved[1]]
            elif page not in self.moments[i].opens.values():
                return moves, None
        return moves, page

    def judge(self, name: str, now: str, bases: Sequence[str], since: int,
              until: int) -> None:
        """An edit made on the last of `bases` had a link to `name`, and the
        block has it as a link to `now`. The device last read the block at
        moment `since`, queued an edit on each of `bases`, and sent the
        first at `until`.

        The link opens the page meant, unless a rename moved that page and
        no record says where a link like it went:

        - the rename came when the block did not hold the link, since the
          edit adds it, or a user had typed over it. It keeps a title that
          its page has left;
        - the rename gave the block a text that an older one had taken it
          from, and a user typed over it. The replay goes on by the older
          one;
        - the page was deleted when the block did not hold the link, under
          a title the edit does not have.

        Were the title the edit has deleted since too, the stale unlink
        judges the link. It may keep one to another page only if the block
        linked that title when the edit came."""
        starts, through, goes_on = self._starts(name, bases, since, until)
        opened = self.moments[-1].opens[now]
        judged = any(m.died == name for m in self.moments[since + 1:until])
        linked = now in link_counts(self.moments[until - 1].text)
        lost = False
        for start, page in starts:
            moves, end = self._moves(page, start, until)
            if end == opened:
                event("page links: opens the page meant")
                return
            unseen = any(i not in through for i in moves) or (
                goes_on and bool(moves) and end is not None)
            lost |= (unseen and linked if judged else
                     unseen or (bool(moves) and end is None))
        if starts:
            links_open_their_pages(lost, (name, now, bases, self.moments))


def links_open_their_pages(lost: bool, case: object) -> None:
    assert lost, case
    event("page links: opens another page, after a rename no row records")


def link_pairs(sent: str, stored: str) -> Iterator[tuple[str, str]]:
    """The titles each token of the text `sent` links, there and in the text
    `stored` for it, where it links one in both."""
    for a, b in zip(sent.split(" "), carried(sent, stored)):
        yield from zip(link_counts(a), link_counts(b))
