# pattern: Functional Core
"""One pass that brings a text's page links up to date, given what became
of each title (`page_events.Fate`): a link to a page renamed since names it
as it is called now, and one to a page deleted since is made plain. Each
link is looked up by the title it was sent with, so none is moved twice."""
from __future__ import annotations

from collections.abc import Callable
from collections.abc import Set as AbstractSet
from typing import NamedTuple

from pkm.contracts.ops import MAX_BLOCK_TEXT_CHARS
from pkm.contracts.titles import CanonicalTitle
from pkm.refs import attribute_title_span, strip_code
from pkm.rename import attribute_needs_brackets, title_ref_spans
from pkm.server.page_events import Fate
from pkm.spans import Span, splice, spliced_length
from pkm.unlink import (PASSES_PAST_DEPTH, linked_titles, names_one_of,
                        unlink_passes, unlink_stale_refs, unlink_stale_within)

# A title as written, to the one the database files its page under.
Canonical = Callable[[str], CanonicalTitle]


class Moved(NamedTuple):
    """What `move_links` made. `text` is None past the length limit or the
    allowance. `lost` are the text's own titles that are gone or now under
    another title, whether or not there is a text. `grew`: a title written
    in made the text longer, or brought brackets, which can nest it deeper;
    a fence's backticks are not growth. False when there is no text.
    `reads` is what it is charged."""
    text: str | None
    lost: frozenset[CanonicalTitle]
    grew: bool
    reads: int


def titles_linked(text: str, canonical: Canonical
                  ) -> frozenset[CanonicalTitle]:
    """The title of each link, tag and leading attribute of `text`, at
    every depth. One read of the text."""
    return frozenset(canonical(raw) for raw in linked_titles(text))


class _Fates:
    """What became of each title a pass meets, `linked` being those of the
    text as sent. Each is looked up as sent, one that shows only once
    another link is plain too, unless it is a name the unlink wrote itself
    (`plain_name`): the text had no link to that, so it is plain as well."""

    def __init__(self, fate_of: Callable[[CanonicalTitle], Fate],
                 canonical: Canonical, linked: AbstractSet[CanonicalTitle],
                 only: AbstractSet[CanonicalTitle] | None) -> None:
        self._fate_of = fate_of
        self._canonical = canonical
        self._linked = linked
        self._only = only
        self._known: dict[CanonicalTitle, Fate] = {}
        self._written: set[CanonicalTitle] = set()

    def of(self, title: CanonicalTitle) -> Fate:
        if title in self._written and title not in self._linked:
            return Fate("gone", title, (), ())
        fate = self._known.get(title)
        if fate is None:
            fate = self._known[title] = (
                self._fate_of(title)
                if self._only is None or title in self._only
                else Fate("same", title, (), ()))
        return fate

    def is_gone(self, raw: str) -> bool:
        return self.of(self._canonical(raw)).kind == "gone"

    def plain_name(self, raw: str) -> str:
        """The text a gone link leaves: the last name its page took, or the
        title as written when it took none, or one with a backtick, which
        no fence can hold."""
        fate = self.of(self._canonical(raw))
        if not fate.names or "`" in fate.title:
            return raw
        self._written.add(fate.title)
        return fate.title

    def moved(self, titles: AbstractSet[CanonicalTitle]
              ) -> dict[CanonicalTitle, Fate]:
        return {title: fate for title in titles
                if (fate := self.of(title)).kind == "moved"}


def _bracket_attribute(text: str, fates: _Fates,
                       canonical: Canonical) -> str:
    """`text` with its leading attribute as a link, when its page is gone
    and took a name on the way that no attribute can spell. The renames
    would have made it one, and the delete then plain text, not a fenced
    attribute."""
    attribute = attribute_title_span(strip_code(text), text)
    if attribute is None:
        return text
    fate = fates.of(canonical(attribute.raw_title))
    if fate.kind != "gone" or "`" in fate.title or \
            not attribute_needs_brackets(fate.names):
        return text
    return splice(text, [
        (attribute.start, attribute.end, f"[[{attribute.raw_title}]]")])


def _brings_brackets(text: str, spans: list[Span]) -> bool:
    """Whether a tag or attribute of `text` becomes a `[[link]]`."""
    return any("[[" in replacement and not text.startswith("[[", start)
               for start, _end, replacement in spans)


def move_links(
    text: str, fate_of: Callable[[CanonicalTitle], Fate],
    canonical: Canonical, allowance: int | None,
    only: AbstractSet[CanonicalTitle] | None = None,
) -> Moved:
    """`text` with each link to a page gone made plain, and each to a page
    renamed naming it as it is now, in the form the renames in turn would
    have given it. `only` limits both to the links to those titles.

    Links are made plain first, and the rest renamed in one splice, so
    nothing reads a link after its rename.

    The charge is judged against `allowance` before the work, as a replayed
    step's is (`replay_core._replay_step`), and a text it stops spends all
    of that. Finding the titles is free, so a text with no title to change
    costs nothing. The unlink is charged its passes times the greatest
    length the text has on the way, which is over the length sent only when
    a last name is longer than the title written; the rename, the text it
    reads and the text it makes. The length limit is judged before a splice
    too, a fence's backticks left out, and a text it stops is charged the
    same way as far as it got. A text already past the limit may only not
    grow."""
    linked = titles_linked(text, canonical)
    fates = _Fates(fate_of, canonical, linked, only)
    lost = frozenset(
        title for title in linked if (fate := fates.of(title)).kind == "gone"
        or fate.kind == "moved" and fate.title != title)

    def stopped(reads: int) -> Moved:
        return Moved(None, lost, False,
                     reads if allowance is None else min(reads, allowance))

    longest = max(MAX_BLOCK_TEXT_CHARS, len(text))
    sent_length = len(text)
    reads = ticks = 0
    brackets = False
    if any(fates.of(title).kind == "gone" for title in linked):
        if allowance is not None and \
                PASSES_PAST_DEPTH * len(text) > allowance:
            return stopped(allowance)
        text = _bracket_attribute(text, fates, canonical)
        passes = unlink_passes(text)
        reads = passes * len(text)
        if allowance is not None and reads > allowance:
            return stopped(allowance)
        # the length every pass could read within the allowance
        paid = longest if allowance is None else allowance // passes
        unlinked = unlink_stale_within(
            text, fates.is_gone, fates.plain_name, min(longest, paid))
        # a fence's passes come after those counted in `passes`
        reads = max(passes * unlinked.longest, unlinked.read)
        if allowance is not None and (
                reads > allowance or unlinked.text is None
                and paid < longest):
            return stopped(allowance)
        if unlinked.text is None:
            return stopped(reads)
        text, ticks = unlinked.text, unlinked.ticks
        linked = titles_linked(text, canonical)
    moved = fates.moved(linked)
    if moved:
        spans = title_ref_spans(
            text, {title: fate.title for title, fate in moved.items()},
            normalize=canonical,
            via={title: fate.names for title, fate in moved.items()})
        projected = spliced_length(text, spans)
        if projected - ticks > longest:
            return stopped(reads + len(text))
        reads += len(text) + projected
        if allowance is not None and reads > allowance:
            return stopped(allowance)
        brackets = _brings_brackets(text, spans)
        text = splice(text, spans)
    return Moved(text, lost, brackets or len(text) - ticks > sent_length,
                 reads)


def plain_links(text: str, titles: AbstractSet[CanonicalTitle] | None,
                canonical: Canonical) -> str:
    """`text` with each link to one of `titles` made plain, as it is
    written; every link, for None. What a text past a limit or the
    allowance is stored as."""
    return unlink_stale_refs(
        text, (lambda _raw: True) if titles is None
        else names_one_of(titles, canonical))
