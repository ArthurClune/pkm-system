import * as fc from "fast-check";
import { expect, it } from "vitest";
import { carryEdit } from "./carryEdit";

const text = fc.array(
  fc.constantFrom("a", "b", "c", "[[x y]]", "{{TODO}}", "", "\u{1F600}"),
  { maxLength: 7 }).map((words) => words.join(" "));

it("two changes to a text come to one text, whichever is carried", async () => {
  await fc.assert(fc.property(text, text, text, (from, mine, other) => {
    const [a, b] = [carryEdit(from, mine, other), carryEdit(from, other, mine)];
    if (mine === from || other === from || mine === other) return;
    expect(a?.text).toBe(b?.text);
  }), { numRuns: 5_000 });
});

it("an edit of a text that nothing else changed is made exactly", async () => {
  await fc.assert(fc.property(text, text, (from, to) => {
    expect(carryEdit(from, to, from)?.text).toBe(to);
  }));
});

it("a caret stays in the text, and in order with the others", async () => {
  await fc.assert(fc.property(text, text, text, (from, to, live) => {
    const carried = carryEdit(from, to, live);
    if (!carried) return;
    const at = Array.from({ length: to.length + 1 }, (_, i) => carried.at(i));
    expect(at).toEqual([...at].sort((x, y) => x - y));
    expect(at.every((o) => o >= 0 && o <= carried.text.length)).toBe(true);
  }), { numRuns: 5_000 });
});
