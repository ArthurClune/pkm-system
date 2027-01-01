# pattern: Functional Core
"""What an edit made before the server changed a block's text lands as. The
notes on the block (`block_rewrites`) lead from the text the edit was made on
to the text the block holds, and say how old that text is. The renames and
deletes since then (`page_events`) say where its links went. All of it is
charged to the work a batch may spend. Pure: the shell (`ops_apply`) reads
the rows and the events and passes them in."""
from __future__ import annotations

from collections import Counter
from collections.abc import Callable, Iterator, Mapping, Sequence
from collections.abc import Set as AbstractSet
from dataclasses import dataclass, field, replace
from functools import cached_property, partial
from typing import Final, Literal, NamedTuple

from pkm.contracts.ops import (MAX_BLOCK_TEXT_CHARS, NO_SEQ, BlockUid,
                               ClientId, RewriteKind, Sha256Hex, SyncSeq,
                               text_hash)
from pkm.contracts.titles import RawTitle
from pkm.refs import CanonicalTitle, extract, parse_block_uid
from pkm.rename import rewrite_title_refs_map, spelled_or_canonical
from pkm.server.link_moves import (Canonical, move_links, plain_links,
                                   titles_linked)
from pkm.server.page_events import (END_OF_JOURNAL, Fate, PageEvents,
                                    Window)
from pkm.spans import splice, spliced_length
from pkm.text_limits import (MAX_UNLINK_WORK, rewrite_nesting_violation,
                             unlink_refused)
from pkm.unlink import block_ref_spans, linked_titles

# Most steps an edit's walk takes. Each is one recorded rewrite of the same
# block, so the bound only matters for a block renamed through a long chain
# while one device stayed offline; past it the edit falls back to the
# ordinary conflict path.
MAX_WALK_STEPS = 10

# Most characters one batch may spend on bringing its texts up to date,
# summed over its ops: the rows their walks read (`ops_apply.BatchHistory`),
# what a text's landing reads and builds (`land_text`), the rows an op leaves
# (`_op_step_chars`), and the block's text read for a link typed back
# (`classify_text_edit`). The rows, copies and titles come from the server's
# history, not the request, so a batch of tiny edits could ask for a
# megabyte's unlink or splice for each of its ops, or for a block's millions
# of rows. Past this the batch's remaining texts land with their moved links
# plain. A megabyte nested two deep, at `MAX_UNLINK_WORK`, is about 5,000,000
# reads, so this is about three such texts. Spent in full, the unlinks take
# about 4 s for text nested to the cap, the slowest to read.
MAX_BATCH_HISTORY_WORK: Final = 8 * MAX_UNLINK_WORK

# What a `block_rewrites` row stores beside its titles: two sha256 hashes
# in hex. Reading or writing a row is charged this and its titles.
ROW_CHARS: Final = 2 * 64


@dataclass(frozen=True)
class BlockRewrite:
    """One row of the server-only `block_rewrites` table: one thing the
    server did to one block's text, with the sha256 of that text either side
    of the whole rewrite. `kind` says what the texts are: `inline` is a
    target block uid and the text copied in its place; `retitle` is
    old_text -> new_text and `unlink` a deleted page's title, which only an
    older server reads. `base_seq` and `after_seq` are the journal positions
    the titles in the text before and after are as of, and `copy_seq` an
    `inline` row's copied text. `sent_by` is the client whose op wrote the
    row, None for a route. `own_base_seq` is how old that op's text was,
    where the row has a route's `base_seq` instead (`in_place_of`)."""
    base_hash: Sha256Hex
    after_hash: Sha256Hex
    old_text: str
    new_text: str
    kind: RewriteKind = "retitle"
    base_seq: SyncSeq | None = None
    after_seq: SyncSeq | None = None
    copy_seq: SyncSeq | None = None
    sent_by: ClientId | None = None
    own_base_seq: SyncSeq | None = None


def rename_rows(
    original: str,
    new: str,
    replacements: Mapping[str, RawTitle],
    canonical: Callable[[str], str],
    base_seq: SyncSeq,
    after_seq: SyncSeq,
) -> tuple[BlockRewrite, ...]:
    """What this rewrite did to one block, as rows: one per title that
    actually moved in *this* block's text, each with the before/after hashes
    of the whole rewrite. A pair whose key the text never mentioned is not a
    rewrite of it.
    """
    before, after = text_hash(original), text_hash(new)
    moved = {old_title: new_title
             for old_title, new_title in replacements.items()
             if rewrite_title_refs_map(
                 original, {old_title: new_title},
                 normalize=spelled_or_canonical(
                     canonical, {old_title: new_title}),
             ) != original}
    return tuple(
        BlockRewrite(before, after, old_title, new_title, "retitle",
                     base_seq, after_seq)
        for old_title, new_title in moved.items())


def delete_rows(
    original: str, new: str, title: CanonicalTitle, unlinked: bool,
    copies: Mapping[BlockUid, str], base_seq: SyncSeq, after_seq: SyncSeq,
) -> tuple[BlockRewrite, ...]:
    """The rows of one delete rewrite: an `unlink` row naming the deleted
    title, and one `inline` row per block ref copied in. Every row carries
    the before/after hashes of the whole rewrite. A copy is stored with its
    links to the page already plain, so it is as of the delete."""
    base, after = text_hash(original), text_hash(new)
    rows: list[BlockRewrite] = []
    if unlinked:
        rows.append(BlockRewrite(base, after, title, "", "unlink",
                                 base_seq, after_seq))
    rows.extend(BlockRewrite(base, after, target, copy, "inline",
                             base_seq, after_seq, copy_seq=after_seq)
                for target, copy in copies.items())
    return tuple(rows)


@dataclass(frozen=True)
class StepCopy:
    """What stands in for a `((ref))` to a deleted block, its links as they
    were at the journal position `seq`."""
    text: str
    seq: SyncSeq


@dataclass(frozen=True)
class RewriteStep:
    """One time the server turned a text of a block into another. The titles
    in the text before are as of `base_seq`, and those after as of
    `after_seq`. `sent_by` is the client whose op did it, None for a route.
    `own_base_seq`: the op's step replaced a route's and kept its `base_seq`,
    and this is how old the op's own text was. `copies` go in for the refs to
    the blocks deleted by then."""
    base_hash: Sha256Hex
    after_hash: Sha256Hex
    base_seq: SyncSeq
    after_seq: SyncSeq
    sent_by: ClientId | None
    copies: Mapping[BlockUid, StepCopy]
    own_base_seq: SyncSeq | None = None

    @property
    def block_held_it(self) -> bool:
        """Whether the block itself had the text before at `base_seq`, so
        that a draft on it can be that old on any device."""
        return self.sent_by is None or self.own_base_seq is not None

    def age_for(self, client_id: ClientId) -> SyncSeq:
        """How old the text before can be in a dated edit of `client_id`,
        which may have sent that text itself. With no `seen_seq` a title that
        no page had then could not be looked up again (`_window_as_sent`)."""
        if self.sent_by != client_id or self.own_base_seq is None:
            return self.base_seq
        return min(self.base_seq, self.own_base_seq)

    @cached_property
    def oldest_copy(self) -> SyncSeq | None:
        """The earliest position a copy is as of. A step can hold thousands,
        and every op whose walk takes it asks."""
        return min(self.copied_at, default=None)

    @cached_property
    def copied_at(self) -> frozenset[SyncSeq]:
        """The positions its copies are as of."""
        return frozenset(copy.seq for copy in self.copies.values())


def _step_of(rows: Sequence[BlockRewrite]) -> RewriteStep:
    """The step between two texts that `rows`, newest first, came from. The
    newest says when it was and whose, and one that says otherwise is left
    from a step it replaced."""
    newest = rows[0]
    assert newest.base_seq is not None and newest.after_seq is not None
    copies: dict[BlockUid, StepCopy] = {}
    for row in rows:
        # a key that is no uid never matches a `((ref))`
        uid = parse_block_uid(row.old_text) if row.kind == "inline" else None
        if uid is not None and row.copy_seq is not None \
                and (row.base_seq, row.after_seq, row.sent_by) == (
                    newest.base_seq, newest.after_seq, newest.sent_by) \
                and row.own_base_seq == newest.own_base_seq:
            copies.setdefault(uid, StepCopy(row.new_text, row.copy_seq))
    return RewriteStep(newest.base_hash, newest.after_hash, newest.base_seq,
                       newest.after_seq, newest.sent_by, copies,
                       newest.own_base_seq)


def _rewrite_steps(rows: Sequence[BlockRewrite]) -> list[RewriteStep]:
    """`rows`, newest first, as the steps they came from, newest first: one
    per before/after hash pair. A row with no positions, from before they
    were recorded, is in none, since nothing says how old its text is."""
    pairs: dict[tuple[Sha256Hex, Sha256Hex], list[BlockRewrite]] = {}
    for row in rows:
        if row.base_seq is not None and row.after_seq is not None:
            pairs.setdefault((row.base_hash, row.after_hash), []).append(row)
    return [_step_of(pair) for pair in pairs.values()]


class WalkStep(NamedTuple):
    """Where a walk is (`RewriteHistory.walk`): the hash it reached and the
    step it takes from there, None when that hash's rows are not read yet,
    or were too costly to read."""
    base_hash: Sha256Hex
    step: RewriteStep | None


@dataclass(frozen=True)
class Walk:
    """The steps from the text an edit was made on (`RewriteHistory.walk`),
    found once: `end`, the hash they lead to; `current`, the hash of the text
    the block holds; `blind`, whether the walk stopped at a hash whose rows
    were too costly to read."""
    steps: tuple[RewriteStep, ...]
    end: Sha256Hex
    current: Sha256Hex
    blind: bool

    @property
    def reached(self) -> bool:
        """Whether the server's rewrites alone lead from the edit's base to
        the text the block holds. Someone can have typed in it since all
        the same, and put a text back (`drops_typed_link`)."""
        return self.end == self.current


TOO_COSTLY: Final = "too_costly"


class RewriteHistory:
    """A block's rewrite steps, found by the hash they start from: what an
    edit's walk goes through. It starts with none: the shell reads one base
    hash's rows when a walk reaches it (`next_unread`, `add_read`), and marks
    one too costly to read (`add_too_costly`), where a walk stops blind. The
    batch keeps it as it records more (`record`), so no op reads a hash's rows
    twice, nor rows its walk never reaches: an op costs what its own steps
    do, however many rows the block holds."""

    def __init__(self) -> None:
        # Each hash's steps by the hash they lead to, oldest first. One with
        # no entry is not read yet.
        self._from: dict[Sha256Hex, dict[Sha256Hex, RewriteStep]
                         | Literal["too_costly"]] = {}

    def needs_read(self, base_hash: Sha256Hex) -> bool:
        return base_hash not in self._from

    def too_costly(self, base_hash: Sha256Hex) -> bool:
        return self._from.get(base_hash) == TOO_COSTLY

    def walk(self, base_hash: Sha256Hex,
             current: Sha256Hex) -> Iterator[WalkStep]:
        """The steps from `base_hash`, in order, at most
        `MAX_WALK_STEPS` of them: from each hash the newest not taken
        yet that starts no earlier than the step before it ended (`newest`).
        The walk ends at `current`, the hash of the text the block holds,
        before it takes or reads a step: rows can lead on from there, since a
        user can type a rewritten text back and a second rename can undo the
        first, but they are not what the block has been through since it last
        held that text. It ends too at a hash with no step left, or at the
        bound, which reads no further; it ends with `WalkStep(h, None)`
        exactly when it reaches a hash `h` whose rows are not read, or were
        too costly to read."""
        taken: set[int] = set()
        at = NO_SEQ
        for _ in range(MAX_WALK_STEPS):
            if base_hash == current:
                return
            if self.needs_read(base_hash) or self.too_costly(base_hash):
                yield WalkStep(base_hash, None)
                return
            step = self.newest(base_hash, taken, at)
            if step is None:
                return
            taken.add(id(step))
            yield WalkStep(base_hash, step)
            base_hash, at = step.after_hash, step.after_seq

    def walk_to(self, base_hash: Sha256Hex, current: Sha256Hex) -> Walk:
        """The whole of `walk`, once no hash it reaches is left to read
        (`next_unread`)."""
        steps: list[RewriteStep] = []
        blind = False
        for at in self.walk(base_hash, current):
            if at.step is None:
                blind = True
            else:
                steps.append(at.step)
        end = steps[-1].after_hash if steps else base_hash
        return Walk(tuple(steps), end, current, blind)

    def next_unread(self, base_hash: Sha256Hex,
                    current: Sha256Hex) -> Sha256Hex | None:
        """The first hash the walk reaches whose rows are not read yet, or
        None when the walk needs no more."""
        for at in self.walk(base_hash, current):
            if at.step is None and self.needs_read(at.base_hash):
                return at.base_hash
        return None

    def add_read(self, base_hash: Sha256Hex,
                 rows: Sequence[BlockRewrite]) -> None:
        """The rows stored from `base_hash`, newest first."""
        assert self.needs_read(base_hash)
        self._from[base_hash] = {}
        self._add(rows)

    def add_too_costly(self, base_hash: Sha256Hex) -> None:
        assert self.needs_read(base_hash)
        self._from[base_hash] = TOO_COSTLY

    def _held(self, base_hash: Sha256Hex) -> dict[Sha256Hex, RewriteStep]:
        """The steps from `base_hash`; none from a hash not read, or too
        costly to read."""
        steps = self._from.get(base_hash)
        return steps if isinstance(steps, dict) else {}

    def newest(self, base_hash: Sha256Hex, taken: AbstractSet[int],
               at: SyncSeq) -> RewriteStep | None:
        """The newest step from `base_hash` that starts no earlier than `at`
        and whose id is not in `taken`."""
        for step in reversed(self._held(base_hash).values()):
            if step.base_seq >= at and id(step) not in taken:
                return step
        return None

    def newest_route(self, base_hash: Sha256Hex) -> RewriteStep | None:
        """The newest step from `base_hash`, a text the block itself held
        until a rename or delete."""
        return next((step for step in reversed(self._held(base_hash).values())
                     if step.block_held_it), None)

    def step_to(self, base_hash: Sha256Hex,
                after_hash: Sha256Hex) -> RewriteStep | None:
        """The step held from one text to the other."""
        return self._held(base_hash).get(after_hash)

    def record(self, rows: Sequence[BlockRewrite]) -> None:
        """Keep rows just written, as a read of every row would find them:
        newer than every row read, and read back in reverse of the order
        written. Rows from a hash too costly to read are not kept: a walk
        stops there."""
        self._add([row for row in reversed(rows)
                   if not self.too_costly(row.base_hash)])

    def _add(self, rows: Sequence[BlockRewrite]) -> None:
        """`rows`, newest first, and newer than every row held. A step
        replaces an older one between the same texts."""
        for step in reversed(_rewrite_steps(rows)):
            steps = self._from[step.base_hash]
            assert isinstance(steps, dict)
            steps.pop(step.after_hash, None)
            steps[step.after_hash] = step


@dataclass(frozen=True)
class TextAge:
    """How old a sent text is: its titles are as of `since`, its device last
    synced at `seen`, and no event past `until` counts."""
    since: SyncSeq
    seen: SyncSeq | None
    until: SyncSeq

    def window(self, low: SyncSeq) -> Window:
        """The events that count for a title as of `low`."""
        return Window(((low, self.until),) if low < self.until else ())


def age_as_synced(seen: SyncSeq | None) -> TextAge | None:
    """The age of a text that no step tells of; None without a `seen`."""
    return None if seen is None else TextAge(seen, seen, END_OF_JOURNAL)


def text_age(seen: SyncSeq | None, steps: Sequence[RewriteStep],
             history: RewriteHistory, client_id: ClientId) -> TextAge | None:
    """The age of a text `client_id` sent, whose walk of `history` takes
    `steps`; None when nothing tells it. Another client's step does not make
    the text older than `seen`: this device can have had the same text from
    the block itself. But where that client's text is from before the newest
    rename or delete to rewrite the text the walk starts from, the block held
    the text until that one, so a draft on it can be as old as its step, as
    it could with no step of that client's."""
    if not steps:
        return age_as_synced(seen)
    first = steps[0]
    if seen is None:
        return TextAge(first.base_seq, None, steps[-1].after_seq)
    since = seen
    if first.block_held_it or first.sent_by == client_id:
        since = min(seen, first.age_for(client_id))
    else:
        route = history.newest_route(first.base_hash)
        if route is not None and first.base_seq < route.after_seq:
            since = min(seen, route.base_seq)
    return TextAge(since, seen, END_OF_JOURNAL)


def _window_as_sent(title: CanonicalTitle, age: TextAge,
                    events: PageEvents) -> Window:
    """The events that count for a title of the text as sent. One no page
    had at `since` can have been added after the device saw a page take it,
    so only those after `seen` do."""
    window = age.window(age.since)
    if age.seen is not None and age.since < age.seen \
            and events.follow(title, window).kind == "unnamed":
        return age.window(age.seen)
    return window


def _fate_as_sent(title: CanonicalTitle, age: TextAge,
                  events: PageEvents) -> Fate:
    """What became of a title of the text as sent. Following titles is not
    charged: each needs an event of its own to join a long chain, so the
    renames people make bound the work, not the text."""
    return events.follow(title, _window_as_sent(title, age, events))


def _copy_of(uid: BlockUid, steps: Sequence[RewriteStep]) -> StepCopy | None:
    """The copy for a deleted block: the first the walk meets."""
    return next((step.copies[uid] for step in steps if uid in step.copies),
                None)


class _Budget:
    """What a landing has read of its `allowance`."""

    def __init__(self, allowance: int) -> None:
        self._allowance = allowance
        self.spent = 0

    def left(self) -> int:
        return self._allowance - self.spent

    def pays(self, reads: int) -> bool:
        """Charges `reads`. Past the allowance the answer is no, and all of
        it is spent, so that a batch's later texts stop early too."""
        self.spent += reads
        if self.spent <= self._allowance:
            return True
        self.spent = self._allowance
        return False


# Goes before a copy while its links are looked up. A copy goes inside a
# text, where its leading `Name::` is no attribute; at the start of one it
# is, and counts as a link the splice formed. No attribute starts with a
# colon, and the space lets a tag follow.
_INSIDE: Final = ": "


def _ticks_added(before: str, after: str) -> int:
    """The backticks of the fences a move wrote. The names it writes hold
    none: a rename or merge to such a title is refused, an old page's too
    (`routes_pages.rename_page`)."""
    return after.count("`") - before.count("`")


def _fill_refs(
    text: str, ticks: int, copies: Mapping[BlockUid, str],
    deleted: CanonicalTitle | None,
    follow: Callable[[CanonicalTitle], Fate], canonical: Canonical,
    budget: _Budget,
) -> str | None:
    """`text` with `copies`, all as of one position, in place of its refs to
    them; None past a limit or the budget. `follow` looks a title up from
    that position. Each copy has its links moved before it goes in, and a
    link that neither the text nor a copy had, which the splice formed, is
    moved after. One formed round the last name of a page gone, which a move
    wrote in a copy, is to that page, not to one of that name as of the
    copy. So is one to `deleted`, the page whose delete made the copies:
    the delete unlinked the block with them in it. The length cap leaves out
    the `ticks` that fences added to `text`.

    Each text is judged and charged before it is built: `text` for three
    passes (its refs twice, its links), a copy for its links before and
    after the move, and what the splice makes for three (the splice, its
    depth, its links)."""
    inside = {uid: _INSIDE + copy for uid, copy in copies.items()}
    if not budget.pays(3 * len(text) + 2 * sum(map(len, inside.values()))):
        return None
    linked = titles_linked(text, canonical)
    gone = set[CanonicalTitle]() if deleted is None else {deleted}

    def noting(title: CanonicalTitle) -> Fate:
        fate = follow(title)
        if fate.kind == "gone":
            gone.add(fate.title)
        return fate

    ready: dict[BlockUid, str] = {}
    for uid, copy in inside.items():
        moved = move_links(copy, noting, canonical, budget.left())
        budget.pays(moved.reads)
        if moved.text is None:
            return None
        linked |= titles_linked(moved.text, canonical)
        ready[uid] = moved.text[len(_INSIDE):]
    spans = block_ref_spans(text, ready)
    projected = spliced_length(text, spans)
    if projected > max(MAX_BLOCK_TEXT_CHARS + ticks, len(text)) \
            or not budget.pays(3 * projected):
        return None
    spliced = splice(text, spans)
    if unlink_refused(text, spliced):
        return None
    formed = titles_linked(spliced, canonical) - linked
    moved = move_links(
        spliced, lambda title: (Fate("gone", title, (), ()) if title in gone
                                else follow(title)),
        canonical, budget.left(), formed)
    budget.pays(moved.reads)
    return moved.text


class Landed(NamedTuple):
    """How a text lands. `text` is None past a limit or the allowance.
    `lost` are the titles of the text as sent whose links went elsewhere or
    plain, whether or not there is a text. `reads` is what it is charged.
    `brought` are the titles the copies linked, or a link formed round one,
    each with the position its copy is as of."""
    text: str | None
    lost: frozenset[CanonicalTitle]
    reads: int
    brought: frozenset[tuple[CanonicalTitle, SyncSeq]] = frozenset()


def land_text(text: str, steps: Sequence[RewriteStep], age: TextAge | None,
              events: PageEvents, canonical: Canonical,
              allowance: int) -> Landed:
    """`text` as it would read had it arrived when it was as old as `age`
    says: its links follow the `events` since, and then the copies `steps`
    hold go in for its refs to deleted blocks.

    Copies go in by position, oldest first, since a copy can hold a ref to
    a block deleted after it. An older copy never fills a ref that came in
    with a newer one: that block was gone when the newer was made.

    A text that changes is charged the rows an op records for it
    (`op_step`) as well. The nesting is judged against the text sent, and
    only when a title or a copy went in; the length, before each splice."""
    if age is None or not (events.any_after(age.since)
                           or any(step.copies for step in steps)):
        return Landed(text, frozenset(), 0)
    budget = _Budget(allowance)
    moved = move_links(text, partial(_fate_as_sent, age=age, events=events),
                       canonical, allowance)
    budget.pays(moved.reads)
    if moved.text is None:
        return Landed(None, moved.lost, budget.spent)
    landed = moved.text
    ticks = _ticks_added(text, landed)
    brought: set[tuple[CanonicalTitle, SyncSeq]] = set()

    def follow_from(seq: SyncSeq, title: CanonicalTitle) -> Fate:
        brought.add((title, seq))
        return events.follow(title, age.window(seq))

    last: SyncSeq | None = None
    while "((" in landed and any(step.copies for step in steps):
        due = {uid: copy for uid in extract(landed).block_refs
               if (copy := _copy_of(uid, steps)) is not None
               and (last is None or copy.seq > last)}
        if not due:
            break
        last = min(copy.seq for copy in due.values())
        filled = _fill_refs(
            landed, ticks,
            {uid: copy.text for uid, copy in due.items() if copy.seq == last},
            events.deleted_at(last),
            partial(follow_from, last), canonical, budget)
        if filled is None:
            return Landed(None, moved.lost, budget.spent)
        landed = filled
    if (moved.grew or last is not None) \
            and rewrite_nesting_violation(text, landed) is not None:
        return Landed(None, moved.lost, budget.spent)
    if landed != text and not budget.pays(_op_step_chars(steps)):
        return Landed(None, moved.lost, budget.spent)
    return Landed(landed, moved.lost, budget.spent, frozenset(brought))


def _walked(steps: Sequence[RewriteStep],
            copied: SyncSeq | None = None) -> Window:
    """The positions any of `steps` covers, for the links of a text or of the
    copies as of `copied`. An op's step brought each copy it holds up from
    there, which can be before the step's start. Steps come in order from a
    walk, but one that did not must not refuse a push (`Window`), so the
    spans are put in order and joined here."""
    def start(step: RewriteStep) -> SyncSeq:
        return (min(step.base_seq, copied)
                if copied is not None and copied in step.copied_at
                else step.base_seq)

    spans: list[tuple[SyncSeq, SyncSeq]] = []
    for low, high in sorted((start(step), step.after_seq) for step in steps):
        if spans and low <= spans[-1][1]:
            low, before = spans.pop()
            high = max(before, high)
        if low < high:
            spans.append((low, high))
    return Window(tuple(spans))


class _Asked(NamedTuple):
    """A title that the text to land links, the events that count for it and
    what became of it by them. `copied` is the position of the copy that
    brought it, None for one of the text sent."""
    title: CanonicalTitle
    window: Window
    fate: Fate
    copied: SyncSeq | None


def _titles_asked(sent: str, landed: Landed, age: TextAge, events: PageEvents,
                  canonical: Canonical) -> list[_Asked]:
    """Each title of the text sent, and each that a copy brought."""
    counted = [(title, _window_as_sent(title, age, events), None)
               for title in titles_linked(sent, canonical)]
    counted += [(title, age.window(seq), seq) for title, seq in landed.brought]
    return [_Asked(title, window, events.follow(title, window), copied)
            for title, window, copied in counted]


def _where_it_ends(title: CanonicalTitle, window: Window, events: PageEvents
                   ) -> tuple[str, CanonicalTitle | SyncSeq]:
    """Equal for two windows by which a link to `title` ends at one page. Two
    pages can both be gone under one name, but not by one delete."""
    fate = events.follow(title, window)
    if fate.kind == "gone":
        return fate.kind, fate.seqs[-1]
    return "unnamed" if fate.kind == "unnamed" else "", fate.title


def _in_doubt(asked: Sequence[_Asked], steps: Sequence[RewriteStep],
              age: TextAge, events: PageEvents, client_id: ClientId) -> bool:
    """Whether the walk's events may not be what the block's links went
    through (`drops_typed_link`)."""
    if not steps:
        return False
    sent = [one for one in asked if one.copied is None]
    if (any(one.fate.kind == "unnamed" for one in sent)
            or any(step.sent_by is not None for step in steps[1:])):
        return True
    first = steps[0]
    if first.sent_by is None:
        return False
    if first.sent_by != client_id:
        return True
    if first.own_base_seq is not None:
        # The events from the older age on are all here. The other is a
        # route's, from before this batch, and reading behind a batch reads
        # every event (`BatchHistory.events_from`).
        own, blocks = map(age.window, (first.own_base_seq, first.base_seq))
        if any(_where_it_ends(one.title, own, events)
               != _where_it_ends(one.title, blocks, events) for one in sent):
            return True
    as_of_age = age.window(age.since)
    return any(one.fate.seqs and one.window != as_of_age for one in sent)


def may_be_typed_since(
        titles: AbstractSet[CanonicalTitle], steps: Sequence[RewriteStep],
        age: TextAge, events: PageEvents) -> bool:
    """Whether someone can have typed one of the block's links to `titles`
    since the text that `steps` lead from, which is as old as `age` says. Each
    title is taken back to the names it can have had there, by the events in
    the steps. All the events then lead a link the block had from one of those
    to where the block has it; one that they lead elsewhere was typed since."""
    window = age.window(age.since)
    walked = window.meet(_walked(steps))
    names = set(titles)
    for event in reversed(events.after(age.since)):
        if event.new in names and walked.holds(event.seq):
            names.add(event.old)
    for name in names:
        left = events.follow(name, walked)
        fate = events.follow(name, window)
        if (left.kind in ("same", "moved") and left.title in titles
                and (fate.kind == "gone" or fate.kind == "moved"
                     and fate.title != left.title)):
            return True
    return False


def drops_typed_link(
    sent: str, landed: Landed, current_text: str, steps: Sequence[RewriteStep],
    age: TextAge | None, events: PageEvents, canonical: Canonical,
    client_id: ClientId,
) -> bool:
    """Whether a clean apply would take out a link someone typed into the
    block after the event that moves it in `sent`, or in a copy that goes in
    for a ref of `sent`. Whoever sent that did not take the link out, so the
    overwritten text must be kept.

    The sign is an event outside every step of the walk: it would have
    rewritten the block, had the block linked the title then. With none, the
    title ends in the block where it ends in the edit. The walk's own events,
    of those that count for the title, say which title the block was left
    with. One that a page only took in the walk was that page's.

    That can be trusted where the walk's steps moved the block's own links,
    as a rename's or delete's did. An op's step moved the links of the text it
    sent, and they can be to other pages. Only the walk's first can be
    trusted, and only if it is this client's: `sent` is as old as that text,
    but for a title looked up again from `seen`, since the client can have
    synced in between. A step with an `own_base_seq` has the age of the
    block's text, and is trusted only where that and the client's own lead
    each title to one page.

    A title that no page had, and one has taken since, stays as sent, so no
    event tells where the block's link to that page went.

    In any such walk any link of the block that `landed` has fewer of is kept
    too. A needless copy, where the sender took it out, costs less than a
    link lost unseen. In any other walk, such a link is kept where it can have
    been typed in the place of the one the sender took out
    (`may_be_typed_since`)."""
    if age is None or landed.text is None:
        return False
    asked = _titles_asked(sent, landed, age, events, canonical)
    walked = {copied: _walked(steps, copied)
              for copied in {one.copied for one in asked}}
    typed: set[CanonicalTitle] = set()
    for title, window, fate, copied in asked:
        if not fate.seqs:
            continue
        left = events.follow(title, window.meet(walked[copied]))
        if left.kind in ("same", "moved") and (
                fate.kind == "gone" or fate.title != left.title):
            typed.add(left.title)
    had = Counter(map(canonical, linked_titles(current_text)))
    if not typed.isdisjoint(had):
        return True
    has = Counter(map(canonical, linked_titles(landed.text)))
    fewer = {title for title, links in had.items() if has[title] < links}
    return bool(fewer) and (_in_doubt(asked, steps, age, events, client_id)
                            or may_be_typed_since(fewer, steps, age, events))


def steps_back(text: str, rows: Sequence[BlockRewrite], seen: SyncSeq,
               client_id: ClientId) -> tuple[RewriteStep, ...]:
    """The steps, oldest first, from the text that a device of `client_id`
    showed for a block at `seen` to `text`, which the block holds: a rename's
    or delete's after `seen`, and any of its own, since a device shows the
    text it sent until it syncs, and through a sync if it had not sent it yet.
    `rows` are the block's, newest first.

    None goes past a step that put in a copy of a deleted block: someone can
    have typed in that block since."""
    steps = _rewrite_steps(rows)
    back: list[RewriteStep] = []
    at, before = text_hash(text), END_OF_JOURNAL
    while len(back) < MAX_WALK_STEPS:
        step = next((step for step in steps
                     if step.after_hash == at and step.after_seq <= before
                     and (step.after_seq > seen if step.sent_by is None
                          else step.sent_by == client_id)), None)
        if step is None or step.copies:
            break
        back.append(step)
        at, before = step.base_hash, step.base_seq
    return tuple(reversed(back))


def may_link_later_page(text: str, back: Sequence[RewriteStep], seen: SyncSeq,
                        events: PageEvents, canonical: Canonical) -> bool:
    """Whether a link of `text`, which the block holds, can have been typed
    since the text that `back` (`steps_back`) starts from: an event outside
    those steps took its title, or one it had in them, from a page. It would
    have rewritten the block, had the block linked that page then."""
    walked = _walked(back)
    since = events.after(min([seen, *(step.base_seq for step in back)]))
    names = titles_linked(text, canonical) | {
        event.old for event in since if walked.holds(event.seq)}
    return any(event.old in names and not walked.holds(event.seq)
               for event in since)


def _op_step_chars(steps: Sequence[RewriteStep]) -> int:
    """What writing the rows of `op_step` is charged."""
    return ROW_CHARS + sum(ROW_CHARS + len(uid) + len(copy.text)
                           for uid, copy in _all_copies(steps).items())


def _all_copies(steps: Sequence[RewriteStep]) -> dict[BlockUid, StepCopy]:
    """Each copy `_copy_of` can find."""
    return {uid: copy for step in reversed(steps)
            for uid, copy in step.copies.items()}


def op_step(sent: str, stored: str, base_seq: SyncSeq, after_seq: SyncSeq,
            steps: Sequence[RewriteStep], client_id: ClientId
            ) -> tuple[BlockRewrite, ...]:
    """The rows that say an op's text `sent` was stored as `stored`; none
    when that is the same. They name no title, since the events say where
    each went, and an older server reads the empty ones as no change. They
    hold every copy of `steps`, each with its own position, though `sent`
    has no ref to it: the client's next edit is hashed on `sent`, and can
    bring one back. With no step there are none to carry on: a ref taken out
    by an edit stored as sent, and put back by the next, stays a dead one.

    `after_seq` is how far `sent` was brought: the journal head for an edit
    with a `seen_seq`, and its age's `until` for one without. The head there
    would tell the client's next edit that the block had been through events
    it had not, and a link typed back would be lost with no copy
    (`drops_typed_link`)."""
    if sent == stored:
        return ()
    base, after = text_hash(sent), text_hash(stored)

    def row(kind: RewriteKind, old: str, new: str,
            copy_seq: SyncSeq | None) -> BlockRewrite:
        return BlockRewrite(base, after, old, new, kind, base_seq, after_seq,
                            copy_seq, client_id)

    return (row("retitle", "", "", None),
            *(row("inline", uid, copy.text, copy.seq)
              for uid, copy in _all_copies(steps).items()))


def in_place_of(older: RewriteStep, rows: Sequence[BlockRewrite]
                ) -> tuple[BlockRewrite, ...]:
    """An op's step `rows` (`op_step`), as they replace `older`, the step
    between the same two texts. They keep its age where the block itself held
    the text then. Not where the op's text is from after that step: its
    titles can then mean later pages, and the client's next edit would follow
    the wrong ones. The op's own age is kept beside: that edit is on the text
    this client sent, not on the block's."""
    [(base_seq, after_seq)] = {(row.base_seq, row.after_seq) for row in rows}
    assert base_seq is not None and after_seq is not None  # op_step sets both
    if not older.block_held_it or base_seq >= older.after_seq:
        return tuple(rows)
    return tuple(replace(row, base_seq=older.base_seq, own_base_seq=base_seq,
                         after_seq=max(after_seq, older.after_seq))
                 for row in rows)


TextEditKind = Literal["identical", "clean", "conflict", "over_limit"]


@dataclass(frozen=True)
class TextEditOutcome:
    """Where a hashed update_text on a live block lands. `kind`: `identical`
    to the block's text (a no-op); `clean`; or a `conflict`, where the block
    takes the edit and its own text must land under a header. `text` is the
    edit brought up to date (`land_text`), what actually gets applied or
    compared, not the caller's original op.text.

    `over_limit`: bringing it up to date would make text a write may not
    store, or cost more than the batch has left. The block keeps its text,
    and `text` is what lands as a conflict entry: the edit as sent, with each
    link that would have moved made plain. The edit was judged on arrival;
    only what the server made of it is refused, and never with a 400, which
    would poison the client's queue over text it did not write.

    `steps` and `age` are the walk's and the text's, which the edit's own
    step carries on (`op_step`); `reads` what the edit is charged."""
    kind: TextEditKind
    text: str
    steps: tuple[RewriteStep, ...] = field(compare=False)
    age: TextAge | None = field(compare=False)
    reads: int = field(compare=False)


def classify_text_edit(sent: str, walk: Walk, age: TextAge | None,
                       events: PageEvents, current_text: str,
                       canonical: Canonical, client_id: ClientId,
                       allowance: int) -> TextEditOutcome:
    """Where the edit `sent` lands (`TextEditOutcome`). `allowance` is what is
    left of the batch's budget: a step's copies can come from thousands of
    positions.

    A blind walk does not know how old the text is, so any of its links could
    be to a page gone since, and all of them are made plain.

    The block's text is charged when it is read for a link typed back. With
    no step in the walk and no event since the edit's text it is not: the text
    lands on the one it was made from."""
    budget = _Budget(allowance)

    def outcome(kind: TextEditKind, text: str) -> TextEditOutcome:
        return TextEditOutcome(kind, text, walk.steps, age, budget.spent)

    if walk.blind:
        return outcome("over_limit", plain_links(sent, None, canonical))
    landed = land_text(sent, walk.steps, age, events, canonical, allowance)
    budget.pays(landed.reads)
    if landed.text == current_text:
        return outcome("identical", landed.text)
    asks = walk.reached and age is not None and bool(
        walk.steps or events.any_after(age.since))
    if landed.text is None or (
            asks and not budget.pays(len(current_text))):
        return outcome("over_limit",
                       plain_links(sent, landed.lost, canonical))
    if not walk.reached or asks and drops_typed_link(
            sent, landed, current_text, walk.steps, age, events,
            canonical, client_id):
        return outcome("conflict", landed.text)
    return outcome("clean", landed.text)
