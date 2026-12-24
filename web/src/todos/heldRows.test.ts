import { describe, expect, it } from "vitest";
import { canonicalTitleOf, uidOf } from "../test-mint";
import { isHeld, NOTHING_SHOWN, stepHold, stripView, UNHELD, type Hold,
         type HoldEvent, type StripView } from "./heldRows";
import type { TodoEntry } from "./sections";

const entry = (tag: string, text = tag): TodoEntry => ({
  uid: uidOf(`tuid-${tag}`), text, page_title: canonicalTitleOf("Alpha"),
  created_at: null, updated_at: null,
});
const [a, b, c] = ["a", "b", "c"].map((tag) => entry(tag));

describe("stripView", () => {
  const view = (...rows: TodoEntry[]): StripView => ({ rows, failed: false });
  const failed: StripView = { rows: [], failed: true };

  it("is what is due now, with nothing held", () => {
    expect(stripView({ held: false, shown: view(a), now: view(c, b),
                       entries: [] })).toEqual(view(c, b));
    expect(stripView({ held: false, shown: view(a), now: failed,
                       entries: [] })).toEqual(failed);
  });

  it("held, lists the same rows in the same order, as they now read", () => {
    const longer = entry("a", "a and more");
    expect(stripView({ held: true, shown: view(a, b), now: view(c, longer),
                       entries: [c, longer] })).toEqual(view(longer, b));
  });

  it("held, neither appears nor fails", () => {
    for (const now of [view(a), failed]) {
      expect(stripView({ held: true, shown: NOTHING_SHOWN, now,
                         entries: [a] })).toEqual(NOTHING_SHOWN);
    }
    expect(stripView({ held: true, shown: failed, now: view(a),
                       entries: [a] })).toEqual(failed);
  });
});

describe("stepHold", () => {
  const after = (...events: HoldEvent[]): Hold =>
    events.reduce(stepHold, UNHELD);
  const settle = (editing: boolean): HoldEvent => ({ t: "settle", editing });

  it("holds from the editor's focus until the focus settles elsewhere", () => {
    expect(isHeld(UNHELD)).toBe(false);
    expect(isHeld(after({ t: "edit" }))).toBe(true);
    expect(isHeld(after({ t: "edit" }, settle(true)))).toBe(true);
    expect(isHeld(after({ t: "edit" }, settle(false)))).toBe(false);
  });

  it("holds through a press, and past its end until that settles", () => {
    expect(isHeld(after({ t: "down" }, settle(false)))).toBe(true);
    expect(isHeld(after({ t: "down" }, { t: "end" }))).toBe(true);
    expect(isHeld(after({ t: "down" }, { t: "end" }, settle(false))))
      .toBe(false);
  });

  it("a press that follows another's end is a new one", () => {
    expect(isHeld(after({ t: "down" }, { t: "end" }, { t: "down" },
                        settle(false)))).toBe(true);
  });

  it("an end with no press changes nothing", () => {
    expect(after({ t: "end" })).toBe(UNHELD);
  });
});
