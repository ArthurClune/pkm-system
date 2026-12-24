// pattern: Imperative Shell
// Reads SidebarContext and navigates via react-router's Link/shift-click --
// runtime React context and navigation, not a pure rendering decision.
import type { BlockUid, RawTitle } from "../api/brands";
import { useContext } from "react";
import { Link } from "react-router";
import { SidebarContext } from "../contexts";
import { pagePath } from "../paths";
import { PAGE_TEMPLATES } from "../templates/load";
import { seedTemplateState } from "../templates/pageTemplates";
import { pageNamespace } from "./pageNamespace";

/** With `uid`, the link goes to that block on the page. */
export function PageLink({ title, tag, uid }: {
  title: RawTitle; tag: boolean; uid?: BlockUid;
}) {
  const { openInSidebar } = useContext(SidebarContext);
  return (
    <Link
      to={uid === undefined ? pagePath(title) : `${pagePath(title)}#${uid}`}
      state={seedTemplateState(title, PAGE_TEMPLATES)}
      className={tag ? "tag" : "page-link"}
      // tags are chips with their own colour; only prose links take the
      // per-tree colour (see the data-ns rules in styles.css)
      data-ns={tag ? undefined : pageNamespace(title)}
      onClick={(e) => {
        // Stop the click from bubbling to the enclosing block's
        // click-to-edit handler (EditableBlockTree) — a link click should
        // navigate/open-in-sidebar, never flip the block into edit mode.
        e.stopPropagation();
        if (e.shiftKey) {
          e.preventDefault();
          openInSidebar(title, uid,
                        seedTemplateState(title, PAGE_TEMPLATES));
        }
      }}
    >
      {tag ? `#${title}` : title}
    </Link>
  );
}
