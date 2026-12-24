# pattern: Functional Core
"""Current Work's clusters: the pages edited in a window, grouped by the
links written there. `workClusters.ts` is the offline twin, and
shim_parity.json holds the two together."""
from __future__ import annotations

from collections import defaultdict
from collections.abc import Iterable, Mapping, Sequence, Set
from typing import NamedTuple

from pkm.contracts.daily import date_for_title
from pkm.contracts.ops import BlockUid, PageId
from pkm.contracts.responses import (CurrentWorkPage, WorkCluster,
                                     WorkClustersPayload, WorkDays, WorkLine)
from pkm.refs import CanonicalTitle

# A page that more pages than this link to is a broad subject or a tag, and
# would tie unrelated work together.
HUB_LINKS = 30
# More pages than this changed in one minute is a rename or an import, not
# work on those pages.
BULK_PAGES = 20
_MINUTE_MS = 60 * 1000


class EditedBlock(NamedTuple):
    uid: BlockUid
    page_id: PageId
    page_title: CanonicalTitle
    updated_at: int


class TopBlock(NamedTuple):
    uid: BlockUid
    text: str


def _without_bulk(blocks: Sequence[EditedBlock]) -> list[EditedBlock]:
    pages: defaultdict[int, set[PageId]] = defaultdict(set)
    for b in blocks:
        pages[b.updated_at // _MINUTE_MS].add(b.page_id)
    return [b for b in blocks
            if len(pages[b.updated_at // _MINUTE_MS]) <= BULK_PAGES]


def _components(
    joined: Mapping[PageId, Set[PageId]],
) -> list[list[PageId]]:
    found: list[list[PageId]] = []
    seen: set[PageId] = set()
    for start in joined:
        if start in seen:
            continue
        seen.add(start)
        members = [start]
        # grows as it is walked; recursion would run out on a long chain
        for page in members:
            for other in joined[page]:
                if other not in seen:
                    seen.add(other)
                    members.append(other)
        found.append(members)
    return found


def build_clusters(
    days: WorkDays, blocks: Sequence[EditedBlock],
    links: Mapping[BlockUid, Set[PageId]],
    linked_from: Mapping[PageId, int],
    top_of: Mapping[BlockUid, TopBlock],
) -> WorkClustersPayload:
    """`blocks` were last edited in the window. `links` are the pages each
    links to, `linked_from` how many other pages link to a page, and
    `top_of` the top-level block each block of a daily note is in."""
    daily = {b.page_id for b in blocks
             if date_for_title(b.page_title) is not None}
    changed = {b.page_id for b in blocks} - daily
    counted = _without_bulk(blocks)

    pages: dict[PageId, CurrentWorkPage] = {}
    for b in counted:
        if b.page_id in daily:
            continue
        was = pages.get(b.page_id)
        if was is None or was.updated_at < b.updated_at:
            pages[b.page_id] = CurrentWorkPage(
                id=b.page_id, title=b.page_title, updated_at=b.updated_at)

    def joins(page: PageId) -> bool:
        return page in pages and linked_from.get(page, 0) <= HUB_LINKS

    joined: defaultdict[PageId, set[PageId]] = defaultdict(set)
    for b in counted:
        for target in links.get(b.uid, ()):
            if target != b.page_id and joins(b.page_id) and joins(target):
                joined[b.page_id].add(target)
                joined[target].add(b.page_id)

    def latest_first(ids: Iterable[PageId]) -> list[CurrentWorkPage]:
        return sorted((pages[i] for i in ids),
                      key=lambda p: (-p.updated_at, p.id))

    groups = sorted((latest_first(ids) for ids in _components(joined)),
                    key=lambda g: (-g[0].updated_at, g[0].id))
    cluster_of = {p.id: n for n, group in enumerate(groups) for p in group}
    lines = _lines([b for b in counted if b.page_id in daily], links,
                   cluster_of, top_of)
    return WorkClustersPayload(
        days=days,
        clusters=[WorkCluster(
            # max keeps the first of equals, which is the latest edited
            title=max(group, key=lambda p: len(joined[p.id])).title,
            pages=group, lines=lines[n]) for n, group in enumerate(groups)],
        rest=latest_first(pages.keys() - cluster_of.keys()),
        bulk_pages=len(changed - pages.keys()))


def _lines(
    blocks: Iterable[EditedBlock], links: Mapping[BlockUid, Set[PageId]],
    cluster_of: Mapping[PageId, int], top_of: Mapping[BlockUid, TopBlock],
) -> defaultdict[int, list[WorkLine]]:
    """Each cluster's lines, latest edited first."""
    edited: dict[BlockUid, int] = {}
    found: dict[BlockUid, WorkLine] = {}
    clusters: defaultdict[BlockUid, set[int]] = defaultdict(set)
    for b in blocks:
        top = top_of[b.uid]
        edited[top.uid] = max(edited.get(top.uid, b.updated_at), b.updated_at)
        found[top.uid] = WorkLine(uid=top.uid, page_title=b.page_title,
                                  text=top.text)
        clusters[top.uid].update(cluster_of[t] for t in links.get(b.uid, ())
                                 if t in cluster_of)
    lines: defaultdict[int, list[WorkLine]] = defaultdict(list)
    for uid in sorted(found, key=lambda u: (-edited[u], u)):
        for n in clusters[uid]:
            lines[n].append(found[uid])
    return lines
