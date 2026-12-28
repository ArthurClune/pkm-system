// The banner's state machine, folded over drawn events in any order and
// checked after each against props/sync/bannerModel.ts, which is written from
// contracts/sync-recovery.md § What the UI shows. The sync property checks
// the same model over whole sessions, but its clients never reset or dismiss.
// Each mutant puts one wrong rule back, and the property must refuse it.
import * as fc from "fast-check";
import { afterAll, expect, test } from "vitest";
import { expectedBanner, viewOf } from "../props/sync/bannerModel";
import { runDetails } from "../props/runDetails";
import { batchIdOf, pendingRowIdOf } from "../test-helpers";
import type { PoisonEvent } from "./opQueue";
import type { ReplicaState } from "./replicaSync";
import { shownProblem, transitionSync, type SyncEvent,
         type SyncState } from "./syncState";

const event: PoisonEvent = {
  id: pendingRowIdOf(1), batch_id: batchIdOf("b1"), ops: [], status: 400,
  message: "bad",
};

const MODES: readonly ReplicaState[] = [
  { mode: "starting" }, { mode: "ready" }, { mode: "stalled", error: "s" },
  { mode: "recovery-failed", error: "r" },
];

const modeArb = (state: fc.Arbitrary<ReplicaState>): fc.Arbitrary<SyncEvent> =>
  fc.record({
    type: fc.constant("replica-state" as const), prev: fc.constant("ready" as const),
    state, status: fc.constantFrom("connected" as const, "reconnecting" as const),
  });

/** The replica's loss is rare, since nothing brings it back. */
const eventArb: fc.Arbitrary<SyncEvent> = fc.oneof(
  { weight: 8, arbitrary: modeArb(fc.constantFrom(...MODES)) },
  { weight: 1, arbitrary: modeArb(fc.constant({ mode: "no-replica", error: "n" })) },
  { weight: 20, arbitrary: fc.constantFrom<SyncEvent>(
    { type: "poison-mark-failed", event, error: "m" },
    { type: "repair-started", event },
    { type: "repair-succeeded", event },
    { type: "repair-failed", event, error: "f" },
    { type: "poison-discovery-failed", error: "d" },
    { type: "poison-intents-discarded" },
    { type: "poison-discovery-cleared" },
    { type: "outline-repair-started", error: "o" },
    { type: "outline-repair-succeeded", error: "o" },
    { type: "outline-repair-failed", error: "o", repairError: "x" },
    { type: "ops-skipped" }) },
  { weight: 16, arbitrary: fc.constantFrom<SyncEvent>(
    { type: "reset-started" },
    { type: "reset-blocked", pending: 2 },
    { type: "reset-failed", error: "z" },
    { type: "reset-succeeded" },
    { type: "dismiss" }) },
  { weight: 3, arbitrary: fc.boolean().map((held): SyncEvent =>
    ({ type: "delivery-held", held })) },
);

/** A reset's outcome dismissed while the stall lasts: single draws put these
 * three in order too rarely for what follows them to be reached. */
const dismissedStall: readonly SyncEvent[] = [
  { type: "replica-state", prev: "ready", status: "connected",
    state: { mode: "stalled", error: "s" } },
  { type: "reset-failed", error: "z" },
  { type: "dismiss" },
];

const eventsArb: fc.Arbitrary<SyncEvent[]> = fc.array(fc.oneof(
  { weight: 30, arbitrary: eventArb.map((e): readonly SyncEvent[] => [e]) },
  { weight: 1, arbitrary: fc.constant(dismissedStall) },
), { maxLength: 24, size: "max" }).map((parts) => parts.flat());

type Step = (state: SyncState, event: SyncEvent) => SyncState;
const step: Step = (state, e) => transitionSync(state, e).state;

const RUNS = 20_000;
const DISMISSED_BACK = "a dismissed stall back when a later problem ended";
/** The share of the examples that must reach it: about a quarter of the
 * lowest in eight unseeded runs. */
const DISMISSED_BACK_FLOOR = 0.0005;

/** How many examples reached each label. */
const tally = new Map<string, number>();
const count = (label: string): void => {
  tally.set(label, (tally.get(label) ?? 0) + 1);
};
afterAll(() => {
  console.log(`banner property tally:\n${[...tally].sort(([a], [b]) => a.localeCompare(b))
    .map(([k, n]) => `  ${k}  ${n}`).join("\n")}`);
});

/** The first event after which the shown problem is not the model's. */
function finding(events: readonly SyncEvent[], fold: Step,
                 reached: (label: string) => void): string | null {
  let state: SyncState = {};
  let held = false;
  for (const [i, e] of events.entries()) {
    if (e.type === "delivery-held") held = e.held;
    state = fold(state, e);
    const want = expectedBanner(events.slice(0, i + 1), held);
    const shown = viewOf(shownProblem(state));
    if (shown !== want.view) {
      return `after ${events.slice(0, i + 1).map((x) => x.type).join(", ")}: shows ${
        shown}, the model says ${want.view}`;
    }
    reached(`shown: ${shown}`);
    for (const rule of want.rules) reached(rule);
  }
  return null;
}

const property = (fold: Step, reached: (label: string) => void) =>
  fc.property(eventsArb, (events) => {
    const labels = new Set<string>();
    const found = finding(events, fold, (label) => { labels.add(label); });
    labels.forEach(reached);
    if (found !== null) throw new Error(found);
  });

test("the banner shows what the contract says after any events", async () => {
  await fc.assert(property(step, count), { numRuns: RUNS });
  expect((tally.get(DISMISSED_BACK) ?? 0) / RUNS, DISMISSED_BACK)
    .toBeGreaterThan(DISMISSED_BACK_FLOOR);
  for (const label of [
    "shown: outline-rejected running", "shown: outline-rejected failed",
    "shown: outline-rejected repaired", "shown: replica-stalled",
    "shown: replica-stalled running", "shown: replica-stalled blocked",
    "shown: replica-stalled failed", "shown: replica-unusable",
    "shown: replica-unusable paused",
    "an outline notice gave way to running",
    "a batch's notice gave way to outline running",
    "a batch's notice replaced a waiting outline one",
    "outline failed kept over a batch's notice",
    "outline running kept over a batch's notice",
    "outline failed behind running", "outline repaired behind mark-failed",
    "outline failed over stalled", "gone, outline failed shown",
    "stalled again when mark-failed ended", "ready while a reset runs",
    "reset failed behind a delivery problem",
    "reset failed shown after its banner went",
    "a dismissed stall reported again",
  ]) {
    expect(tally.get(label) ?? 0, label).toBeGreaterThan(0);
  }
});

const mutants: Record<string, Step> = {
  "a dismissed stall stays away when a later problem ends": (state, e) => {
    const next = step(state, e);
    return state.stalled !== undefined && state.stall === undefined
      && e.type !== "replica-state" ? { ...next, stall: undefined } : next;
  },
  "a batch's notice hides an unrepaired outline problem": (state, e) =>
    e.type === "repair-succeeded" && state.poison === undefined
      && state.outline !== undefined
      ? { ...step(state, e), outline: undefined,
          poison: { kind: "rejected-batch", event: e.event, repair: "repaired" } }
      : step(state, e),
  "a notice waits behind a problem of the other kind": (state, e) => {
    const next = step(state, e);
    return e.type === "poison-mark-failed" && state.outline?.repair === "repaired"
      ? { ...next, outline: state.outline } : next;
  },
  "a reset's phase outlives a delivery problem": (state, e) => {
    const next = step(state, e);
    return state.stall && next.stall && e.type === "outline-repair-succeeded"
      ? { ...next, stall: state.stall } : next;
  },
  "a dismiss ends a running reset's banner": (state, e) =>
    e.type === "dismiss" && shownProblem(state)?.kind === "replica-stalled"
      ? { ...state, stall: undefined } : step(state, e),
  "a ready report ends a running reset's banner": (state, e) =>
    e.type === "replica-state" && e.state.mode === "ready"
      ? { ...step(state, e), stall: undefined } : step(state, e),
};

test.each(Object.entries(mutants))("the property catches: %s", async (_name, mutant) => {
  const run = await runDetails(property(mutant, () => undefined), { numRuns: RUNS });
  expect(run.failed).toBe(true);
});
