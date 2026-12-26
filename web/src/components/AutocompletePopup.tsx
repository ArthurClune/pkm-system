// pattern: Imperative Shell
// Title options for the [[ / # popup: debounced fetch behind the shared
// stale-response guard (useStaleGuard, same as SearchBar), plus the dumb
// popup list itself and its placement beside the block being edited.
import { useEffect, useLayoutEffect, useRef, useState,
         type Ref } from "react";
import type { CanonicalTitle, RawTitle } from "../api/brands";
import { apiGet } from "../api/typedClient";
import type { SlashCommandName } from "../outline/slashCommands";
import { placeByBlock } from "../placeByBlock";
import { asRawTitle } from "../replica/titles";
import { useStaleGuard } from "../useStaleGuard";

const DEBOUNCE_MS = 150;

export function useTitleOptions(query: string | null): CanonicalTitle[] {
  const [options, setOptions] = useState<CanonicalTitle[]>([]);
  const guard = useStaleGuard();
  useEffect(() => {
    if (query === null || query === "") {
      guard.cancel(); // an emptied query must not be repopulated by an answer
      setOptions([]);
      return;
    }
    // The token is taken when the keystroke arrives, not when the debounce
    // fires, so a superseded request is already stale before it is sent.
    const token = guard.begin();
    const timer = setTimeout(() => {
      apiGet("/api/titles", { query: { q: query } })
        .then((p) => { if (!guard.isStale(token)) setOptions(p.titles); })
        .catch(() => { if (!guard.isStale(token)) setOptions([]); });
    }, DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [query, guard]);
  return options;
}

/** A ref/tag row: picking inserts `pageTitle`. A search hit is canonical and
 * the "New page" row is the typed query, so the row holds the wider kind. */
export interface TitleAcRow {
  label: string;
  isNew: boolean;
  pageTitle: RawTitle;
  command?: undefined;
}

/** A "command" (slash) row: picking runs planPick instead of the
 * ref/tag applyCompletion path. */
export interface CommandAcRow {
  label: string;
  isNew: boolean;
  command: SlashCommandName;
  pageTitle?: undefined;
}

export type AcRow = TitleAcRow | CommandAcRow;

export function buildRows(options: CanonicalTitle[],
                          query: string): TitleAcRow[] {
  const rows: TitleAcRow[] = options.map((t) => (
    { label: t, isNew: false, pageTitle: t }));
  const exact = options.some((t) => t.toLowerCase() === query.toLowerCase());
  if (query !== "" && !exact) {
    rows.push({ label: query, isNew: true, pageTitle: asRawTitle(query) });
  }
  return rows;
}

interface ListProps<R extends AcRow> {
  rows: R[]; selected: number; onPick: (row: R) => void;
}

export function AutocompletePopup<R extends AcRow>(
  { rows, selected, onPick, ref }: ListProps<R> & {
    ref?: Ref<HTMLDivElement>;
  }) {
  if (rows.length === 0) return null;
  return (
    <div className="ac-popup" role="listbox" ref={ref}>
      {rows.map((row, i) => (
        <div key={`${row.isNew ? "new" : "t"}-${row.label}`} role="option"
             aria-selected={i === selected}
             className={"ac-row" + (i === selected ? " selected" : "")}
             onMouseDown={(e) => { e.preventDefault(); onPick(row); }}>
          {row.isNew ? <>New page: <b>{row.label}</b></> : row.label}
        </div>
      ))}
    </div>
  );
}

/** The list beside the block being edited. Placed on every render, since
 * filtering changes its height and typing can wrap the line above it. */
export function BlockAutocompletePopup<R extends AcRow>(props: ListProps<R>) {
  const ref = useRef<HTMLDivElement>(null);
  const isAbove = useRef(false);
  useLayoutEffect(() => {
    isAbove.current = ref.current !== null
      && placeByBlock(ref.current,
                      { shorten: true, stayAbove: isAbove.current }) === "above";
  });
  return <AutocompletePopup ref={ref} {...props} />;
}
