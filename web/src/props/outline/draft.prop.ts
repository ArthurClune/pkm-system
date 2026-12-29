// @vitest-environment jsdom
// pattern: Imperative Shell
// The outline draft property: one block in the real editor (useOutline and
// EditableBlockTree in jsdom) takes a random interleaving of typing, erasing,
// debounce ticks, remote edits, replays landing through an authoritative read,
// a flush-and-splice command, undo, blur, refocus, IME composition start and
// end, a page about to unload, storage that fills and frees, and Enter or
// Escape keydowns in each engine's composition shape. After every step the
// editor must agree with draftModel.ts: the outline holds a pending draft
// exactly when the model does, the textarea shows that draft or else the
// tree's text (or, mid-composition, what it showed), the device holds a copy
// of what a flush would send while there is room for it, a batch names the
// draft it takes in before that draft's copy goes, which stays when the batch
// has no room for its own, an unload leaves a draft with a copy alone and asks
// exactly when one without could not be stored,
// every flush hashes the text its draft was typed over, a conflict arises only
// under a remote edit or replay, an undo loses no word written since its edit,
// and a keydown the IME owns sends and splits nothing while any other Enter
// splits.
//
// A failure prints the seed, the path, the shrunk example and a replay line.
import { test } from "vitest";
import { checkGateProperty, EXAMPLES } from "../gate";
import { bump, type Reach, type Tally } from "../reach";
import { captureFaultWarnings } from "../warningsCapture";
import { runDraftExample } from "./draftHarness";
import { draftExampleArb, type DraftExample } from "./draftModel";

captureFaultWarnings("outline draft");

/** Examples per gate run, sized so this file takes about 16 seconds: run
 * alone, clean runs measured about 215 examples a second, each rendering the
 * editor afresh. */
export const NUM_RUNS = 3_500;
const PROPERTY_LIMIT_MS = 120_000;

const tally: Tally = new Map();
/** Where each label must stay above its share of EXAMPLES. */
const REACH: Reach = {
  per: EXAMPLES,
  // Floors: about half the lowest share over 30 unseeded gate runs, 2026-12-29.
  // No floor, about ten or fewer in some run, so half of it is noise:
  //   "Enter-229-late", "Escape-229-late", "unload-nothing-to-lose"
  floors: {
    "Enter-229-unowned": 0.033,
    "Enter-right-after-end": 0.0014,
    "Escape-229-unowned": 0.034,
    "Escape-right-after-end": 0.0022,
    "batch-takes-in-copied-draft": 0.33,
    "compose-end": 0.043,
    "compose-end-adopts": 0.0051,
    "conflict": 0.044,
    "copy-back-as-tree-moves-on": 0.074,
    "copy-catches-up": 0.044,
    "copy-gone-as-tree-has-it": 0.081,
    "copy-gone-as-typed-back": 0.043,
    "copy-lags-when-full": 0.15,
    "copy-stands-in-for-batch": 0.08,
    "debounce-flush": 0.1,
    "enter-splits": 0.058,
    "enter-takes-in-copied-draft": 0.017,
    "erase-to-base": 0.01,
    "flush-sends-nothing": 0.012,
    "flush-then-splice": 0.041,
    "held-draft-copied": 0.26,
    "ime-Enter-after-end": 0.0027,
    "ime-Enter-composing": 0.015,
    "ime-Enter-flagged": 0.018,
    "ime-Escape-after-end": 0.003,
    "ime-Escape-composing": 0.014,
    "ime-Escape-flagged": 0.02,
    "older-copy-goes-at-flush": 0.013,
    "remote-under-draft": 0.2,
    "remote-while-composing": 0.061,
    "replay-under-draft": 0.043,
    "replay-while-composing": 0.021,
    "skip": 0.84,
    "splice-over-unsent-draft": 0.0028,
    "stand-in-typed-over": 0.037,
    "typed-over-held-text": 0.016,
    "undo-applied": 0.11,
    "undo-over-draft": 0.035,
    "undo-over-later-text": 0.047,
    "undo-while-composing": 0.035,
    "unload-asks": 0.0078,
    "unload-copies": 0.019,
    "unload-flushes": 0.0085,
    "unload-leaves-copied-draft": 0.06,
  },
};

const show = ([example]: [DraftExample]): string =>
  `counterexample: start ${JSON.stringify(example.start)}\ncommands\n${
    example.commands.map((c, i) => `  ${i} ${JSON.stringify(c)}`).join("\n")}`;

test("outline draft property", async () => {
  await checkGateProperty({
    suite: "outline draft property", file: "outline/draft.prop.ts", arbs: [draftExampleArb],
    predicate: async (example: DraftExample) => {
      const run = await runDraftExample(example);
      for (const label of run.labels) bump(tally, label);
      if (run.problems.length > 0) throw new Error(run.problems.join("\n"));
    },
    numRuns: NUM_RUNS, limitMs: PROPERTY_LIMIT_MS, show, tally, reach: REACH,
  });
});
