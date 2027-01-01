// pattern: Imperative Shell
// Loads one page for a sidebar panel through the shared outline page-load
// controller (useOutlinePageLoad, the same one the main pane uses) and
// renders it through EditablePage — the same useOutline machinery, op
// queue, and live websocket sync as the main pane, instead of the old
// one-shot read-only fetch. (EditablePage itself handles the case where
// this title is already open elsewhere in the tab, falling back to
// read-only there.) All that is left here is presentation: the panel's own
// error/loading text and the scoped scroll below. The outline is the
// payload's page title, not the requested one: a sidebar can be opened with
// a title the server stores in another form, and the stored form is what
// keys the outline and what remote ops carry.
//
// An optional uid (a block ref or asset link opened with
// shift-click) is scrolled to and flashed once the page has rendered --
// scoped to this panel's OWN container via containerRef, never a
// document-wide query: the same page can be open in the main window at
// the same time, with its own element carrying that data-uid. A uid inside
// a collapsed subtree is revealed first, as in the main pane: EditablePage
// expands its hiding ancestors and reports when the rows have rendered.
import { useCallback, useRef, useState } from "react";
import type { BlockUid, CanonicalTitle, RawTitle } from "../api/brands";
import { BlockRefProvider } from "./BlockRefProvider";
import { substituteMissingDaily } from "../outline/missingPage";
import { useOutlinePageLoad } from "../outline/useOutlinePageLoad";
import { useScrollFlashTarget } from "../useScrollFlashTarget";
import { EditablePage } from "../views/EditablePage";

export function EditableSidebarPanel({ title, uid, seedTemplate, onSeedTemplateHandled,
                                       onMoved }: {
  title: RawTitle; uid?: BlockUid; seedTemplate?: boolean;
  onSeedTemplateHandled?: () => void;
  onMoved: (to: CanonicalTitle) => void;
}) {
  const { payload, error } =
    useOutlinePageLoad(title, substituteMissingDaily, onMoved);
  const containerRef = useRef<HTMLDivElement>(null);

  const [revealed, setRevealed] = useState(0);
  const onRevealed = useCallback(() => setRevealed((n) => n + 1), []);

  useScrollFlashTarget(uid, payload, { root: containerRef, revealed });

  if (error) return <p className="error">{error}</p>;
  if (!payload) return <p className="loading">Loading…</p>;
  return (
    <div ref={containerRef}>
      <BlockRefProvider seed={payload.block_ref_texts}>
        <EditablePage title={payload.page.title} initial={payload.blocks}
                      reveal={uid} onRevealed={onRevealed}
                      seedTemplate={seedTemplate}
                      onSeedTemplateHandled={onSeedTemplateHandled} />
      </BlockRefProvider>
    </div>
  );
}
