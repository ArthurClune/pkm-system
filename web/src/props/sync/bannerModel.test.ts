import { describe, expect, it } from "vitest";
import type { PoisonEvent } from "../../sync/opQueue";
import type { SyncEvent } from "../../sync/syncState";
import { expectedBanner } from "./bannerModel";
import { batchIdOf, pendingRowIdOf } from "../../test-helpers";

const event: PoisonEvent = {
  id: pendingRowIdOf(1), batch_id: batchIdOf("b-1"), ops: [], status: 400, message: "bad",
};
const mode = (m: "ready" | "stalled" | "no-replica" | "recovery-failed",
              status: "connected" | "reconnecting" = "connected"): SyncEvent => ({
  type: "replica-state", prev: "ready", status,
  state: m === "ready" ? { mode: m } : { mode: m, error: "x" },
});
const view = (events: SyncEvent[], held = false): string =>
  expectedBanner(events, held).view;

describe("expectedBanner", () => {
  it("shows the poison problem's latest phase while the replica is there", () => {
    expect(view([{ type: "repair-started", event }])).toBe("rejected-batch running");
    expect(view([{ type: "poison-mark-failed", event, error: "e" },
                 { type: "poison-intents-discarded" }])).toBe("none");
  });

  it("shows a stall only while connected or stalled, until ready", () => {
    expect(view([mode("recovery-failed", "reconnecting")])).toBe("none");
    expect(view([mode("recovery-failed")])).toBe("replica-stalled");
    expect(view([mode("stalled"), mode("ready")])).toBe("none");
  });

  it("puts the online-only banner over a stall and a problem that needs the worker", () => {
    expect(view([mode("stalled"), mode("no-replica")])).toBe("replica-unusable");
    expect(view([{ type: "repair-started", event }, mode("no-replica")], true))
      .toBe("replica-unusable paused");
    expect(view([mode("no-replica"), { type: "poison-discovery-failed", error: "e" }], true))
      .toBe("replica-unusable paused");
  });

  it("keeps a failed mark and a repaired batch, and comes back when one ends", () => {
    const marked: SyncEvent[] = [{ type: "poison-mark-failed", event, error: "e" },
                                 mode("no-replica")];
    expect(view(marked)).toBe("rejected-batch mark-failed");
    expect(view([...marked, { type: "poison-intents-discarded" }]))
      .toBe("replica-unusable");
    expect(view([{ type: "repair-succeeded", event }, mode("no-replica")]))
      .toBe("rejected-batch repaired");
  });

  it("ranks a poison problem over a stall, in either order", () => {
    const marked: SyncEvent = { type: "poison-mark-failed", event, error: "e" };
    expect(expectedBanner([mode("stalled"), { type: "repair-started", event }], false))
      .toEqual({ view: "rejected-batch running", rules: ["running over stalled"] });
    expect(view([marked, mode("recovery-failed")])).toBe("rejected-batch mark-failed");
    expect(view([mode("stalled"), { type: "repair-succeeded", event }]))
      .toBe("rejected-batch repaired");
  });

  it("brings the stall back when the poison problem ends while it lasts", () => {
    const marked: SyncEvent = { type: "poison-mark-failed", event, error: "e" };
    expect(expectedBanner([mode("stalled"), marked, { type: "poison-intents-discarded" }],
                          false))
      .toEqual({ view: "replica-stalled", rules: ["stalled again when mark-failed ended"] });
    expect(view([{ type: "poison-discovery-failed", error: "e" }, mode("stalled"),
                 { type: "poison-discovery-cleared" }])).toBe("replica-stalled");
    expect(expectedBanner([mode("stalled"), marked, mode("ready"),
                           { type: "poison-intents-discarded" }], false))
      .toEqual({ view: "none", rules: ["stall ended behind a poison problem"] });
  });

  it("puts a poison problem without its repair over an outline one", () => {
    const failed: SyncEvent = {
      type: "outline-repair-failed", error: "e", repairError: "x",
    };
    const behind: SyncEvent[] = [{ type: "repair-started", event }, failed];
    expect(view(behind)).toBe("rejected-batch running");
    expect(view([...behind, { type: "repair-succeeded", event }]))
      .toBe("outline-rejected failed");
    expect(view([...behind, mode("no-replica")])).toBe("outline-rejected failed");
    expect(view([failed, { type: "repair-succeeded", event }]))
      .toBe("outline-rejected failed");
  });

  it("lets a notice give way to a problem of the other kind", () => {
    const repaired: SyncEvent = { type: "outline-repair-succeeded", error: "e" };
    const started: SyncEvent = { type: "outline-repair-started", error: "e" };
    const marked: SyncEvent = { type: "poison-mark-failed", event, error: "e" };
    expect(view([{ type: "repair-succeeded", event }, started, repaired,
                 { type: "dismiss" }])).toBe("none");
    expect(view([repaired, marked, { type: "poison-intents-discarded" }]))
      .toBe("none");
    expect(view([marked, repaired, { type: "poison-intents-discarded" }]))
      .toBe("outline-rejected repaired");
    expect(view([marked, repaired, { type: "repair-succeeded", event },
                 { type: "dismiss" }])).toBe("none");
    expect(view([mode("no-replica"), repaired, { type: "repair-started", event }]))
      .toBe("replica-unusable");
  });

  it("follows a reset on the stalled banner, until its outcome is dismissed", () => {
    const running: SyncEvent[] = [mode("stalled"), { type: "reset-started" }];
    const blocked: SyncEvent[] = [...running, { type: "reset-blocked", pending: 1 }];
    expect(view([...running, mode("ready"), { type: "dismiss" }]))
      .toBe("replica-stalled running");
    expect(view([...running, { type: "reset-succeeded" }])).toBe("none");
    expect(view([...blocked, mode("stalled")])).toBe("replica-stalled blocked");
    expect(view([...blocked, { type: "dismiss" }])).toBe("none");
    expect(view([...blocked, { type: "dismiss" }, mode("stalled")]))
      .toBe("replica-stalled");
    expect(view([...running, { type: "outline-repair-succeeded", error: "e" },
                 { type: "dismiss" }])).toBe("replica-stalled");
  });

  it("brings a dismissed stall back when a later problem ends while it lasts", () => {
    const dismissed: SyncEvent[] = [mode("stalled"),
      { type: "reset-failed", error: "e" }, { type: "dismiss" }];
    const discovery: SyncEvent[] = [
      { type: "poison-discovery-failed", error: "e" },
      { type: "poison-discovery-cleared" }];
    const notice: SyncEvent[] = [
      { type: "outline-repair-succeeded", error: "e" }, { type: "dismiss" }];
    for (const later of [discovery, notice]) {
      expect(expectedBanner([...dismissed, ...later], false)).toEqual({
        view: "replica-stalled",
        rules: expect.arrayContaining([
          "a dismissed stall back when a later problem ended"]) as string[],
      });
      expect(view([...dismissed, mode("ready"), ...later])).toBe("none");
    }
  });
});
