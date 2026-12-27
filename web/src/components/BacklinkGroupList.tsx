// pattern: Imperative Shell
// The one renderer for backlink-group markup: BacklinksSection
// and the block-reference popover both render through here — same
// precedent as JournalDayReferences reusing BacklinksSection rather than
// growing a second renderer.
import { Fragment } from "react";
import type { BlockUid, CanonicalTitle } from "../api/brands";
import { InertMediaContext } from "../contexts";
import { tokenizeBlock } from "../grammar/tokenize";
import type { AssetRefGroup, ShownBacklinkGroup } from "./groups";
import { InlineSegments } from "./InlineSegments";
import { PageLink } from "./PageLink";
import { SourceText } from "./SourceText";

// page_id only exists on real backlink groups; asset ref groups have none
// (see AssetRefGroup), so page_title -- unique within either list -- is the
// one key both shapes can supply.
function groupKey(g: ShownBacklinkGroup | AssetRefGroup): string | number {
  return "page_id" in g ? g.page_id : g.page_title;
}

export function BacklinkGroupList({ groups, onNavigate }: {
  groups: (ShownBacklinkGroup | AssetRefGroup)[];
  /** When set, each item becomes a navigation target (the popover);
   * without it, items render inertly (the backlinks section, where
   * navigation lives on the inline links themselves). */
  onNavigate?: (pageTitle: CanonicalTitle, uid: BlockUid) => void;
}) {
  const list = (
    <>
      {groups.map((g) => (
        <div className="backlink-group" key={groupKey(g)}>
          <h3 className="group-title"><PageLink title={g.page_title} tag={false} /></h3>
          {g.items.map((item) => (
            <div className={"backlink-item" + (onNavigate ? " navigable" : "")}
                 key={item.uid}
                 role={onNavigate ? "link" : undefined}
                 tabIndex={onNavigate ? 0 : undefined}
                 onClick={onNavigate ? (e) => {
                   // leave clicks on nested anchors/refs to their own handlers
                   if ((e.target as Element).closest("a, .block-ref")) return;
                   onNavigate(g.page_title, item.uid);
                 } : undefined}
                 onKeyDown={onNavigate ? (e) => {
                   if (e.key === "Enter" && e.target === e.currentTarget) {
                     e.preventDefault();
                     onNavigate(g.page_title, item.uid);
                   }
                 } : undefined}>
              {item.crumbs.length > 0 && (
                <div className="breadcrumbs">
                  {item.crumbs.map((crumb, i) => (
                    <Fragment key={i}>
                      {i > 0 && " › "}<SourceText text={crumb} />
                    </Fragment>
                  ))}
                </div>
              )}
              <div className="backlink-text">
                <InlineSegments segments={tokenizeBlock(item.text)} />
              </div>
            </div>
          ))}
        </div>
      ))}
    </>
  );
  // A navigable row's whole surface is the click target, so embedded media
  // must not take the click for itself.
  return onNavigate
    ? <InertMediaContext.Provider value={true}>{list}</InertMediaContext.Provider>
    : list;
}
