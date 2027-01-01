// pattern: Imperative Shell
// This tab's one record of the pages it has read (sync/pageMoves.ts), and the
// moves it has made by it. What may be used long after it was made, as an
// undo or an upload, keeps a mark of when, and asks for its title since: the
// title may have been given to another page by then.
import type { BlockUid, CanonicalTitle, RawTitle } from "../api/brands";
import type { BlockOp } from "../api/ops";
import type { BlockNode, PagePayload } from "../api/payloads";
import { dateForTitle } from "../replica/daily";
import { foldWindow, NO_PAGES, notePage, renamedHere, type KnownPages,
         type PageMove, type PageWindow } from "../sync/pageMoves";
import { isStandIn } from "./missingPage";
import { retitle, retitleOps, type Moves } from "./retitle";

let known: KnownPages = NO_PAGES;
let made: Moves[] = [];

export type MoveMark = number;
export const moveMark = (): MoveMark => made.length;

export const titleSince = <T extends RawTitle>(
  title: T, since: MoveMark,
): T | CanonicalTitle =>
  made.slice(since).reduce<T | CanonicalTitle>(retitle, title);

export const opsSince = (ops: BlockOp[], since: MoveMark): BlockOp[] =>
  made.slice(since).reduce(retitleOps, ops);

const uidsOf = (blocks: readonly BlockNode[]): BlockUid[] =>
  blocks.flatMap(({ uid, children }) => [uid, ...uidsOf(children)]);

export function noteRead(payload: PagePayload): void {
  if (isStandIn(payload)) return;
  known = notePage(known, payload.page, uidsOf(payload.blocks));
}

function told(next: { known: KnownPages; moves: PageMove[] }): Moves {
  known = next.known;
  // A day's page cannot be renamed: one whose blocks all went elsewhere
  // before it was deleted is a day with nothing on it.
  const moves = next.moves.filter(({ from }) => dateForTitle(from) === null);
  if (moves.length > 0) made.push(moves);
  return moves;
}

export const heardWindow = (window: PageWindow): Moves =>
  told(foldWindow(known, window));

export const renamedByUser = (from: CanonicalTitle, to: CanonicalTitle,
                              isMerged: boolean): Moves =>
  told(renamedHere(known, from, to, isMerged));

export function forgetPages(): void {
  known = NO_PAGES;
}

/** Only for tests. */
export function resetKnownPages(): void {
  known = NO_PAGES;
  made = [];
}
