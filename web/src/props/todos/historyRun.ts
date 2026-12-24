// pattern: Imperative Shell
// The undo history property: changes made from a list and edits in outlines,
// undone and redone by key and by a notice's Undo while earlier replays are
// still out, run through outline/undoManager.ts and compared with a model.
// The model has no stacks: each change knows where it is and since when.
import * as fc from "fast-check";
import { dropHistory, performRedo, performUndo, recordHistory,
         resetHistory, setHistoryPageLoader, undoChange, type ListEntry,
         type ListReplay } from "../../outline/undoManager";
import type { HistoryEntry } from "../../outline/history";
import { makeSync } from "../../test-helpers";
import { canonicalTitleOf, uidOf } from "../../test-mint";

type Kind = "undo" | "redo";

export type Step =
  /** `at once`: its replays need read nothing. */
  | { readonly t: "list"; readonly atOnce: boolean }
  | { readonly t: "outline" }
  | { readonly t: Kind }
  /** The Undo on the notice of one of the list's changes. */
  | { readonly t: "button"; readonly pick: number }
  /** The replay that is running ends. */
  | { readonly t: "end"; readonly as: ListReplay }
  /** The server refuses a change that was sent. */
  | { readonly t: "refuse"; readonly pick: number };

export interface Example {
  readonly steps: readonly Step[];
  /** What is replayed to the end after the steps. */
  readonly last: Kind;
}

const pick = fc.nat({ max: 7 });
const stepArb: fc.Arbitrary<Step> = fc.oneof(
  { weight: 4, arbitrary: fc.record(
    { t: fc.constant("list" as const), atOnce: fc.boolean() }) },
  { weight: 2, arbitrary: fc.constant({ t: "outline" } as const) },
  { weight: 5, arbitrary: fc.constant({ t: "undo" } as const) },
  { weight: 3, arbitrary: fc.constant({ t: "redo" } as const) },
  { weight: 2, arbitrary: fc.record({ t: fc.constant("button" as const), pick }) },
  { weight: 5, arbitrary: fc.record({
    t: fc.constant("end" as const),
    as: fc.constantFrom<ListReplay[]>("sent", "sent", "kept", "gone") }) },
  { weight: 1, arbitrary: fc.record({ t: fc.constant("refuse" as const), pick }) },
);
export const exampleArb: fc.Arbitrary<Example> = fc.record({
  steps: fc.array(stepArb, { maxLength: 24, size: "max" }),
  last: fc.constantFrom<Kind>("undo", "redo"),
});

/** A change as the model has it. */
interface Change {
  readonly id: number;
  /** Null for an outline's edit. */
  readonly list: ListEntry | null;
  /** The stack that should hold it, or none. */
  on: Kind | null;
  since: number;
}

interface Replay {
  readonly change: Change;
  readonly kind: Kind;
  readonly was: number;
  readonly at: number;
}

/** Long enough for every replay queued behind one another to have its turn. */
const settled = async () => {
  for (let i = 0; i < 200; i++) await Promise.resolve();
};

export async function runHistory(
  { steps, last }: Example,
): Promise<{ problems: string[]; reached: Set<string> }> {
  const problems: string[] = [];
  const reached = new Set<string>();
  const changes: Change[] = [];
  /** Pressed and not over, first one running. */
  const out: Replay[] = [];
  const started: string[] = [];
  const wanted: string[] = [];
  let end: ((as: ListReplay) => void) | null = null;
  let clock = 0;
  let recordedAt = 0;

  const sync = makeSync();
  resetHistory();
  const unload = setHistoryPageLoader((title) => new Promise((resolve) => {
    // An outline's replay is known by its page until it is sent.
    end = () => { end = null; resolve([]); };
    started.push(`? ${title}`);
  }));
  const enqueue = sync.enqueue;
  sync.enqueue = (ops, scope) => {
    const [op] = ops;
    if (op.op !== "update_text") throw new Error("not an outline's edit");
    started[started.length - 1] = `${op.text} ${op.uid.slice("tuid-".length)}`;
    return enqueue(ops, scope);
  };

  const listEntry = (id: number, atOnce: boolean): ListEntry => ({
    freshAssets: [],
    replay: (kind) => {
      started.push(`${kind} ${id}`);
      if (atOnce) {
        over("sent");
        return Promise.resolve("sent");
      }
      return new Promise((resolve) => {
        end = (as) => { end = null; resolve(as); };
      });
    },
  });
  const outlineEntry = (id: number): HistoryEntry => {
    const op = (text: Kind) =>
      ({ op: "update_text", uid: uidOf(`tuid-${id}`), text }) as const;
    return {
      pageTitle: canonicalTitleOf(`Page ${id}`),
      ops: [op("redo")], inverse: [op("undo")],
      anchors: { ops: [null], inverse: [null] }, freshAssets: [],
      focusBefore: null, focusAfter: null,
    };
  };
  const record = (entry: HistoryEntry | ListEntry) => {
    recordHistory(entry);
    recordedAt = ++clock;
    for (const c of changes) if (c.on === "redo") c.on = null;
    changes.push({ id: changes.length, list: "replay" in entry ? entry : null,
                   on: "undo", since: recordedAt });
    if (out.length > 0) reached.add("made while a replay is out");
  };

  const newest = (kind: Kind): Change | undefined =>
    changes.filter((c) => c.on === kind).sort((a, b) => b.since - a.since)[0];
  /** What the model says of a press that takes `change`. */
  const taken = (change: Change, kind: Kind) => {
    if (out.length > 0) reached.add("pressed while a replay is out");
    if (out.some((r) => r.change === change)) {
      reached.add("undone and redone before either is over");
    }
    if (kind === "undo" && change !== newest("undo")) {
      reached.add("an Undo that is not the newest");
    }
    wanted.push(`${kind} ${change.id}`);
    out.push({ change, kind, was: change.since, at: ++clock });
    change.on = kind === "undo" ? "redo" : "undo";
    change.since = clock;
  };
  /** The first replay out is over. */
  const over = (as: ListReplay) => {
    const replay = out.shift();
    if (!replay) {
      problems.push("order: a replay ran that nothing asked for");
      return;
    }
    const { change, kind, was, at } = replay;
    if (as === "gone") change.on = null;
    if (as !== "kept") return;
    reached.add(`a kept ${kind}`);
    if (out.some((r) => r.change !== change)) {
      reached.add("kept with another out");
    }
    change.since = was;
    change.on = kind === "redo" && recordedAt > at ? null : kind;
  };
  const press = (kind: Kind) => {
    const change = newest(kind);
    if (change) taken(change, kind);
    const did = kind === "undo" ? performUndo(sync) : performRedo(sync);
    if (did !== (change !== undefined)) {
      problems.push(`${kind}: ${did ? "took a change" : "found nothing"}, not ${
        change ? `change ${change.id}` : "nothing"}`);
    }
  };
  const finish = async (as: ListReplay) => {
    if (end === null || out.length === 0) return;
    const { change } = out[0];
    // An outline's replay always ends sent here.
    const how = change.list ? as : "sent";
    const run = end;
    over(how);
    run(how);
    await settled();
  };

  const step = async (s: Step) => {
    switch (s.t) {
      case "list": record(listEntry(changes.length, s.atOnce)); break;
      case "outline": record(outlineEntry(changes.length)); break;
      case "undo": case "redo": press(s.t); break;
      case "end": await finish(s.as); break;
      case "button": case "refuse": {
        const lists = changes.flatMap((change) =>
          change.list ? [{ change, entry: change.list }] : []);
        if (lists.length === 0) break;
        const { change, entry } = lists[s.pick % lists.length];
        if (s.t === "refuse") {
          // Its own replay may still put it back.
          if (out.some((r) => r.change === change)) break;
          reached.add("a refused change");
          change.on = null;
          dropHistory(entry);
          break;
        }
        if (change.on === "undo") taken(change, "undo");
        else reached.add("an Undo already done");
        undoChange(entry);
      }
    }
    await settled();
  };
  const compare = () => {
    if (started.length > wanted.length
        || started.some((s, i) => s !== wanted[i] && !s.startsWith("?"))) {
      problems.push(`order: ran ${started.join(", ")}; pressed ${wanted.join(", ")}`);
    }
  };

  try {
    for (const s of steps) {
      await step(s);
      compare();
      if (problems.length > 0) return { problems, reached };
    }
    while (out.length > 0 && end !== null) await finish("sent");
    if (out.length > 0) problems.push("stuck: a replay never began");
    // What is on each stack, in its order, shows as it is replayed. Every
    // change is on the undo stack after the redo, so both are seen.
    for (const kind of last === "undo" ? ["undo", "redo"] as const
      : ["redo", "undo"] as const) {
      for (let i = 0; i <= changes.length && problems.length === 0; i++) {
        if (newest(kind) === undefined) {
          press(kind);
          break;
        }
        press(kind);
        await settled();
        await finish("sent");
        compare();
      }
    }
    await settled();
    if (started.length !== wanted.length) {
      problems.push(`stuck: ran ${started.length} of ${wanted.length}`);
    }
    return { problems, reached };
  } finally {
    unload();
    resetHistory();
  }
}
