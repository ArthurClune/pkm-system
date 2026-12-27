// pattern: Imperative Shell
// The todo feed store property's teeth: the real store over a changed core,
// or behind a changed method, each change a bug the property must catch. A
// catch counts only when a problem names the invariant the bug breaks
// (storeRun.ts lists them).
import { vi } from "vitest";
import { QueueDisposedError } from "../../sync/opQueue";
import { createFeedStore } from "../../todos/feedStore";
import type { stepFeed } from "../../todos/feed";
import type { answerEntries, failureCause, planLoad } from "../../todos/feedLoads";
import { expectMutantsCaught, type MutantCase } from "../gate";
import { captureFaultWarnings } from "../warningsCapture";
import { storeExampleArb, type StoreExample } from "./storeArbitraries";
import { fakeStoreClock, REAL_STORE, runStoreExample,
         type MakeStore } from "./storeRun";

captureFaultWarnings("todos store teeth");
fakeStoreClock();

const NUM_RUNS = 20_000;
const TIME_LIMIT_MS = 15_000;

type Step = typeof stepFeed;
type Plan = typeof planLoad;

interface Core {
  step?: (real: Step, ...args: Parameters<Step>) => ReturnType<Step>;
  plan?: (real: Plan, ...args: Parameters<Plan>) => ReturnType<Plan>;
  failureCause?: typeof failureCause;
  /** How many of a load's answers are used. */
  answers?: number;
}

const swapped = vi.hoisted((): { core: Core } => ({ core: {} }));

vi.mock("../../todos/feed", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../todos/feed")>();
  return {
    ...real,
    stepFeed: (...args: Parameters<Step>) =>
      swapped.core.step?.(real.stepFeed, ...args) ?? real.stepFeed(...args),
  };
});

vi.mock("../../todos/feedLoads", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../todos/feedLoads")>();
  return {
    ...real,
    planLoad: (...args: Parameters<Plan>) =>
      swapped.core.plan?.(real.planLoad, ...args) ?? real.planLoad(...args),
    failureCause: (...args: Parameters<typeof failureCause>) =>
      (swapped.core.failureCause ?? real.failureCause)(...args),
    answerEntries: (answers: Parameters<typeof answerEntries>[0]) =>
      real.answerEntries(answers.slice(0, swapped.core.answers)),
  };
});

interface Mutant extends MutantCase { readonly make: MakeStore }

const inCore = (catches: readonly string[], core: Core): Mutant => ({
  catches, make: REAL_STORE,
  arm: () => { swapped.core = core; },
  disarm: () => { swapped.core = {}; },
});

const MUTANTS: Record<string, Mutant> = {
  "a failed load is tried again after the wait": inCore(
    ["cause", "quiet"], { failureCause: () => "change" }),
  "a first load is not tried again": inCore(["late"], {
    failureCause: (before) => before.wanted ? "change" : "failure",
  }),
  "a first load is tried again until one lands": {
    catches: ["cause", "quiet"],
    make: (connected) => {
      const store = createFeedStore(connected);
      let failure: string | null = null;
      store.subscribe(() => {
        if (store.error() === failure) return;
        failure = store.error();
        if (failure !== null && store.entries() === null) store.outdated();
      });
      return store;
    },
  },
  "a failed load is tried again at once": inCore(["cause", "wait"], {
    plan: (real, cause, feed, done) =>
      cause === "failure" ? "now" : real(cause, feed, done),
  }),
  "news told during a load that fails is not loaded for": inCore(
    ["late"], { failureCause: () => "failure" }),
  "news told during a load that lands is not loaded for": inCore(
    ["late", "equal"], {
      step: (real, state, event) => {
        const next = real(state, event);
        return event.type === "loaded" && next !== state
          ? { ...next, wanted: false } : next;
      },
    }),
  // Also "wait": the store takes the live load for over, and reloads.
  "a superseded load's answer lands": inCore(["stale", "error", "wait"], {
    step: (real, state, event) =>
      (event.type === "loaded" || event.type === "load-failed")
        && state.load !== null
        ? real(state, { ...event, load: state.load }) : real(state, event),
  }),
  "a view that needs finished todos shares a load without them": inCore(
    ["now"], {
      plan: (real, cause, feed) =>
        real(cause, feed, { needed: false, live: false }),
    }),
  "a view mounting always loads": inCore(["now"], {
    plan: (real, cause, feed, done) =>
      cause === "ask" ? "now" : real(cause, feed, done),
  }),
  "a resync waits like an edit": inCore(["now"], {
    plan: (real, cause, feed, done) =>
      cause === "resync" ? "soon" : real(cause, feed, done),
  }),
  "an edit reloads at once": inCore(["wait"], {
    plan: (real, ...args) => {
      const plan = real(...args);
      return plan === "soon" ? "now" : plan;
    },
  }),
  "news replaces a live load after the wait": inCore(["wait"], {
    plan: (real, cause, feed, done) =>
      real(cause, cause === "change" ? { ...feed, load: null } : feed, done),
  }),
  "finished todos are read and not listed": inCore(["equal"], { answers: 1 }),
  "any list counts as holding the finished todos": {
    catches: ["holds"],
    make: (connected) => {
      const store = createFeedStore(connected);
      return { ...store, holdsDone: () => store.entries() !== null };
    },
  },
  "the waiting reload survives the stop": {
    catches: ["stopped"],
    make: (connected) => {
      const store = createFeedStore(connected);
      return {
        ...store,
        start: () => {
          const stop = store.start();
          return () => {
            const clear = vi.spyOn(globalThis, "clearTimeout")
              .mockImplementation(() => undefined);
            stop();
            clear.mockRestore();
          };
        },
      };
    },
  },
  "news does not put a waiting reload off": {
    catches: ["wait"],
    make: (connected) => {
      const store = createFeedStore(connected);
      return {
        ...store,
        outdated: () => {
          if (vi.getTimerCount() === 0) store.outdated();
        },
      };
    },
  },
  "loads never read finished todos": {
    catches: ["done", "now"],
    make: (connected) =>
      ({ ...createFeedStore(connected), needDone: () => () => undefined }),
  },
  "a delete stored after a failed load is not loaded for": {
    catches: ["late"],
    make: (connected) => {
      const store = createFeedStore(connected);
      return {
        ...store,
        local: ({ ticket, ops }) => store.local({
          ops, ticket: {
            ...ticket,
            settled: ticket.settled.then((outcome) =>
              store.error() === null || vi.getTimerCount() > 0 ? outcome
                : { status: "failed", error: new Error("ignored") }),
          },
        }),
      };
    },
  },
  "a disposed queue drops its edits": {
    catches: ["dispose", "cause", "late"],
    make: (connected) => {
      const store = createFeedStore(connected);
      return {
        ...store,
        local: ({ ticket, ops }) => store.local({
          ops, ticket: {
            ...ticket,
            delivered: ticket.delivered.then((outcome) =>
              outcome.status === "failed"
                && outcome.error instanceof QueueDisposedError
                ? { status: "failed", error: new Error("dropped") } : outcome),
          },
        }),
      };
    },
  },
};

expectMutantsCaught({
  suite: "todos store property", mutants: MUTANTS, arbs: [storeExampleArb],
  problems: async ({ make }, example: StoreExample) =>
    (await runStoreExample(example, make)).problems,
  numRuns: NUM_RUNS, limitMs: TIME_LIMIT_MS,
});
