# pattern: Functional Core
"""A reference model of what `POST /api/ops` does to the blocks a property
test generates, written from the architecture docs rather than from the
server: an independent second implementation the state machine checks the
real server against. It must never import `pkm.server.*` or
`pkm.planning` (a test pins that), or it would agree with the server by
construction.

The rules come from contracts/write-path.md, contracts/backend.md and
contracts/cli-and-mcp.md, whose case tables exist for this model. Each rule
below names the row it encodes. One rule still follows the code and says so
(`Model._record`); any other case a contract lacks is sorted as checks.md
§ Property gate says.

Ops are plain dicts in the wire shape of `pkm.contracts.ops`. The model
tracks only the blocks the ops address; the conflict headers and copies
the server writes on today's daily page are represented by
`Outcome.kept_texts`, not as blocks.

Text rewriting (a page delete's unlink and inline, a stale batch's unlink
and fenced attribute, and their replay onto a later edit) is modelled over
the strategies' vocabulary only: words, `[[Title]]`, `#Title`, `((uid))`
and a leading `Title::` or `[[Title]]::`, never aliases, nesting, embeds
or a link inside code. The attribute grammar itself comes from `pkm.refs`,
which the derived-refs invariant already trusts."""
from __future__ import annotations

from collections import Counter
from collections.abc import (Callable, Collection, Iterable, Iterator, Mapping,
                             Sequence)
import re
from dataclasses import dataclass, field, replace
from typing import Any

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

# A replayed edit follows at most this many recorded rewrites
# (contracts/write-path.md § Conflicts, the `RewriteHistory.walk` table).
MAX_REPLAY_STEPS = 10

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


# `(uid, base_hash, after_hash, kind, old_title, new_title)`.
RewriteRow = tuple[BlockUid, Sha256Hex, Sha256Hex, str, str, str]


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


def unlink_stale(text: str, titles: Collection[str]) -> str:
    """What a stale batch writes for a text: links unlinked, then a leading
    attribute naming a deleted title fenced."""
    return fence_attribute(unlink_titles(text, titles), titles)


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
class Rewrite:
    """One recorded rewrite of a block's text: the `block_rewrites` rows
    sharing a before/after hash pair (contracts/backend.md § Database).
    `unlinked` are deleted titles, `inlines` the
    `(uid, copied text)` pairs a page delete put in place of `((uid))`, and
    `retitled` the `(old, new)` titles of a rename or merge, with
    `(new, new)` when the text linked the merge's target already.
    A hashed edit whose base hash is `base_hash` has this replayed onto
    its text first. `before` is the
    text `base_hash` hashes: what a device that missed the rewrite still
    holds, which strategies re-send. It is not part of the rows."""
    base_hash: Sha256Hex
    after_hash: Sha256Hex
    unlinked: frozenset[str] = frozenset()
    inlines: tuple[tuple[BlockUid, str], ...] = ()
    before: str = field(default="", compare=False)
    retitled: tuple[tuple[str, str], ...] = ()

    @property
    def gone(self) -> frozenset[str]:
        """The titles this rewrite deleted or renamed away."""
        return self.unlinked | {old for old, new in self.retitled
                                if old != new}

    @property
    def linked(self) -> frozenset[str]:
        """The titles the text is known to have linked before this."""
        return self.unlinked | {old for old, _ in self.retitled}

    def replay(self, text: str) -> str:
        text = retitle(text, dict(self.retitled))
        text = unlink_titles(inline_refs(text, dict(self.inlines)),
                             self.unlinked)
        return fence_attribute(text, self.unlinked)

    def rows(self, uid: BlockUid) -> set[RewriteRow]:
        """As `(uid, base_hash, after_hash, kind, old_title, new_title)`."""
        return ({(uid, self.base_hash, self.after_hash, "unlink", t, "")
                 for t in self.unlinked}
                | {(uid, self.base_hash, self.after_hash, "inline", u, c)
                   for u, c in self.inlines}
                | {(uid, self.base_hash, self.after_hash, "retitle", o, n)
                   for o, n in self.retitled})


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


def replay_peak(steps: Sequence[Rewrite], text: str, base: str,
                current: str | None = None) -> int:
    """The longest text `replay_chain` makes on its way: each step's
    inlined copies, before its unlink shortens them, and each step's
    result. 0 when no step replays: the sent text is judged on arrival."""
    peak = 0
    for step in replay_chain(steps, text, base, current)[2]:
        peak = max(peak, len(inline_refs(text, dict(step.inlines))))
        text = step.replay(text)
        peak = max(peak, len(text))
    return peak


def replay_chain(steps: Sequence[Rewrite], text: str, base: str,
                 current: str | None = None,
                 ) -> tuple[str, str, list[Rewrite]]:
    """Replay `steps` (newest first) onto an edit's `text`, following the
    chain from its `base` hash: at most `MAX_REPLAY_STEPS` steps, the
    newest from each hash, each used once, and none from `current`, the
    hash of the text the block holds (contracts/write-path.md § Conflicts,
    the `RewriteHistory.walk` table). Returns the text, the hash the edit
    now counts as based on, and the steps used, in order."""
    left = list(steps)
    used: list[Rewrite] = []
    for _ in range(MAX_REPLAY_STEPS):
        if base == current:
            break
        match = next((s for s in left if s.base_hash == base), None)
        if match is None:
            break
        left.remove(match)
        used.append(match)
        text, base = match.replay(text), match.after_hash
    return text, base, used


def owned_by_the_unlink(titles: Collection[str], steps: Sequence[Rewrite],
                        held: Collection[str],
                        pages: Collection[str]) -> frozenset[str]:
    """contracts/write-path.md § Conflicts, the table of what owns a deleted
    title an edit links: the ones the stale unlink makes plain. `held` are
    the titles the block links now whose page is older than the delete, and
    `pages` every title a page holds."""
    def unlinked(name: str) -> bool:
        if not in_the_base(name, steps):
            return True
        ends = link_counts(replay_all(steps, f"[[{name}]]"))
        return bool(ends) and not (name in held if name in ends
                                   else ends.keys() <= set(pages))
    return frozenset(filter(unlinked, titles))


def in_the_base(name: str, steps: Sequence[Rewrite]) -> bool:
    """Whether an edit's base may have linked `name`: no step names it, or
    the first to do so found a link to it, rather than made one."""
    for step in steps:
        if name in step.linked:
            return True
        if name in {new for _, new in step.retitled}:
            return False
    return True


def replay_all(steps: Sequence[Rewrite], text: str) -> str:
    """`text` after each of `steps`, in order."""
    for step in steps:
        text = step.replay(text)
    return text


class Model:
    """The pool blocks as the server should hold them. `deleted` is every
    uid an op or a page delete removed and nothing has re-created since;
    strategies draw "deleted" targets from it. `pages` is every page that
    exists, `rewrites` each uid's recorded rewrites, newest first, and
    `events` each page rename, merge and delete, oldest first.
    `made` is the turn each page was made at, which a rename keeps, and
    `died` the turn a title's page was last deleted at. `authors` has whose
    words each uid's block holds, and outlives the block."""

    def __init__(self) -> None:
        self.blocks: dict[BlockUid, MBlock] = {}
        self.pages: set[str] = set()
        self.deleted: set[BlockUid] = set()
        self.rewrites: dict[BlockUid, list[Rewrite]] = {}
        self.events: list[Event] = []
        self.turn = 0
        self.made: dict[str, int] = {}
        self.died: dict[str, int] = {}
        self.authors: dict[BlockUid, Authors] = {}
        # filled per batch for Outcome.paths
        self._paths: list[str] = []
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
            m._touch(row.text)
        m._end_turn()
        return m

    def _end_turn(self) -> None:
        """Date the pages the turn made, and forget those it removed."""
        self.made = {t: self.made.get(t, self.turn) for t in self.pages}
        self.turn += 1

    def older_pages(self) -> frozenset[str]:
        """The titles whose page was made before the title's last delete."""
        return frozenset(t for t, died in self.died.items()
                         if self.made.get(t, died) < died)

    def snapshot(self) -> dict[BlockUid, MBlock]:
        return dict(self.blocks)

    def stale_titles(self, seen_seq: SyncSeq | None) -> frozenset[str]:
        """contracts/write-path.md § Stale batches, Links in a stale batch:
        the titles deleted after `seen_seq`."""
        return frozenset(e.old for e in self.since(seen_seq)
                         if e.new is None)

    def since(self, seen_seq: SyncSeq | None) -> list[Event]:
        """contracts/write-path.md § Stale batches, the events that count;
        none without a `seen_seq`. One past the journal head is not
        modelled: the state machine never draws one."""
        return [] if seen_seq is None else [
            e for e in self.events if e.seq > seen_seq]

    def where(self, name: str, seen_seq: SyncSeq | None) -> tuple[str, str]:
        """contracts/write-path.md § Stale batches, Where a title went: what
        became of the title `name` since `seen_seq`, and the one to use."""
        fate, at = "same", name
        for e in self.since(seen_seq):
            if e.old == at and e.new is None:
                return "gone", at
            if e.old == at and e.new is not None:
                fate, at = "moved", e.new
            elif e.new == at and not e.merged and fate == "same":
                return "unnamed", name
        return fate, at

    def rewrite_rows(self) -> set[RewriteRow]:
        """Every `block_rewrites` row the model expects for its uids."""
        return {row for uid, steps in self.rewrites.items()
                for step in steps for row in step.rows(uid)}

    def apply(self, ops: Sequence[Op], seen_seq: SyncSeq | None = None,
              client_id: ClientId = CLIENT) -> Outcome:
        """Apply one batch atomically: a 400 leaves the model unchanged
        (contracts/write-path.md § Ops, the batch row)."""
        saved = (dict(self.blocks), set(self.pages), set(self.deleted),
                 {u: list(s) for u, s in self.rewrites.items()},
                 dict(self.authors))
        self._client = client_id
        self._seen = seen_seq
        stale = self.stale_titles(seen_seq)
        skipped: list[SkipEntry] = []
        kept: list[str] = []
        self._paths = []
        try:
            if _limit_violation(ops) or _title_violation(ops):
                raise _Rejected
            for index, op in enumerate(ops):
                self._apply_op(index, op, skipped, kept, stale)
        except _Rejected:
            (self.blocks, self.pages, self.deleted, self.rewrites,
             self.authors) = saved
            return Outcome(400)
        for text in kept:
            self._touch(text)
        self._end_turn()
        return Outcome(200, tuple(skipped), tuple(kept), tuple(self._paths))

    def delete_page(self, title: RawTitle, others: Mapping[BlockUid, str],
                    seq: SyncSeq) -> PageDelete:
        """`DELETE /api/page/{title}` (contracts/write-path.md § Page
        mutations and the sidebar). `others` is the text of every block the
        model does not track that is off the page (conflict entries, seed
        rows), since they can refuse the delete too. A 200 removes the page
        and its blocks, rewrites each referencing pool block and records its
        rewrite, and records the deletion at journal head `seq`."""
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
                self._record(uid, Rewrite(
                    text_hash(block.text), text_hash(new),
                    frozenset({title} if unlinked else ()),
                    tuple(sorted(applied.items())), block.text))
            if applied:
                # contracts/write-path.md § Block authors, the row of a page
                # delete that copies text in
                self.authors[uid] = SHARED
        self.pages.discard(title)
        self.events.append(Event(seq, title, None))
        self.died[title] = self.turn
        self._end_turn()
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
                # contracts/backend.md § Database: a merge's target the
                # block linked already is recorded too
                own = ((new, new),) if link_counts(block.text)[new] else ()
                self._record(uid, Rewrite(
                    text_hash(block.text), text_hash(text),
                    before=block.text, retitled=((old, new), *own)))
        self.events.append(Event(seq, old, new, merging))
        self.pages.remove(old)
        self.pages.add(new)
        if not merging:
            self.made[new] = self.made.pop(old)
        self._end_turn()
        return 200

    # --- rewrites -----------------------------------------------------------

    def _touch(self, text: str) -> None:
        """A written text's refs create the pages they name
        (contracts/write-path.md § Ops, the stored text row)."""
        self.pages.update(r.title for r in extract(text).refs
                          if not is_blank_title(r.title))

    def _record(self, uid: BlockUid, step: Rewrite) -> None:
        """Record a rewrite as the newest. Rows sharing its hash pair with
        an older rewrite of the block replay as one step with it
        (contracts/write-path.md § Conflicts, the `RewriteHistory.walk`
        table). Where both hold a copy of one uid, the older row's copy
        wins (code: replay_core._rewrite_steps)."""
        steps = self.rewrites.setdefault(uid, [])
        old = next((s for s in steps if (s.base_hash, s.after_hash)
                    == (step.base_hash, step.after_hash)), None)
        if old is not None:
            steps.remove(old)
            step = replace(step, unlinked=step.unlinked | old.unlinked,
                           retitled=tuple(sorted(
                               {**dict(step.retitled),
                                **dict(old.retitled)}.items())),
                           inlines=tuple(sorted(
                               {**dict(step.inlines),
                                **dict(old.inlines)}.items())))
        steps.insert(0, step)

    def _record_written(self, uid: BlockUid, sent: str, written: str,
                        stale: Collection[str],
                        replayed: Sequence[Rewrite]) -> None:
        """contracts/write-path.md § Conflicts: text written to `uid` that
        differs from the text the client sent, because of a stale unlink or a
        replay, records how the one became the other, so the client's next
        hashed edit replays onto the written text. One rewrite per pass
        that changed the text, chained by hash: the unlink of the stale
        titles that changed it, then each replayed step. A chain that does
        not reproduce the written text is not recorded (the
        `rewrite_effects` table)."""
        titles = frozenset(t for t in stale if unlink_stale(sent, {t}) != sent)
        if written == sent or not (titles or replayed):
            return
        chain: list[Rewrite] = []
        text = sent
        placeholder = text_hash("")   # both hashes are replaced below
        passes = [(lambda t: unlink_stale(t, titles),
                   Rewrite(placeholder, placeholder, titles))
                  ] if titles else []
        passes += [(step.replay, step) for step in replayed]
        for rewrite, step in passes:
            after = rewrite(text)
            if after != text:
                base = chain[-1].after_hash if chain else text_hash(sent)
                own = link_counts(text)
                chain.append(replace(
                    step, base_hash=base, after_hash=text_hash(after),
                    before=text, retitled=tuple(
                        (old, new) for old, new in step.retitled
                        if old != new or own[old])))
            text = after
        if (not chain or text != written
                or replay_chain(chain[::-1], sent, text_hash(sent),
                                text_hash(written))[0] != written):
            return
        for step in chain:
            same_base = [s.after_hash for s in self.rewrites.get(uid, ())
                         if s.base_hash == step.base_hash]
            if step.after_hash in same_base[1:]:
                self._paths.append(
                    "update_text: records a rewrite a newer one hides")
            self._record(uid, step)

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
                  kept: list[str], stale: frozenset[str]) -> None:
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

        # § Stale batches: a stale batch's create / update_text text has its
        # links to deleted titles unlinked and a leading attribute naming
        # one fenced, before anything else reads it.
        text = (unlink_stale(op["text"], stale)
                if kind in ("create", "update_text") and stale else
                op.get("text", ""))
        if kind == "create":
            self._create(op, uid, text, skip, kept, stale)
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
            if kind == "update_text" and text.strip():
                kept.append(text)
            return
        if kind == "update_text":
            self._update_text(op, block, text, skip, kept, stale)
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

    def _create(self, op: Op, uid: BlockUid, text: str, skip: SkipFn,
                kept: list[str], stale: frozenset[str]) -> None:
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
            if text.strip():
                kept.append(text)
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
                if text.strip():
                    kept.append(text)
                return
            if page != sent:
                self._paths.append("create: on a page renamed since")
            self.pages.add(page)
        key = op["order_idx"]
        self._shift(page, parent, key)
        # § Block authors, the two rows of a create.
        made = self.authors.get(uid, (self._client, None))[0]
        self.authors[uid] = (self._mine(made), self._client)
        # § Ops, row `create`, any: a create keeps its heading and
        # view_type, and starts uncollapsed.
        self.blocks[uid] = MBlock(
            uid=uid, page=page,
            parent=parent, order_idx=key, text=text,
            heading=op.get("heading"), collapsed=False,
            view_type=op.get("view_type"))
        self._touch(text)
        self._record_written(uid, op["text"], text, stale, ())
        self.deleted.discard(uid)

    def _update_text(self, op: Op, block: MBlock, text: str, skip: SkipFn,
                     kept: list[str], stale: frozenset[str]) -> None:
        sent = op["text"]
        base = op.get("base_text_hash")
        if base is None:
            # contracts/write-path.md § Conflicts: a hashless edit to a live
            # block is unconditional last-write-wins.
            self._write(block, text)
            self._record_written(block.uid, sent, text, stale, ())
            return
        steps = self.rewrites.get(block.uid, ())
        current = text_hash(block.text)
        _, reached, walked = replay_chain(steps, sent, base, current)
        plain, base_sent = text, base
        linked = {t for t in stale if unlink_stale(sent, {t}) != sent}
        # Short of the current text, the walk does not say which page has a
        # title deleted since, or one the block no longer links.
        links_now = link_counts(block.text).keys()
        stale = owned_by_the_unlink(
            linked, walked, self.older_pages() & links_now, self.pages,
        ) if reached == current else owned_by_the_unlink(
            linked, walked, (), (self.pages & links_now) - stale)
        text = unreplayed = unlink_stale(sent, stale)
        self._paths.extend(self._owners(linked - stale, walked))
        if replay_peak(steps, unreplayed, base, current) > TEXT_CAP:
            # contracts/write-path.md § Conflicts: a replay may not store
            # text past a limit. The edit lands, the block keeps its text. Every
            # drawn text closes the runs it opens, so its copies cannot
            # join into a deeper link and only the length cap can be
            # reached (§ Work bounds under the write lock: the
            # `_replay_step` table judges each step's splice on both, and
            # on the depth times the length). That section's row
            # "an `over_limit` edit": the landing has every title the chain
            # deleted or renamed away made plain, the steps past the one
            # over the cap included. No property draws a rename with a
            # text long enough to get here.
            # The retitle half is pinned in test_text_limits_ops.py by
            # test_an_over_limit_replay_after_a_rename_does_not_recreate_the_old_title  # noqa: E501
            # and test_an_over_limit_replay_unlinks_a_padded_renamed_away_title.
            gone = frozenset().union(
                *(step.gone for step in replay_chain(
                    steps, unreplayed, base, current)[2]))
            landed = unlink_stale(plain, gone)
            self._paths.append(
                "update_text replay: over the length cap"
                + (", gone titles unlinked" if landed != unreplayed else ""))
            skip("text_limit")
            kept.append(landed)
            return
        text, base, replayed = replay_chain(steps, text, base, current)
        # Rows "The same, but the batch's stale unlink costs the block a
        # link". Of a title the base linked, the block had a link of its
        # own if it links the title now. Of another, the edit replayed as sent
        # has the link, so the unlink took it and no replayed delete did,
        # and the current text has more of them than the edit as it lands.
        links = link_counts(text)
        retyped = bool(
            {t for t in stale if in_the_base(t, walked)}
            & link_counts(block.text).keys()
            or (link_counts(replay_chain(steps, sent, base_sent, current)[0])
                - links).keys() & (link_counts(block.text) - links).keys())
        kind = ("identical" if text == block.text else
                "clean" if current == base and not retyped else "conflict")
        if current == base and any(s.base_hash == base for s in steps):
            # the walk ended here though a rewrite starts from this text
            self._paths.append(
                "update_text replay: ends part-way, at the current text"
                if replayed else
                "update_text: current text a rewrite starts from")
        if retyped and any((t, t) in step.retitled
                           for t in stale for step in walked):
            self._paths.append(
                "update_text: a merge hides a link typed back")
        if current == base and kind == "conflict":
            self._paths.append(
                "update_text: a stale unlink drops a link typed back")
        made_plain = link_counts(sent) - link_counts(unreplayed)
        if (current == base and not retyped
                and made_plain.keys() & link_counts(block.text).keys()):
            self._paths.append(
                "update_text: a page has a deleted one's name")
        if replayed:
            self._paths.append(f"update_text replay: {kind}"
                               + (", edit rewritten" if text != unreplayed
                                  else ""))
        elif kind == "identical" and text != sent:
            self._paths.append("update_text: identical after stale unlink")
        if text == block.text:
            # Row "Incoming text, replayed if any step was taken, equals
            # current": no-op, even with a stale hash, so an identical edit
            # with a stale hash keeps nothing (the `classify_text_edit`
            # table, in check order). The length check above comes first
            # here only because no stored text is over a limit, so an
            # identical replay never is.
            self._record_written(block.uid, sent, text, stale, replayed)
            return
        if kind == "conflict":
            # contracts/write-path.md § Conflicts, rows "`hash(current)`
            # differs from the hash the replay reached" and "Block exists,
            # hash mismatch": incoming wins, the overwritten text is kept.
            kept.append(block.text)
        # Row "`hash(current)` equals the hash the replay reached": clean
        # apply.
        self._write(block, text)
        if any(step.inlines for step in replayed):
            # § Block authors, the row of an edit that copies text in
            self.authors[block.uid] = SHARED
        self._record_written(block.uid, sent, text, stale, replayed)

    def _owners(self, titles: Collection[str],
                steps: Sequence[Rewrite]) -> set[str]:
        """The label for each deleted title an edit keeps a link to: what
        says it is not the page deleted."""
        def owner(name: str) -> str:
            ends = link_counts(replay_all(steps, f"[[{name}]]"))
            return ("a delete" if not ends else
                    "a page back under its name" if name in ends else
                    "a rename")
        return {f"update_text: {owner(t)} owns a deleted title"
                for t in titles}

    def _write(self, block: MBlock, text: str) -> None:
        self.blocks[block.uid] = replace(block, text=text)
        self._touch(text)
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
                (u, self.blocks[u].text) for u in subtree) != base:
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
