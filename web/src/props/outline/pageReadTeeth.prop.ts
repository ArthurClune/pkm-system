// @vitest-environment jsdom
// pattern: Imperative Shell
// The page-read property's teeth, one mutant for each part of the rule: where
// a page is read from while a write waits, when an answer is too old to show,
// what a page nobody has read is, what an outline's leaving means, and what
// becomes of a batch or a pull that comes late.
import { vi } from "vitest";
import type * as OutlineStates from "../../outline/outlineState";
import { expectMutantsCaught, type MutantCase } from "../gate";
import { captureFaultWarnings } from "../warningsCapture";
import { pageReadArb } from "./pageRead";
import { REAL_SEAM, runPageRead, type PageReadSeam } from "./pageReadHarness";

type States = typeof OutlineStates;
type Swapped = Partial<Pick<States,
  "createOutlineState" | "readSource" | "reserveAuthoritativeRead" |
  "beginAuthoritativeRead" | "transitionOutline" | "judgeAnswer">>;
const mock = vi.hoisted((): { real: States | null; swapped: Swapped } =>
  ({ real: null, swapped: {} }));

vi.mock("../../outline/outlineState", async (importOriginal) => {
  const real = mock.real = await importOriginal<States>();
  return {
    ...real,
    createOutlineState: (...args: Parameters<States["createOutlineState"]>) =>
      (mock.swapped.createOutlineState ?? real.createOutlineState)(...args),
    readSource: (...args: Parameters<States["readSource"]>) =>
      (mock.swapped.readSource ?? real.readSource)(...args),
    reserveAuthoritativeRead:
      (...args: Parameters<States["reserveAuthoritativeRead"]>) =>
        (mock.swapped.reserveAuthoritativeRead ??
          real.reserveAuthoritativeRead)(...args),
    beginAuthoritativeRead:
      (...args: Parameters<States["beginAuthoritativeRead"]>) =>
        (mock.swapped.beginAuthoritativeRead ??
          real.beginAuthoritativeRead)(...args),
    judgeAnswer: (...args: Parameters<States["judgeAnswer"]>) =>
      (mock.swapped.judgeAnswer ?? real.judgeAnswer)(...args),
    transitionOutline: (...args: Parameters<States["transitionOutline"]>) =>
      (mock.swapped.transitionOutline ?? real.transitionOutline)(...args),
  };
});

captureFaultWarnings("outline page read teeth");

const NUM_RUNS = 12_000;
const TIME_LIMIT_MS = 30_000;

interface Mutant extends MutantCase { seam?: PageReadSeam }

const swap = (catches: readonly string[],
              wrong: (real: States) => Swapped): Mutant => ({
  catches,
  arm: () => { mock.swapped = wrong(mock.real!); },
  disarm: () => { mock.swapped = {}; },
});

/** Every read is taken to hold the writes that waited when it was sent. */
const trusting = (real: States): Swapped => {
  const trust = <R extends { token: OutlineStates.ReadToken }>(read: R): R =>
    ({ ...read, token: { ...read.token, holdsWrites: true } });
  return {
    reserveAuthoritativeRead: (...args) =>
      trust(real.reserveAuthoritativeRead(...args)),
    beginAuthoritativeRead: (...args) =>
      trust(real.beginAuthoritativeRead(...args)),
  };
};

const MUTANTS: Record<string, Mutant> = {
  "a server read is shown while a write waits": swap(["shown"], (real) => ({
    ...trusting(real), readSource: () => "server",
  })),
  "a replica read sent before a write was stored is shown":
    swap(["shown"], (real) => ({
      ...trusting(real),
      readSource: (state) =>
        state.relevantWrites.size > 0 ? "replica" : "server",
    })),
  "a read sent before a change is shown": swap(["shown"], (real) => ({
    transitionOutline: (state, event) => real.transitionOutline(
      state, event.type === "authoritative"
        ? { ...event, token: { ...event.token,
                               changesAtDispatch: state.changes } }
        : event),
  })),
  "a page nobody has read is taken for an empty one":
    swap(["shown", "empty"], (real) => ({
      createOutlineState: (title, blocks) =>
        real.createOutlineState(title, blocks ?? []),
    })),
  "a page its outline left is taken to be up to date":
    swap(["shown"], (real) => ({
      transitionOutline: (state, event) => event.type === "outline-left"
        ? { state, effects: [] } : real.transitionOutline(state, event),
    })),
  "a batch heard before the page is read is forgotten":
    swap(["settled", "complete"], (real) => ({
      transitionOutline: (state, event) =>
        event.type === "remote-ops" && state.tree !== "current"
          ? { state, effects: [] } : real.transitionOutline(state, event),
    })),
  "nothing is read when a late pull finishes": swap(["complete"], (real) => ({
    transitionOutline: (state, event) => event.type === "caught-up"
      ? { state, effects: [] } : real.transitionOutline(state, event),
  })),
  "a page from a replica that is behind is taken to be up to date":
    swap(["complete"], (real) => ({
      transitionOutline: (state, event) => real.transitionOutline(
        state, event.type === "authoritative" && event.blocks.length > 0
          ? { ...event, behind: false } : event),
    })),
  "a late answer goes over an edit made since": swap(["shown"], (real) => ({
    transitionOutline: (state, event) => real.transitionOutline(
      state, event.type === "authoritative" && state.mayLack
        ? { ...event, token: { ...event.token,
                               changesAtDispatch: state.changes,
                               revisionAtDispatch: state.revision } }
        : event),
  })),
  "an empty page from a replica that is behind is shown":
    swap(["empty"], (real) => ({
      judgeAnswer: (state, token, blocks) =>
        real.judgeAnswer(state, token, blocks, false),
      transitionOutline: (state, event) => real.transitionOutline(
        state, event.type === "authoritative" && event.blocks.length === 0
          ? { ...event, behind: false } : event),
    })),
  "the replica lacks the newest write it says it holds": {
    catches: ["shown"],
    seam: { replicaHolds: (writes) => writes.slice(0, -1) },
  },
};

expectMutantsCaught({
  suite: "outline page read property", mutants: MUTANTS, arbs: [pageReadArb],
  problems: async (mutant, example) =>
    (await runPageRead(example, mutant.seam ?? REAL_SEAM)).problems,
  numRuns: NUM_RUNS, limitMs: TIME_LIMIT_MS,
});
