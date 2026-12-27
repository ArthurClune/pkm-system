import { describe, expect, it } from "vitest";
import { runHistory, type Step } from "./historyRun";

const LIST: Step = { t: "list", atOnce: false, todo: 0,
                     asked: { kind: "toggle" } };
const topic = (name: string | null): Step => (
  { t: "list", atOnce: false, todo: 0, asked: { kind: "topic", topic: name } });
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
      LIST, { t: "outline", uploads: false }, LIST, { t: "button", pick: 0 }, { t: "undo" },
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

  it("knows a topic undone in a todo edited since from one changed since",
    async () => {
      const edited = await run(
        topic("Work"), { t: "edit", todo: 0, asked: null }, { t: "undo" },
        { t: "end", as: "sent" });
      expect(edited.problems).toEqual([]);
      expect(edited.reached).toContain("a topic's todo edited since");
      const changed = await run(
        topic("Work"),
        { t: "edit", todo: 0, asked: { kind: "topic", topic: "Home" } },
        { t: "undo" }, { t: "end", as: "sent" });
      expect(changed.problems).toEqual([]);
      expect(changed.reached).toContain("a topic changed since");
      expect(changed.reached).not.toContain("a topic's undo");
    });
});
