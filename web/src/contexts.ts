// pattern: Imperative Shell
// React context objects: createContext() is a runtime React call (the
// context identity itself is instantiated at module load), and every
// context here exists purely to carry mutable app state/callbacks across
// the tree -- there's no pure decision to extract.
import { createContext, type EffectCallback } from "react";
import type { BlockUid, IsoDate, RawTitle } from "./api/brands";
import type { SeedTemplateState } from "./templates/pageTemplates";
import type { BlockNode, BlockRefText } from "./api/payloads";
import { createBlockRefStore } from "./components/blockRefStore";

export interface SidebarApi {
  /** uid, when given, is the block to scroll to and flash once the panel's
   * page has rendered -- scoped to that panel's own container,
   * never a document-wide lookup (the same page may be open in the main
   * window at the same time). `seed` asks the panel to seed the page's
   * template on arrival, as a followed link does in the main view. */
  openInSidebar: (title: RawTitle, uid?: BlockUid, seed?: SeedTemplateState) => void;
}

export const SidebarContext = createContext<SidebarApi>({
  openInSidebar: () => undefined,
});

/** uid -> resolved text of ((uid)) block refs that came with a payload: a
 * page's own `block_ref_texts`, plus whatever a nested BacklinksSection
 * overlays on top. Authoritative, so it wins over anything fetched later;
 * it changes only when a payload does, which is why on-demand fetches go to
 * BlockRefStoreContext instead of into this value. */
export const BlockRefContext = createContext<Record<string, BlockRefText>>({});

/** The enclosing BlockRefProvider's store of on-demand-fetched texts, read
 * per uid through `useBlockRefText`. The default store stays empty: with no
 * provider above, nothing ever resolves into it. */
export const BlockRefStoreContext = createContext(createBlockRefStore());

/** Ask the enclosing BlockRefProvider to fetch a uid missing from the map
 * (a ref pasted after the payload loaded). No-op default keeps plain
 * BlockRefContext render sites (and their tests) working unchanged. */
export const BlockRefRequestContext =
  createContext<(uid: BlockUid) => void>(() => undefined);

/** Present only in the editable outline and a todo list's rows, while editing
 * is allowed: lets deep segment renders (a todo's checkbox and due chip, a
 * query's Save) reach the block's edit handlers. A surface that renders other
 * blocks' text inside a block (query results) provides null below itself, so
 * their segments never act on the host. */
export interface BlockEditApi {
  toggleTodo: () => void;
  /** Sets or clears the due date on the block's live text, which can be newer
   * than `text`. */
  setDue: (due: IsoDate | null) => void;
  /** The host block's text as stored, quote prefix included. */
  text: string;
  /** False when nothing was written (see OutlineHandlers.onSetText). */
  setText: (next: string) => boolean;
  /** Open the host block's own text editor. */
  editAsText: () => void;
}

export const BlockEditContext = createContext<BlockEditApi | null>(null);

/** Runs as a PopoverButton's popover opens, and what it returns as that
 * closes. Published by the Todos page (TodosPage.tsx), whose rows stay where
 * they are in between. */
export const PopoverOpenContext =
  createContext<EffectCallback>(() => undefined);

/** Whether main-pane pages render the block-stamp margin column,
 * plus the toggle TopBar's page menu drives. One provider in App.tsx so the
 * menu item's label and PageView's column always agree. */
export interface BlockStampsApi {
  stamps: boolean;
  toggle: () => void;
}

export const BlockStampsContext = createContext<BlockStampsApi>({
  stamps: false,
  toggle: () => undefined,
});

/** The blocks of the whole tree a row belongs to, published by
 * EditableBlockTree. A {{toc}} block has to see beyond its own
 * node to list the page's headings, and rows are memoised on their own node
 * alone; ONLY the toc branch reads this, so no other row re-renders when a
 * distant block changes. Empty by default: a render site with no provider
 * above (a bare row in a test) simply has no tree to walk. */
export const RootBlocksContext = createContext<BlockNode[]>([]);

/** True while the main pane has room for a floating toc and the right
 * sidebar is closed (useTocFloatRoom, provided by App around the main
 * routes). Only an EditablePage with `floatToc` reads it. */
export const TocFloatRoomContext = createContext(false);

/** The toc block whose list is floating beside the page, published by
 * EditablePage. Only TocBlock reads it, for the reason RootBlocksContext
 * gives: the rows' memo stays intact. */
export const FloatingTocContext = createContext<BlockUid | null>(null);

/** True inside popover rows whose whole row is a navigation target:
 * embedded media renders inert — no expand trigger — so a
 * click anywhere in the row navigates instead of expanding. */
export const InertMediaContext = createContext(false);

/** Set by a table cell or query card (cellMediaCore.ts). In a query
 * table or card, media renders as a CellMediaLabel and a line label goes to
 * `uid` on `page`. In a plain table that line is the cell itself, so code,
 * sources and links render in the cell instead. */
export type CellMediaTarget =
  | { table: "plain" }
  | { table: "query"; page: RawTitle; uid: BlockUid };
export const CellMediaContext = createContext<CellMediaTarget | null>(null);

/** True under text a third party or the model may have written (assistant
 * replies): media that would fetch on render waits for a click instead. */
export const UntrustedContentContext = createContext(false);
