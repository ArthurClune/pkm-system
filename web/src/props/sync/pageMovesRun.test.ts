import { describe, expect, it } from "vitest";
import type { Step } from "./pageMovesArbitraries";
import { REAL, runSteps } from "./pageMovesRun";

const opened: readonly Step[] = [
  { t: "make", to: 0, blocks: 2 }, { t: "make", to: 1, blocks: 1 },
  { t: "read", page: 0 }, { t: "read", page: 1 }, { t: "catchUp" }];

describe("the page moves property's runner", () => {
  it("reaches two open pages that swap titles", () => {
    const run = runSteps([...opened, { t: "swap", page: 0, other: 1 }]);
    expect(run.problems).toEqual([]);
    expect(run.reached).toContain("swap");
  });

  it("reaches a merge that a window's end cuts in two", () => {
    const run = runSteps([...opened, { t: "rename", page: 0, to: 1 },
                          { t: "pull", limit: 1 }, { t: "pull", limit: 1 }]);
    expect(run.problems).toEqual([]);
    expect(run.reached).toContain("merge followed");
  });

  it("sees a tab that goes to a page given the id of a deleted one", () => {
    const steps: Step[] = [
      { t: "make", to: 0, blocks: 1 }, { t: "read", page: 0 }, { t: "catchUp" },
      { t: "delete", page: 0 }, { t: "make", to: 2, blocks: 0 }];
    expect(runSteps(steps).problems).toEqual([]);
    expect(runSteps(steps).reached).toContain("a page's id is another's");
    const byId = runSteps(steps, {
      ...REAL,
      note: (known, page, blocks) =>
        REAL.note(known, { ...page, created_at: 0 }, blocks),
      fold: (known, window) => REAL.fold(known, {
        ...window, pages: window.pages.map((p) => ({ ...p, created_at: 0 })) }),
    });
    expect(byId.problems).toEqual(["gone: a page that is gone is now C (the end)"]);
  });
});
