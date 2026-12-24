# pattern: Functional Core
"""Group block rows into the per-page shape every grouped read payload
shares: `{page_id, page_title, items: [...]}`, groups in first-appearance
order (callers order their rows by page title, and by uid within a page;
`group_todos` puts each group's items in page order itself).

Backlinks and query results keep loops of their own rather than using
`_by_page`: each of their items carries a breadcrumb trail, as positions in
its group's list of ancestor texts.
"""
from __future__ import annotations

from collections.abc import Iterable, Mapping, Sequence
from typing import NamedTuple, TypedDict

from pkm.changed import ChangeStatus
from pkm.contracts.ops import BlockUid, OrderIdx, PageId
from pkm.contracts.responses import (BacklinkGroup, BacklinkItem,
                                     BlockGroup, ChangedGroup, ChangedItem,
                                     GroupItem, QueryGroup, QueryItem,
                                     TodoGroup, TodoItem, TodoSection)
from pkm.refs import CanonicalTitle
from pkm.rows import Row
from pkm.server.tree import Ancestors
from pkm.todo import parse_marker


class ChangedRow(TypedDict):
    """A `Row`'s fields `group_changed` reads, plus the Python-computed
    `status` (no query column carries it)."""
    uid: BlockUid
    text: str
    page_id: PageId
    page_title: CanonicalTitle
    created_at: int | None
    updated_at: int | None
    status: ChangeStatus


type BlockPosition = tuple[BlockUid | None, OrderIdx, str]
"""A block's `(parent_uid, order_idx, text)`."""


def page_order(tree: Mapping[BlockUid, BlockPosition]) -> dict[BlockUid, int]:
    """Each uid's rank in the order a page shows blocks: depth first, a
    parent before its children, siblings by `(order_idx, uid)`. `tree` holds
    every ancestor of the blocks to be compared. Blocks no root reaches (a
    corrupt parent cycle) rank after the rest. The replica's `pageOrder`
    must rank the same way."""
    ordered = sorted(tree, key=lambda uid: (tree[uid][1], uid))
    children: dict[BlockUid, list[BlockUid]] = {}
    roots: list[BlockUid] = []
    for uid in ordered:
        parent = tree[uid][0]
        if parent is None:
            roots.append(uid)
        else:
            children.setdefault(parent, []).append(uid)
    ranks: dict[BlockUid, int] = {}
    # a stack, not recursion: a chain may be deeper than Python recurses
    for start in (*roots, *ordered):
        stack = [start]
        while stack:
            uid = stack.pop()
            if uid not in ranks:
                ranks[uid] = len(ranks)
                stack.extend(reversed(children.get(uid, [])))
    return ranks


def _by_page[Item](
        placed: Iterable[tuple[PageId, CanonicalTitle, Item]],
) -> list[tuple[PageId, CanonicalTitle, list[Item]]]:
    """Items with the page each is on -> each page once, with its items."""
    # Models copy the list they are given, so items are collected first
    # and each group is built once, after its rows are all in.
    titles: dict[PageId, CanonicalTitle] = {}
    index: dict[PageId, list[Item]] = {}
    for page_id, page_title, item in placed:
        titles.setdefault(page_id, page_title)
        index.setdefault(page_id, []).append(item)
    return [(pid, titles[pid], items) for pid, items in index.items()]


def group_by_page(rows: Sequence[Row]) -> list[BlockGroup]:
    """Rows of `uid, text, page_id, page_title` -> page groups, for the
    reads whose items are the bare `{uid, text}` pair."""
    return [
        BlockGroup(page_id=pid, page_title=title, items=items)
        for pid, title, items in _by_page(
            (r["page_id"], r["page_title"],
             GroupItem(uid=r["uid"], text=r["text"])) for r in rows)]


class _Under(NamedTuple):
    parent: BlockUid | None
    section: TodoSection | None


def _todo_nesting(
        tree: Mapping[BlockUid, BlockPosition], order: Iterable[BlockUid],
) -> dict[BlockUid, _Under]:
    """What each block of `tree` is under, were it a todo. In page `order` a
    block's parent is worked out before it, so each block is looked at once;
    one whose parent comes later (a corrupt cycle) starts from nothing. The
    replica's `todoNesting` must answer the same."""
    nothing = _Under(None, None)
    nesting: dict[BlockUid, _Under] = {}
    for uid in order:
        above = tree[uid][0]
        if above is None or above not in tree:
            nesting[uid] = nothing
            continue
        text = tree[above][2]
        over = nesting.get(above, nothing)
        if parse_marker(text) is not None:
            nesting[uid] = _Under(above, over.section)
        elif over.parent is None:
            nesting[uid] = _Under(None, TodoSection(uid=above, text=text))
        else:
            nesting[uid] = over
    return nesting


def group_todos(rows: Sequence[Row],
                tree: Mapping[BlockUid, BlockPosition]) -> list[TodoGroup]:
    """Rows of `uid, text, page_id, page_title, created_at, updated_at` ->
    page groups for /api/todos, groups in row order and each group's items
    in `page_order`. `tree` holds each row's position and its ancestors'."""
    ranks = page_order(tree)
    nesting = _todo_nesting(tree, ranks)

    def item(r: Row) -> TodoItem:
        parent, section = nesting[r["uid"]]
        return TodoItem(
            uid=r["uid"], text=r["text"], created_at=r["created_at"],
            updated_at=r["updated_at"], section=section, parent=parent)

    return [
        TodoGroup(page_id=pid, page_title=title,
                  items=sorted(items, key=lambda item: ranks[item.uid]))
        for pid, title, items in _by_page(
            (r["page_id"], r["page_title"], item(r)) for r in rows)]


def group_changed(rows: Sequence[ChangedRow]) -> list[ChangedGroup]:
    """Rows of `uid, text, page_id, page_title, created_at, updated_at,
    status` -> page groups, for /api/changed."""
    return [
        ChangedGroup(page_id=pid, page_title=title, items=items)
        for pid, title, items in _by_page(
            (r["page_id"], r["page_title"],
             ChangedItem(uid=r["uid"], text=r["text"],
                         created_at=r["created_at"],
                         updated_at=r["updated_at"],
                         status=r["status"])) for r in rows)]


def group_backlinks(rows: Sequence[Row],
                    ancestors: Ancestors) -> list[BacklinkGroup]:
    """Rows of `uid, text, src_page_id, src_page_title` -> page groups. Each
    group lists its items' ancestor texts once, in first-appearance order
    (items in row order, each trail root first), and each item names its
    trail by position in that list. The replica's `groupBacklinkRows` must
    number them the same way."""
    titles: dict[PageId, CanonicalTitle] = {}
    index: dict[PageId, list[BacklinkItem]] = {}
    positions: dict[PageId, dict[BlockUid, int]] = {}
    for r in rows:
        items = index.setdefault(r["src_page_id"], [])
        titles.setdefault(r["src_page_id"], r["src_page_title"])
        seen = positions.setdefault(r["src_page_id"], {})
        trail = [seen.setdefault(uid, len(seen))
                 for uid in ancestors.trails.get(r["uid"], [])]
        items.append(BacklinkItem(
            uid=r["uid"], text=r["text"],
            ancestors=trail))
    return [BacklinkGroup(
        page_id=pid, page_title=titles[pid], items=items,
        ancestor_texts=[ancestors.texts[uid] for uid in positions[pid]])
        for pid, items in index.items()]


def group_query_results(rows: Sequence[Row],
                        ancestors: Ancestors) -> list[QueryGroup]:
    """Rows of `uid, text, page_id, page_title` -> page groups numbering
    ancestors the way `group_backlinks` does, with their uids alongside so
    the parent line can link."""
    titles: dict[PageId, CanonicalTitle] = {}
    index: dict[PageId, list[QueryItem]] = {}
    positions: dict[PageId, dict[BlockUid, int]] = {}
    for r in rows:
        items = index.setdefault(r["page_id"], [])
        titles.setdefault(r["page_id"], r["page_title"])
        seen = positions.setdefault(r["page_id"], {})
        trail = [seen.setdefault(uid, len(seen))
                 for uid in ancestors.trails.get(r["uid"], [])]
        items.append(QueryItem(uid=r["uid"], text=r["text"], ancestors=trail))
    return [QueryGroup(
        page_id=pid, page_title=titles[pid], items=items,
        ancestor_texts=[ancestors.texts[uid] for uid in positions[pid]],
        ancestor_uids=list(positions[pid]))
        for pid, items in index.items()]
