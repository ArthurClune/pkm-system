// pattern: Imperative Shell
import { useCallback, useContext, useEffect, useRef, useState } from "react";
import { useLocation, useNavigate } from "react-router";
import type { CanonicalTitle } from "../api/brands";
import { BacklinksSection } from "../components/BacklinksSection";
import { BlockRefProvider } from "../components/BlockRefProvider";
import { PageTitle } from "../components/PageTitle";
import { UnlinkedSection } from "../components/UnlinkedSection";
import { BlockStampsContext } from "../contexts";
import { parseBlockUid } from "../ids";
import { pagePath, titleFromPathname } from "../paths";
import { useResync } from "../sync/SyncProvider";
import { substituteMissingDaily } from "../outline/missingPage";
import { useOutlinePageLoad } from "../outline/useOutlinePageLoad";
import { PageDueStrip } from "../todos/DueStrip";
import { stripNote } from "../todos/openTodos";
import { useTodoFeedRefresh } from "../todos/TodoFeedProvider";
import { keepScroll, useRestoresHistoryScroll } from "../useHistoryScrollRestore";
import { useScrollFlashTarget } from "../useScrollFlashTarget";
import { useToday } from "../useToday";
import { wantsTemplateSeed } from "../templates/pageTemplates";
import { EditablePage } from "./EditablePage";

export function PageView() {
  const location = useLocation();
  const { pathname, search, hash, key } = location;
  const seedState: unknown = location.state;
  const navigate = useNavigate();
  const title = titleFromPathname(pathname);
  // In place of the old address, which Back would find nothing under.
  const follow = useCallback((to: CanonicalTitle) => {
    // A link just followed is in the address before it is on screen.
    if (titleFromPathname(window.location.pathname) !== title) return;
    void navigate(pagePath(to) + hash, { replace: true, state: keepScroll() });
  }, [navigate, hash, title]);
  const { payload, error, movedTo, reload } =
    useOutlinePageLoad(title, substituteMissingDaily, follow);
  const titleRef = useRef<HTMLHeadingElement>(null);
  // The page's own title once it is there: the address may spell it otherwise.
  const page = payload?.page.title ?? title;
  // For the due strip. After the page's own read, which goes out first.
  useTodoFeedRefresh(
    { done: false, skip: stripNote(page, useToday()) === null, page });
  const [linkedRefreshGeneration, setLinkedRefreshGeneration] = useState(0);
  const { stamps } = useContext(BlockStampsContext);

  const onLinked = useCallback(() => {
    setLinkedRefreshGeneration((generation) => generation + 1);
  }, []);
  useResync(reload); // rejected batch or reconnect: guarded authoritative read
  useEffect(() => { document.title = `${title} — pkm`; }, [title]);

  // A block ref navigated here with the target uid as the hash:
  // once the payload has rendered, scroll to that block and flash it. A bare
  // "#", a malformed hash, or a uid not on the page is a no-op inside the
  // hook. A uid inside a collapsed subtree is revealed first: EditablePage
  // expands its hiding ancestors and reports when the rows have rendered,
  // which re-runs the hook. The location key makes a repeat click on the
  // same link jump again. Back or forward to an entry the reader scrolled
  // leaves the block alone: the offset they left it at is restored instead.
  const restoresScroll = useRestoresHistoryScroll();
  const target = hash.length > 1 && !restoresScroll ? parseBlockUid(hash.slice(1)) : null;
  const [revealed, setRevealed] = useState(0);
  const onRevealed = useCallback(() => setRevealed((n) => n + 1), []);
  useScrollFlashTarget(target, payload, { navigation: key, revealed });
  // Replacing the entry without its state is what stops a reload or a later
  // back/forward to it from seeding again.
  const dropSeedMarker = useCallback(() => {
    void navigate({ pathname, search, hash }, { replace: true });
  }, [navigate, pathname, search, hash]);

  if (error) return <p className="error">Could not load "{title}": {error}</p>;
  if (!payload) return <p className="loading">Loading…</p>;
  return (
    <BlockRefProvider seed={payload.block_ref_texts}>
      <article className="page">
        <PageTitle title={movedTo ?? payload.page.title} headingRef={titleRef} />
        {/* keyed, so that a notice does not go along to another day */}
        <PageDueStrip key={`due-${payload.page.title}`}
                      title={payload.page.title} titleRef={titleRef} />
        <EditablePage key={payload.page.title} title={payload.page.title}
                      initial={payload.blocks} stamps={stamps}
                      refCounts={payload.block_ref_counts}
                      reveal={target} revealNavigation={key}
                      onRevealed={onRevealed}
                      seedTemplate={wantsTemplateSeed(seedState)}
                      onSeedTemplateHandled={dropSeedMarker} floatToc />
      </article>
      <BacklinksSection
        key={`bl-${title}`}
        title={payload.page.title}
        initial={payload.backlinks}
        refreshGeneration={linkedRefreshGeneration}
      />
      <UnlinkedSection
        key={`ul-${title}`}
        title={payload.page.title}
        onLinked={onLinked}
      />
    </BlockRefProvider>
  );
}
