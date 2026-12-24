import { expect, it } from "vitest";
import { canonicalTitleOf, uidOf } from "../test-mint";
import { heldRows } from "./heldRows";
import type { TodoEntry } from "./sections";

const entry = (tag: string, text = tag): TodoEntry => ({
  uid: uidOf(`tuid-${tag}`), text, page_title: canonicalTitleOf("Alpha"),
  created_at: null, updated_at: null,
});
const [a, b, c] = ["a", "b", "c"].map((tag) => entry(tag));

it("not held, are what is due", () => {
  expect(heldRows({ held: false, shown: [a], due: [c, b],
                    entries: [b, c] })).toEqual([c, b]);
});

it("held, are the same in the same order, as they now read", () => {
  const longer = entry("a", "a and more");
  expect(heldRows({ held: true, shown: [a, b], due: [c, longer],
                    entries: [c, longer] })).toEqual([longer, b]);
  expect(heldRows({ held: true, shown: [], due: [a], entries: [a] }))
    .toEqual([]);
});
