// pattern: Functional Core
// Which pages this tab has read, and where each has gone, going by the
// changes feed (docs/architecture/frontend-editor.md § A page renamed
// elsewhere).
//
// A page is its id and its created_at. An id is given again once its page is
// deleted, and a rename leaves created_at as it was.
import type { BlockUid, CanonicalTitle, PageId } from "../api/brands";
import type { Changes, Snapshot, SyncTombstone } from "../replica/apply";
import { parseTombstoneId } from "./wire";

/** What the tab had under the title `from` is now under `to`. The moves of
 * one window are made together: two pages can swap titles. */
export interface PageMove { from: CanonicalTitle; to: CanonicalTitle }

interface PageRow {
  id: PageId;
  title: CanonicalTitle;
  created_at: number | null;
}

/** A window of the feed, or a snapshot, which is `whole`: what it does not
 * hold is gone. */
export interface PageWindow {
  pages: readonly PageRow[];
  blocks: readonly { uid: BlockUid; page_id: PageId }[];
  tombstones: readonly Pick<SyncTombstone, "kind" | "entity_id">[];
  atHead: boolean;
  whole: boolean;
}

/** Null when the database is another one, whose ids mean other pages. */
export type HearPages = (window: PageWindow | null) => void;

export const windowOfChanges = (feed: Changes): PageWindow => ({
  pages: feed.pages, blocks: feed.blocks, tombstones: feed.tombstones,
  atHead: feed.next_since >= feed.latest_seq, whole: false,
});

export const windowOfSnapshot = ({ pages, blocks }: Snapshot): PageWindow =>
  ({ pages, blocks, tombstones: [], atHead: true, whole: true });

type Identity = Pick<PageRow, "id" | "created_at">;

interface KnownPage {
  /** Null until the server has the page. */
  row: Identity | null;
  /** Those this tab has it under: a read can be ahead of the feed. */
  titles: ReadonlySet<CanonicalTitle>;
  blocks: ReadonlySet<BlockUid>;
}

export interface KnownPages {
  pages: readonly KnownPage[];
  /** What the windows since the last one at the head have said: a merge can
   * be cut in two by a window's end, in either order. */
  rows: ReadonlyMap<PageId, PageRow>;
  gone: ReadonlySet<PageId>;
  /** Null for a block that was deleted. */
  blockOn: ReadonlyMap<BlockUid, Identity | null>;
}

export const NO_PAGES: KnownPages =
  { pages: [], rows: new Map(), gone: new Set(), blockOn: new Map() };

interface Told { known: KnownPages; moves: PageMove[] }

const isSame = (a: Identity, b: Identity) =>
  a.id === b.id && a.created_at === b.created_at;
const isRow = ({ row }: KnownPage, other: Identity) =>
  row !== null && isSame(row, other);

const without = <T>(set: ReadonlySet<T>, drop: (item: T) => boolean) =>
  new Set([...set].filter((item) => !drop(item)));

/** Takes `title` from the pages other than `keep` that have it. */
const release = (pages: readonly KnownPage[], title: CanonicalTitle,
                 keep: KnownPage): KnownPage[] =>
  pages.map((page) => page === keep || !page.titles.has(title) ? page
    : { ...page, titles: without(page.titles, (had) => had === title) })
    .filter((page) => page.titles.size > 0);

/** A page this tab has read, with the blocks on it. What had its title until
 * now has gone somewhere, and is no longer what the tab has under it. */
export function notePage(known: KnownPages, read: PageRow,
                         blocks: readonly BlockUid[]): KnownPages {
  const had = known.pages.find((page) => read.id > 0 ? isRow(page, read)
    : page.row === null && page.titles.has(read.title));
  const row = { id: read.id, created_at: read.created_at };
  const page: KnownPage = {
    row: read.id > 0 ? row : null,
    titles: new Set(had?.titles).add(read.title),
    blocks: new Set(blocks),
  };
  const blockOn = new Map(known.blockOn);
  for (const uid of blocks) blockOn.set(uid, row);
  const others = known.pages.filter((other) => other !== had);
  // The read is later than the window that had the row.
  const rows = new Map(known.rows);
  if (rows.has(read.id)) rows.set(read.id, { ...row, title: read.title });
  const gone = without(known.gone, (id) => id === read.id);
  return { ...known, rows, gone, blockOn,
           pages: release([...others, page], read.title, page) };
}

function heard(known: KnownPages, window: PageWindow): KnownPages {
  const rows = new Map(known.rows);
  const gone = new Set(known.gone);
  const blockOn = new Map(known.blockOn);
  const ours = new Set([...known.pages.flatMap(({ blocks }) => [...blocks]),
                        ...blockOn.keys()]);
  if (window.whole) {
    rows.clear();
    for (const { row } of known.pages) if (row) gone.add(row.id);
    for (const uid of ours) blockOn.set(uid, null);
  }
  for (const { kind, entity_id } of window.tombstones) {
    const entity = parseTombstoneId(kind, entity_id);
    if (entity?.kind === "page") {
      rows.delete(entity.id);
      gone.add(entity.id);
    } else if (entity?.kind === "block" && ours.has(entity.id)) {
      blockOn.set(entity.id, null);
    }
  }
  const titled = new Map([...rows.values()].map(({ id, title }) => [title, id]));
  for (const row of window.pages) {
    // Another row with the title is older, and its page has left the title.
    const last = titled.get(row.title);
    if (last !== undefined && rows.get(last)?.title === row.title) rows.delete(last);
    titled.set(row.title, row.id);
    rows.set(row.id, row);
    gone.delete(row.id);
  }
  const heardOn = new Map<PageId, BlockUid[]>();
  for (const { uid, page_id: on } of window.blocks) {
    const row = rows.get(on); // the feed sends it with its blocks
    if (ours.has(uid) && row) blockOn.set(uid, row);
    const there = heardOn.get(on);
    if (there) there.push(uid);
    else heardOn.set(on, [uid]);
  }
  const pages = known.pages.map((page) => {
    const more = page.row && !isLost(page, rows, gone)
      ? heardOn.get(page.row.id) : undefined;
    return more ? { ...page, blocks: new Set([...page.blocks, ...more]) } : page;
  });
  return { pages, rows, gone, blockOn };
}

function isLost({ row }: KnownPage, rows: KnownPages["rows"],
                gone: KnownPages["gone"]): boolean {
  if (row === null) return false;
  const now = rows.get(row.id);
  return now ? now.created_at !== row.created_at : gone.has(row.id);
}

/** The page that has most of the blocks a lost one had: a merge moves all
 * there are, and a page can have lost a few before it, or had one dragged
 * off it before it was deleted. */
function mergedInto(page: KnownPage, known: KnownPages): PageRow | null {
  const on = [...page.blocks].flatMap((uid) => known.blockOn.get(uid) ?? [])
    .filter((row) => !isRow(page, row));
  const into = on.find((row) =>
    on.filter((other) => isSame(row, other)).length * 2 > page.blocks.size);
  if (!into) return null;
  const row = known.rows.get(into.id);
  return row && isSame(row, into) ? row
    : readRow(known.pages.find((other) => isRow(other, into)));
}

/** As the tab last read it, for one no window since has held. */
function readRow(page: KnownPage | undefined): PageRow | null {
  const title = [...page?.titles ?? []].at(-1);
  return page?.row && title !== undefined ? { ...page.row, title } : null;
}

/** The pages whose title is free for them, or left by another that goes in
 * the same step. Another page known under it is one the feed has yet to say
 * has left, unless this is its head. */
function unopposed(
  goes: ReadonlyMap<KnownPage, PageRow>, pages: readonly KnownPage[],
): Map<KnownPage, PageRow> {
  const free = new Map(goes);
  for (let before = -1; before !== free.size;) {
    before = free.size;
    for (const [page, to] of free) {
      const holds = (other: KnownPage): boolean => {
        if (other === page || !other.titles.has(to.title) || isRow(other, to)) return false;
        const goesTo = free.get(other);
        return !goesTo || (goesTo.title === to.title && !isSame(goesTo, to));
      };
      if (pages.some(holds)) free.delete(page);
    }
  }
  return free;
}

export function foldWindow(before: KnownPages, window: PageWindow): Told {
  if (before.pages.length === 0) return { known: before, moves: [] };
  const known = heard(before, window);
  const goes = new Map<KnownPage, PageRow>();
  for (const page of known.pages) {
    const row = page.row === null ? rowTitled(page, known)
      : isLost(page, known.rows, known.gone) ? mergedInto(page, known)
      : known.rows.get(page.row.id);
    if (row) goes.set(page, row);
  }
  const going = window.atHead ? goes : unopposed(goes, known.pages);
  const moves = [...going].flatMap(([page, { title }]) =>
    [...page.titles].filter((from) => from !== title)
      .map((from) => ({ from, to: title })));
  const pages = arrive(known, going);
  return { moves, known: window.atHead
    ? { ...NO_PAGES, pages: pages.flatMap((page) => settle(page, known)) }
    : { ...known, pages } };
}

/** The pages once `going` have gone: those now on one page are one. */
function arrive({ pages, blockOn }: KnownPages,
                going: ReadonlyMap<KnownPage, PageRow>): KnownPage[] {
  const taken = new Set([...going.values()].map(({ title }) => title));
  const arrived: KnownPage[] = [];
  const add = (row: NonNullable<KnownPage["row"]>, titles: Iterable<CanonicalTitle>,
               blocks: Iterable<BlockUid>): boolean => {
    const i = arrived.findIndex((page) => isRow(page, row));
    if (i < 0) return false;
    const there = arrived[i];
    arrived[i] = { row: there.row, titles: new Set([...there.titles, ...titles]),
                   blocks: new Set([...there.blocks, ...blocks]) };
    return true;
  };
  for (const [page, { id, created_at, title }] of going) {
    const row = { id, created_at };
    // Of one merged into it, only those known to have come along.
    const blocks = isRow(page, row) ? page.blocks
      : without(page.blocks, (uid) => {
        const on = blockOn.get(uid);
        return !on || !isSame(on, row);
      });
    if (!add(row, [title], blocks)) {
      arrived.push({ row, titles: new Set([title]), blocks });
    }
  }
  const stayed = pages.filter((page) => !going.has(page)).flatMap((page) => {
    const titles = without(page.titles, (title) => taken.has(title));
    if (page.row && add(page.row, titles, page.blocks)) return [];
    return titles.size > 0 ? [{ ...page, titles }] : [];
  });
  return [...stayed, ...arrived];
}

const rowTitled = (page: KnownPage, { rows }: KnownPages) =>
  [...rows.values()].find(({ title }) => page.titles.has(title)) ?? null;

/** The page as it stands at the head. Under each title of one that is gone
 * there can be another, by then or later, this tab's own included. */
function settle(page: KnownPage, known: KnownPages): KnownPage[] {
  const { row } = page;
  if (row === null || isLost(page, known.rows, known.gone)) {
    return [...page.titles].map((title) => {
      const gone = { row: null, titles: new Set([title]), blocks: new Set<BlockUid>() };
      const now = rowTitled(gone, known);
      return { ...gone, row: now && { id: now.id, created_at: now.created_at } };
    });
  }
  return [{ ...page, blocks: without(page.blocks, (uid) => {
    const on = known.blockOn.get(uid);
    return on === null || (on !== undefined && !isSame(on, row));
  }) }];
}

/** A rename made in this tab, which the feed has yet to tell of. */
export function renamedHere(known: KnownPages, from: CanonicalTitle,
                            to: CanonicalTitle, merged: boolean): Told {
  const page = known.pages.find(({ titles }) => titles.has(from));
  const moves = [...page?.titles ?? [from]].filter((had) => had !== to)
    .map((had) => ({ from: had, to }));
  if (!page) return { known, moves };
  const others = known.pages.filter((other) => other !== page);
  if (merged) return { known: { ...known, pages: others }, moves };
  const renamed = { ...page, titles: new Set([to]) };
  const rows = new Map(known.rows);
  if (page.row && rows.has(page.row.id)) {
    rows.set(page.row.id, { ...page.row, title: to });
  }
  return { moves, known: {
    ...known, rows, pages: release([...others, renamed], to, renamed) } };
}
