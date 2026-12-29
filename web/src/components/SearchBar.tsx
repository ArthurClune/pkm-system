// pattern: Imperative Shell
import { useCallback, useContext, useEffect, useRef, useState } from "react";
import { useNavigate } from "react-router";
import { ApiError } from "../api/client";
import { apiGet, apiPost } from "../api/typedClient";
import type { BlockUid, RawTitle } from "../api/brands";
import type { SearchPayload } from "../api/payloads";
import { SidebarContext } from "../contexts";
import { quoteContent } from "../grammar/quote";
import { parseSnippet } from "../grammar/snippet";
import { pagePath } from "../paths";
import { PAGE_TEMPLATES } from "../templates/load";
import { seedTemplateState } from "../templates/pageTemplates";
import { asRawTitle } from "../replica/titles";
import { routesMatching } from "../routeMeta";
import { useDismiss } from "../useDismiss";
import { useStaleGuard } from "../useStaleGuard";
import { SearchIcon } from "./icons";

interface PageRow {
  key: string;
  title: RawTitle;        // navigation target (page title)
  label: string;
  snippet: string | null; // block hits only
  uid?: BlockUid;         // block hits only: jump-to-block target on the page
}

/** One of the app's own views, which no page is behind. */
interface ViewRow {
  key: string;
  path: string;
  label: string;
}

type ResultRow = PageRow | ViewRow;

const NO_HITS: SearchPayload = { pages: [], blocks: [] };

const sameText = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/** A view named in full comes first. One named in part comes below the pages,
 * so that "todo" still opens the page TODO. */
function toRows(p: SearchPayload, query: string): ResultRow[] {
  const views = routesMatching(query).map((r): ViewRow => ({
    key: `v-${r.id}`, path: r.path, label: r.label,
  }));
  const pages = p.pages.map((h): PageRow => ({
    key: `p-${h.id}`, title: h.title, label: h.title, snippet: null,
  }));
  const blocks = p.blocks.map((h): PageRow => ({
    key: `b-${h.uid}`, title: h.page_title, label: h.page_title,
    snippet: h.snippet, uid: h.uid,
  }));
  return [
    ...views.filter((v) => sameText(v.label, query)),
    ...pages,
    ...views.filter((v) => !sameText(v.label, query)),
    ...blocks,
  ];
}

const CREATE_ROW_KEY = "create";

// navigator.platform is legacy but still the reliable way to pick the
// modifier glyph; iOS devices report iPhone/iPad and take ⌘ from a
// paired keyboard.
const IS_MAC = /Mac|iP(hone|ad|od)/.test(navigator.platform);

/** True when some page or view is called `query`, in any case. A page called
 * the same as a view would be a second "Todos" to the user. Block hits don't
 * count -- their `title` is the containing page, not necessarily a title
 * match for the query itself. */
function hasExactMatch(rows: ResultRow[], query: string): boolean {
  return rows.some((r) => !r.key.startsWith("b-") && sameText(r.label, query));
}

/** Inline search bar for the top bar: a real input that owns focus, with a
 * results dropdown anchored beneath it. Escape, an outside click, or picking
 * a result cancels the search (clears the query, closes the dropdown).
 * Cmd/Ctrl-U focuses the bar from anywhere; pressing it again cancels. */
export function SearchBar() {
  const [query, setQuery] = useState("");
  const [open, setOpen] = useState(false); // dropdown may show (bar engaged)
  const [rows, setRows] = useState<ResultRow[]>([]);
  const [selected, setSelected] = useState(0);
  const [createError, setCreateError] = useState<string | null>(null);
  // The query whose results `rows` currently reflects -- null while a fetch
  // for the current query hasn't settled yet. Gates the create-page row so
  // it only appears once we actually know there's no exact match,
  // instead of flashing on for a query whose real results haven't arrived.
  const [resultsQuery, setResultsQuery] = useState<string | null>(null);
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  // Only the latest dispatched request may set rows, so a slow response for
  // an old query can't clobber newer results.
  const guard = useStaleGuard();
  const navigate = useNavigate();
  const { openInSidebar } = useContext(SidebarContext);

  // Stable: closes over refs, state setters, and the guard (itself stable),
  // so the document-level listeners below bind once rather than per render.
  const cancel = useCallback(() => {
    guard.cancel(); // drop any in-flight response after cancel
    setOpen(false);
    setQuery("");
    setRows([]);
    setResultsQuery(null);
    setSelected(0);
    setCreateError(null);
    inputRef.current?.blur();
  }, [guard]);

  // Cmd/Ctrl-U: focus the bar from anywhere; when the bar already has focus
  // the shortcut cancels instead (a toggle, like the old search modal).
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "u") {
        e.preventDefault();
        if (document.activeElement === inputRef.current) cancel();
        else inputRef.current?.focus();
      }
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, [cancel]);

  // While engaged: an outside click cancels, and Escape cancels at the
  // document level so the search can be dismissed even when focus has
  // wandered off the input. Escape does not preventDefault here — the input
  // is a real text field with its own Escape handling.
  useDismiss(wrapRef, cancel, { enabled: open });

  useEffect(() => {
    const trimmed = query.trim();
    if (!trimmed) {
      guard.cancel(); // drop any in-flight response for a cleared query
      setRows([]);
      setResultsQuery(null);
      setSelected(0);
      return;
    }
    const timer = setTimeout(() => {
      const token = guard.begin();
      apiGet("/api/search", { query: { q: query } })
        .then((p) => {
          if (guard.isStale(token)) return; // stale response: drop
          setRows(toRows(p, trimmed));
          setResultsQuery(trimmed);
          setSelected(0);
        })
        .catch(() => {
          if (guard.isStale(token)) return;
          setRows(toRows(NO_HITS, trimmed));
          setResultsQuery(trimmed);
        });
    }, 150);
    return () => clearTimeout(timer);
  }, [query, guard]);

  const trimmedQuery = query.trim();
  const showCreateRow = trimmedQuery !== "" && resultsQuery === trimmedQuery
    && !hasExactMatch(rows, trimmedQuery);
  const displayRows: ResultRow[] = showCreateRow
    ? [{ key: CREATE_ROW_KEY, title: asRawTitle(trimmedQuery),
         label: `Create page "${trimmedQuery}"`, snippet: null }, ...rows]
    : rows;

  // `sidebar`: open the row's page in the sidebar instead of navigating the
  // main view -- same semantics as shift-clicking a wiki link (PageLink.tsx).
  // A not-yet-existing page isn't "a chosen result", so the create row always
  // takes its normal create+navigate path regardless of the shift flag. So
  // does a view: a sidebar panel shows a page by title.
  const go = async (row: ResultRow, sidebar: boolean) => {
    if ("path" in row) {
      cancel();
      void navigate(row.path);
      return;
    }
    if (row.key === CREATE_ROW_KEY) {
      try {
        await apiPost("/api/pages", { body: { title: row.title } });
      } catch (e) {
        // Keep the search open and say why, e.g. a refused title.
        setCreateError(e instanceof ApiError && e.detail
          ? e.detail : "Could not create the page.");
        return;
      }
      cancel();
      void navigate(pagePath(row.title),
                    { state: seedTemplateState(row.title, PAGE_TEMPLATES) });
      return;
    }
    cancel();
    // Block hits carry their uid so both destinations scroll to and flash the
    // matched block: the main pane reads it from the URL hash, the
    // sidebar panel takes it directly.
    if (sidebar) openInSidebar(row.title, row.uid);
    else void navigate(pagePath(row.title) + (row.uid ? `#${row.uid}` : ""));
  };

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === "Escape") {
      cancel();
    } else if (e.key === "ArrowDown") {
      e.preventDefault();
      setSelected((s) => Math.min(s + 1, displayRows.length - 1));
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setSelected((s) => Math.max(s - 1, 0));
    } else if (e.key === "Enter" && displayRows[selected]) {
      void go(displayRows[selected], e.shiftKey);
    }
  };

  return (
    <div className="top-bar-search" ref={wrapRef}>
      <div className="search-field">
        <span className="search-field-icon"><SearchIcon /></span>
        <input ref={inputRef} className="search-field-input top-bar-search-input"
               placeholder="Search…"
               aria-label="Search" value={query}
               onFocus={() => setOpen(true)}
               onChange={(e) => {
                 setOpen(true);
                 setCreateError(null);
                 setQuery(e.target.value);
               }}
               onKeyDown={onKeyDown} />
        {/* must directly follow the input: the CSS hides it via `+` when the
          * input is focused or holds text */}
        <kbd className="top-bar-search-hint" aria-hidden="true">
          {IS_MAC ? "⌘U" : "Ctrl+U"}
        </kbd>
      </div>
      {open && displayRows.length > 0 && (
        <ul className="search-results">
          {createError !== null && (
            <li role="alert" className="search-create-error">{createError}</li>
          )}
          {displayRows.map((row, i) => (
            <li key={row.key}
                className={"search-result" + (i === selected ? " selected" : "")}
                onMouseEnter={() => setSelected(i)}
                onClick={(e) => void go(row, e.shiftKey)}>
              <span className="result-page">{row.label}</span>
              {"path" in row ? (
                <span className="result-snippet">App view</span>
              ) : row.snippet !== null && (
                <span className="result-snippet">
                  <Snippet text={row.snippet} />
                </span>
              )}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/** A snippet cut from the middle of its block starts with "…", so a `> ` at
 * the front is the block's own quote prefix. */
function Snippet({ text }: { text: string }) {
  const quoted = quoteContent(text);
  const parts = parseSnippet(quoted ?? text).map((part, j) =>
    part.mark
      ? <mark key={j}>{part.text}</mark>
      : <span key={j}>{part.text}</span>);
  return quoted === null ? <>{parts}</> : <span className="quote">{parts}</span>;
}
