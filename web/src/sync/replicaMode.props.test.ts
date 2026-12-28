// The replica's mode and its retry, driven by drawn events and checked
// against a model of contracts/sync-recovery.md § Replica mode. The model
// answers each question from the events so far, never from a state it steps.
// Invariants:
//   reports   exactly the modes the contract names are reported, in order
//   mode      the mode held is the last one reported
//   retry     a retry is armed, cancelled and timed as the contract says, and
//             never while one is armed
//   started   true from the first start that succeeds
import * as fc from "fast-check";
import { expect, test } from "vitest";
import { runDetails } from "../props/runDetails";
import { createReplicaMode, RETRY_MAX_MS, STALL_AFTER_FAILURES,
         transitionReplicaMode, type ReplicaModeEvent,
         type ReplicaState } from "./replicaMode";

const BASE = 1000;

const failedArb = fc.record({
  type: fc.constant("failed" as const),
  error: fc.constantFrom("a", "b"),
  counts: fc.oneof({ weight: 3, arbitrary: fc.constant(true) },
                   { weight: 1, arbitrary: fc.constant(false) }),
  offline: fc.oneof({ weight: 1, arbitrary: fc.constant(true) },
                    { weight: 3, arbitrary: fc.constant(false) }),
});
const eventArb: fc.Arbitrary<ReplicaModeEvent> = fc.oneof(
  { weight: 10, arbitrary: failedArb },
  { weight: 8, arbitrary: fc.constant({ type: "retry-fired" as const }) },
  { weight: 2, arbitrary: fc.constantFrom<ReplicaModeEvent>(
    { type: "started" }, { type: "pass-succeeded" },
    { type: "recovery-failed", error: "r" }) },
  { weight: 1, arbitrary: fc.constantFrom<ReplicaModeEvent>(
    { type: "gone", error: "g" }, { type: "stop" }) },
);

const succeeds = (e: ReplicaModeEvent): boolean =>
  e.type === "started" || e.type === "pass-succeeded";

/** What the contract has `past`'s last event report, `shown` being the mode
 * reported before it. */
function reportOf(past: readonly ReplicaModeEvent[],
                  shown: ReplicaState["mode"]): ReplicaState | null {
  const e = past[past.length - 1];
  if (past.slice(0, -1).some((p) => p.type === "gone")) return null;
  switch (e.type) {
    case "gone": return { mode: "no-replica", error: e.error };
    case "recovery-failed": return { mode: "recovery-failed", error: e.error };
    case "started": return { mode: "ready" };
    case "pass-succeeded":
      return shown === "stalled" || shown === "recovery-failed"
        ? { mode: "ready" } : null;
    case "failed": {
      const since = past.slice(past.map(succeeds).lastIndexOf(true) + 1);
      const counted = since.filter((p) => p.type === "failed" && p.counts);
      return e.counts && counted.length >= STALL_AFTER_FAILURES
        ? { mode: "stalled", error: e.error } : null;
    }
    default: return null;
  }
}

/** The delay of the retry that `past`'s last event arms, or null. `arms` is
 * how many were armed since the last success. */
function delayOf(past: readonly ReplicaModeEvent[], armed: boolean,
                 arms: number): number | null {
  const e = past[past.length - 1];
  if (e.type !== "failed" || e.offline || armed) return null;
  if (past.some((p) => p.type === "gone" || p.type === "stop")) return null;
  return Math.min(BASE * 2 ** arms, RETRY_MAX_MS);
}

type Step = typeof transitionReplicaMode;

/** Runs `events`, a retry firing only while one is armed. */
function run(events: readonly ReplicaModeEvent[], step: Step,
             reach: (label: string) => void = () => undefined): string[] {
  const problems: string[] = [];
  let state = createReplicaMode(BASE);
  const past: ReplicaModeEvent[] = [];
  let shown: ReplicaState = { mode: "starting" };
  let armed = false;
  let arms = 0;
  for (const event of events) {
    if (event.type === "retry-fired" && !armed) continue;
    past.push(event);
    const at = `${past.length} (${event.type})`;
    const report = reportOf(past, shown.mode);
    const delay = delayOf(past, armed, arms);
    const cancels = succeeds(event) || event.type === "gone" ||
      event.type === "stop";
    if (report !== null) reach(`${shown.mode} to ${report.mode}`);
    if (cancels && armed) reach(`${event.type} cancels a retry`);
    if (delay === RETRY_MAX_MS) reach("the longest delay");
    if (event.type === "failed" && armed) reach("a failure with a retry armed");
    if (event.type === "failed" && event.offline && !armed) {
      reach("a failure offline");
    }
    if (past.slice(0, -1).some((p) => p.type === "gone")) reach("after gone");
    if (past.slice(0, -1).some((p) => p.type === "stop")) reach("after stop");

    const { state: next, effects } = step(state, event);
    state = next;
    let timer: boolean = event.type === "retry-fired" ? false : armed;
    const reported: ReplicaState[] = [];
    const delays: number[] = [];
    for (const effect of effects) {
      if (effect.type === "report") reported.push(effect.state);
      else if (effect.type === "clear-timer") timer = false;
      else {
        if (timer) problems.push(`retry: a second one armed at ${at}`);
        timer = true;
        delays.push(effect.delayMs);
      }
    }
    if (report !== null) shown = report;
    if (delay !== null) arms += 1;
    if (succeeds(event)) arms = 0;
    armed = event.type === "retry-fired" || cancels ? false
      : armed || delay !== null;

    const same = (a: unknown, b: unknown): boolean =>
      JSON.stringify(a) === JSON.stringify(b);
    if (!same(reported, report === null ? [] : [report])) {
      problems.push(`reports: ${JSON.stringify(reported)}, ` +
                    `model ${JSON.stringify(report)} at ${at}`);
    }
    if (!same(state.mode, shown)) {
      problems.push(`mode: ${JSON.stringify(state.mode)} at ${at}`);
    }
    if (!same(delays, delay === null ? [] : [delay])) {
      problems.push(`retry: armed after ${delays.join()}, model ${delay} at ${at}`);
    }
    if (timer !== armed || state.retryArmed !== armed) {
      problems.push(`retry: armed is ${timer} and ${state.retryArmed}, ` +
                    `model ${armed} at ${at}`);
    }
    if (state.started !== past.some((p) => p.type === "started")) {
      problems.push(`started: ${state.started} at ${at}`);
    }
    if (problems.length > 0) return problems;
  }
  return problems;
}

const eventsArb = fc.array(eventArb, { maxLength: 40, size: "max" });

test("the replica's mode and retry follow the contract", async () => {
  const reached = new Set<string>();
  await fc.assert(fc.property(eventsArb, async (events) => {
    const problems = run(events, transitionReplicaMode,
                         (label) => { reached.add(label); });
    if (problems.length > 0) throw new Error(problems.join("\n"));
  }), { numRuns: 3000 });
  for (const from of ["starting", "ready", "stalled", "recovery-failed"]) {
    for (const to of ["ready", "stalled", "recovery-failed", "no-replica"]) {
      expect(reached).toContain(`${from} to ${to}`);
    }
  }
  for (const label of ["started cancels a retry", "pass-succeeded cancels a retry",
                       "gone cancels a retry", "stop cancels a retry",
                       "the longest delay", "a failure with a retry armed",
                       "a failure offline", "after gone", "after stop"]) {
    expect(reached).toContain(label);
  }
});

const real = transitionReplicaMode;
test.each<[string, string, Step]>([
  ["reports ready at every pull", "reports", (s, e) =>
    e.type === "pass-succeeded" ? real(s, { type: "started" }) : real(s, e)],
  ["reports after the database went", "reports", (s, e) =>
    s.mode.mode === "no-replica" && e.type === "recovery-failed"
      ? real({ ...s, mode: { mode: "ready" } }, e) : real(s, e)],
  ["keeps quiet once stalled", "reports", (s, e) => {
    const t = real(s, e);
    return s.mode.mode === "stalled" && e.type === "failed"
      ? { ...t, effects: t.effects.filter((f) => f.type !== "report") } : t;
  }],
  ["forgets that a recovery failed", "mode", (s, e) => {
    const t = real(s, e);
    return e.type === "recovery-failed" && s.mode.mode !== "no-replica"
      ? { ...t, state: { ...t.state, mode: s.mode } } : t;
  }],
  ["arms a retry offline", "retry", (s, e) =>
    real(s, e.type === "failed" ? { ...e, offline: false } : e)],
  ["arms a retry once stopped", "retry", (s, e) =>
    real({ ...s, stopped: false }, e)],
  ["never starts the delay again", "retry", (s, e) => {
    const t = real(s, e);
    return { ...t, state: { ...t.state, retryDelay:
      Math.max(s.retryDelay, t.state.retryDelay) } };
  }],
  ["leaves the retry of a dead replica armed", "retry", (s, e) => {
    const t = real(s, e);
    return e.type === "gone"
      ? { ...t, effects: t.effects.filter((f) => f.type !== "clear-timer") } : t;
  }],
])("the property catches a machine that %s", async (_name, catches, step) => {
  const { failed, errorInstance } = await runDetails(
    fc.property(eventsArb, async (events) => {
      const problems = run(events, step);
      if (problems.some((p) => p.startsWith(`${catches}: `))) {
        throw new Error(problems.join("\n"));
      }
    }), { numRuns: 3000, endOnFailure: true });
  expect(failed).toBe(true);
  expect(String(errorInstance)).toContain(`${catches}: `);
});
