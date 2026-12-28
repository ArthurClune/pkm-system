import { describe, expect, it } from "vitest";
import { createReplicaMode, isGone, RETRY_BASE_MS, transitionReplicaMode,
         type ReplicaModeEffect, type ReplicaModeEvent } from "./replicaMode";

const FAILED: ReplicaModeEvent =
  { type: "failed", error: "boom", counts: true, offline: false };

/** The state after `events`, and the last one's effects. */
function after(...events: ReplicaModeEvent[]) {
  let state = createReplicaMode();
  let effects: readonly ReplicaModeEffect[] = [];
  for (const event of events) {
    ({ state, effects } = transitionReplicaMode(state, event));
  }
  return { state, effects };
}

describe("transitionReplicaMode", () => {
  it("arms the retry before it reports a stall, whose listener may stop it",
    () => {
      const { effects } = after(FAILED, { type: "retry-fired" },
                                FAILED, { type: "retry-fired" }, FAILED);
      expect(effects).toEqual([
        { type: "start-timer", delayMs: 4 * RETRY_BASE_MS },
        { type: "report", state: { mode: "stalled", error: "boom" } },
      ]);
    });

  it("a pull that follows a failed recovery reports ready", () => {
    expect(after({ type: "started" }, { type: "recovery-failed", error: "x" },
                 { type: "pass-succeeded" }).effects)
      .toContainEqual({ type: "report", state: { mode: "ready" } });
  });

  it("an ordinary pull reports nothing", () => {
    expect(after({ type: "started" }, { type: "pass-succeeded" }).effects)
      .toEqual([{ type: "clear-timer" }]);
  });

  it("a start that was out when the database went has started, and is not " +
     "reported", () => {
    const { state, effects } =
      after({ type: "gone", error: "dead" }, { type: "started" });
    expect(state.started).toBe(true);
    expect(isGone(state)).toBe(true);
    expect(effects).toEqual([]);
  });
});
