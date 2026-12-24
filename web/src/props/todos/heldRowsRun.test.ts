import { describe, expect, it } from "vitest";
import { REAL, runHeld, type Example, type Mark,
         type Step } from "./heldRowsRun";

const DUE: Mark = { m: "due", state: "TODO", day: 0 };
const today = (start: Example["start"], ...steps: Step[]): Example =>
  ({ later: false, start, marks: [DUE, DUE, DUE], steps });
const focus: Step = { t: "focus", pick: 1 };

describe("the due strip property's runner", () => {
  it("knows a row kept through a press whose release is lost", () => {
    const { problems, reached } = runHeld(today(
      "ready", focus, { t: "down" }, { t: "leave" }, { t: "tick" },
      { t: "edit", pick: 1, mark: { m: "gone" } }, { t: "up", lost: true },
      { t: "mouse" }, { t: "tick" }));
    expect(problems).toEqual([]);
    expect(reached).toContain("held by a press alone");
    expect(reached).toContain("release lost");
  });

  it("sees a late answer and late rows let in", () => {
    const { problems, reached } = runHeld(
      today("loading", focus, { t: "answer" }, { t: "chunk" }));
    expect(problems).toEqual([]);
    expect(reached).toContain("a late chunk waits");
    expect(runHeld(today("loading", focus, { t: "chunk" }, { t: "answer" }),
                   { ...REAL, heldRows: ({ due }) => due }).problems[0])
      .toMatch(/^frozen: a row came/);
  });

  it("sees a drag that is let go of as it begins", () => {
    const { problems, reached } = runHeld(today("ready", { t: "drag" },
      { t: "tick" }, { t: "delete", pick: 0 }, { t: "end", by: "dragend" }));
    expect(problems).toEqual([]);
    expect(reached).toContain("held by a drag alone");
    expect(runHeld(today("ready", { t: "drag" }, { t: "tick" }), {
      ...REAL, pressSign: (e) =>
        e.type === "pointercancel" ? "end" : REAL.pressSign(e),
    }).problems[0]).toMatch(/^early/);
  });

  it("sees a press that never ends", () => {
    const { problems } = runHeld(
      today("ready", { t: "down" }, { t: "up", lost: false }, { t: "tick" }),
      { ...REAL, stepHold: (hold, event) =>
        event.t === "end" ? hold : REAL.stepHold(hold, event) });
    expect(problems[0]).toMatch(/^stuck/);
  });
});
