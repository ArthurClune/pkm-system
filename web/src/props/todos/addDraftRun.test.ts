import { describe, expect, it } from "vitest";
import { REAL, runDraft, type Step } from "./addDraftRun";

const append = (text: string): Step => ({ t: "append", text });
const KEEP: Step = { t: "keep" };

describe("the add line property's runner", () => {
  it("knows kept words that moved from the same words typed again", () => {
    const moved = runDraft([append("enjoy the sun"), KEEP,
      { t: "type", at: 0, over: 0, text: "really " }]);
    expect(moved.problems).toEqual([]);
    expect([...moved.reached]).toEqual(
      ["kept words at the end", "kept words moved"]);
    const again = runDraft([append("enjoy the sun"), KEEP, append(" sun")]);
    expect(again.problems).toEqual([]);
    expect(again.reached).toContain("same words typed again");
  });

  it("sees a × that does not hold", () => {
    const { problems } = runDraft([append("enjoy the sun"), KEEP],
                                  { ...REAL, keepWords: (draft) => draft });
    expect(problems[0]).toMatch(/^kept: .*"enjoy the sun"/);
  });
});
