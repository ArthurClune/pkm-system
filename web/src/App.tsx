// pattern: Imperative Shell
import { type ComponentType, createElement, useEffect, useLayoutEffect, useMemo, useRef,
         useState } from "react";
import { Link, Navigate, Route, Routes, useLocation, useNavigate } from "react-router";
import type { BlockUid, RawTitle } from "./api/brands";
import type { SeedTemplateState } from "./templates/pageTemplates";
import { AssistantDock } from "./assistant/AssistantDock";
import { BackupNotice } from "./components/BackupNotice";
import { ExternalLinkInterceptor } from "./components/ExternalLinkInterceptor";
import { MenuIcon } from "./components/icons";
import { NavRouteLink } from "./components/NavRouteLink";
import { DroppedDraftNotice } from "./components/DroppedDraftNotice";
import { StaleBuildNotice } from "./components/StaleBuildNotice";
import { OfflineIndicator } from "./components/OfflineIndicator";
import { UndoRedoKeys } from "./components/UndoRedoKeys";
import { SidebarNav } from "./components/SidebarNav";
import { SidebarPanel } from "./components/SidebarPanel";
import { ThemeToggle } from "./components/ThemeToggle";
import { TodosNavLink } from "./components/TodosNavLink";
import { TopBar } from "./components/TopBar";
import { BlockStampsContext, SidebarContext, TocFloatRoomContext } from "./contexts";
import { DndProvider } from "./dnd/DndContext";
import { FindBar } from "./find/FindBar";
import { normalizeRefTitle } from "./grammar/scan";
import { pagePath, titleFromPathname } from "./paths";
import { BLOCK_STAMPS_STORAGE_KEY, BLOCK_STAMPS_VALUES, SIDEBAR_STORAGE_KEY,
         SIDEBAR_VALUES } from "./prefKeys";
import { PAGE_ROUTE_PREFIX, ROUTES, STATIC_ROUTES,
         type StaticRouteId } from "./routeMeta";
import { SyncProvider } from "./sync/SyncProvider";
import { TodoFeedProvider } from "./todos/TodoFeedProvider";
import { useRouteTitle } from "./useRouteTitle";
import { useStoredToggle } from "./useStoredToggle";
import { CurrentWork } from "./views/CurrentWork";
import { Files } from "./views/Files";
import { Help } from "./views/Help";
import { Journal } from "./views/Journal";
import { PageView } from "./views/PageView";
import { useHistoryScrollRestore } from "./useHistoryScrollRestore";
import { useTocFloatRoom } from "./useTocFloatRoom";
import { Settings } from "./views/Settings";
import { Todos } from "./views/Todos";

interface SidebarEntry {
  id: number; // monotonic: the same title can be stacked twice
  title: RawTitle;
  // The block to scroll to and flash within this panel, e.g. a
  // shift-clicked block ref or assistant asset link.
  uid?: BlockUid;
  // Cleared once the panel has acted on it, so a panel remounted by hiding
  // and re-showing the sidebar never seeds again.
  seed?: SeedTemplateState;
}

function NotFound() {
  return (
    <div className="not-found">
      <h1>Page not found</h1>
      <p>No app route matches this address.</p>
      <Link to={ROUTES.journal}>Go to Daily Notes</Link>
    </div>
  );
}

const VIEWS: Record<StaticRouteId, ComponentType> = {
  journal: Journal,
  currentWork: CurrentWork,
  todos: Todos,
  help: Help,
  files: Files,
  settings: Settings,
};

/** The /page/ URL a title the fold changes (a hand-typed %0A, a double
 * space, an NBSP) folds to, or null when the fold leaves it as it is. */
function foldedPagePath(pathname: string): string | null {
  if (!pathname.startsWith(PAGE_ROUTE_PREFIX)) return null;
  const title = titleFromPathname(pathname);
  const folded = normalizeRefTitle(title);
  return folded === title ? null : pagePath(folded);
}

/** The main pane's routes. */
export function MainRoutes() {
  const { pathname, search, hash } = useLocation();
  const folded = foldedPagePath(pathname);
  if (folded !== null) return <Navigate replace to={`${folded}${search}${hash}`} />;
  // The router's `*` compiles to a `.*` that matches no newline, U+2028 or
  // U+2029, so a title holding one would match no route: the prefix decides.
  if (pathname.startsWith(PAGE_ROUTE_PREFIX)) return <PageView />;
  return (
    <Routes>
      {STATIC_ROUTES.map((r) => (
        <Route key={r.id} path={r.path} element={createElement(VIEWS[r.id])} />
      ))}
      <Route path="*" element={<NotFound />} />
    </Routes>
  );
}

export function App() {
  const [navOpen, setNavOpen] = useState(false);
  const [assistantOpen, setAssistantOpen] = useState(false);
  // Desktop only: the phone breakpoint's hamburger overlay is its own
  // state, and styles.css makes it win whatever this says.
  const [sidebarCollapsed, toggleSidebar] =
    useStoredToggle(SIDEBAR_STORAGE_KEY, SIDEBAR_VALUES, false);
  // One instance, shared through BlockStampsContext: two would not re-render
  // each other, so the TopBar menu label and the stamp column would disagree
  // until the next route change.
  const [stamps, toggleStamps] =
    useStoredToggle(BLOCK_STAMPS_STORAGE_KEY, BLOCK_STAMPS_VALUES, false);
  const blockStampsApi = useMemo(
    () => ({ stamps, toggle: toggleStamps }), [stamps, toggleStamps]);
  const [stack, setStack] = useState<SidebarEntry[]>([]);
  // Session-only, unlike the left nav's persisted collapse: the panel stack
  // itself resets on reload, so a persisted hidden flag would only ever
  // apply to an empty (invisible) sidebar.
  const [sidebarHidden, setSidebarHidden] = useState(false);
  const idRef = useRef(1);
  const appShellRef = useRef<HTMLDivElement>(null);
  const bannerStackRef = useRef<HTMLDivElement>(null);
  const hamburgerRef = useRef<HTMLButtonElement>(null);
  const mainRef = useRef<HTMLElement>(null);
  useHistoryScrollRestore(mainRef, bannerStackRef);
  const navWasOpenRef = useRef(false);
  const navigate = useNavigate();
  useRouteTitle();
  // Governs both whether <aside class="sidebar"> renders (below) and how
  // much room the center pane claims: the two must agree, or the
  // pane would stay narrow next to a sidebar that isn't actually there.
  const rightSidebarOpen = stack.length > 0 && !sidebarHidden;
  const tocFloatRoom = useTocFloatRoom(mainRef, rightSidebarOpen);

  const sidebarApi = useMemo(() => ({
    openInSidebar: (title: RawTitle, uid?: BlockUid, seed?: SeedTemplateState) => {
      const id = idRef.current;
      idRef.current += 1;
      setStack((s) => [{ id, title, uid, seed }, ...s]); // newest on top
      setSidebarHidden(false); // opening while hidden must not be a silent no-op
    },
  }), []);

  useLayoutEffect(() => {
    const shell = appShellRef.current;
    const bannerStack = bannerStackRef.current;
    if (!shell || !bannerStack) return;

    const updateBannerHeight = () => {
      shell.style.setProperty(
        "--app-banner-height",
        `${bannerStack.getBoundingClientRect().height}px`,
      );
    };
    updateBannerHeight();

    if (typeof ResizeObserver === "undefined") {
      return () => shell.style.removeProperty("--app-banner-height");
    }
    const observer = new ResizeObserver(updateBannerHeight);
    observer.observe(bannerStack);
    return () => {
      observer.disconnect();
      shell.style.removeProperty("--app-banner-height");
    };
  }, []);

  // Closing the phone drawer must not leave focus inside it: below 600px the
  // closed nav is visibility:hidden, so a focused link there would strand the
  // keyboard on an invisible element. Hand focus back to the control that
  // opened it. Guarded on the previous state, because every nav
  // link that navigates calls setNavOpen(false) whether or not the drawer was
  // open -- on desktop navOpen is already false and the hamburger is
  // display:none.
  useEffect(() => {
    if (navWasOpenRef.current && !navOpen) hamburgerRef.current?.focus();
    navWasOpenRef.current = navOpen;
  }, [navOpen]);

  // Cmd/Ctrl-U (focus search) lives in SearchBar, next to the input it targets.
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      // Not Ctrl-Cmd-D: macOS reserves that for dictionary lookup and the
      // page never receives the keydown.
      if (e.ctrlKey && e.shiftKey && !e.metaKey && e.key.toLowerCase() === "d") {
        e.preventDefault();
        void navigate("/");
      }
      if ((e.metaKey || e.ctrlKey) && e.key === "/") {
        e.preventDefault();
        setSidebarHidden((h) => !h);
      }
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "j") {
        e.preventDefault();
        setAssistantOpen((o) => !o);
      }
      // Not Cmd-T either: the browser owns that for a new tab. Same Ctrl-Shift
      // family as the daily-notes chord above, hence the same !metaKey guard.
      if (e.ctrlKey && e.shiftKey && !e.metaKey && e.key.toLowerCase() === "t") {
        e.preventDefault();
        toggleStamps();
      }
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, [navigate, toggleStamps]);

  return (
    <SyncProvider>
      <TodoFeedProvider>
      <DndProvider>
        <SidebarContext.Provider value={sidebarApi}>
        <BlockStampsContext.Provider value={blockStampsApi}>
          <div className="app-shell" ref={appShellRef}>
            <div className="app-banner-stack" ref={bannerStackRef}>
              <OfflineIndicator />
              <DroppedDraftNotice />
              <StaleBuildNotice />
              <BackupNotice />
            </div>
            <div className={"app"
              + (sidebarCollapsed ? " nav-collapsed" : "")
              + (rightSidebarOpen ? "" : " no-sidebar")}>
              <UndoRedoKeys />
              <FindBar />
              <ExternalLinkInterceptor />
              <AssistantDock open={assistantOpen} onClose={() => setAssistantOpen(false)} />
              <button className="hamburger" aria-label="menu"
                      ref={hamburgerRef}
                      aria-expanded={navOpen} aria-controls="left-nav"
                      onClick={() => setNavOpen((o) => !o)}>
                <MenuIcon />
              </button>
              <nav id="left-nav"
                   className={"left-nav" + (navOpen ? " open" : "") + (sidebarCollapsed ? " collapsed" : "")}>
                <div className="nav-title">pkm</div>
                {/* "primary": always accent-coloured, unlike the pinned pages
                  * below which are muted until active */}
                <NavRouteLink to={ROUTES.journal} end className="nav-link primary"
                              onNavigate={() => setNavOpen(false)}>
                  Daily Notes
                </NavRouteLink>
                <NavRouteLink to={ROUTES.currentWork} className="nav-link primary"
                              onNavigate={() => setNavOpen(false)}>
                  Current Work
                </NavRouteLink>
                <TodosNavLink onNavigate={() => setNavOpen(false)} />
                <ThemeToggle />
                <SidebarNav onNavigate={() => setNavOpen(false)} />
                {/* "nav-section-start": closes off the pinned pages above with
                  * the same rule that opens them, so they read as the user's
                  * own block rather than running on into these links */}
                <button type="button" className="nav-link primary nav-section-start"
                        onClick={() => {
                          setAssistantOpen(true);
                          setNavOpen(false);
                        }}>
                  Assistant
                </button>
                {/* Below the user-editable favourites, but styled "primary"
                  * like Daily Notes/Current Work/Todos above. */}
                <NavRouteLink to={ROUTES.files} className="nav-link primary"
                              onNavigate={() => setNavOpen(false)}>
                  Files
                </NavRouteLink>
                <NavRouteLink to={ROUTES.settings} className="nav-link primary"
                              onNavigate={() => setNavOpen(false)}>
                  Settings
                </NavRouteLink>
              </nav>
              <div className="content-area">
                <TopBar sidebarCollapsed={sidebarCollapsed} onToggleSidebar={toggleSidebar} />
                <main className="main-pane" ref={mainRef}>
                  <TocFloatRoomContext.Provider value={tocFloatRoom}>
                    <MainRoutes />
                  </TocFloatRoomContext.Provider>
                </main>
              </div>
              {rightSidebarOpen && (
                <aside className="sidebar">
                  {stack.map((entry) => (
                    <SidebarPanel
                      key={entry.id}
                      title={entry.title}
                      uid={entry.uid}
                      seedTemplate={entry.seed !== undefined}
                      onSeedTemplateHandled={() => setStack((s) => s.map((e) =>
                        e.id === entry.id ? { ...e, seed: undefined } : e))}
                      // Without the block it was opened at, which would be
                      // scrolled to again.
                      onMoved={(to) => setStack((s) => s.map((e) =>
                        e.id === entry.id ? { id: e.id, title: to } : e))}
                      onClose={() => setStack((s) => s.filter((e) => e.id !== entry.id))}
                    />
                  ))}
                </aside>
              )}
            </div>
          </div>
        </BlockStampsContext.Provider>
        </SidebarContext.Provider>
      </DndProvider>
      </TodoFeedProvider>
    </SyncProvider>
  );
}
