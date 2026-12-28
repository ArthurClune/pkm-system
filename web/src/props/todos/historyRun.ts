// pattern: Imperative Shell
// The undo history property: changes made from a list and edits in outlines,
// undone and redone by key and by a notice's Undo while earlier replays are
// still out, run through outline/undoManager.ts and compared with a model.
// The model has no stacks: each change knows where it is and since when. It
// holds each todo as its status, date, topic and words, and a list's change
// as what it made of the first three.
import * as fc from "fast-check";
import { dropHistory, performRedo, performUndo, recordHistory,
         resetHistory, setAssetReleaser, setHistoryPageLoader, undoChange, type ListEntry,
         type ListReplay } from "../../outline/undoManager";
import type { IsoDate } from "../../api/brands";
import type { HistoryEntry } from "../../outline/history";
import type { BlockNode } from "../../api/payloads";
import { MAX_OUTLINE_DEPTH } from "../../outline/depthCap";
import { block, makeSync } from "../../test-helpers";
import { canonicalTitleOf, isoDateOf, orderIdxOf, shaOf,
         uidOf } from "../../test-mint";
import { planChange, planUndo, reversed, type TodoChange,
         type TodoEdit } from "../../todos/todoWrites";

type Kind = "undo" | "redo";

export type Step =
  /** `at once`: its replays need read nothing. */
  | { readonly t: "list"; readonly atOnce: boolean; readonly todo: number;
      readonly asked: TodoChange }
  /** Another device edits a todo; null is its words. */
  | { readonly t: "edit"; readonly todo: number;
      readonly asked: TodoChange | null }
  /** `uploads`: undoing it deletes a file. */
  | { readonly t: "outline"; readonly uploads: boolean }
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

interface Todo {
  readonly state: "TODO" | "DONE";
  readonly due: IsoDate | null;
  readonly topic: string | null;
  readonly words: string;
}

const DAY = isoDateOf("2026-12-24");
const TODOS: readonly Todo[] = [
  { state: "TODO", due: null, topic: null, words: "milk" },
  { state: "TODO", due: DAY, topic: "Work", words: "slides" },
  { state: "DONE", due: null, topic: "Home", words: "bread" },
];

const pick = fc.nat({ max: 7 });
const todo = fc.nat({ max: TODOS.length - 1 });
const askedArb: fc.Arbitrary<TodoChange> = fc.oneof(
  { weight: 2, arbitrary: fc.constant({ kind: "toggle" } as const) },
  { weight: 2, arbitrary: fc.record({
    kind: fc.constant("due" as const),
    due: fc.constantFrom(null, DAY, isoDateOf("2026-12-28"),
                         isoDateOf("2027-01-04")) }) },
  { weight: 3, arbitrary: fc.record({
    kind: fc.constant("topic" as const),
    topic: fc.constantFrom(null, "Work", "Home", "Garden") }) },
);
const stepArb: fc.Arbitrary<Step> = fc.oneof(
  { weight: 5, arbitrary: fc.record(
    { t: fc.constant("list" as const), atOnce: fc.boolean(), todo,
      asked: askedArb }) },
  { weight: 2, arbitrary: fc.record({ t: fc.constant("outline" as const),
    uploads: fc.boolean() }) },
  { weight: 5, arbitrary: fc.constant({ t: "undo" } as const) },
  { weight: 3, arbitrary: fc.constant({ t: "redo" } as const) },
  { weight: 2, arbitrary: fc.record({ t: fc.constant("button" as const), pick }) },
  { weight: 5, arbitrary: fc.record({
    t: fc.constant("end" as const),
    as: fc.constantFrom<ListReplay[]>("sent", "sent", "kept", "gone") }) },
  { weight: 1, arbitrary: fc.record({ t: fc.constant("refuse" as const), pick }) },
  { weight: 1, arbitrary: fc.record({
    t: fc.constant("edit" as const), todo,
    asked: fc.option(askedArb, { freq: 2 }) }) },
);
/** An upload's undo pressed while that of the change after it is out: neither
 * may end up on two stacks, or come back once it is dropped. */
const uploadScene: fc.Arbitrary<Step[]> = fc.record({
  todo, first: fc.constantFrom<ListReplay[]>("sent", "kept", "gone"),
  last: fc.constantFrom<ListReplay[]>("kept", "kept", "sent"),
}).map(({ todo: n, first, last }) => [
  { t: "outline", uploads: true },
  { t: "list", atOnce: false, todo: n, asked: { kind: "toggle" } },
  { t: "undo" }, { t: "undo" }, { t: "end", as: first },
  { t: "end", as: last }]);
export const exampleArb: fc.Arbitrary<Example> = fc.record({
  steps: fc.array(fc.oneof(
    { weight: 60, arbitrary: stepArb.map((step) => [step]) },
    { weight: 1, arbitrary: uploadScene }), { maxLength: 28, size: "max" })
    .map((steps) => steps.flat()),
  last: fc.constantFrom<Kind>("undo", "redo"),
});

/** What a list's change made of a todo. */
interface Made { readonly todo: number; readonly before: Todo; readonly after: Todo }

/** A change as the model has it. */
interface Change {
  readonly id: number;
  /** Null for an outline's edit. */
  readonly list: { readonly entry: ListEntry; readonly made: Made } | null;
  /** The stack that should hold it, or none. */
  on: Kind | null;
  since: number;
  /** Whether it is made now, by what was sent. */
  made: boolean;
  /** Its undo deletes a file, so it can't be redone. */
  readonly uploads: boolean;
  /** The server refused it, or nothing of it was left to replay. */
  dropped: boolean;
}

interface Replay {
  readonly change: Change;
  readonly kind: Kind;
  readonly was: number;
  readonly at: number;
  /** What could be redone until this press, and since when. */
  readonly cleared: readonly { readonly c: Change; readonly since: number }[];
}

const written = ({ state, due, topic, words }: Todo): string =>
  `{{${state}${due === null ? "" : ` | due: ${due}`}${
    topic === null ? "" : ` | topic: ${topic}`}}} ${words}`;

const asAsked = (was: Todo, asked: TodoChange): Todo => {
  switch (asked.kind) {
    case "toggle":
      return { ...was, state: was.state === "DONE" ? "TODO" : "DONE" };
    case "due": return { ...was, due: asked.due };
    case "topic": return { ...was, topic: asked.topic };
  }
};

const same = (a: Todo, b: Todo): boolean => written(a) === written(b);

/** `now` with what differs between `from` and `to` put back as in `to`, each
 * part only while it is as in `from`. */
const putBack = (now: Todo, from: Todo, to: Todo): Todo => {
  const part = <K extends "state" | "due" | "topic">(key: K): Todo[K] =>
    from[key] !== to[key] && now[key] === from[key] ? to[key] : now[key];
  return { ...now, state: part("state"), due: part("due"),
           topic: part("topic") };
};

const PARENT = "tuid-parent";
/** A page whose blocks may not go under PARENT, which is at the cap. */
const full: BlockNode[] = Array.from({ length: MAX_OUTLINE_DEPTH - 1 })
  .reduce<BlockNode[]>((under, _, i) =>
    [block(`tuid-deep-${i}`, "", { children: under })], [block(PARENT, "")]);
const ORDER = { undo: orderIdxOf(0), redo: orderIdxOf(1) } as const;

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
  /** How many replays ran to their end. */
  let ended = 0;

  const sync = makeSync();
  resetHistory();
  setAssetReleaser({ release: () => Promise.resolve() });
  const unload = setHistoryPageLoader((title) => new Promise((resolve) => {
    // An outline's replay is known by its page until it is sent.
    const id = title.slice("Page ".length);
    end = (as) => {
      end = null;
      resolve(as === "kept" ? [block(`tuid-${id}`, ""), ...full] : []);
    };
    started.push(`? ${id}`);
  }));
  const enqueue = sync.enqueue;
  sync.enqueue = (ops, scope) => {
    const [op] = ops;
    if (op.op !== "move") throw new Error("not an outline's edit");
    started[started.length - 1] = `${op.order_idx === ORDER.undo
      ? "undo" : "redo"} ${op.uid.slice("tuid-".length)}`;
    return enqueue(ops, scope);
  };

  const todos = [...TODOS];
  const texts = TODOS.map(written);
  /** What a list does as its replay ends; "gone" is a todo not found. */
  const replayed = (made: Made, edit: TodoEdit, kind: Kind,
                    as: ListReplay): ListReplay => {
    if (as === "kept") return as;
    const inverse = planUndo(kind === "undo" ? edit : reversed(edit),
                             as === "gone" ? null : texts[made.todo]);
    if (inverse === null) return "gone";
    texts[made.todo] = inverse.after;
    return "sent";
  };
  const listEntry = (id: number, atOnce: boolean, made: Made,
                     edit: TodoEdit): ListEntry => ({
    freshAssets: [],
    replay: (kind) => {
      started.push(`${kind} ${id}`);
      if (atOnce) {
        over("sent");
        return Promise.resolve(replayed(made, edit, kind, "sent"));
      }
      return new Promise((resolve) => {
        end = (as) => {
          end = null;
          resolve(replayed(made, edit, kind, as));
        };
      });
    },
  });
  const outlineEntry = (id: number, uploads: boolean): HistoryEntry => {
    const op = (kind: Kind) => ({ op: "move", uid: uidOf(`tuid-${id}`),
      parent_uid: uidOf(PARENT), order_idx: ORDER[kind] }) as const;
    return {
      pageTitle: canonicalTitleOf(`Page ${id}`),
      ops: [op("redo")], inverse: [op("undo")],
      anchors: { ops: [null], inverse: [null] },
      freshAssets: uploads ? [shaOf("1".repeat(64))] : [],
      focusBefore: null, focusAfter: null,
    };
  };
  const record = (entry: HistoryEntry | ListEntry,
                  list: Change["list"] = null, uploads = false) => {
    recordHistory(entry);
    recordedAt = ++clock;
    for (const c of changes) if (c.on === "redo") c.on = null;
    changes.push({ id: changes.length, list,
                   on: "undo", since: recordedAt, made: true, uploads,
                   dropped: false });
    if (out.length > 0) reached.add("made while a replay is out");
  };
  const makeFromList = ({ todo: n, asked, atOnce }:
                        Extract<Step, { t: "list" }>) => {
    const edit = planChange(uidOf(`tuid-todo-${n}`),
                            canonicalTitleOf("List"), texts[n], asked);
    const made = { todo: n, before: todos[n], after: asAsked(todos[n], asked) };
    if (same(made.before, made.after)) {
      reached.add("a change that alters nothing");
      if (edit) problems.push("change: one that alters nothing was made");
      return;
    }
    if (!edit) {
      problems.push(`change: ${asked.kind} of todo ${n} was not made`);
      return;
    }
    todos[n] = made.after;
    texts[n] = edit.after;
    const entry = listEntry(changes.length, atOnce, made, edit);
    record(entry, { entry, made });
  };
  /** The first replay out puts back what it can: whether that is anything. */
  const reverse = (made: Made, kind: Kind): boolean => {
    const [from, to] = kind === "undo" ? [made.after, made.before]
      : [made.before, made.after];
    const now = todos[made.todo];
    const next = putBack(now, from, to);
    if (from.topic !== to.topic) {
      if (next.topic === now.topic) reached.add("a topic changed since");
      else {
        reached.add(`a topic's ${kind}`);
        if (!same(now, from)) reached.add("a topic's todo edited since");
      }
    }
    todos[made.todo] = next;
    return !same(now, next);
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
    const cleared = change.uploads ? changes.filter((c) => c.on === "redo")
      .map((c) => ({ c, since: c.since })) : [];
    for (const { c } of cleared) c.on = null;
    out.push({ change, kind, was: change.since, at: ++clock, cleared });
    change.dropped = false;
    change.on = kind === "redo" ? "undo" : change.uploads ? null : "redo";
    change.since = clock;
  };
  /** The first replay out is over. */
  const over = (asked: ListReplay) => {
    const replay = out.shift();
    if (!replay) {
      problems.push("order: a replay ran that nothing asked for");
      return;
    }
    const { change, kind, was, at, cleared } = replay;
    const as = asked === "sent" && change.list
      && !reverse(change.list.made, kind) ? "gone" : asked;
    ended += 1;
    if (as === "gone") {
      change.on = null;
      change.dropped = true;
    }
    if (as === "sent") change.made = kind === "redo";
    if (as === "kept") {
      reached.add(change.list ? `a kept ${kind}` : `an outline's kept ${kind}`);
      if (out.some((r) => r.change !== change)) {
        reached.add("kept with another out");
      }
      if (recordedAt < at) {
        for (const { c, since } of cleared) {
          if (c.dropped) reached.add("one dropped while it was cleared");
          // Else it was put back or pressed for since, and may be cleared by
          // another.
          else if (c.since === since) c.on = "redo";
        }
        if (cleared.length > 0) reached.add("an upload's kept undo");
      }
      // Else a later press has it.
      if (change.since === at) {
        change.since = was;
        change.on = kind === "redo" && recordedAt > at ? null : kind;
      }
    }
    // A change that is as the next replay would leave it is let be.
    while (out[0]?.change.made === (out[0]?.kind === "redo")) {
      reached.add("nothing to reverse");
      out.shift();
      wanted.splice(ended, 1);
    }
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
    // An outline's replay is sent or refused.
    const how = out[0].change.list || as === "kept" ? as : "sent";
    const run = end;
    over(how);
    run(how);
    await settled();
  };

  const step = async (s: Step) => {
    switch (s.t) {
      case "list": makeFromList(s); break;
      case "edit": {
        const was = todos[s.todo];
        todos[s.todo] = s.asked ? asAsked(was, s.asked)
          : { ...was, words: `${was.words}!` };
        texts[s.todo] = written(todos[s.todo]);
        break;
      }
      case "outline":
        record(outlineEntry(changes.length, s.uploads), null, s.uploads);
        break;
      case "undo": case "redo": press(s.t); break;
      case "end": await finish(s.as); break;
      case "button": case "refuse": {
        const lists = changes.flatMap((change) =>
          change.list ? [{ change, ...change.list }] : []);
        if (lists.length === 0) break;
        const { change, entry, made } = lists[s.pick % lists.length];
        if (s.t === "refuse") {
          // Its own replay may still put it back.
          if (out.some((r) => r.change === change)) break;
          reached.add("a refused change");
          change.on = null;
          change.dropped = true;
          dropHistory(entry);
          // The todo reads as before, unless more was written to it since.
          if (same(todos[made.todo], made.after)) {
            todos[made.todo] = made.before;
            texts[made.todo] = written(made.before);
          }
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
        || started.some((s, i) => s.startsWith("?")
          ? s.slice(2) !== wanted[i].split(" ")[1] : s !== wanted[i])) {
      problems.push(`order: ran ${started.join(", ")}; pressed ${wanted.join(", ")}`);
    }
    todos.forEach((is, n) => {
      if (texts[n] !== written(is)) {
        problems.push(`text: todo ${n} reads ${texts[n]}, not ${written(is)}`);
      }
    });
  };

  try {
    for (const s of steps) {
      await step(s);
      compare();
      if (problems.length > 0) return { problems, reached };
    }
    while (out.length > 0 && end !== null) {
      await finish("sent");
      compare();
      if (problems.length > 0) return { problems, reached };
    }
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
