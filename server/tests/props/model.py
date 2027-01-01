# pattern: Functional Core
"""A reference model of what `POST /api/ops` does to the blocks a property
test generates, written from the architecture docs rather than from the
server: an independent second implementation the state machine checks the
real server against. It must never import `pkm.server.*` or
`pkm.planning` (a test pins that), or it would agree with the server by
construction.

The rules come from contracts/write-path.md, contracts/backend.md and
contracts/cli-and-mcp.md, whose case tables exist for this model. Each rule
below names the row it encodes. A case a contract lacks is sorted as
checks.md § Property gate says.

Ops are plain dicts in the wire shape of `pkm.contracts.ops`. The model
tracks only the blocks the ops address; the conflict headers and copies
the server writes on today's daily page are represented by
`Outcome.kept_texts`, not as blocks.

Text rewriting (a page delete's unlink and copies, a rename, and what brings
a stale text up to date) is modelled over the strategies' vocabulary only:
words, `[[Title]]`, `#Title`, `((uid))` and a leading `Title::` or
`[[Title]]::`, never aliases, nesting, embeds or a link inside code, and
titles of one word, which every form can spell. The attribute grammar itself
comes from `pkm.refs`, which the derived-refs invariant already trusts.

A batch's budget (contracts/write-path.md § Work bounds under the write lock)
is not modelled: no drawn batch comes near it."""
from __future__ import annotations

from collections import Counter
from collections.abc import (Callable, Collection, Iterable, Iterator, Mapping,
                             Sequence)
import re
from dataclasses import dataclass, field, replace
from typing import Any, Literal

from pkm.contracts.ops import (UID_RE, BlockUid, ClientId, OrderIdx, Sha256Hex, SyncSeq,
                               subtree_hash, text_hash)
from pkm.contracts.titles import RawTitle
from pkm.refs import (attribute_title_span, extract, is_blank_title,
                      strip_code, title_syntax_reason)
from pkm.test_data.ids import (client_id_of, order_idx_of, raw_title_of,
                               seq_of, uid_of)
from props.limit_texts import (LIMIT_TEXTS, NESTING_CAP, PAST_LIMIT_TEXTS,
                               TEXT_CAP)

# What a blank page_title resolves to, never a 400
# (contracts/write-path.md § Ops, blank `page_title` row).
UNTITLED = "Untitled"

# An edit's walk takes at most this many steps (contracts/write-path.md
# § Conflicts, The walk).
MAX_WALK_STEPS = 10

# The client of a batch that names none.
CLIENT = client_id_of("proptest")

# contracts/write-path.md § Block authors: who first made a block, and who
# last put it back, each None once another has written in it.
Authors = tuple[ClientId | None, ClientId | None]
SHARED: Authors = (None, None)

Op = Mapping[str, Any]
SkipEntry = tuple[int, str, str, str]
# Records the current op as skipped, with the given reason.
SkipFn = Callable[[str], None]


# `(uid, base_hash, after_hash, kind, old_title, new_title, base_seq,
# after_seq, copy_seq, sent_by, own_base_seq)`.
RewriteRow = tuple[BlockUid, Sha256Hex, Sha256Hex, str, str, str, SyncSeq,
                   SyncSeq, SyncSeq | None, ClientId | None, SyncSeq | None]


@dataclass(frozen=True)
class MBlock:
    uid: BlockUid
    page: str
    parent: BlockUid | None
    order_idx: OrderIdx
    text: str
    heading: int | None
    collapsed: bool
    view_type: str | None


@dataclass(frozen=True)
class Outcome:
    """What a batch does, as the client sees it. `skipped` mirrors the ack's
    `skipped` entries as `(index, op, uid, reason)`. `kept_texts` are texts
    the conflict rules say must now exist under a `[[conflict]]` header on
    today's daily page: a losing text, an orphaned edit, a diverted create's
    text, a diverged delete's subtree. The notes a skipped structural op
    lands (`move skipped: ...`) are not listed: they are messages, not text
    a user wrote."""
    status: int
    skipped: tuple[SkipEntry, ...] = ()
    kept_texts: tuple[str, ...] = ()
    # which rewrite-recording paths the batch's edits took, for the state
    # machine's event tally; not part of what the client sees
    paths: tuple[str, ...] = field(default=(), compare=False)


class _Rejected(Exception):
    """The batch is a 400: nothing in it applies."""


def _valid_uid(uid: BlockUid) -> bool:
    return UID_RE.fullmatch(uid) is not None


def _title_violation(ops: Sequence[Op]) -> bool:
    """contracts/write-path.md § Missing targets: "title syntax" is still a
    400. Checked over the whole batch before any op applies: a create's,
    create_page's or move's page_title (even one a live parent makes the
    server ignore), and every `[[ref]]`/`#tag` title in a create's or edit's
    text. An edit's page_title is only a header label and is never checked
    (contracts/write-path.md § Missing targets, title syntax row)."""
    for op in ops:
        kind = op["op"]
        title = op.get("page_title") if kind in ("create", "create_page",
                                                  "move") else None
        if title is not None and title_syntax_reason(title) is not None:
            return True
        if kind in ("create", "update_text"):
            if any(title_syntax_reason(ref.title) is not None
                   for ref in extract(op["text"]).refs):
                return True
    return False


def _limit_violation(ops: Sequence[Op]) -> bool:
    """contracts/write-path.md § Work bounds under the write lock, the
    bounds and their order: a create's or edit's text longer than 1,000,000
    code points, or with `[[` runs nested deeper than 32 outside code, is a
    400 for the whole batch. Judged over the whole batch before titles, an
    op the server would skip included; no other op's text is judged. Of the
    texts the strategies draw, exactly `PAST_LIMIT_TEXTS` are past a limit
    (props/limit_texts.py).

    That holds only while every other drawn text stays well inside both
    limits, so a text outside `LIMIT_TEXTS` is checked against a bound no
    judge is needed for: at most the cap's characters and at most the
    nesting cap's `[[` (a run nests only inside its own `[[`). A strategy
    that starts drawing such texts fails here, not as a wrong verdict."""
    texts = [op["text"] for op in ops if op["op"] in ("create", "update_text")]
    for text in texts:
        assert text in LIMIT_TEXTS or (
            len(text) <= TEXT_CAP and text.count("[[") <= NESTING_CAP), (
            "a drawn text outside props/limit_texts.py reaches a limit, so"
            " membership no longer decides the verdict:"
            f" {len(text)} characters, {text.count('[[')} `[[`")
    return any(text in PAST_LIMIT_TEXTS for text in texts)


def _page_name(title: RawTitle) -> str:
    return UNTITLED if is_blank_title(title) else title


# --- text rewriting ----------------------------------------------------------

_LINK = re.compile(r"\[\[([^\[\]]+)\]\]")
_TAG = re.compile(r"(?:^|(?<=[\s(]))#([\w/.\-]+)")
_BLOCK_REF = re.compile(r"\(\(([^()\s]+)\)\)")


def unlink_titles(text: str, titles: Collection[str]) -> str:
    """contracts/write-path.md § Page mutations and the sidebar: every
    `[[Title]]` and `#Title` naming one of `titles` becomes plain `Title`.
    A leading `Title::` is not a link and is left alone."""
    def plain(m: re.Match[str]) -> str:
        return m.group(1) if m.group(1) in titles else m.group(0)
    return _TAG.sub(plain, _LINK.sub(plain, text))


def retitle(text: str, titles: Mapping[str, str]) -> str:
    """contracts/write-path.md § Page mutations and the sidebar, the rename
    table: every `[[Old]]`, `#Old` and leading `Old::` names the new title
    in the same form. The strategies draw one-word titles, which every form
    can spell."""
    def link(m: re.Match[str]) -> str:
        return f"[[{titles.get(m.group(1), m.group(1))}]]"

    def tag(m: re.Match[str]) -> str:
        return f"#{titles.get(m.group(1), m.group(1))}"

    span = attribute_title_span(strip_code(text), text)
    if span is not None and span.raw_title in titles:
        end = span.start + len(span.raw_title)
        text = text[:span.start] + titles[span.raw_title] + text[end:]
    return _TAG.sub(tag, _LINK.sub(link, text))


def attribute_name(text: str) -> str | None:
    """The leading attribute's name as written, or None."""
    span = attribute_title_span(strip_code(text), text)
    return None if span is None else span.raw_title


def fence_attribute(text: str, titles: Collection[str]) -> str:
    """contracts/write-path.md § Stale batches: a leading attribute naming
    one of `titles` gets its name code-fenced in place (`` `X`:: v ``). A name
    holding a backtick is no attribute, so it is left alone."""
    span = attribute_title_span(strip_code(text), text)
    if span is None or span.raw_title not in titles:
        return text
    name_end = span.start + len(span.raw_title)
    return (text[:span.start] + "`" + span.raw_title + "`"
            + text[name_end:])


def plain_links(text: str, titles: Collection[str]) -> str:
    """contracts/write-path.md § Work bounds under the write lock, A text past
    a limit or the budget: links to `titles` plain as sent, and a leading
    attribute naming one fenced."""
    return fence_attribute(unlink_titles(text, titles), titles)


def titles_in(text: str, attribute: bool = True) -> frozenset[str]:
    """The titles of the links and tags of `text` and of its leading
    attribute, which text inside another has none of."""
    name = attribute_name(text) if attribute else None
    return frozenset([*_LINK.findall(text), *_TAG.findall(text),
                      *([] if name is None else [name])])


def move_links(text: str, went: Callable[[str], Went],
               attribute: bool = True) -> str:
    """contracts/write-path.md § Stale batches, Links in a stale batch: every
    link moved in one pass by where its title `went`. `[[Title]]::` whose page
    is gone leaves an attribute, the one link a drawn text can hide. It is
    looked up as a title of the text sent, or, being a name this pass wrote
    that the text did not link, is plain."""
    named = titles_in(text, attribute)

    def moved(m: re.Match[str]) -> str:
        now = went(m.group(1))
        return (now.name if now.kind == "gone"
                else m.group(0).replace(m.group(1), now.name))

    def attribute_moved(text: str, fate: Callable[[str], Went]) -> str:
        span = attribute_title_span(strip_code(text), text)
        if span is None:
            return text
        now = fate(span.raw_title)
        name = f"`{now.name}`" if now.kind == "gone" else now.name
        return (text[:span.start] + name
                + text[span.start + len(span.raw_title):])

    sent_one = attribute and attribute_name(text) is not None
    if sent_one:
        text = attribute_moved(text, went)
    text = _TAG.sub(moved, _LINK.sub(moved, text))
    if attribute and not sent_one:
        text = attribute_moved(text, lambda name: (
            went(name) if name in named else Went("gone", name)))
    return text


def inline_refs(text: str, copies: Mapping[BlockUid, str]) -> str:
    """Each `((uid))` with a copy becomes that copy, in one pass: a copy's
    own refs are not rescanned."""
    def copy_of(m: re.Match[str]) -> str:
        # `_BLOCK_REF` is wider than a uid: only a uid-shaped ref has a copy.
        ref = m.group(1)
        return copies[uid_of(ref)] if UID_RE.fullmatch(ref) and uid_of(ref) in copies else m.group(0)

    return _BLOCK_REF.sub(copy_of, text)


_NEWLINES = re.compile(r"\s*\n\s*")


def _plain_copy(text: str) -> str:
    """contracts/write-path.md § Page mutations and the sidebar: a block's
    copy drops its leading attribute, and its newlines are folded to one
    space each run (generated texts carry no task marker)."""
    span = attribute_title_span(strip_code(text), text)
    text = text if span is None else text[span.end:].lstrip()
    return _NEWLINES.sub(" ", text)


def page_copies(title: RawTitle, page_texts: Mapping[BlockUid, str]) -> dict[BlockUid, str]:
    """The text a page delete copies in place of a `((ref))` to each of the
    page's blocks: the block's plain copy, with refs to the page's other
    blocks resolved one level deep, deeper ones and cycles dropped
    (contracts/write-path.md § Page mutations and the sidebar, the
    `((uid))` inside a copy row), and links to the page unlinked."""
    plain = {u: _plain_copy(t) for u, t in page_texts.items()}
    blanks = {u: "" for u in page_texts}
    return {u: unlink_titles(inline_refs(inline_refs(t, plain), blanks),
                             {title})
            for u, t in plain.items()}


@dataclass(frozen=True)
class Copy:
    """What a page delete put in place of a `((uid))`, its links as of the
    journal position `seq`."""
    uid: BlockUid
    text: str
    seq: SyncSeq


@dataclass(frozen=True)
class Rewrite:
    """One time the server turned a text of a block into another, as the
    `block_rewrites` rows sharing a before/after hash pair hold it
    (contracts/backend.md § Database). The titles in the text before are as of
    `base_seq`, those after as of `after_seq`; `sent_by` is the client whose
    op it was, None for a route, and `own_base_seq` how old that op's text
    was where it took a route's `base_seq`. `names` is what each row but a
    copy's says: `(kind, old title, new title)`, which nothing reads back.
    `before` is the text `base_hash` hashes: what a device that missed the
    rewrite still holds, which strategies re-send. It is not part of the
    rows."""
    base_hash: Sha256Hex
    after_hash: Sha256Hex
    base_seq: SyncSeq
    after_seq: SyncSeq
    sent_by: ClientId | None = None
    copies: tuple[Copy, ...] = ()
    names: tuple[tuple[str, str, str], ...] = ()
    before: str = field(default="", compare=False)
    own_base_seq: SyncSeq | None = None

    @property
    def as_a_routes(self) -> bool:
        """The block had the text at `base_seq`, whoever sends it now."""
        return self.sent_by is None or self.own_base_seq is not None

    def covers(self, event: Event) -> bool:
        return self.base_seq < event.seq <= self.after_seq

    def rows(self, uid: BlockUid) -> list[RewriteRow]:
        texts = [(kind, old, new, None) for kind, old, new in self.names]
        texts += [("inline", c.uid, c.text, c.seq) for c in self.copies]
        return [(uid, self.base_hash, self.after_hash, kind, old, new,
                 self.base_seq, self.after_seq, copy_seq, self.sent_by,
                 self.own_base_seq)
                for kind, old, new, copy_seq in texts]


@dataclass(frozen=True)
class PageDelete:
    """What `DELETE /api/page/{title}` does. `blockers` maps each refused
    block's uid to its reason; `copies` is what a 200 inlined in place of
    a `((ref))` to each of the page's blocks."""
    status: int
    title: RawTitle = raw_title_of("")
    blockers: Mapping[BlockUid, str] = field(default_factory=dict)
    copies: Mapping[BlockUid, str] = field(default_factory=dict)

    def rewrite(self, text: str) -> tuple[str, bool, dict[BlockUid, str]]:
        """A referencing text as the delete leaves it, whether unlinking
        changed it, and the copies it inlined."""
        applied: dict[BlockUid, str] = {u: self.copies[u]
                                   for u in extract(text).block_refs
                                   if u in self.copies}
        inlined = inline_refs(text, applied)
        new = unlink_titles(inlined, {self.title})
        return new, new != inlined, applied

    def blocker(self, text: str) -> str | None:
        """Why the delete refuses a referencing text, or None."""
        if any(r.kind == "attribute" and r.title == self.title
               for r in extract(text).refs):
            return "used_as_attribute"
        new, _, applied = self.rewrite(text)
        # contracts/write-path.md § Work bounds under the write lock: the copies
        # inlined may not carry a text past the length cap, nor further past it,
        # judged on the inlined text before unlinking and ahead of the rewrite's
        # own blockers. Unlinking only shortens, so the unlinked text needs no
        # second length judgement. The row judges the nesting there too, since
        # copies that open runs and copies that close them join into one deep
        # link, and the depth times the length; every drawn text closes the runs
        # it opens, so inlining never deepens a drawn text's nesting, and no
        # drawn text with a ref is long.
        inlined = inline_refs(text, applied)
        if len(inlined) > TEXT_CAP and len(inlined) > len(text):
            return "limit"
        if attribute_name(text) != attribute_name(new):
            return "attribute"
        parsed = extract(new)
        if (any(r.title == self.title for r in parsed.refs)
                or any(u in self.copies for u in parsed.block_refs)):
            return "residual"
        return None


@dataclass(frozen=True)
class Event:
    """A rename or merge of page `old` to `new`, or its delete when `new`
    is None, at journal position `seq` (contracts/write-path.md § Stale
    batches). `merged`: a page had the title `new` already."""
    seq: SyncSeq
    old: str
    new: str | None
    merged: bool = False


def link_counts(text: str) -> Counter[str]:
    """How many links, tags and leading attributes of `text` name each
    title."""
    name = attribute_name(text)
    return Counter([*_LINK.findall(text), *_TAG.findall(text),
                    *([] if name is None else [name])])


@dataclass(frozen=True)
class Went:
    """What became of a title: where it is now, or the last name it had, and
    the events that moved it or took it."""
    kind: Literal["same", "moved", "gone", "unnamed"]
    name: str
    by: tuple[Event, ...] = ()


def follow(name: str, events: Iterable[Event]) -> Went:
    """contracts/write-path.md § Stale batches, Where a title went: `name`
    through the events that count for it, oldest first."""
    at = name
    by: list[Event] = []
    for e in events:
        if e.old == at:
            by.append(e)
            if e.new is None:
                return Went("gone", at, tuple(by))
            at = e.new
        elif e.new == at and not e.merged and not by:
            return Went("unnamed", name)
    return Went("moved" if by else "same", at, tuple(by))


def walk(steps: Sequence[Rewrite], base: Sha256Hex, current: Sha256Hex
         ) -> tuple[list[Rewrite], Sha256Hex]:
    """contracts/write-path.md § Conflicts, The walk: the steps, of a block's
    `steps` newest first, that an edit made on the text of hash `base` missed,
    and the hash they lead to. `current` is the hash of the block's text."""
    taken: list[Rewrite] = []
    while base != current and len(taken) < MAX_WALK_STEPS:
        ended = taken[-1].after_seq if taken else 0
        step = next((s for s in steps if s.base_hash == base
                     and s not in taken and s.base_seq >= ended), None)
        if step is None:
            break
        taken.append(step)
        base = step.after_hash
    return taken, base


@dataclass(frozen=True)
class Age:
    """contracts/write-path.md § Stale batches, How old a text is: the events
    after `since` count, up to `until`, or to the journal's end for None.
    `seen` is the batch's `seen_seq`."""
    since: SyncSeq
    seen: SyncSeq | None
    until: SyncSeq | None


def age_of(seen: SyncSeq | None, steps: Sequence[Rewrite],
           client: ClientId, routes: Sequence[Rewrite] = ()) -> Age | None:
    """`steps` are the walk's, `routes` those a rename or delete left from the
    text it starts at, newest first."""
    if seen is None:
        return (Age(steps[0].base_seq, None, steps[-1].after_seq) if steps
                else None)
    since = seen
    if steps and (steps[0].as_a_routes or steps[0].sent_by == client):
        since = min(seen, steps[0].base_seq)
        own = steps[0].own_base_seq
        if own is not None and steps[0].sent_by == client:
            since = min(since, own)
    elif steps and routes and steps[0].base_seq < routes[0].after_seq:
        since = min(seen, routes[0].base_seq)
    return Age(since, seen, None)


class Model:
    """The pool blocks as the server should hold them. `deleted` is every
    uid an op or a page delete removed and nothing has re-created since;
    strategies draw "deleted" targets from it. `pages` is every page that
    exists, `rewrites` each uid's recorded rewrites, newest first, and
    `events` each page rename, merge and delete, oldest first. `authors` has
    whose words each uid's block holds, and outlives the block.

    `head` is the journal's head. Only the journal says how far a batch takes
    it, so whoever drives the model sets it before the next request."""

    def __init__(self) -> None:
        self.blocks: dict[BlockUid, MBlock] = {}
        self.pages: set[str] = set()
        self.deleted: set[BlockUid] = set()
        self.rewrites: dict[BlockUid, list[Rewrite]] = {}
        self.events: list[Event] = []
        self.head = seq_of(0)
        self.authors: dict[BlockUid, Authors] = {}
        # filled per batch for Outcome.paths, with the texts sent and stored
        # that an edit's hash can be of
        self._paths: list[str] = []
        # titles the text's copies brought, with each copy's position
        self._brought: list[tuple[str, SyncSeq]] = []
        self._texts: dict[Sha256Hex, str] = {}
        self._client = CLIENT
        self._seen: SyncSeq | None = None

    @classmethod
    def from_rows(cls, pages: Iterable[str], rows: Iterable[MBlock]) -> Model:
        m = cls()
        m.pages = set(pages)
        for row in rows:
            m.blocks[row.uid] = row
            m.pages.add(row.page)
            m.authors[row.uid] = (CLIENT, CLIENT)
            m._holds(row.text)
        return m

    def snapshot(self) -> dict[BlockUid, MBlock]:
        return dict(self.blocks)

    def since(self, seen_seq: SyncSeq | None) -> list[Event]:
        """contracts/write-path.md § Stale batches, the events that count for
        a batch's `page_title`s; none without a `seen_seq`. One past the
        journal head is not modelled: the state machine never draws one."""
        return [] if seen_seq is None else [
            e for e in self.events if e.seq > seen_seq]

    def where(self, name: str, seen_seq: SyncSeq | None) -> tuple[str, str]:
        """What became of the page the title `name` named at `seen_seq`, and
        the title to use."""
        went = follow(name, self.since(seen_seq))
        return went.kind, went.name

    def _counted(self, since: SyncSeq, age: Age) -> list[Event]:
        return [e for e in self.events if e.seq > since
                and (age.until is None or e.seq <= age.until)]

    def _count_for(self, name: str, age: Age) -> list[Event]:
        """contracts/write-path.md § Stale batches, How old a text is: the
        events that count for a title of the text sent."""
        events = self._counted(age.since, age)
        if (age.seen is not None and age.since < age.seen
                and follow(name, events).kind == "unnamed"):
            return self._counted(age.seen, age)
        return events

    def _went(self, name: str, age: Age) -> Went:
        return follow(name, self._count_for(name, age))

    def _lost(self, text: str, age: Age | None) -> set[str]:
        """§ Work bounds under the write lock, A text past a limit or the
        budget: the titles of the links that would have moved."""
        return set() if age is None else {
            name for name in titles_in(text)
            if (went := self._went(name, age)).kind == "gone"
            or went.name != name}

    def _up_to_date(self, text: str, age: Age | None,
                    steps: Sequence[Rewrite] = ()) -> str | None:
        """contracts/write-path.md § Stale batches, Links in a stale batch:
        `text` with its links moved, then the copies of the walk's `steps`
        put in; None past the length cap. Every drawn text closes the runs it
        opens, so copies cannot join into a deeper link and no other limit
        can be reached."""
        self._brought = []
        if age is None:
            return text
        sent, text = text, move_links(text, lambda name: self._went(name, age))
        fenced = text.count("`") - sent.count("`")
        first_met: dict[BlockUid, Copy] = {}
        for step in steps:
            for one in step.copies:
                first_met.setdefault(one.uid, one)
        for seq in sorted({one.seq for one in first_met.values()}):
            into = [one for one in first_met.values()
                    if one.seq == seq and one.uid in extract(text).block_refs]
            joined = self._with_copies(text, into, seq, age, fenced)
            if joined is None:
                return None
            text = joined
        return text

    def _with_copies(self, text: str, copies: Sequence[Copy], seq: SyncSeq,
                     age: Age, fenced: int) -> str | None:
        """The same section's copies table: `text` with the `copies` of one
        delete, at `seq`, in place of their refs. `fenced` backticks are not
        counted against the cap."""
        events = self._counted(seq, age)

        def went(name: str) -> Went:
            self._brought.append((name, seq))
            return follow(name, events)

        ready = {one.uid: move_links(one.text, went, attribute=False)
                 for one in copies}
        known = titles_in(text).union(
            *(titles_in(copy, attribute=False) for copy in ready.values()))
        plain = {e.old for e in self.events if e.seq == seq and e.new is None}
        plain |= {now.name for one in copies
                  for now in map(went, titles_in(one.text, attribute=False))
                  if now.kind == "gone"}

        def formed(name: str) -> Went:
            return (Went("same", name) if name in known else
                    Went("gone", name) if name in plain else went(name))

        joined = inline_refs(text, ready)
        if len(joined) - fenced > TEXT_CAP and len(joined) > len(text):
            return None
        return move_links(joined, formed)

    def _leads_to(self, name: str, since: SyncSeq, age: Age
                  ) -> tuple[str, str | SyncSeq]:
        """The page a title as of `since` is to, by the events that count:
        one that is gone is told by the delete that took it."""
        went = follow(name, self._counted(since, age))
        if went.kind == "gone":
            return "gone", went.by[-1].seq
        return "unnamed" if went.kind == "unnamed" else "lives", went.name

    def _in_doubt(self, sent: str, age: Age, steps: Sequence[Rewrite]
                  ) -> bool:
        """contracts/write-path.md § Conflicts, A link typed back: whether
        the walk may not show what the block's own links went through."""
        if not steps:
            return False
        if any(self._went(name, age).kind == "unnamed"
               for name in titles_in(sent)):
            return True
        own = steps[0].own_base_seq
        if own is not None and steps[0].sent_by == self._client and any(
                self._leads_to(name, own, age)
                != self._leads_to(name, steps[0].base_seq, age)
                for name in titles_in(sent)):
            return True
        return any(
            step.sent_by not in ((None, self._client) if first else (None,))
            for first, step in zip([True, *[False] * len(steps)], steps))

    def _drops_typed_link(self, sent: str, landed: str, current: str,
                          age: Age | None, steps: Sequence[Rewrite]) -> bool:
        """contracts/write-path.md § Conflicts, A link typed back."""
        if age is None:
            return False

        def inside(event: Event, copied: SyncSeq | None) -> bool:
            return any(step.covers(event) or event.seq <= step.after_seq
                       and copied in [one.seq for one in step.copies]
                       for step in steps)

        own = [(name, self._count_for(name, age)) for name in titles_in(sent)]
        for name, events, copied in [
                *((name, events, None) for name, events in own),
                *((name, self._counted(seq, age), seq)
                  for name, seq in self._brought)]:
            went = follow(name, events)
            left = follow(name, [e for e in events if inside(e, copied)])
            if (went.by and left.kind in ("same", "moved")
                    and (went.kind == "gone" or went.name != left.name)
                    and left.name in titles_in(current)):
                if copied is not None:
                    self._paths.append(
                        "text: a link typed back where a copy had one is kept")
                return True
        again = any(follow(name, events).by
                    and events != self._counted(age.since, age)
                    for name, events in own)
        # a counter that loses nothing is all inside the other
        lost = link_counts(current) - link_counts(landed)
        doubt = self._in_doubt(sent, age, steps) or (
            again and steps[0].sent_by == self._client)
        if doubt and lost:
            self._paths.append("text: a link that may be typed back is kept")
            return True
        if not self._may_be_typed_since(lost, self._counted(age.since, age),
                                        steps):
            return False
        self._paths.append("text: a link typed in place of another is kept")
        return True

    def _may_be_typed_since(self, names: Iterable[str],
                            since: Sequence[Event], steps: Sequence[Rewrite]
                            ) -> bool:
        """contracts/write-path.md § Conflicts, A link typed in place of
        another: of the events `since`, the walk's lead some name to one of
        `names`, and all of them lead it elsewhere, or take its page."""
        inside = [e for e in since if any(s.covers(e) for s in steps)]
        for name in {*names, *(e.old for e in inside)}:
            left, went = follow(name, inside), follow(name, since)
            if (left.kind in ("same", "moved") and left.name in names
                    and (went.kind == "gone" or went.kind == "moved"
                         and went.name != left.name)):
                return True
        return False

    def rewrite_rows(self) -> list[RewriteRow]:
        """Every `block_rewrites` row the model expects for its uids."""
        return [row for uid, steps in self.rewrites.items()
                for step in steps for row in step.rows(uid)]

    def apply(self, ops: Sequence[Op], seen_seq: SyncSeq | None = None,
              client_id: ClientId = CLIENT) -> Outcome:
        """Apply one batch atomically: a 400 leaves the model unchanged
        (contracts/write-path.md § Ops, the batch row)."""
        saved = (dict(self.blocks), set(self.pages), set(self.deleted),
                 {u: list(s) for u, s in self.rewrites.items()},
                 dict(self.authors))
        self._client = client_id
        self._seen = seen_seq
        skipped: list[SkipEntry] = []
        kept: list[str] = []
        self._paths = []
        try:
            if _limit_violation(ops) or _title_violation(ops):
                raise _Rejected
            for index, op in enumerate(ops):
                self._apply_op(index, op, skipped, kept)
        except _Rejected:
            (self.blocks, self.pages, self.deleted, self.rewrites,
             self.authors) = saved
            return Outcome(400)
        for text in kept:
            self._holds(text)
        return Outcome(200, tuple(skipped), tuple(kept), tuple(self._paths))

    def delete_page(self, title: RawTitle, others: Mapping[BlockUid, str],
                    seq: SyncSeq) -> PageDelete:
        """`DELETE /api/page/{title}` (contracts/write-path.md § Page
        mutations and the sidebar). `others` is the text of every block the
        model does not track that is off the page (conflict entries, seed
        rows), since they can refuse the delete too. A 200 removes the page
        and its blocks, rewrites each referencing pool block and records its
        rewrite, and records the deletion at `seq`, the journal head after."""
        if title not in self.pages:
            return PageDelete(404)
        on_page = {u: b.text for u, b in self.blocks.items()
                   if b.page == title}
        plan = PageDelete(200, title, {}, page_copies(title, on_page))
        sources = {**{u: b.text for u, b in self.blocks.items()
                      if b.page != title}, **others}
        blockers = {u: reason for u, text in sources.items()
                    if (reason := plan.blocker(text)) is not None}
        if blockers:
            return replace(plan, status=409, blockers=blockers)
        for uid in on_page:
            self._remove(uid)
        for uid, block in list(self.blocks.items()):
            new, unlinked, applied = plan.rewrite(block.text)
            if new != block.text:
                self.blocks[uid] = replace(block, text=new)
                self._holds(new)
                self._record(uid, Rewrite(
                    text_hash(block.text), text_hash(new), self.head, seq,
                    copies=tuple(Copy(u, c, seq)
                                 for u, c in sorted(applied.items())),
                    names=((("unlink", title, ""),) if unlinked else ()),
                    before=block.text))
            if applied:
                # contracts/write-path.md § Block authors, the row of a page
                # delete that copies text in
                self.authors[uid] = SHARED
        self.pages.discard(title)
        self.events.append(Event(seq, title, None))
        self.head = seq
        return plan

    def rename_page(self, old: RawTitle, new: RawTitle,
                    merge: bool = False, seq: SyncSeq = seq_of(0)) -> int:
        """`POST /api/page/{old}/rename`, with `allow_merge` for `merge`
        (contracts/write-path.md § Page mutations and the sidebar, the
        rename table), as its status. A rename or merge that applies
        rewrites every pool block that names the page and records it, and
        records itself at `seq`, the journal head once the page's row was
        retitled or removed (contracts/backend.md § Database); a merge puts
        the page's top blocks after the target's."""
        if old not in self.pages:
            return 404
        merging = new in self.pages
        if merging and not merge:
            return 409
        tops = [b.order_idx for b in self.blocks.values()
                if b.page == new and b.parent is None]
        moved = {b.uid: order_idx_of(max(tops, default=-1) + 1 + i)
                 for i, b in enumerate(sorted(
                     (b for b in self.blocks.values()
                      if b.page == old and b.parent is None),
                     key=lambda b: (b.order_idx, b.uid)))} if merging else {}
        for uid, block in list(self.blocks.items()):
            text = retitle(block.text, {old: new})
            self.blocks[uid] = replace(
                block, text=text, page=new if block.page == old else block.page,
                order_idx=moved.get(uid, block.order_idx))
            if text != block.text:
                self._holds(text)
                self._record(uid, Rewrite(
                    text_hash(block.text), text_hash(text), self.head, seq,
                    names=(("retitle", old, new),), before=block.text))
        self.events.append(Event(seq, old, new, merging))
        self.head = seq
        self.pages.remove(old)
        self.pages.add(new)
        return 200

    # --- rewrites -----------------------------------------------------------

    def _holds(self, text: str) -> None:
        """A block now holds `text`. Its refs create the pages they name
        (contracts/write-path.md § Ops, the stored text row)."""
        self._texts[text_hash(text)] = text
        self.pages.update(r.title for r in extract(text).refs
                          if not is_blank_title(r.title))

    def _record(self, uid: BlockUid, step: Rewrite) -> None:
        """Record a rewrite as the newest, in place of the block's older one
        between the same two texts (contracts/backend.md § Database)."""
        steps = self.rewrites.setdefault(uid, [])
        steps[:] = [step, *(s for s in steps if (s.base_hash, s.after_hash)
                            != (step.base_hash, step.after_hash))]

    def _record_op(self, uid: BlockUid, sent: str, stored: str,
                   age: Age | None, steps: Sequence[Rewrite] = ()) -> None:
        """contracts/write-path.md § Conflicts, The step an op leaves, with
        contracts/backend.md § Database's positions for it."""
        self._texts[text_hash(sent)] = sent
        if sent == stored:
            return
        assert age is not None, "only an event changes a text sent"
        copies: dict[BlockUid, Copy] = {}
        for step in steps:
            for one in step.copies:
                copies.setdefault(one.uid, one)
        new = Rewrite(
            text_hash(sent), text_hash(stored), age.since,
            self.head if age.until is None else age.until, self._client,
            tuple(copies[u] for u in sorted(copies)),
            (("retitle", "", ""),), sent)
        old = next((s for s in self.rewrites.get(uid, ())
                    if (s.base_hash, s.after_hash)
                    == (new.base_hash, new.after_hash)), None)
        if old is not None and old.as_a_routes:
            if new.base_seq < old.after_seq:
                self._paths.append("text: sent again, as old as the route's")
                new = replace(new, base_seq=old.base_seq,
                              own_base_seq=new.base_seq,
                              after_seq=max(new.after_seq, old.after_seq))
            else:
                self._paths.append("text: sent again, from later")
        self._record(uid, new)

    # --- tree helpers -------------------------------------------------------

    def _children(self, uid: BlockUid) -> list[MBlock]:
        return sorted((b for b in self.blocks.values() if b.parent == uid),
                      key=lambda b: (b.order_idx, b.uid))

    def subtree(self, uid: BlockUid) -> list[BlockUid]:
        """uid and its descendants, pre-order, siblings by (order_idx, uid):
        the order the server copies a diverged delete's rows in."""
        out = [uid]
        for child in self._children(uid):
            out.extend(self.subtree(child.uid))
        return out

    def _chain(self, uid: BlockUid) -> list[BlockUid]:
        """uid and every ancestor above it."""
        out: list[BlockUid] = []
        cur: BlockUid | None = uid
        while cur is not None and cur not in out:
            out.append(cur)
            cur = self.blocks[cur].parent
        return out

    def _shift(self, page: str, parent: BlockUid | None, key: int,
               moving: BlockUid | None = None) -> None:
        """contracts/write-path.md § Planning, Ordering: landing at `key`
        first bumps every sibling (same page, same parent) whose key is
        >= `key` by one. A moving block is left out of its own shift: its key
        is overwritten when it lands, so only its siblings move."""
        for b in list(self.blocks.values()):
            if (b.page == page and b.parent == parent and b.order_idx >= key
                    and b.uid != moving):
                self.blocks[b.uid] = replace(b, order_idx=order_idx_of(b.order_idx + 1))

    # --- ops ----------------------------------------------------------------

    def _apply_op(self, index: int, op: Op, skipped: list[SkipEntry],
                  kept: list[str]) -> None:
        kind = op["op"]
        if kind == "create_page":
            fate, title = self.where(_page_name(op["page_title"]), self._seen)
            # contracts/write-path.md § Stale batches: a create_page for a
            # page that is gone is dropped, and not reported.
            if fate == "gone":
                return
            # contracts/write-path.md § Ops, rows `create_page`: the
            # page exists afterwards, whether or not it did before.
            self.pages.add(title)
            return
        uid = op["uid"]

        def skip(reason: str) -> None:
            skipped.append((index, kind, uid, reason))

        if kind == "create":
            self._create(op, uid, skip, kept)
            return
        block = self.blocks.get(uid)
        if block is None:
            # contracts/write-path.md § Missing targets: a skipped op whose
            # uid fails UID_RE is still a 400.
            if not _valid_uid(uid):
                raise _Rejected
            # § Missing targets, every block-gone row reports
            # block_not_found, and every row is listed in the ack's
            # `skipped`. Rows `set_collapsed`/`delete`: a no-op. Row
            # `move`/`set_heading`/`set_view_type`: skipped; such a move's
            # parent uid is not judged (the `impossible_uid_reason` table,
            # row a move's parent when the block is gone).
            skip("block_not_found")
            # § Missing targets, row `update_text`, block gone, hashed or
            # not: the text lands; a blank text lands nothing.
            if kind == "update_text":
                self._park(op["text"], kept)
            return
        if kind == "update_text":
            self._update_text(op, block, skip, kept)
        elif kind == "move":
            self._move(op, block, skip)
        elif kind == "delete":
            self._delete(op, uid, kept)
        elif kind == "set_collapsed":
            self.blocks[uid] = replace(block, collapsed=bool(op["collapsed"]))
        elif kind == "set_heading":
            self.blocks[uid] = replace(block, heading=op.get("heading"))
        elif kind == "set_view_type":
            self.blocks[uid] = replace(block, view_type=op["view_type"])
        else:
            raise AssertionError(f"unknown op kind: {kind}")

    def _unwalked(self, sent: str) -> tuple[str, Age | None]:
        """§ Stale batches, Links in a stale batch: the text of a create, a
        hashless edit or an op that is parked, and its age."""
        age = age_of(self._seen, (), self._client)
        text = self._up_to_date(sent, age)
        assert text is not None, "a text with no copies stays within limits"
        self._label_titles(sent, age)
        return text, age

    def _park(self, sent: str, kept: list[str]) -> None:
        """§ Missing targets: a text whose target is gone lands under a
        header, and a blank one lands nothing."""
        text, _ = self._unwalked(sent)
        if text.strip():
            kept.append(text)

    def _create(self, op: Op, uid: BlockUid, skip: SkipFn,
                kept: list[str]) -> None:
        # contracts/write-path.md § Missing targets: an invalid uid is a
        # 400 -- for a create, checked before anything else.
        if not _valid_uid(uid):
            raise _Rejected
        parent = op.get("parent_uid")
        exists = uid in self.blocks
        if not exists and parent is not None and parent not in self.blocks:
            # § Missing targets, row `create`, parent gone: not created; its
            # text lands, a blank text lands nothing. A parent uid failing
            # UID_RE is a 400 instead.
            if not _valid_uid(parent):
                raise _Rejected
            skip("parent_not_found")
            self._park(op["text"], kept)
            return
        # § Missing targets: "uid already exists" is a 400.
        if exists:
            raise _Rejected
        if parent is not None:
            # § Concurrent structure edits, row `create` under a live parent
            # on another page: created on the parent's page; page_title is
            # ignored and creates no page.
            page = self.blocks[parent].page
        else:
            # § Ops, row top-level `create`: page_title places (and may
            # create) the page, wherever it went since `seen_seq`.
            sent = _page_name(op["page_title"])
            fate, page = self.where(sent, self._seen)
            if fate == "gone":
                # § Missing targets, row top-level `create` into a page
                # deleted since `seen_seq`: not created; its text lands, a
                # blank text lands nothing.
                skip("page_deleted")
                self._park(op["text"], kept)
                return
            if page != sent:
                self._paths.append("create: on a page renamed since")
            self.pages.add(page)
        key = op["order_idx"]
        self._shift(page, parent, key)
        # § Block authors, the two rows of a create.
        made = self.authors.get(uid, (self._client, None))[0]
        self.authors[uid] = (self._mine(made), self._client)
        text, age = self._unwalked(op["text"])
        # § Ops, row `create`, any: a create keeps its heading and
        # view_type, and starts uncollapsed.
        self.blocks[uid] = MBlock(
            uid=uid, page=page,
            parent=parent, order_idx=key, text=text,
            heading=op.get("heading"), collapsed=False,
            view_type=op.get("view_type"))
        self._holds(text)
        self._record_op(uid, op["text"], text, age)
        self.deleted.discard(uid)

    def _update_text(self, op: Op, block: MBlock, skip: SkipFn,
                     kept: list[str]) -> None:
        sent = op["text"]
        base = op.get("base_text_hash")
        if base is None:
            # contracts/write-path.md § Conflicts: a hashless edit to a live
            # block is unconditional last-write-wins.
            text, age = self._unwalked(sent)
            self._write(block, text)
            self._record_op(block.uid, sent, text, age)
            return
        # The rest is contracts/write-path.md § Conflicts, the
        # `classify_text_edit` table, in its order.
        current = text_hash(block.text)
        steps = self.rewrites.get(block.uid, ())
        walked, reached = walk(steps, base, current)
        age = age_of(self._seen, walked, self._client, [
            s for s in steps if s.base_hash == base and s.as_a_routes])
        text = self._up_to_date(sent, age, walked)
        self._label_titles(sent, age)
        self._label_events(sent, base, age, walked)
        if text is None:
            landed = plain_links(sent, self._lost(sent, age))
            self._paths.append(
                "update_text brought up to date: over the length cap"
                + (", gone titles unlinked" if landed != sent else ""))
            skip("text_limit")
            kept.append(landed)
            return
        typed_back = reached == current and self._drops_typed_link(
            sent, text, block.text, age, walked)
        kind = ("identical" if text == block.text else
                "clean" if reached == current and not typed_back else
                "conflict")
        if kind == "conflict" and typed_back:
            self._paths.append("text: a link typed back is kept")
        if reached == current and any(s.base_hash == current for s in steps):
            # the walk ended here though a rewrite starts from this text
            self._paths.append(
                "update_text brought up to date: ends part-way, at the current text"
                if walked else
                "update_text: current text a rewrite starts from")
        if walked:
            self._paths.append(f"update_text brought up to date: {kind}"
                               + (", edit rewritten" if text != sent else ""))
        elif kind == "identical" and text != sent:
            self._paths.append("update_text: identical, its links moved")
        if kind == "conflict":
            kept.append(block.text)
        if kind != "identical":
            self._write(block, text)
            if any(step.copies for step in walked):
                # § Block authors, the row of an edit that copies text in
                self.authors[block.uid] = SHARED
        self._record_op(block.uid, sent, text, age, walked)

    def _label_titles(self, sent: str, age: Age | None) -> None:
        if age is not None and any(self._went(name, age).kind == "unnamed"
                                   for name in titles_in(sent)):
            self._paths.append("text: named no page then")

    def _label_events(self, sent: str, base: Sha256Hex, age: Age | None,
                      walked: Sequence[Rewrite]) -> None:
        """Labels a rename that moves a link of the edit and that the block,
        not holding the link then, has no step for."""
        held = self._texts.get(base)
        if age is None or held is None:
            return
        for name in titles_in(sent):
            if any(e.new is not None and not any(s.covers(e) for s in walked)
                   for e in self._went(name, age).by):
                self._paths.append(
                    "text: a rename after a user typed over the block"
                    if name in titles_in(held) else
                    "text: a link added after a rename")

    def _write(self, block: MBlock, text: str) -> None:
        self.blocks[block.uid] = replace(block, text=text)
        self._holds(text)
        if text != block.text:
            # § Block authors, the row of an `update_text`
            made, placed = self.authors.get(block.uid, SHARED)
            self.authors[block.uid] = (self._mine(made), self._mine(placed))

    def _mine(self, author: ClientId | None) -> ClientId | None:
        return author if author == self._client else None

    def _remove(self, uid: BlockUid) -> None:
        del self.blocks[uid]
        self.deleted.add(uid)
        # § Block authors, the row of a delete, by any route
        self.authors.setdefault(uid, SHARED)

    def _move(self, op: Op, block: MBlock, skip: SkipFn) -> None:
        parent = op.get("parent_uid")
        key = op["order_idx"]
        if parent is not None:
            if parent not in self.blocks:
                # § Missing targets, row `move`, block exists, parent gone:
                # the block stays put. An invalid parent uid is a 400.
                if not _valid_uid(parent):
                    raise _Rejected
                skip("parent_not_found")
                return
            if block.uid in self._chain(parent):
                # § Concurrent structure edits, row `move` whose target is
                # the block or its descendant: skipped as a cycle.
                skip("cycle")
                return
            # § Concurrent structure edits, row `move` under a parent no
            # longer on page_title's page: lands on the parent's page.
            page = self.blocks[parent].page
        else:
            # § Ops, rows top-level `move`: page_title places it; absent,
            # the block stays on its page.
            title = op.get("page_title")
            page = block.page
            if title is not None:
                sent = _page_name(title)
                fate, page = self.where(sent, self._seen)
                if fate == "gone":
                    # § Missing targets, row top-level `move` onto a page
                    # deleted since `seen_seq`: the block stays put.
                    skip("page_deleted")
                    return
                if page != sent:
                    self._paths.append("move: onto a page renamed since")
            self.pages.add(page)
        # contracts/write-path.md § Planning, Ordering: shift the
        # destination's siblings at or after the key, then place the block.
        # Its old group is left with a gap: nothing renumbers.
        self._shift(page, parent, key, moving=block.uid)
        subtree = self.subtree(block.uid)
        self.blocks[block.uid] = replace(block, parent=parent,
                                         order_idx=key)
        if page != block.page:
            # § Ops: a move that changes page re-pages the whole subtree.
            for u in subtree:
                self.blocks[u] = replace(self.blocks[u], page=page)

    def _shown(self, subtree: Sequence[BlockUid], base: Sha256Hex) -> bool:
        """contracts/write-path.md § What a deleting device showed:
        whether the client's device showed this subtree, but for the links
        the server changed since."""
        if self._seen is None:
            return False
        back = {u: self._taken_back(u, self._seen) for u in subtree}
        if base != subtree_hash(
                (u, back[u][-1].before if back[u] else self.blocks[u].text)
                for u in subtree):
            return False
        later = any(self._may_link_later_page(u, back[u], self._seen)
                    for u in subtree)
        self._paths.append("delete: the texts the device showed, " + (
            "a link may be to a later page" if later else "nothing kept"))
        return not later

    def _taken_back(self, uid: BlockUid, seen: SyncSeq) -> list[Rewrite]:
        """The same section, its first table: the steps the block is taken
        back by, in the order they are taken."""
        back: list[Rewrite] = []
        ends_at = text_hash(self.blocks[uid].text)
        while len(back) < MAX_WALK_STEPS:
            into = [s for s in self.rewrites.get(uid, ())
                    if s.after_hash == ends_at
                    and not (back and s.after_seq > back[-1].base_seq)
                    and (s.sent_by == self._client
                         or s.sent_by is None and s.after_seq > seen)]
            if not into or into[0].copies:
                break
            back.append(into[0])
            ends_at = into[0].base_hash
        return back

    def _may_link_later_page(self, uid: BlockUid, back: Sequence[Rewrite],
                             seen: SyncSeq) -> bool:
        """The same section, its second rule: an event outside the steps
        took a title that the block links, or that an event inside took."""
        since = [e for e in self.events
                 if e.seq > min([seen, *(s.base_seq for s in back)])]
        inside = [e for e in since if any(s.covers(e) for s in back)]
        names = titles_in(self.blocks[uid].text) | {e.old for e in inside}
        return any(e.old in names for e in since if e not in inside)

    def _delete(self, op: Op, uid: BlockUid, kept: list[str]) -> None:
        subtree = self.subtree(uid)
        base = op.get("base_subtree_hash")
        unless = op.get("copy_unless")
        if unless is not None:
            # contracts/write-path.md § Conflicts, the `delete` rows with
            # `copy_unless`, which outranks a hash beside it.
            column = {"made_here": 0, "placed_here": 1}[unless]
            theirs = [u for u in subtree
                      if self.authors[u][column] != self._client]
            if theirs:
                kept.extend(self.blocks[u].text for u in subtree)
            self._paths.append(
                "delete unless: " + ("own words alone" if not theirs else
                                     "another's words"
                                     + ("" if uid in theirs else " below")))
        elif base is not None and subtree_hash(
                (u, self.blocks[u].text) for u in subtree) != base \
                and not self._shown(subtree, base):
            # contracts/write-path.md § Conflicts, row "Guarded `delete` whose
            # subtree changed": the delete wins, but every text of the subtree
            # is kept first. A matching or hashless delete keeps nothing.
            kept.extend(self.blocks[u].text for u in subtree)
        # § Ops, row `delete`: removes the block and its subtree.
        for u in subtree:
            self._remove(u)


# --- `pkm batch` positions ---------------------------------------------------

_UID_SPEC = re.compile(r"^\(\((.+)\)\)\Z")
_ALIAS_SPEC = re.compile(r"^\{\{(.+)\}\}\Z")

Groups = dict[BlockUid | None, list[BlockUid]]


def positions_after(groups: Mapping[BlockUid | None, Sequence[BlockUid]],
                    commands: Sequence[Mapping[str, Any]],
                    new_uids: Iterator[BlockUid]) -> Groups:
    """Each parent's children, in order, after the `pkm batch` `commands`
    run over `groups` (parent uid -> child uids, None for the page's top
    level). Positions only, never order keys: this is the CLI contract the
    planner's keys must realise (contracts/cli-and-mcp.md § Pure
    planners).

    - create/todo: lands at `index` among the parent's children as the
      earlier commands left them; None, or an index past the end, appends.
      Each mints the next of `new_uids`, in command order; `as` names it
      for a later `{{alias}}`.
    - move: the block leaves its group first, then lands at `index` among
      the destination's children without it; None or past the end appends.
      Its subtree comes with it.
    - delete: removes the block and its subtree.
    - update: no change of place.

    A command whose block or parent is not in `groups` changes nothing (a
    create still spends its uid), and a move into the block itself or its
    own subtree is left undone: contracts/write-path.md § Missing targets
    and § Concurrent structure edits, which the server reports as skips. Parent
    specs are `((uid))` or `{{alias}}`; a `## Heading` spec, which the
    planner would create, and `outline` are not modelled and raise.
    The input is not mutated."""
    out: Groups = {k: list(v) for k, v in groups.items()}
    aliases: dict[str, BlockUid] = {}

    def parent_of(uid: BlockUid) -> tuple[bool, BlockUid | None]:
        for parent, kids in out.items():
            if uid in kids:
                return True, parent
        return False, None

    def subtree(uid: BlockUid) -> list[BlockUid]:
        found = [uid]
        for kid in out.get(uid, []):
            found.extend(subtree(kid))
        return found

    def named(value: str) -> BlockUid:
        m = _ALIAS_SPEC.match(value)
        return aliases[m.group(1)] if m else uid_of(value)

    def parent_spec(spec: str | None) -> BlockUid | None:
        if spec is None:
            return None
        m = _UID_SPEC.match(spec)
        if m:
            return uid_of(m.group(1))
        if _ALIAS_SPEC.match(spec):
            return named(spec)
        raise ValueError(f"parent spec not modelled: {spec!r}")

    def live(uid: BlockUid | None) -> bool:
        return uid is None or parent_of(uid)[0]

    def land(parent: BlockUid | None, uid: BlockUid, index: int | None) -> None:
        group = out.setdefault(parent, [])
        group.insert(len(group) if index is None else min(index, len(group)),
                     uid)

    for command in commands:
        kind, params = command["command"], command["params"]
        if kind in ("create", "todo"):
            uid = next(new_uids)
            if params.get("as"):
                aliases[params["as"]] = uid
            parent = parent_spec(params.get("parent"))
            if live(parent):
                land(parent, uid, params.get("index"))
                out[uid] = []
        elif kind == "move":
            uid = named(params["uid"])
            parent = parent_spec(params.get("parent"))
            found, source = parent_of(uid)
            if found and live(parent) and parent not in subtree(uid):
                out[source].remove(uid)
                land(parent, uid, params.get("index"))
        elif kind == "delete":
            uid = named(params["uid"])
            found, source = parent_of(uid)
            if found:
                out[source].remove(uid)
                for u in subtree(uid):
                    out.pop(u, None)
        elif kind != "update":
            raise ValueError(f"command not modelled: {kind!r}")
    return out
