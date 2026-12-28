// pattern: Imperative Shell
// Does the banner check have teeth? Each mutant bends transitionSync's
// result on one rule of contracts/sync-recovery.md § What the UI shows, and
// a fixed scenario that reaches the rule must then fail BannerWatch; run
// clean, the same scenario must pass. The property draws some of these
// paths too rarely to rely on, so each scenario reaches its rule by
// construction.
//   paused dropped   the online-only banner never says delivery is paused
//   kept replaced    the replica gone, a failed mark's banner is replaced,
//                    though its Discard needs no worker
//   not back         the online-only banner does not return when a kept
//                    problem ends
//   stall kept       a stalled banner survives the replica's loss
//   running kept     a running repair's banner survives the replica's loss
//   stall lost       a poison problem that ends while the replica is stalled
//                    leaves no banner, not the stalled one
import * as fc from "fast-check";
import { afterEach, beforeAll, expect, test, vi } from "vitest";
import { shownProblem, type SyncState } from "../../sync/syncState";
import { BadBatch, Discard, Fault, Pull, Reload, RotateGeneration, type SyncCommand,
         WorkerDies, type World } from "./commands";
import { type HarnessClient, startClient } from "./harnessClient";
import { initialModel, type SyncModel } from "./model";
import { viewOf } from "./bannerModel";
import { BannerWatch, CursorWatch, ModeWatch } from "./oracle";
import { TIMED_OUT, within } from "./quiesce";
import { connectServer, type ServerControl } from "./serverControl";
import { AwaitBanner, AwaitPoisonRepair, HoldSnapshots, ReleaseSnapshots,
         stallBehindMarkThenDiscard } from "./steps";
import { captureFaultWarnings } from "../warningsCapture";

captureFaultWarnings("sync banner teeth");

type Mutant = "pausedDropped" | "keptReplaced" | "notBack" | "stallKept" | "runningKept"
  | "stallLost";

const mutants = vi.hoisted(() => ({ armed: null as string | null }));

/** The mutant's bend of the state one transition leaves. */
function bend(mutant: string | null, before: SyncState, after: SyncState,
              eventType: string): SyncState {
  const was = shownProblem(before);
  const now = shownProblem(after);
  const { gone, poison } = after;
  switch (mutant) {
    case "pausedDropped":
      return gone?.paused === true
        ? { ...after, gone: { kind: "replica-unusable", error: gone.error } } : after;
    case "keptReplaced":
      return gone !== undefined && poison?.kind === "rejected-batch" &&
        poison.repair === "mark-failed" ? { ...after, poison: undefined } : after;
    case "notBack":
      return eventType === "poison-intents-discarded" && now?.kind === "replica-unusable"
        ? { ...after, gone: undefined } : after;
    case "stallKept":
      return now?.kind === "replica-unusable" && was?.kind === "replica-stalled"
        ? { ...after, gone: undefined, stall: was } : after;
    case "runningKept":
      return now?.kind === "replica-unusable" && was?.kind === "rejected-batch" &&
        was.repair === "running" ? { ...after, poison: was } : after;
    case "stallLost":
      return (eventType === "poison-intents-discarded" ||
              eventType === "poison-discovery-cleared") &&
        now?.kind === "replica-stalled" && was?.kind !== "replica-stalled"
        ? { ...after, stall: undefined } : after;
    default:
      return after;
  }
}

vi.mock("../../sync/syncState", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../sync/syncState")>();
  return {
    ...real,
    transitionSync: (...[state, event]: Parameters<typeof real.transitionSync>) => {
      const t = real.transitionSync(state, event);
      return { ...t, state: bend(mutants.armed, state, t.state, event.type) };
    },
  };
});

/** A scenario's few commands settle in seconds. One still running at this
 * limit has stalled, and fails naming its step instead of waiting out
 * vitest's testTimeout while the gate holds its port. */
const SCENARIO_LIMIT_MS = 60_000;

let server: ServerControl;
let clients: HarnessClient[] = [];

beforeAll(async () => {
  server = await connectServer();
});

afterEach(async () => {
  mutants.armed = null;
  await Promise.all(clients.map((c) => c.dispose()));
  clients = [];
});

/** Runs `cmds` on one client A; the banner failure it met, or null. */
async function bannerFailure(cmds: readonly SyncCommand[]): Promise<string | null> {
  await server.reset();
  const a = await startClient("A", server);
  clients.push(a);
  const model: SyncModel = initialModel(["A"]);
  const world: World<HarnessClient> = {
    server, clients: new Map([["A", a]]), watch: new CursorWatch(), modes: new ModeWatch(),
    banners: new BannerWatch(), transcript: [], count: () => undefined,
    cancelled: () => false,
  };
  try {
    const run = fc.asyncModelRun(() => ({ model, real: world }), cmds);
    // A stalled run that fails after the limit is already reported.
    run.catch(() => undefined);
    if (await within(run, SCENARIO_LIMIT_MS) === TIMED_OUT) {
      // Each command that finished wrote one transcript line.
      const step = cmds[world.transcript.length]?.toString() ?? "none (all finished)";
      throw new Error(`scenario stalled: still running after ${SCENARIO_LIMIT_MS}ms` +
        ` in ${step}; finished: ${world.transcript.join(", ") || "nothing"};` +
        ` A's banner: ${viewOf(a.problem())}; A waits on:` +
        ` ${a.transport.waiting().join(", ") || "no request"}`);
    }
  } catch (error: unknown) {
    const text = error instanceof Error ? error.message : String(error);
    if (text.startsWith("banner: ")) return text;
    throw error;
  }
  return null;
}

const markFailedThenDead = (): SyncCommand[] => [
  new BadBatch("A", "fails"), new AwaitBanner("A", "rejected-batch mark-failed"),
  new WorkerDies("A"), new Pull("A"),
];

const scenarios: Record<Mutant, { reaches: string; cmds: () => SyncCommand[] }> = {
  pausedDropped: {
    reaches: "a reload whose worker dies at discovery: online-only, paused for startup",
    cmds: () => [new Reload("A", undefined, true)],
  },
  keptReplaced: {
    reaches: "a failed mark, then the worker dies",
    cmds: markFailedThenDead,
  },
  notBack: {
    reaches: "a failed mark, the worker dies, then Discard",
    cmds: () => [...markFailedThenDead(), new Discard("A")],
  },
  stallKept: {
    reaches: "a stalled banner, then the worker dies",
    cmds: () => [new Fault("A", "snapshot5xx"), new RotateGeneration(), new Pull("A"),
                 new WorkerDies("A"), new Pull("A")],
  },
  runningKept: {
    reaches: "a poison repair the worker dies under",
    cmds: () => [new HoldSnapshots("A"), new BadBatch("A"), new AwaitPoisonRepair("A"),
                 new WorkerDies("A"), new ReleaseSnapshots("A")],
  },
  stallLost: {
    reaches: "a stall, a failed mark over it, then Discard",
    cmds: stallBehindMarkThenDiscard,
  },
};

for (const [mutant, { reaches, cmds }] of Object.entries(scenarios)) {
  test(`banner clean: ${reaches}`, async () => {
    expect(await bannerFailure(cmds())).toBeNull();
  });

  test(`banner catches ${mutant}: ${reaches}`, async () => {
    mutants.armed = mutant;
    const failure = await bannerFailure(cmds());
    console.log(`teeth banner ${mutant}: ${failure ?? "survived"}`);
    expect(failure).not.toBeNull();
  });
}
