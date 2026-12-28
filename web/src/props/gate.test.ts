// @vitest-environment node
// What each way a run can end is reported as. The gate reads fast-check's
// run details to tell a finding from a run the time limit cut off, so these
// drive the real runner with small limits instead of made-up details.
import * as fc from "fast-check";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { assertMutantCaught, checkGateProperty, type GateProperty, type MutantCase } from "./gate";
import { type Tally } from "./reach";

beforeEach(() => {
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  vi.spyOn(console, "log").mockImplementation(() => undefined);
});

const never = (): Promise<void> => new Promise(() => undefined);
const pause = (ms: number): Promise<void> =>
  new Promise((resolve) => { setTimeout(resolve, ms); });

const gate = (over: Partial<GateProperty<[number]>>): GateProperty<[number]> => ({
  suite: "demo property", file: "demo", arbs: [fc.integer({ min: 0, max: 1000 })],
  predicate: () => Promise.resolve(), numRuns: 50, limitMs: 20_000,
  show: ([n]) => `counterexample: ${n}`, ...over,
} as GateProperty<[number]>);

/** The text the gate fails with. */
async function failure(run: Promise<unknown>): Promise<string> {
  try {
    await run;
  } catch (error: unknown) {
    return error instanceof Error ? error.message : String(error);
  }
  throw new Error("the gate passed");
}

describe("checkGateProperty", () => {
  it("passes a property that holds, giving its predicate the drawn values alone",
     async () => {
    const arity = new Set<number>();
    const tally: Tally = new Map([["left over", 3]]);
    const details = await checkGateProperty(gate({
      predicate: (...args) => { arity.add(args.length); return Promise.resolve(); },
      tally, reach: { per: "examples", floors: { examples: 0.5 } },
    }));
    expect(details.numRuns).toBe(50);
    expect([...arity]).toEqual([1]);
    expect(tally).toEqual(new Map([["examples", 50]]));
  });

  it("reports a finding shrunk, with the line that replays it", async () => {
    const text = await failure(checkGateProperty(gate({
      predicate: async (n) => { if (n > 10) throw new Error(`too big: ${n}`); },
    })));
    expect(text).toMatch(/^demo property failed after \d+ runs and \d+ shrinks\n/);
    expect(text).toContain("counterexample: 11\nerror: too big: 11\n");
    expect(text).toMatch(/replay: proptest\/check\.sh web --seed -?\d+ --path '[\d:]+' --file demo$/);
  });

  it("reports a limit reached mid-run as a budget problem", async () => {
    const text = await failure(checkGateProperty(gate({
      predicate: () => pause(5), numRuns: 100_000, limitMs: 60,
    })));
    expect(text).toMatch(/ran out of its time budget after [1-9]\d* of 100000 runs/);
  });

  it("reports a limit reached inside the first example as a budget problem",
     async () => {
    const settle = vi.fn(() => Promise.resolve());
    const text = await failure(checkGateProperty(gate({
      predicate: never, limitMs: 30, settle })));
    expect(text).toContain("ran out of its time budget after 0 of 50 runs");
    expect(settle).toHaveBeenCalledOnce();
  });

  it("reports a failure whose shrinking the limit cut off as a finding",
     async () => {
    let failed = false;
    const text = await failure(checkGateProperty(gate({
      predicate: async (n) => {
        if (failed) return never();
        if (n > 10) { failed = true; throw new Error("too big"); }
      },
      limitMs: 200,
    })));
    expect(text).toContain("shrinking cut off at the time limit");
    expect(text).toMatch(/counterexample: \d+\nerror: too big/);
    expect(text).not.toContain("budget");
  });

  it("does not blame the budget when the examples were all skipped", async () => {
    const text = await failure(checkGateProperty(gate({
      predicate: async () => { fc.pre(false); } })));
    expect(text).toContain("demo property failed after 0 runs");
    expect(text).toContain("counterexample: none");
    expect(text).not.toMatch(/budget|time limit/);
  });

  it("fails a passing run that misses a reach floor", async () => {
    const text = await failure(checkGateProperty(gate({
      tally: new Map(), reach: { per: "examples", floors: { rare: 0 } } })));
    expect(text).toContain("rare: 0 of 50 examples, under the floor 0");
  });
});

describe("assertMutantCaught", () => {
  const run = (problems: (n: number) => Promise<readonly string[]>,
               over: { mutant?: Partial<MutantCase>; limitMs?: number } = {}): Promise<void> =>
    assertMutantCaught<[number], MutantCase>({
      arbs: [fc.integer({ min: 0, max: 1000 })],
      problems: (_mutant, n) => problems(n), numRuns: 50, limitMs: over.limitMs ?? 20_000,
    }, "a mutant", { catches: ["rule"], ...over.mutant });

  it("passes a problem line that names the rule, and disarms", async () => {
    const order: string[] = [];
    await run(() => Promise.resolve(["rule: broken"]), { mutant: {
      arm: () => { order.push("arm"); }, disarm: () => { order.push("disarm"); } } });
    expect(order).toEqual(["arm", "disarm"]);
  });

  it("fails a mutant that survives", async () => {
    expect(await failure(run(() => Promise.resolve([]))))
      .toContain("mutant survived 50 runs (seed");
  });

  it("says when the time limit cut the run short", async () => {
    expect(await failure(run(() => pause(5).then(() => []), { limitMs: 40 })))
      .toMatch(/mutant survived \d+ runs \(cut off by the 0\.04s time limit/);
  });

  it("fails a mutant only another rule saw, showing what that rule said",
     async () => {
    const text = await failure(run(() => Promise.resolve(["other: broken"])));
    expect(text).toContain("mutant caught, but not by rule");
    expect(text).toContain("survived 50 runs");
    expect(text).toContain("other: broken");
  });

  it("goes on past an example only another rule saw, to one the rule sees",
     async () => {
    let examples = 0;
    await run(() => Promise.resolve(++examples < 5 ? ["other: broken"] : ["rule: broken"]));
    expect(examples).toBe(5);
  });

  it("fails a mutant that only crashed", async () => {
    expect(await failure(run(() => Promise.reject(new Error("boom")))))
      .toMatch(/caught by a thrown error, not a property report .*boom/);
  });

  it("fails a mutant whose first example outlasts the limit as surviving",
     async () => {
    expect(await failure(run(() => new Promise(() => undefined), { limitMs: 30 })))
      .toContain("mutant survived 0 runs (cut off by the 0.03s time limit");
  });
});
