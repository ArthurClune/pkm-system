// pattern: Functional Core
// The rows a table view shows, for query tables and plain tables alike:
// those the live filter keeps, in the live sort's order, or, once a cell
// edit has frozen the view, the frozen rows in their frozen order with the
// ones that stopped matching marked stale. A frozen id the items no longer
// hold shows its `held` item, always stale, or nothing if none is held.
import { quoteContent } from "../grammar/quote";
import { matchesFilter, parseFilter, type FilterRow } from "./filter";
import { sortRows } from "./sort";
import type { ViewFields } from "./viewState";

export interface Shown<T> {
  item: T;
  row: FilterRow;
  stale: boolean;
}

/** The text `col` of `item` draws: a cell that shows a block shows its quote
 * without the `> `, and any other text whole. */
function drawnText<T>(
  { item, row }: Shown<T>, col: string,
  showsBlock: (item: T, col: string) => boolean,
): string | undefined {
  const text = row[col];
  return text !== undefined && showsBlock(item, col)
    ? quoteContent(text) ?? text : text;
}

/** `matching` is the "N" of "N of M": the rows shown that still match the
 * filter. `searched` names the FilterRow keys a plain word looks in.
 * `showsBlock` says which cells show a block, where a `> ` is a quote. */
export function viewRows<T>(
  items: readonly T[], id: (t: T) => string, rowOf: (t: T) => FilterRow,
  showsBlock: (t: T, col: string) => boolean,
  searched: readonly string[], live: ViewFields,
  frozen: readonly string[] | null,
  held: ReadonlyMap<string, T> = new Map(),
): { rows: Shown<T>[]; matching: number } {
  const terms = parseFilter(live.filter);
  const all = items.map((item) => {
    const row = rowOf(item);
    return { item, row, stale: !matchesFilter(row, terms, searched) };
  });
  if (frozen !== null) {
    const byId = new Map(all.map((r) => [id(r.item), r]));
    const rows = frozen.flatMap((key): Shown<T>[] => {
      const shown = byId.get(key);
      if (shown !== undefined) return [shown];
      const item = held.get(key);
      return item === undefined ? [] : [{ item, row: rowOf(item), stale: true }];
    });
    return { rows, matching: rows.filter((r) => !r.stale).length };
  }
  const kept = all.filter((r) => !r.stale);
  const sort = live.sort;
  const rows = sort === null ? kept
    : sortRows(kept, (r) => drawnText(r, sort.col, showsBlock), sort.dir);
  return { rows, matching: rows.length };
}
