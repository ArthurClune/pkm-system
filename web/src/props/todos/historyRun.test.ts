import { describe, expect, it } from "vitest";
import { runHistory, type Step } from "./historyRun";

const LIST: Step = { t: "list", atOnce: false };
const kept: Step = { t: "end", as: "kept" };
const run = (...steps: Step[]) => runHistory({ steps, last: "undo" });

describe("the undo history property's runner", () => {
  it("knows two undos put back one after the other", async () => {
    const { problems, reached } = await run(
      LIST, LIST, { t: "undo" }, { t: "undo" }, kept, kept);
    expect(problems).toEqual([]);
    expect(reached).toContain("kept with another out");
  });

  it("knows an outline's edit between two of the list's", async () => {
    const { problems, reached } = await run(
      LIST, { t: "outline" }, LIST, { t: "button", pick: 0 }, { t: "undo" },
      { t: "undo" }, kept, { t: "end", as: "sent" }, { t: "redo" });
    expect(problems).toEqual([]);
    expect(reached).toContain("an Undo that is not the newest");
  });

  it("knows a redo put back after a new change", async () => {
    const { problems, reached } = await run(
      LIST, { t: "undo" }, { t: "end", as: "sent" }, { t: "redo" }, LIST,
      kept, { t: "redo" });
    expect(problems).toEqual([]);
    expect(reached).toContain("a kept redo");
  });
});
