import { describe, expect, it } from "vitest";
import { isHeld, stepHold, UNHELD, type Hold,
         type HoldEvent } from "./stripHold";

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
