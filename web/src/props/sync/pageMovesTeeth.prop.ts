// pattern: Imperative Shell
// The page-moves property's teeth: wrong versions of the record of known
// pages, each of which the property must catch, by a report naming what the
// mutant breaks.
import type { KnownPages } from "../../sync/pageMoves";
import { expectMutantsCaught } from "../gate";
import { captureFaultWarnings } from "../warningsCapture";
import { stepsArb } from "./pageMovesArbitraries";
import { REAL, runSteps, type Follower } from "./pageMovesRun";

captureFaultWarnings("page moves teeth");

const NUM_RUNS = 40_000;
const TIME_LIMIT_MS = 15_000;

interface Mutant {
  tab: Partial<Follower>;
  catches: readonly string[];
}

const forgetful = (known: KnownPages): KnownPages =>
  ({ ...known, rows: new Map(), gone: new Set(), blockOn: new Map() });

const MUTANTS: Record<string, Mutant> = {
  "an id alone is the page": {
    catches: ["gone"],
    tab: {
      note: (known, page, blocks) =>
        REAL.note(known, { ...page, created_at: 0 }, blocks),
      fold: (known, window) => REAL.fold(known, {
        ...window, pages: window.pages.map((p) => ({ ...p, created_at: 0 })) }),
    },
  },
  "the moves of a window are made one after another": {
    catches: ["title", "apart"],
    tab: {
      apply: (moves, title) =>
        moves.reduce((now, { from, to }) => (now === from ? to : now), title),
    },
  },
  "a merge cut by a window's end is forgotten": {
    catches: ["merge"],
    tab: {
      fold: (known, window) => {
        const told = REAL.fold(known, window);
        return { ...told, known: forgetful(told.known) };
      },
    },
  },
  "a window is taken for the last": {
    catches: ["apart", "title"],
    tab: { fold: (known, window) => REAL.fold(known, { ...window, atHead: true }) },
  },
  "only renames are followed": {
    catches: ["merge"],
    tab: {
      fold: (known, window) => REAL.fold(known, { ...window, blocks: [] }),
    },
  },
  "a page read under a title does not take it from the last": {
    catches: ["apart", "title"],
    tab: {
      note: (known, page, blocks) => {
        const next = REAL.note(known, page, blocks);
        const kept = known.pages.filter(({ row }) => row &&
          !next.pages.some((p) => p.row?.created_at === row.created_at));
        return { ...next, pages: [...kept, ...next.pages] };
      },
    },
  },
  "the feed goes on from before a rename made here": {
    catches: ["title", "unknown", "apart", "prompt"],
    tab: { renamed: (known, ...rest) => ({ ...REAL.renamed(known, ...rest), known }) },
  },
};

expectMutantsCaught({
  suite: "page moves property", mutants: MUTANTS, arbs: [stepsArb],
  problems: async ({ tab }, steps) => runSteps(steps, { ...REAL, ...tab }).problems,
  numRuns: NUM_RUNS, limitMs: TIME_LIMIT_MS,
});
