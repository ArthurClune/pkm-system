// pattern: Functional Core
// What the page-moves property draws: changes other devices make to the
// pages, and what the one tab reads, pulls and renames between them. Few
// titles and few pages, so that titles and ids are used again.
import * as fc from "fast-check";

/** `to` picks the title. */
export type Step =
  | { readonly t: "make"; readonly to: number; readonly blocks: number }
  /** Onto a title that is taken, a merge. */
  | { readonly t: "rename"; readonly page: number; readonly to: number }
  | { readonly t: "swap"; readonly page: number; readonly other: number }
  | { readonly t: "delete"; readonly page: number }
  | { readonly t: "addBlock"; readonly page: number }
  | { readonly t: "deleteBlock"; readonly block: number }
  | { readonly t: "drag"; readonly block: number; readonly page: number }
  /** The tab opens a page, or reads one it has open again. */
  | { readonly t: "read"; readonly page: number }
  | { readonly t: "renameHere"; readonly view: number; readonly to: number }
  /** One window, of at most `limit` journal rows. */
  | { readonly t: "pull"; readonly limit: number }
  | { readonly t: "catchUp" }
  | { readonly t: "snapshot" };

const pick = fc.nat({ max: 11 });
const to = fc.nat({ max: 4 });

const stepArb: fc.Arbitrary<Step> = fc.oneof(
  { weight: 3, arbitrary: fc.record({ t: fc.constant("make" as const), to,
                                      blocks: fc.nat({ max: 3 }) }) },
  { weight: 5, arbitrary: fc.record({ t: fc.constant("rename" as const), page: pick, to }) },
  { weight: 1, arbitrary: fc.record({ t: fc.constant("swap" as const), page: pick, other: pick }) },
  { weight: 2, arbitrary: fc.record({ t: fc.constant("delete" as const), page: pick }) },
  { weight: 1, arbitrary: fc.record({ t: fc.constant("addBlock" as const), page: pick }) },
  { weight: 1, arbitrary: fc.record({ t: fc.constant("deleteBlock" as const), block: pick }) },
  { weight: 1, arbitrary: fc.record({ t: fc.constant("drag" as const), block: pick, page: pick }) },
  { weight: 5, arbitrary: fc.record({ t: fc.constant("read" as const), page: pick }) },
  { weight: 1, arbitrary: fc.record({ t: fc.constant("renameHere" as const), view: pick, to }) },
  { weight: 5, arbitrary: fc.record({ t: fc.constant("pull" as const),
                                      limit: fc.integer({ min: 1, max: 6 }) }) },
  { weight: 2, arbitrary: fc.constant({ t: "catchUp" } as const) },
  { weight: 1, arbitrary: fc.constant({ t: "snapshot" } as const) },
);

export const stepsArb: fc.Arbitrary<readonly Step[]> =
  fc.array(stepArb, { maxLength: 40, size: "max" });
