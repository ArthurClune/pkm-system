# pattern: Functional Core
"""The rewrite-replay engine: a stale edit's base hash, walked forward
through the recorded rewrites of its block (renames, merges, the title
migration, page deletes) to the text a client would have sent had it seen
them, under the work budget a batch may spend doing so. Pure: the shell
(`ops_apply`) reads the rows and passes them in."""
from __future__ import annotations

from collections import Counter
from collections.abc import (Callable, Collection, Iterator, Mapping,
                             Sequence)
from collections.abc import Set as AbstractSet
from dataclasses import dataclass, field
from functools import partial
from typing import Final, Literal, NamedTuple

from pkm.contracts.ops import (MAX_BLOCK_TEXT_CHARS, BlockOp, BlockUid,
                               ClientId, CreateOp, RewriteKind, Sha256Hex,
                               SyncSeq, UpdateTextOp, text_hash)
from pkm.contracts.titles import RawTitle, as_raw_title
from pkm.refs import (CanonicalTitle, extract, normalize_title,
                      parse_block_uid)
from pkm.rename import (rewrite_title_refs_map, spelled_or_canonical,
                        title_ref_spans)
from pkm.server.link_moves import Canonical, move_links, titles_linked
from pkm.server.page_events import (END_OF_JOURNAL, Fate, PageEvents,
                                    Window)
from pkm.spans import splice, spliced_length
from pkm.text_limits import (MAX_UNLINK_WORK, rewrite_nesting_violation,
                             text_limit_violation, unlink_refused)
from pkm.unlink import (PASSES_PAST_DEPTH, TitleMatch, block_ref_spans,
                        linked_titles, names_one_of, unlink_reads,
                        unlink_stale_refs)

# Most renames a stale edit can be behind. Each step is one recorded
# rewrite of the same block, so the bound only matters for a block renamed
# through a long chain while one device stayed offline; past it the edit
# falls back to the ordinary conflict path.
MAX_REPLAYED_REWRITES = 10

# Most characters one batch's replays may spend, summed over every stale
# edit in it: the rows they read (`ops_apply.BatchReplay`), what the unlink
# reads (`unlink.unlink_reads`), what a rename scans and splices
# (`_replay_step`), and the rows a step that changes the text leaves
# (`_charged`). The rows, copies and titles come from the server's
# history, not the request, so a batch of tiny edits could ask for a
# megabyte's unlink or rename per step, ten steps an edit, for each of
# its ops, or for a block's millions of rows. Past this the batch's
# remaining stale edits land as sent (`over_limit`). One step is at most
# about 5,000,000 reads (a megabyte nested two deep, at
# `MAX_UNLINK_WORK`), so this is about three such steps. Spent in full,
# the unlinks take about 4 s for text nested to the cap, the slowest to
# read; a batch of 500 such edits, one block each, holds the write lock
# about 5.5 s. Spent on reading rows it takes under 1 s, and a step of
# 90,000 titles is about three quarters of it. A step on prod's largest
# copy reads about 140,000, so ordinary batches stay far below it.
MAX_BATCH_REPLAY_WORK: Final = 8 * MAX_UNLINK_WORK

# What a `block_rewrites` row stores beside its titles: two sha256 hashes
# in hex. Reading or writing a row is charged this and its titles.
ROW_CHARS: Final = 2 * 64

# A step already replayed, keyed by the title canonicalisation, what the
# step does and the text it started from: what `_cached_step` returns
# instead of replaying it again.
StepKey = tuple[Callable[[str], str], tuple[object, ...], str]


@dataclass(frozen=True)
class BlockRewrite:
    """One thing a rename, merge, the title migration or a page delete did
    to one block, with the sha256 of that block's text either side of the
    whole rewrite. Rows of the server-only `block_rewrites` table, handed to
    the planner as data. `kind` says what the titles mean: `retitle` is
    old_text -> new_text; `unlink` is a deleted page's title (new_text
    empty); `inline` is a target block uid and the text copied in its place.
    `base_seq` and `after_seq` are the journal positions the titles in the
    text before and after are as of, and `copy_seq` an `inline` row's copied
    text. `sent_by` is the client whose op wrote the row."""
    base_hash: Sha256Hex
    after_hash: Sha256Hex
    old_text: str
    new_text: str
    kind: RewriteKind = "retitle"
    base_seq: SyncSeq | None = None
    after_seq: SyncSeq | None = None
    copy_seq: SyncSeq | None = None
    sent_by: ClientId | None = None


def rename_rows(
    original: str,
    new: str,
    replacements: Mapping[str, RawTitle],
    canonical: Callable[[str], str],
    base_seq: SyncSeq,
    after_seq: SyncSeq,
) -> tuple[BlockRewrite, ...]:
    """What this rewrite did to one block, as rows for push-time replay.

    One row per title that actually moved in *this* block's text -- a pair
    whose key it never mentioned is not a rewrite of it -- and every row
    carries the before/after hashes of the whole rewrite. That is what lets
    `replay` reassemble the map this rewrite applied
    (the title migration rewrites several titles in one pass, and applying
    them one at a time would not reproduce it) without a second table.

    A title a link moved to that the text linked already, as a merge can
    find, gets a row to itself. The two links read the same from then on,
    and a stale edit needs to know the block had its own
    (`ownership`).
    """
    before, after = text_hash(original), text_hash(new)
    moved = {old_title: new_title
             for old_title, new_title in replacements.items()
             if rewrite_title_refs_map(
                 original, {old_title: new_title},
                 normalize=spelled_or_canonical(
                     canonical, {old_title: new_title}),
             ) != original}
    normalize = spelled_or_canonical(canonical, moved)
    linked = {canonical(normalize_title(raw))
              for raw in linked_titles(original)
              if normalize(raw) not in moved}
    kept = {title: title for title in moved.values() if title in linked}
    return tuple(
        BlockRewrite(before, after, old_title, new_title, "retitle",
                     base_seq, after_seq)
        for old_title, new_title in (*moved.items(), *kept.items()))


def delete_rows(
    original: str, new: str, title: CanonicalTitle, unlinked: bool,
    copies: Mapping[BlockUid, str], base_seq: SyncSeq, after_seq: SyncSeq,
) -> tuple[BlockRewrite, ...]:
    """Replay rows for one delete rewrite: an `unlink` row naming the deleted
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


@dataclass
class RewriteStep:
    """One pass over a block: what `replay` consumes. A step
    is not changed once built, so what a replay derives from it is kept on
    it (`key_parts`, `records`, `derived`): a batch keeps a block's steps
    for all its ops (`RewriteHistory`), so it derives each once."""
    base_hash: Sha256Hex
    after_hash: Sha256Hex
    retitles: dict[str, RawTitle]
    unlinked: set[str]
    inlines: dict[str, str]
    # titles the rename moved a link to that the block linked already: a
    # `retitle` row from the title to itself. A replay changes nothing for
    # one; it says whose link it was (`ownership`).
    kept: set[RawTitle] = field(default_factory=set)
    key_parts: tuple[frozenset[object], ...] | None = field(
        default=None, init=False, repr=False, compare=False)
    records: StepRecords | None = field(
        default=None, init=False, repr=False, compare=False)
    derived: tuple[Callable[[str], str], StepTitles] | None = field(
        default=None, init=False, repr=False, compare=False)


@dataclass(frozen=True)
class StepRecords:
    """The records an op that replays a step writes for it (`rewrite_chain`),
    every title, rename and copy the step holds, and what writing them is
    charged (`_charged`): each row's titles and `ROW_CHARS`."""
    records: tuple[tuple[RewriteKind, str, str], ...]
    chars: int


def _step_records(step: RewriteStep) -> StepRecords:
    """`StepRecords` for `step`, built once per step."""
    if step.records is None:
        records = (*(("retitle", o, n) for o, n in step.retitles.items()),
                   *(("retitle", t, t) for t in sorted(step.kept)),
                   *(("unlink", t, "") for t in sorted(step.unlinked)),
                   *(("inline", u, t) for u, t in step.inlines.items()))
        step.records = StepRecords(
            records, sum(ROW_CHARS + len(old) + len(new)
                         for _, old, new in records))
    return step.records


@dataclass(frozen=True)
class StepTitles:
    """What a replay reads from a step's titles under one canonicalisation.
    A step can hold a title per link of a megabyte, so this is built once
    per step (`_derive`), never per op that replays it: `unlinked`, its
    deleted titles canonical; `gone`, those and its renamed-away titles
    canonical, which an `over_limit` landing makes plain; `linked`, those
    and its `kept` titles, every title the block is known to have linked
    before the step; `made`, the titles its renames moved links to;
    `copies`, its inlined copy per uid."""
    unlinked: frozenset[str]
    gone: frozenset[str]
    linked: frozenset[str]
    made: frozenset[str]
    copies: Mapping[BlockUid, str]


def _derive(step: RewriteStep, canonical: Callable[[str], str]) -> StepTitles:
    """`StepTitles` for `step`: work in the step's size."""
    unlinked = frozenset(canonical(title) for title in step.unlinked)
    # An inline record keeps the block-ref's uid in old_text. The copy map
    # is keyed by uid; a key that is no uid never matches a `((ref))`.
    copies = {uid: copy for key, copy in step.inlines.items()
              if (uid := parse_block_uid(key)) is not None}
    gone = unlinked | {canonical(title) for title in step.retitles}
    return StepTitles(
        unlinked=unlinked,
        gone=gone,
        linked=gone | {canonical(title) for title in step.kept},
        made=frozenset(canonical(title) for title in step.retitles.values()),
        copies=copies)


def _derived(step: RewriteStep,
             canonical: Callable[[str], str]) -> StepTitles:
    """`_derive`, once per step. A batch replays every step under its one
    title reader, so a step asked under another function is a shell bug,
    raised rather than asserted so `python -O` cannot hand it the first
    reader's titles."""
    if step.derived is None:
        step.derived = (canonical, _derive(step, canonical))
    held, titles = step.derived
    if held is not canonical:
        raise AssertionError("a step derives under one canonicalisation")
    return titles


def _rewrite_steps(rewrites: Sequence[BlockRewrite]) -> list[RewriteStep]:
    """Regroup records into the rewrites they came from: records sharing a
    before/after hash pair were one pass over the block, so their titles
    replay together."""
    steps: list[RewriteStep] = []
    by_hashes: dict[tuple[str, str], RewriteStep] = {}
    for record in rewrites:
        key = (record.base_hash, record.after_hash)
        step = by_hashes.get(key)
        if step is None:
            step = RewriteStep(record.base_hash, record.after_hash,
                                {}, set(), {})
            by_hashes[key] = step
            steps.append(step)
        if record.kind == "unlink":
            step.unlinked.add(normalize_title(record.old_text))
        elif record.kind == "inline":
            step.inlines[record.old_text] = record.new_text
        elif record.kind == "retitle":
            new_title = as_raw_title(record.new_text)
            if record.old_text == record.new_text:
                step.kept.add(new_title)
            else:
                step.retitles[record.old_text] = new_title
    return steps


# A stored row as the batch compares it with one it would write: its after
# hash, kind and titles, under the base hash it is filed by.
StoredRow = tuple[Sha256Hex, RewriteKind, str, str]


def _as_stored(row: BlockRewrite) -> StoredRow:
    return (row.after_hash, row.kind, row.old_text, row.new_text)


class WalkStep(NamedTuple):
    """Where a walk is (`RewriteHistory.walk`): the hash it reached and the
    step it takes from there, None when that hash's rows are not read yet,
    or were too costly to read."""
    base_hash: Sha256Hex
    step: RewriteStep | None


@dataclass(frozen=True)
class Walk:
    """The steps one edit's replay takes (`RewriteHistory.walk`), found
    once: `end`, the hash they lead to; `current`, the hash of the text the
    block holds, None for no block's text; `blind`, whether the walk stopped
    at a hash whose rows were too costly to read."""
    steps: tuple[RewriteStep, ...]
    end: Sha256Hex
    current: Sha256Hex | None
    blind: bool

    @property
    def reached(self) -> bool:
        """Whether the server's rewrites alone lead from the edit's base to
        the text the block holds: nobody typed in it since."""
        return self.end == self.current


@dataclass
class HashRows:
    """The rows that start from one hash: as a walk takes them, `steps` by
    after hash, oldest first, so a newer step, or one a newer row joins,
    goes at the end; and as `stored`."""
    steps: dict[Sha256Hex, RewriteStep] = field(default_factory=dict)
    stored: set[StoredRow] = field(default_factory=set)


TOO_COSTLY: Final = "too_costly"


class RewriteHistory:
    """A block's rewrite steps, found by the hash they start from: what a
    replay walks. Built from rows, it holds every hash those rows start
    from. `lazy()` holds none: the shell reads one base hash's rows when a
    walk reaches it (`next_unread`, `add_read`), and marks one too costly
    to read (`add_too_costly`), where a walk stops blind. The batch keeps it as
    it records more (`record`), so no op reads a hash's rows twice, nor
    rows its walk never reaches: an op costs what its own steps do,
    however many rows the block holds."""

    def __init__(self, rows: Sequence[BlockRewrite] = ()) -> None:
        # a hash with no entry is not read yet, unless every row is
        self._from: dict[
            Sha256Hex, HashRows | Literal["too_costly"]] = {}
        self._all_read = True
        self._add(rows)

    @classmethod
    def lazy(cls) -> RewriteHistory:
        history = cls()
        history._all_read = False
        return history

    def needs_read(self, base_hash: Sha256Hex) -> bool:
        return not self._all_read and base_hash not in self._from

    def too_costly(self, base_hash: Sha256Hex) -> bool:
        return self._from.get(base_hash) == TOO_COSTLY

    def walk(self, base_hash: Sha256Hex,
             current: Sha256Hex | None) -> Iterator[WalkStep]:
        """The steps a replay from `base_hash` takes, in order: from each
        hash the newest step not taken yet, at most `MAX_REPLAYED_REWRITES`
        of them. Each step is taken once, so a record can never be replayed
        twice however the hashes line up. The walk ends at `current`, the
        hash of the text the block holds, before it takes or reads a step:
        rows can lead on from there, since a user can type a rewritten text
        back and a second rename can undo the first, but they are not what
        the block has been through since it last held that text. It ends
        too at a hash with no step left, or at the bound, which reads no
        further; it ends with `WalkStep(h, None)` exactly when it reaches a
        hash `h` whose rows are not read, or were too costly to read.
        `current` None is no block's text, and walks the chain to its
        end."""
        taken: set[int] = set()
        for _ in range(MAX_REPLAYED_REWRITES):
            if base_hash == current:
                return
            if self.needs_read(base_hash) or self.too_costly(base_hash):
                yield WalkStep(base_hash, None)
                return
            step = self.newest(base_hash, taken)
            if step is None:
                return
            taken.add(id(step))
            yield WalkStep(base_hash, step)
            base_hash = step.after_hash

    def walk_to(self, base_hash: Sha256Hex,
                current: Sha256Hex | None) -> Walk:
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
                    current: Sha256Hex | None) -> Sha256Hex | None:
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
        self._from[base_hash] = HashRows()
        self._add(rows)

    def add_too_costly(self, base_hash: Sha256Hex) -> None:
        assert self.needs_read(base_hash)
        self._from[base_hash] = TOO_COSTLY

    def _rows_from(self, base_hash: Sha256Hex) -> HashRows:
        """What is known to start from the hash: nothing, for one not read
        or too costly to read."""
        rows = self._from.get(base_hash)
        return rows if isinstance(rows, HashRows) else HashRows()

    def stored(self, base_hash: Sha256Hex) -> AbstractSet[StoredRow]:
        """The rows stored from a read hash, as `StoredRow`s."""
        return self._rows_from(base_hash).stored

    def newest(self, base_hash: Sha256Hex,
               taken: AbstractSet[int]) -> RewriteStep | None:
        """The newest step from `base_hash` whose id is not in `taken`."""
        for step in reversed(self._rows_from(base_hash).steps.values()):
            if id(step) not in taken:
                return step
        return None

    def not_stored(self, rows: Sequence[BlockRewrite]
                   ) -> tuple[BlockRewrite, ...]:
        """Of rows about to be written, in order, those not stored already.
        The same stale edit posted again makes the same rows, which would
        otherwise multiply a hash's rows without bound. A stored row counts
        only while its step is the newest from its hash: a walk takes the
        newest, so behind a later rewrite of the same text the row is
        written again, or the client's next edit would follow that rewrite
        instead. No row from a hash too costly to read is left out, since a
        row the client's next edit needs must never be dropped."""
        # a chain can pass one text twice: its last step from there is the
        # one the next walk takes
        last = {row.base_hash: row.after_hash for row in rows}

        def hidden(row: BlockRewrite) -> bool:
            newest = self.newest(row.base_hash, frozenset())
            return (row.after_hash == last[row.base_hash]
                    and newest is not None
                    and newest.after_hash != row.after_hash)

        return tuple(row for row in rows
                     if _as_stored(row) not in self.stored(row.base_hash)
                     or hidden(row))

    def record(self, rows: Sequence[BlockRewrite]) -> None:
        """Keep rows just written, as a read of every row would find them.
        They are newer than every row read, and are read back newest first,
        in reverse of the order written. A row sharing its hash pair with
        an older step joins it, after the newer rows' titles, and the older
        row's copy of a key wins (`_rewrite_steps`). Rows from a hash too
        costly to read are not kept: a walk stops there."""
        self._add([row for row in reversed(rows)
                   if not self.too_costly(row.base_hash)])

    def _add(self, rows: Sequence[BlockRewrite]) -> None:
        for row in rows:
            self._kept_from(row.base_hash).stored.add(_as_stored(row))
        for step in reversed(_rewrite_steps(rows)):
            steps = self._kept_from(step.base_hash).steps
            older = steps.pop(step.after_hash, None)
            if older is not None:
                step = RewriteStep(step.base_hash, step.after_hash,
                                   {**step.retitles, **older.retitles},
                                   step.unlinked | older.unlinked,
                                   {**step.inlines, **older.inlines},
                                   step.kept | older.kept)
            steps[step.after_hash] = step

    def _kept_from(self, base_hash: Sha256Hex) -> HashRows:
        """The hash's own `HashRows`, to add to."""
        assert not self.needs_read(base_hash)
        rows = self._from.setdefault(base_hash, HashRows())
        assert isinstance(rows, HashRows)
        return rows


def _replay_step(text: str, step: RewriteStep,
                 canonical: Callable[[str], str],
                 allowance: int | None = None) -> tuple[str | None, int]:
    """`text` with one recorded rewrite replayed onto it, and the reads it
    was charged: its rename's scan and splice, and its unlink's
    `unlink.unlink_reads`. The text is None when a splice that can grow
    the text (a longer title, an inlined copy) would carry it past
    `MAX_BLOCK_TEXT_CHARS`. That is judged from the spans
    before splicing: each link grows by up to the title's growth, and a
    title stored before `MAX_PAGE_TITLE_CHARS` may be longer still, so the
    text itself could be far too long to build. The
    unlink that follows an inline only shortens, bar the backticks
    `defuse_attribute` and a fence add (`unlink.unlink_stale_refs`); the
    caller judges what comes out.

    Also None when the spliced text nests past `MAX_LINK_NESTING`, deeper
    than the step found it, or its depth times its length passes
    `text_limits.MAX_UNLINK_WORK`, judged before the unlink
    (`text_limits.unlink_refused`): copies that each nest within the cap
    can join into one deep link, and the unlink's passes grow with the
    depth (`unlink.unlink_title_refs`). A link the passes leave is fenced
    (`unlink.unlink_stale_refs`).

    And None when the step would read past `allowance`, what is left of
    the batch's `MAX_BATCH_REPLAY_WORK`. A rename is charged the text it
    scans and the text it splices, since a longer title grows each link
    and ten renames of a small edit can each build a megabyte; the unlink
    is charged from the splice's projected length, which it reads at least
    three times, before splicing, then its reads. A step the budget stops
    spends all that is left, so once one edit has run the budget out, the
    batch's later steps stop before splicing: what each costs is then its
    own sent text, not the copies or titles from history. A step a cap
    stops pays for what it scanned or built (`_spent`), since every
    op of the batch that reaches the step does that work anew. A step that
    changes the text is charged the rows an op records for it too
    (`_charged`), and stops past the budget the same way."""
    entering = text
    # what the rename charged, which the unlink's budget leaves out
    renamed = 0
    if step.retitles:
        spans = title_ref_spans(
            text, step.retitles,
            normalize=spelled_or_canonical(canonical, step.retitles))
        projected = spliced_length(text, spans)
        if projected > MAX_BLOCK_TEXT_CHARS:
            return None, _spent(len(text), allowance)
        renamed = len(text) + projected
        if allowance is not None and renamed > allowance:
            return None, allowance
        text = splice(text, spans)
    if step.unlinked or step.inlines:
        titles = _derived(step, canonical)
        spans = block_ref_spans(text, titles.copies)
        projected = spliced_length(text, spans)
        if projected > MAX_BLOCK_TEXT_CHARS:
            return None, _spent(renamed + len(text), allowance)
        # Past the budget the step takes what is left of it, so every later
        # step in the batch stops here before splicing anything.
        if allowance is not None and \
                PASSES_PAST_DEPTH * projected > allowance - renamed:
            return None, allowance
        spliced = splice(text, spans)
        reads = unlink_reads(spliced)
        if allowance is not None and reads > allowance - renamed:
            return None, allowance
        if unlink_refused(entering, spliced):
            return None, renamed + reads
        unlinked = unlink_stale_refs(
            spliced, names_one_of(titles.unlinked, canonical))
        return _charged(step, entering, unlinked, renamed + reads, allowance)
    return _charged(step, entering, text, renamed, allowance)


def _charged(step: RewriteStep, entering: str, text: str, work: int,
             allowance: int | None) -> tuple[str | None, int]:
    """`text` and its charge: the `work` its replay did, plus, when it
    changed `entering`, the rows an op records for the step, every one
    it holds (`_step_records`). A step can hold a title per link of a
    megabyte, which every later edit made before it replays, and writing
    a row costs more than reading the link. Past `allowance` the step
    stops and spends the rest, as when its splice would read past it."""
    cost = work
    if text != entering:
        cost += _step_records(step).chars
    if allowance is not None and cost > allowance:
        return None, allowance
    return text, cost


def _spent(work: int, allowance: int | None) -> int:
    """What a step that stops pays: the `work` it scanned or built, or all
    that is left of `allowance` when that is less. Paying nothing, it could
    be done by every op of the batch at no cost to the budget."""
    return work if allowance is None else min(work, allowance)


def _step_key(text: str, step: RewriteStep,
              canonical: Callable[[str], str]) -> StepKey:
    """Everything `_replay_step`'s result depends on, bar the allowance,
    which only decides whether it runs. A step rebuilt from the rows that
    recorded it has the same key: the rows carry what it holds verbatim.
    The step's part is frozensets kept on it, whose hashes are kept too,
    so a lookup costs nothing in the step's size."""
    if step.key_parts is None:
        step.key_parts = (frozenset(step.retitles.items()),
                          frozenset(step.unlinked),
                          frozenset(step.inlines.items()))
    return (canonical, step.key_parts, text)


def _cached_step(
    text: str, step: RewriteStep, canonical: Callable[[str], str],
    known: dict[StepKey, str], allowance: int | None,
) -> tuple[str | None, int]:
    """`_replay_step`, or the text an equal step from the same text already
    made, which costs no reads: `_replay_step` is a pure function of the
    key. A step that stopped (None) is not kept, since an allowance may
    have stopped it."""
    key = _step_key(text, step, canonical)
    if key in known:
        return known[key], 0
    replayed, reads = _replay_step(text, step, canonical, allowance)
    if replayed is not None:
        known[key] = replayed
    return replayed, reads


class Replayed(NamedTuple):
    """What `replay` made: the text (None when a step stopped it, or the
    walk stopped blind), every step it replayed by key, and the reads it
    spent (`_replay_step`)."""
    text: str | None
    known: dict[StepKey, str]
    reads: int


def replay(
    text: str, walk: Walk, canonical: Callable[[str], str],
    known: Mapping[StepKey, str] | None = None,
    allowance: int | None = None,
) -> Replayed:
    """Re-apply the renames this block already went through, the steps of
    `walk`, to an edit made before them, returning the edit's text as it
    would read had the device seen those renames first (`Replayed`).

    A rename or merge rewrites `[[Old]]` in every referencing block. An
    offline device that had edited one of those blocks pushes its own text
    with the pre-rename hash, and plain last-write-wins would let that text
    win verbatim -- re-creating the page the rename had emptied. Following
    the recorded chain instead makes the edit an edit of the rewritten text,
    which then meets the ordinary conflict rules unchanged: it applies
    cleanly if nothing else touched the block, and conflicts under the *new*
    title if something did.

    `canonical` is the title canonicalisation the delete matched with (the
    shell passes the database's `title_reader`): an unlink step must treat
    the same spellings as the deleted page as the delete did, or a padded
    `[[ AI ]]` the delete unlinked under plain-space canonicalisation would
    survive the replay and recreate the page. A retitle step matches a spelling
    that is itself a key, else its canonical form, as the rename it replays
    did.

    The unlink step also defuses a leading attribute naming the deleted page
    (`X:: v` becomes `` `X`:: v ``), so the replayed text never re-creates it.

    The text is None when a step would carry it past a text limit, or its
    unlink past `allowance` (`_replay_step`), and no later step is
    replayed. It is None after a blind walk too, whose steps are paid for all
    the same. A step in `known` is not replayed again."""
    memo = dict(known or {})
    spent = 0
    for step in walk.steps:
        left = None if allowance is None else allowance - spent
        replayed, reads = _cached_step(text, step, canonical, memo, left)
        spent += reads
        if replayed is None:
            return Replayed(None, memo, spent)
        text = replayed
    return Replayed(None if walk.blind else text, memo, spent)


def over_limit_landing_text(text: str, walk: Walk,
                            canonical: Callable[[str], str]) -> str:
    """An `over_limit` edit as it lands: as sent, with every title a step of
    `walk` deleted (`unlinked`) or renamed away (`retitles`' keys) made
    plain, as a stale unlink does. Landed with those links, the entry would
    re-create the pages. Nothing is renamed, since a longer title is what
    can carry a replay past the cap, and `((uid))` refs stay: one to a
    deleted block is legal and only renders broken. The text can grow only
    by `defuse_attribute`'s two backticks, and two more per link the
    unlink's passes leave (`unlink.unlink_stale_refs`), which only a title
    stored before it was refused can re-form. Each step's titles are
    looked up in the set kept on it (`StepTitles.gone`), not gathered
    again per op. A blind walk, which met rows too costly to read, knows
    none of the titles its chain deleted, so every link is made plain: any
    of them could name a deleted page."""
    if walk.blind:
        return unlink_stale_refs(text, lambda _raw: True)
    gone = [titles.gone for step in walk.steps
            if (titles := _derived(step, canonical)).gone]
    if not gone:
        return text

    def is_gone(raw: str) -> bool:
        title = canonical(normalize_title(raw))
        return any(title in titles for titles in gone)

    return unlink_stale_refs(text, is_gone)


TextEditKind = Literal["identical", "clean", "conflict", "over_limit"]


@dataclass(frozen=True)
class TextEditOutcome:
    """Where a hashed update_text op on a live block lands, once any rename/
    merge rewrites it predates have been replayed onto it
    (`replay`): `identical` to the block's current text (a no-op), `clean`
    (applies without conflict), or a `conflict`, a concurrent edit that must
    land under a header. `text` is the replayed edit -- what actually gets
    applied or diffed, not the caller's original op.text.

    `over_limit`: the replay would make text a write may not store
    (`text_limits.text_limit_violation`), so nothing is replayed and `text`
    is what lands as a conflict entry (`over_limit_landing_text`) while the
    block keeps its text. The edit was judged on arrival; only what the replay
    made of it is refused, and never with a 400, which would poison the
    client's queue over text it did not write.

    `ops_apply._context_for` classifies once, and the outcome rides to the
    planner in a TextEditContext or, for a conflict, a TextConflictContext
    carrying the landing only a conflict pays for (ReplayOverLimitContext
    for `over_limit`). `known` is every step the replay made, which the
    rewrite rows reuse (`rewrite_effects`) rather than replay again;
    `reads` is what its steps spent from the batch's
    `MAX_BATCH_REPLAY_WORK`, which an `over_limit` may also have run out;
    `unlinked` the deleted titles the stale unlink made plain before the
    replay (`Ownership`)."""
    kind: TextEditKind
    text: str
    replayed: tuple[RewriteStep, ...] = field(compare=False)
    known: Mapping[StepKey, str] = field(compare=False)
    reads: int = field(compare=False)
    unlinked: frozenset[CanonicalTitle] = field(compare=False)


@dataclass(frozen=True)
class SentText:
    """The text of a create or update_text: as the client sent it; `plain`,
    with its links to titles deleted since the batch's `seen_seq` made plain;
    and `linked`, those titles it links. An edit with no hash is written
    plain. A hashed one may keep some of the links (`Ownership`)."""
    sent: str
    plain: str
    linked: frozenset[CanonicalTitle] = frozenset()


def sent_text(placed: BlockOp, unlinked: BlockOp,
              deleted: AbstractSet[CanonicalTitle],
              canonical: Callable[[str], str]) -> SentText | None:
    """`SentText` for an op whose text is as sent (`placed`, its page_title
    perhaps not), and as `unlink_stale_text` left it; None for one with no
    text."""
    if not (isinstance(placed, (CreateOp, UpdateTextOp))
            and isinstance(unlinked, (CreateOp, UpdateTextOp))):
        return None
    return SentText(
        placed.text, unlinked.text,
        frozenset() if unlinked is placed else frozenset(
            stale_titles_linked(placed.text, deleted, canonical)))


@dataclass(frozen=True)
class Ownership:
    """Whose a hashed edit's links to deleted titles are. `unlinked` are the
    titles whose links the stale unlink makes plain before the replay; the
    replay has the rest. `followed` is where the replay takes a link the
    edit's base had (`followed_titles`)."""
    unlinked: frozenset[CanonicalTitle] = frozenset()
    followed: Mapping[CanonicalTitle, str | None] = field(
        default_factory=dict)


def followed_titles(
    titles: AbstractSet[CanonicalTitle], steps: Sequence[RewriteStep],
    canonical: Callable[[str], str],
) -> dict[CanonicalTitle, str | None]:
    """Of the deleted `titles` an edit links, those the edit's base linked
    too, each with the title the replay of `steps` takes the link to, None
    when a step unlinks it. The first step to name a title says so:

    - it renames or unlinks the title, or kept the block's own link to it
      (`RewriteStep.kept`): the block linked the title then;
    - it renames another page to the title: the block had no link to it, so
      the edit added one. The title is left out.

    One no step names may be either, and maps to itself."""
    followed: dict[CanonicalTitle, str | None] = {}
    pending = titles
    for step in steps:
        named = _derived(step, canonical)
        followed.update((title, title) for title in pending & named.linked)
        pending = pending - named.linked - named.made
        for title, now in followed.items():
            if now is not None:
                now = canonical(step.retitles.get(now, now))
                followed[title] = None if now in named.unlinked else now
    followed.update((title, title) for title in pending)
    return followed


def titles_to_look_up(
    followed: Mapping[CanonicalTitle, str | None],
) -> frozenset[str]:
    """The other titles the replay takes links to: `ownership` needs to know
    which of them a page holds."""
    return frozenset(now for title, now in followed.items()
                     if now is not None and now != title)


def ownership(
    linked: frozenset[CanonicalTitle],
    followed: Mapping[CanonicalTitle, str | None],
    current_text: str, reached: bool, deleted: AbstractSet[CanonicalTitle],
    older: AbstractSet[CanonicalTitle], live: AbstractSet[CanonicalTitle],
    canonical: Callable[[str], str],
) -> Ownership:
    """Which of the titles in `linked`, the ones in `deleted` that the edit
    links, the stale unlink makes plain. It leaves those of the
    `followed_titles` that the page deleted did not have:

    - one a step unlinks, or takes to another title that a page holds
      (`live`). With no such page, the one renamed has gone since a user
      typed over the block, and the link would make it again, empty;
    - one that ends at its own title, which the block links and a page made
      before the delete holds (`older`): a page renamed away and back, while
      another had the name and was deleted. A page made since the delete is
      one a user typed back, and an edit from before the delete does not
      mean that one.

    `reached` is whether the replay ends at the block's `current_text`
    (`Walk.reached`). If not, a user typed in the block, and no step says
    what happened after: a title in `deleted`, or one the block no longer
    links, can be another page's by now, so the link to it goes plain."""
    back = {title for title, now in followed.items() if now == title}
    held: set[str] = set()
    if reached:
        held.update(stale_titles_linked(current_text, back & older,
                                        canonical))
    else:
        live = set(stale_titles_linked(current_text, live - deleted,
                                       canonical))
    return Ownership(frozenset(
        title for title in linked
        if title not in held and (
            title not in followed or title in back or (
                (now := followed[title]) is not None and now not in live))),
        followed)


def drops_retyped_link(
    current_text: str, replayed_text: str, owned: Ownership,
    steps: Sequence[RewriteStep], canonical: Callable[[str], str],
) -> bool:
    """Whether the stale unlink costs the block a link someone typed back
    after the page's delete: the user who sent the edit did not take it
    out, so its loss may not be silent.

    An unlinked title the edit's base linked (`Ownership.followed`) is lost
    if the current text links it at all, however many links to it the edit
    adds. One a page was renamed to is counted, since the edit keeps that
    page's links: more in the current text can mean a link lost to a merge
    whose rows do not say the block linked the title already. One a replayed
    delete unlinks after that is left out: the current text's links to it
    came later still, from another page renamed to it."""
    if not owned.unlinked:
        return False
    own = {now for title in owned.unlinked
           if (now := owned.followed.get(title)) is not None}
    titles: set[str] = set(owned.unlinked)
    for step in steps:
        titles = {canonical(step.retitles.get(t, t)) for t in titles}
        titles -= _derived(step, canonical).unlinked

    def links(text: str) -> Counter[str]:
        return Counter(title for title in _links(text, canonical)
                       if title in titles)

    kept = links(replayed_text)
    return any(title in own or count > kept[title]
               for title, count in links(current_text).items())


def classify_text_edit(
    sent: SentText, owned: Ownership, walk: Walk, current_text: str,
    canonical: Callable[[str], str], allowance: int | None = None,
) -> TextEditOutcome:
    """Where the edit lands (`TextEditOutcome`). The replay of `walk` starts
    from the edit with the links the stale unlink owns made plain.
    `allowance` is what is left of the batch's replay budget, None for no
    budget. An edit that would apply clean is a conflict when the stale
    unlink drops a link someone typed back (`drops_retyped_link`)."""
    # `plain` when it owns every one: a title inside another's link shows
    # only once that is gone, and `linked` does not name it
    unreplayed = (sent.plain if owned.unlinked == sent.linked
                  else unlink_stale_refs(
                      sent.sent, names_one_of(owned.unlinked, canonical)))
    replayed = replay(unreplayed, walk, canonical, allowance=allowance)

    def outcome(kind: TextEditKind, landed: str) -> TextEditOutcome:
        return TextEditOutcome(kind, landed, walk.steps, replayed.known,
                               replayed.reads, owned.unlinked)

    text = replayed.text
    if text == current_text:
        return outcome("identical", text)
    if text is None or (walk.steps
                        and text_limit_violation(text) is not None):
        return outcome("over_limit", over_limit_landing_text(
            sent.plain, walk, canonical))
    if walk.reached and not drops_retyped_link(
            current_text, text, owned, walk.steps, canonical):
        return outcome("clean", text)
    return outcome("conflict", text)


def unlink_stale_text(op: BlockOp, is_stale: TitleMatch) -> BlockOp:
    """A create / update_text from a batch that predates a page's delete
    carries refs to it: unlink them as the delete did for the text it saw.
    Any other op, or text with nothing to unlink, comes back unchanged."""
    if not isinstance(op, (CreateOp, UpdateTextOp)):
        return op
    text = unlink_stale_refs(op.text, is_stale)
    if text == op.text:
        return op
    if isinstance(op, CreateOp):
        return CreateOp(op=op.op, uid=op.uid, page_title=op.page_title,
                        parent_uid=op.parent_uid, order_idx=op.order_idx,
                        text=text, heading=op.heading, view_type=op.view_type)
    return UpdateTextOp(op=op.op, uid=op.uid, text=text,
                        base_text_hash=op.base_text_hash,
                        page_title=op.page_title)


def rewrite_chain(
    sent: str, written: str, stale_titles: Collection[CanonicalTitle],
    replayed: Sequence[RewriteStep], canonical: Callable[[str], str],
    known: Mapping[StepKey, str] | None = None,
) -> tuple[BlockRewrite, ...]:
    """Rows taking `sent` to `written` one pass at a time: the stale unlink
    first, then each replayed step, every pass hashed from the text before it
    to the text after it. Chaining the passes, rather than folding them into
    one row, keeps each rendering exactly as the original rewrite made it
    (a rename to a title with spaces adds brackets a folded map would not).
    Nothing when the passes do not reproduce `written`.

    A replayed step is recorded whole (`_step_records`), every title,
    rename and copy it holds, not only what `sent` moved. The client's
    next edit is hashed on `sent` and replays these rows: a ref or link it
    adds back, which `sent` had dropped, must still get its copy or lose
    its link. Only its `kept` titles depend on the text: one the text no
    longer links is a link the sender took out, not the block's own. Writing
    them is charged to the batch's budget (`_charged`).

    `known` is the steps the classification replayed. The chain starts
    from the text the classification did (`stale_titles` are those it made
    plain), so its steps are those, from the same texts, and are looked up
    rather than replayed; the check that the rows replay to `written` looks
    them up too, and the stale unlink by the key its rows rebuild. Given
    `known`, a step that is not found leaves no rows, since its work was
    never counted against the batch's budget (bar a step over empty text,
    which costs nothing). Without it, every step is replayed."""
    memo = dict(known or {})
    allowance = None if known is None else 0
    rows: list[BlockRewrite] = []
    text = sent
    base = text_hash(sent)

    def record(after_text: str,
               records: Sequence[tuple[RewriteKind, str, str]]) -> None:
        nonlocal text, base
        after = text_hash(after_text)
        if after_text != text:
            rows.extend(BlockRewrite(base, after, old, new, kind)
                        for kind, old, new in records)
            base = after
        text = after_text

    if stale_titles:
        titles = set(stale_titles)
        unlinked = unlink_stale_refs(sent, names_one_of(titles, canonical))
        # the step these rows rebuild replays the same unlink
        # (`_replay_step` on titles already canonical)
        stale_step = RewriteStep(base, text_hash(unlinked), {},
                                 {normalize_title(t) for t in titles}, {})
        memo[_step_key(sent, stale_step, canonical)] = unlinked
        record(unlinked, [("unlink", t, "") for t in sorted(titles)])
    for step in replayed:
        after_text, _ = _cached_step(text, step, canonical, memo, allowance)
        if after_text is None:
            return ()
        records = _step_records(step).records
        if step.kept:
            linked = set(_links(text, canonical))
            records = tuple(
                (kind, old, new) for kind, old, new in records
                if kind != "retitle" or old != new
                or canonical(old) in linked)
        record(after_text, records)
    if text != written or not rows:
        return ()
    # what the next edit will actually do: replay the recorded rows, newest
    # first as they are read back, as far as the text written
    recorded = RewriteHistory(rows[::-1]).walk_to(
        text_hash(sent), text_hash(written))
    if replay(sent, recorded, canonical, memo, allowance).text != written:
        return ()
    return tuple(rows)


def _links(text: str, canonical: Callable[[str], str]) -> list[str]:
    """The title of each link of `text`, canonical, once per link."""
    return [canonical(normalize_title(raw)) for raw in linked_titles(text)]


def stale_titles_linked(
    text: str, stale: AbstractSet[CanonicalTitle],
    canonical: Callable[[str], str],
) -> tuple[CanonicalTitle, ...]:
    """The titles in `stale` whose unlink alone would change `text`, in
    order: the ones the rows of a stale unlink name. Found in one pass over
    the text (`unlink.linked_titles`), however many titles were deleted
    since the batch's `seen_seq`, which the client picks."""
    if not stale:
        return ()
    # A set intersection walks the smaller set, here the text's titles:
    # walking `stale` would cost every deleted title per op.
    return tuple(sorted(stale & set(_links(text, canonical))))


@dataclass(frozen=True)
class StepCopy:
    """What stands in for a `((ref))` to a deleted block, its links as they
    were at the journal position `seq`."""
    text: str
    seq: SyncSeq


@dataclass(frozen=True)
class NotedStep:
    """One time the server turned a text of a block into another. The titles
    in the text before are as of `base_seq`, and those after as of
    `after_seq`. `sent_by` is the client whose op did it, None for a route.
    `copies` go in for the refs to the blocks deleted by then."""
    base_hash: Sha256Hex
    after_hash: Sha256Hex
    base_seq: SyncSeq
    after_seq: SyncSeq
    sent_by: ClientId | None
    copies: Mapping[BlockUid, StepCopy]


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


def text_age(seen: SyncSeq | None, steps: Sequence[NotedStep],
             client_id: ClientId) -> TextAge | None:
    """The age of a text `client_id` sent, whose walk takes `steps`; None
    when nothing tells it. Another client's step does not make the text
    older than `seen`: this device can have had the same text from the
    block itself."""
    if seen is None:
        return TextAge(steps[0].base_seq, None, steps[-1].after_seq) \
            if steps else None
    since = seen
    if steps and steps[0].sent_by in (None, client_id):
        since = min(seen, steps[0].base_seq)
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
    """What became of a title of the text as sent."""
    return events.follow(title, _window_as_sent(title, age, events))


def _copy_of(uid: BlockUid, steps: Sequence[NotedStep]) -> StepCopy | None:
    """The copy for a deleted block: the first the walk meets."""
    return next((step.copies[uid] for step in steps if uid in step.copies),
                None)


class _Budget:
    """What a landing has read of its `allowance`, None for no limit."""

    def __init__(self, allowance: int | None) -> None:
        self._allowance = allowance
        self.spent = 0

    def left(self) -> int | None:
        return (None if self._allowance is None
                else self._allowance - self.spent)

    def pays(self, reads: int) -> bool:
        """Charges `reads`. Past the allowance the answer is no, and all of
        it is spent, so that a batch's later texts stop early too."""
        self.spent += reads
        if self._allowance is None or self.spent <= self._allowance:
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
    follow: Callable[[CanonicalTitle], Fate], canonical: Canonical,
    budget: _Budget,
) -> str | None:
    """`text` with `copies`, all as of one position, in place of its refs to
    them; None past a limit or the budget. `follow` looks a title up from
    that position. Each copy has its links moved before it goes in, and a
    link that neither the text nor a copy had, which the splice formed, is
    moved after. One formed round the last name of a page gone, which a move
    wrote in a copy, is to that page, not to one of that name as of the
    copy. The length cap leaves out the `ticks` that fences added to `text`.

    Each text is judged and charged before it is built: `text` for three
    passes (its refs twice, its links), a copy for its links before and
    after the move, and what the splice makes for three (the splice, its
    depth, its links)."""
    inside = {uid: _INSIDE + copy for uid, copy in copies.items()}
    if not budget.pays(3 * len(text) + 2 * sum(map(len, inside.values()))):
        return None
    linked = titles_linked(text, canonical)
    gone: set[CanonicalTitle] = set()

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
    plain, whether or not there is a text. `reads` is what it is charged."""
    text: str | None
    lost: frozenset[CanonicalTitle]
    reads: int


def land_text(text: str, steps: Sequence[NotedStep], age: TextAge | None,
              events: PageEvents, canonical: Canonical,
              allowance: int | None) -> Landed:
    """`text` as it would read had it arrived when it was as old as `age`
    says: its links follow the `events` since, and then the copies `steps`
    hold go in for its refs to deleted blocks.

    Copies go in by position, oldest first, since a copy can hold a ref to
    a block deleted after it. An older copy never fills a ref that came in
    with a newer one: that block was gone when the newer was made.

    A text that changes is charged the rows an op records for it
    (`op_step`) as well. The nesting is judged against the text sent, and
    only when a title or a copy went in; the length, before each splice."""
    if age is None:
        return Landed(text, frozenset(), 0)
    budget = _Budget(allowance)
    moved = move_links(text, partial(_fate_as_sent, age=age, events=events),
                       canonical, allowance)
    budget.pays(moved.reads)
    if moved.text is None:
        return Landed(None, moved.lost, budget.spent)
    landed = moved.text
    ticks = _ticks_added(text, landed)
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
            partial(events.follow, window=age.window(last)), canonical,
            budget)
        if filled is None:
            return Landed(None, moved.lost, budget.spent)
        landed = filled
    if (moved.grew or last is not None) \
            and rewrite_nesting_violation(text, landed) is not None:
        return Landed(None, moved.lost, budget.spent)
    if landed != text and not budget.pays(_op_step_chars(steps)):
        return Landed(None, moved.lost, budget.spent)
    return Landed(landed, moved.lost, budget.spent)


def _walked(steps: Sequence[NotedStep]) -> Window:
    """The positions any of `steps` covers. They come in order from a walk,
    but one that did not must not refuse a push (`Window`), so the spans
    are put in order and joined here."""
    spans: list[tuple[SyncSeq, SyncSeq]] = []
    for low, high in sorted((step.base_seq, step.after_seq)
                            for step in steps):
        if spans and low <= spans[-1][1]:
            low, before = spans.pop()
            high = max(before, high)
        if low < high:
            spans.append((low, high))
    return Window(tuple(spans))


def drops_typed_link(
    sent: str, current_text: str, steps: Sequence[NotedStep],
    age: TextAge | None, events: PageEvents, canonical: Canonical,
) -> bool:
    """Whether a clean apply would take out a link someone typed into the
    block after the event that moves it in `sent`. Whoever sent that did
    not take the link out, so the overwritten text must be kept.

    The sign is an event outside every step of the walk: it would have
    rewritten the block, had the block linked the title then. With none, the
    title ends in the block where it ends in the edit. The walk's own events,
    of those that count for the title, say which title the block was left
    with. One that a page only took in the walk was that page's."""
    if age is None:
        return False
    walked = _walked(steps)
    typed: set[CanonicalTitle] = set()
    for title in titles_linked(sent, canonical):
        window = _window_as_sent(title, age, events)
        fate = events.follow(title, window)
        if not fate.seqs:
            continue
        left = events.follow(title, window.meet(walked))
        if left.kind in ("same", "moved") and (
                fate.kind == "gone" or fate.title != left.title):
            typed.add(left.title)
    return bool(typed) and not typed.isdisjoint(
        titles_linked(current_text, canonical))


def _op_step_chars(steps: Sequence[NotedStep]) -> int:
    """What writing the rows of `op_step` is charged."""
    return ROW_CHARS + sum(ROW_CHARS + len(uid) + len(copy.text)
                           for uid, copy in _all_copies(steps).items())


def _all_copies(steps: Sequence[NotedStep]) -> dict[BlockUid, StepCopy]:
    """Each copy `_copy_of` can find."""
    return {uid: copy for step in reversed(steps)
            for uid, copy in step.copies.items()}


def op_step(sent: str, stored: str, base_seq: SyncSeq, after_seq: SyncSeq,
            steps: Sequence[NotedStep], client_id: ClientId
            ) -> tuple[BlockRewrite, ...]:
    """The rows that say an op's text `sent` was stored as `stored`; none
    when that is the same. They name no title, since the events say where
    each went, and an older server reads the empty ones as no change. They
    hold every copy of `steps`, each with its own position, though `sent`
    has no ref to it: the client's next edit is hashed on `sent`, and can
    bring one back.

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
