// pattern: Imperative Shell
// What a page's move does to this tab, in one call: from when it returns,
// nothing here names the old title
// (docs/architecture/frontend-editor.md § A page renamed elsewhere).
import type { CanonicalTitle } from "../api/brands";
import type { HearPages } from "../sync/pageMoves";
import { forgetPages, heardWindow, renamedByUser } from "./knownPages";
import { movePages } from "./outlineSessions";

/** Where the changes feed says the server's pages have gone. */
export const hearPages: HearPages = (window) => {
  if (window === null) forgetPages();
  else movePages(heardWindow(window));
};

/** A rename that the user made in this tab, which the feed has yet to tell
 * of. */
export function followRename(from: CanonicalTitle, to: CanonicalTitle,
                             isMerged: boolean): void {
  movePages(renamedByUser(from, to, isMerged));
}
