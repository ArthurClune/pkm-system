// @vitest-environment jsdom
// pattern: Imperative Shell
// The draft property's teeth: the textarea keeps its own record of being
// dirty, as it once did, set by an edit and cleared only when the tree
// catches up with the edit, by an undo, or by a blur. The pending draft
// can end without the tree catching up (a flush-and-splice command, or a
// flush that sends nothing while a remote edit landed), and then the
// textarea keeps showing stale text. The property must name that `adopt`,
// or `pending` when a keystroke on the stale text reaches the outline first.
// A second mutant takes storage to keep up always, so an unload with the
// replica behind flushes the draft into memory and asks nothing (`unload`).
// The rest of that kind break the draft's copy on the device: what it holds
// (`copy`), the batch that stands for it (`takes`), and what an unload makes
// of it.
//
// And two undos of a text that something else changed since: one that puts
// the text from before the edit back over it, and one that puts that beside
// it. The property must name them `undo`.
import { vi } from "vitest";
import * as carrying from "../../outline/carryEdit";
import type { OutlineHandlers } from "../../outline/handlers";
import { expectMutantsCaught, type MutantCase } from "../gate";
import { captureFaultWarnings } from "../warningsCapture";
import { REAL_SEAM, runDraftExample, type DraftSeam, type DraftStore,
         type StepUnderWay } from "./draftHarness";
import { draftExampleArb, type DraftExample } from "./draftModel";

captureFaultWarnings("outline draft teeth");

const NUM_RUNS = 400;
const TIME_LIMIT_MS = 15_000;

function ownDirtyFlag(): DraftSeam {
  // the textarea's last edit while it counts itself dirty
  let dirty: string | null = null;
  return {
    wrapHandlers: (h: OutlineHandlers, treeText: () => string) => ({
      ...h,
      onDraftChange: (uid, text, holdFlush) => {
        dirty = text;
        h.onDraftChange(uid, text, holdFlush);
      },
      pendingDraft: (uid) => {
        const real = h.pendingDraft(uid);
        if (real !== null) return real;
        if (dirty !== null && treeText() !== dirty) {
          return { text: dirty, selection: null };
        }
        dirty = null;
        return null;
      },
      onUndo: () => {
        const undone = h.onUndo();
        if (undone) dirty = null;
        return undone;
      },
      onBlurBlock: (uid) => {
        dirty = null;
        h.onBlurBlock(uid);
      },
      subscribeDraftEnd: () => () => {},
    }),
  };
}

/** The undo comes to what `carry` says where something else changed. */
function carryMutant(carry: (to: string, live: string) => string): MutantCase {
  const { carryEdit } = carrying;
  return {
    catches: ["undo"],
    arm: () => {
      vi.spyOn(carrying, "carryEdit").mockImplementation((from, to, live) =>
        live === from ? carryEdit(from, to, live)
          : { text: carry(to, live), at: (offset) => offset });
    },
    disarm: () => { vi.restoreAllMocks(); },
  };
}

/** The outline keeps and sends its drafts through `wrap`'s calls. */
function storeMutant(
  catches: readonly string[],
  wrap: (real: DraftStore, at: StepUnderWay) => Partial<DraftStore>,
): DraftMutant {
  return { catches, seam: () => ({ ...REAL_SEAM,
    wrapStore: (real, at) => ({ ...real, ...wrap(real, at) }) }) };
}

interface DraftMutant extends MutantCase { seam?: () => DraftSeam }
const MUTANTS: Record<string, DraftMutant> = {
  "a textarea that keeps its own dirty flag":
    { catches: ["adopt", "pending"], seam: ownDirtyFlag },
  "an unload that takes storage to keep up": {
    catches: ["unload"],
    seam: () => ({ ...REAL_SEAM, storesAtOnce: () => true }),
  },
  "a held draft that is not kept": storeMutant(["copy"], (real, at) => ({
    keepDraft: (id, draft) => at.held || real.keepDraft(id, draft),
  })),
  "a copy that its draft leaves behind": storeMutant(["copy"], () => ({
    forgetDraft: () => undefined,
  })),
  "a copy that stays when the tree has its text":
    storeMutant(["copy"], (real, at) => ({
      forgetDraft: (id) => { if (!at.landing) real.forgetDraft(id); },
    })),
  "a draft forgotten before its batch is sent":
    storeMutant(["takes"], (real) => ({
      enqueue: (ops, scope, takesIn) => {
        if (takesIn !== undefined) real.forgetDraft(takesIn);
        return real.enqueue(ops, scope, takesIn);
      },
    })),
  "a draft forgotten though its batch has no copy":
    storeMutant(["copy"], (real) => ({
      enqueue: (ops, scope, takesIn) => {
        const write = real.enqueue(ops, scope, takesIn);
        if (takesIn !== undefined) real.forgetDraft(takesIn);
        return write;
      },
    })),
  "a batch that does not name its draft": storeMutant(["takes"], (real) => ({
    enqueue: (ops, scope) => real.enqueue(ops, scope),
  })),
  "an unload that goes by the draft's first write":
    storeMutant(["unload"], (real) => {
      const first = new Map<string, boolean>();
      return { keepDraft: (id, draft) => {
        const kept = real.keepDraft(id, draft);
        if (!first.has(id)) first.set(id, kept);
        return first.get(id) === true;
      } };
    }),
  "an unload that flushes a draft with a copy":
    storeMutant(["pending"], (real) => ({
      keepDraft: (id, draft) => { real.keepDraft(id, draft); return false; },
    })),
  "an undo that wins over a later text": carryMutant((to) => to),
  "an undo that puts the earlier text beside a later one":
    carryMutant((to, live) => `${live} ${to}`),
};

expectMutantsCaught({
  suite: "draft property",
  mutants: MUTANTS,
  arbs: [draftExampleArb],
  problems: async ({ seam }: DraftMutant, example: DraftExample) =>
    (await runDraftExample(example, seam?.())).problems,
  numRuns: NUM_RUNS, limitMs: TIME_LIMIT_MS,
  caughtBy: (line, rule) => line.includes(`}: ${rule}: `),
});
