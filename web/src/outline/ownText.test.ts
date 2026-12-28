import { expect, it } from "vitest";
import type { BlockOp } from "../api/ops";
import { sha256Hex } from "../replica/sha256";
import { canonicalTitleOf, orderIdxOf, rawTitleOf, uidOf } from "../test-helpers";
import { noteOwnOps, retitled, type OwnBlocks } from "./ownText";

const OAT = rawTitleOf("Oat");

// As pkm.rename and pkm.unlink rewrite the blocks that link to a page.
it.each([
  ["buy [[Oat]] and [[Oat]]", "buy [[New Page]] and [[New Page]]",
   "buy Oat and Oat"],
  ["#Oat and #[[Oat]]", "#[[New Page]] and #[[New Page]]", "Oat and Oat"],
  ["Oat:: x", "New Page:: x", "Oat:: x"],
  ["[[a [[Oat]] b]]", "[[a [[New Page]] b]]", "[[a Oat b]]"],
  ["Oat `[[Oat]]` [[Oats]]", "Oat `[[Oat]]` [[Oats]]",
   "Oat `[[Oat]]` [[Oats]]"],
])("retitled: %s", (text, renamed, unlinked) => {
  expect(retitled(text, OAT, rawTitleOf("New Page"))).toBe(renamed);
  expect(retitled(text, OAT, null)).toBe(unlinked);
});

it("keeps a tag bare when the new title can be one", () => {
  expect(retitled("#Oat", OAT, rawTitleOf("Milk"))).toBe("#Milk");
});

const [TOP, KID] = [uidOf("tuid-top"), uidOf("tuid-kid")];
const put = (uid: typeof KID, text: string,
             parent: typeof KID | null = null): BlockOp =>
  ({ op: "create", uid, text, parent_uid: parent,
     page_title: canonicalTitleOf("Shop"), order_idx: orderIdxOf(0) });
const type = (text: string): BlockOp =>
  ({ op: "update_text", uid: KID, text });
const cut = (uid: typeof KID): BlockOp => ({ op: "delete", uid });
const ownAfter = (...sent: [BlockOp, "edit" | "replay"][]) => {
  const own: OwnBlocks = new Map();
  for (const [op, by] of sent) noteOwnOps(own, [op], by === "edit" ? null : [op]);
  const { gone, restored } = own.get(KID)!;
  return { gone, last: restored?.last };
};

it("goes on from the words typed between two waiting undos of one delete", () => {
  // The block is there by the second, which changes nothing.
  expect(ownAfter([put(KID, "milk"), "edit"], [cut(KID), "edit"],
    [put(KID, "milk"), "replay"], [type("oat milk"), "edit"],
    [put(KID, "milk"), "replay"])).toEqual({ gone: false, last: "oat milk" });
});

it("has a block go with one above it that it knew nothing of", () => {
  expect(ownAfter([put(KID, "milk", TOP), "edit"], [cut(TOP), "edit"]))
    .toEqual({ gone: true, last: undefined });
});

it("does not take a block put under one that is gone to be there", () => {
  expect(ownAfter([put(KID, "milk", TOP), "edit"], [cut(KID), "replay"],
    [cut(TOP), "edit"], [put(KID, "milk", TOP), "replay"]).gone).toBe(true);
});

it("takes the text put back for its own when the block had gone unseen", () => {
  const own: OwnBlocks = new Map();
  const back = [put(KID, "goat milk")];
  noteOwnOps(own, [put(KID, "milk")], null);
  noteOwnOps(own, back, back);
  expect([...own.get(KID)!.restored!.hashes])
    .toContain(sha256Hex("goat milk"));
});

it("goes by the text put back, not one written while the block was gone", () => {
  const own: OwnBlocks = new Map();
  for (const op of [put(KID, "milk"), type("oat milk"), cut(KID), type("tea")]) {
    noteOwnOps(own, [op], null);
  }
  const back = [put(KID, "oat milk")];
  noteOwnOps(own, back, back);
  expect(own.get(KID)!.made!.last).toBe("oat milk");
});
