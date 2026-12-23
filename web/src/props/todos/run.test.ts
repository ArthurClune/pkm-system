import { describe, expect, it } from "vitest";
import type { OpDraw, Step } from "./arbitraries";
import { REAL, runExample, type Reducer } from "./run";

const start = { t: "start" } as const;
const answer = { t: "answer", pick: 0, ok: true } as const;
const edit = (pick: number, mark: "TODO" | "DONE" | null): OpDraw =>
  ({ t: "text", pick, mark, titled: true });
const local = (...ops: OpDraw[]): Step => ({ t: "local", ops, titled: true });
const remote = (...ops: OpDraw[]): Step => ({ t: "remote", ops });

describe("the todo feed property's runner", () => {
  it("reaches a load that read the server before a pending edit", () => {
    const run = runExample({ steps: [
      start, { t: "read", pick: 0 }, local(edit(0, "DONE")), answer,
    ] });
    expect(run.problems).toEqual([]);
    expect(run.reached).toContain("stale load lands over a pending edit");
  });

  it("reaches another device's todo under a plain local edit", () => {
    const run = runExample({ steps: [
      start, answer, local(edit(2, null)), remote(edit(2, "TODO")),
      { t: "tell" }, start, answer, { t: "arrive" }, { t: "ack", pick: 0 },
    ] });
    expect(run.problems).toEqual([]);
    expect(run.reached).toContain("another device's todo under a plain local edit");
  });

  it("reaches a newer edit reported delivered before an older one", () => {
    const run = runExample({ steps: [
      start, answer, local(edit(0, "TODO")), local(edit(0, "DONE")),
      { t: "arrive" }, { t: "arrive" }, { t: "ack", pick: 1 }, start, answer,
    ] });
    expect(run.problems).toEqual([]);
    expect(run.reached).toContain("newer text reported before older");
  });

  it("reaches an undone delete of a block an older edit listed again", () => {
    const run = runExample({ steps: [
      start, answer, remote(edit(0, "TODO")), local({ t: "delete", pick: 0 }),
      { t: "arrive" }, { t: "ack", pick: 0 }, { t: "tell" },
      local({ t: "again", pick: 0, mark: "TODO" }),
    ] });
    expect(run.problems).toEqual([]);
    expect(run.reached).toContain("deleted block made again");
    expect(run.reached).toContain("listed block made again");
  });

  it("sees a tick undone when an answer forgets it", () => {
    const forgets: Reducer = (state, event) => event.type === "loaded"
      ? REAL({ ...state, pending: [] }, event) : REAL(state, event);
    const run = runExample({ steps: [
      start, local(edit(0, "DONE")), answer,
    ] }, forgets);
    expect(run.at).toBe(2);
    expect(run.problems[0]).toMatch(/^local-text: tuid-a shows \{\{TODO\}\} a/);
  });
});
