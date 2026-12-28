// pattern: Functional Core
// Runs one drawn example through the todo feed the way its provider drives
// it, beside the model (model.ts), and checks every step. After the last
// step everything still on its way arrives and one load answers. Stops at
// the first step with a problem and returns every problem found there, each
// led by the invariant it breaks.
import type { BlockUid, CanonicalTitle, RawTitle } from "../../api/brands";
import type { BlockOp } from "../../api/ops";
import { titleReaderFor } from "../../replica/titles";
import { canonicalTitleOf, orderIdxOf, uidOf } from "../../test-mint";
import { feedEntries, initialFeed, stepFeed, type FeedEvent,
         type FeedState } from "../../todos/feed";
import type { TodoEntry } from "../../todos/sections";
import type { Example, Mark, OpDraw, Step } from "./arbitraries";
import { applied, isTodoText, loadLanded, loadStarted, made, neverKept, refused,
         reported, showing, todosOf, told, under, type Edit, type Queued,
         type Server } from "./model";

export type Reducer = (state: FeedState, event: FeedEvent) => FeedState;
export const REAL: Reducer = stepFeed;

export interface RunResult {
  readonly problems: readonly string[];
  /** The named paths this example reached, for the suite's tally. */
  readonly reached: ReadonlySet<string>;
  /** The step the problems were found at, or the step count when none. */
  readonly at: number;
}

interface Load {
  readonly id: number;
  /** What the server listed when the load read it, and at which step. */
  readonly read: { at: number; entries: readonly TodoEntry[] } | null;
}

export const PAGES = ["Alpha", "Beta", "Gamma"].map(canonicalTitleOf);
export const stored = titleReaderFor(false);
const [a, b, c, d, e] =
  ["a", "b", "c", "d", "e"].map((tag) => uidOf(`tuid-${tag}`));

export const START: Server = [
  { uid: a, text: "{{TODO}} a", page: PAGES[0], parent: null },
  { uid: b, text: "{{TODO}} b", page: PAGES[0], parent: a },
  { uid: c, text: "c", page: PAGES[0], parent: null },
  { uid: d, text: "d", page: PAGES[1], parent: null },
  { uid: e, text: "{{DONE}} e", page: PAGES[1], parent: d },
];

const listOf = (entries: readonly TodoEntry[] | null): string =>
  entries === null ? "null"
    : entries.map((t) => `${t.page_title}/${t.uid}/${t.text}` +
      (t.parent ? ` in ${t.parent}` : "") +
      (t.section ? ` under ${t.section.uid}/${t.section.text}` : ""))
      .join(" | ");

const serverList = (server: Server): TodoEntry[] =>
  todosOf(server).map((t) => {
    const { parent, section } = under(server, t);
    return { uid: t.uid, text: t.text, page_title: t.page,
             created_at: 1, updated_at: 1,
             ...(section && { section: { uid: section.uid,
                                         text: section.text } }),
             ...(parent && { parent: parent.uid }) };
  });

export const textOf = (mark: Mark, id: number): string =>
  mark === null ? `plain ${id}` : `{{${mark}}} ${id}`;

const isText = (op: BlockOp): op is Extract<BlockOp, { text: string }> =>
  op.op === "create" || op.op === "update_text";

export function runExample(
  example: Example, reduce: Reducer = REAL,
): RunResult {
  const reached = new Set<string>();
  let problems: string[] = [];
  let state = initialFeed;
  let server = START;
  let queue: Queued[] = [];
  let edits: readonly Edit[] = [];
  /** The batches an earlier page load made, which come before the others. */
  const left = new Set<string>();
  let delivering = false;
  let untold: (readonly BlockOp[])[] = [];
  let loads: Load[] = [];
  let live: number | null = null;
  let landed = false;
  let failed = false;
  let nextId = 0;
  let now = 0;
  const pool: BlockUid[] = [a, b, c, d, e];
  /** Where each block was made, for an op on one the server lacks. */
  const madeOn = new Map<BlockUid, CanonicalTitle>();
  /** Every block that was a todo, or the line one is under, at some time, on
   * any device. */
  const everMattered = new Set<BlockUid>();
  const noteMattering = (): void => {
    for (const { uid, section } of serverList(server)) {
      everMattered.add(uid);
      if (section) everMattered.add(section.uid);
    }
  };
  noteMattering();

  const pageOf = (uid: BlockUid): CanonicalTitle =>
    server.find((x) => x.uid === uid)?.page ?? madeOn.get(uid) ?? PAGES[0];

  /** Blocks whose latest op here is a delete, which an undo can make again. */
  const deletedHere = new Set<BlockUid>();

  /** Blocks the server has had: all another device can know of. */
  const shared = new Set(pool);
  const receive = (ops: readonly BlockOp[]): void => {
    server = applied(server, ops, stored);
    for (const block of server) shared.add(block.uid);
    noteMattering();
  };

  const opOf = (draw: OpDraw, from: readonly BlockUid[]): BlockOp => {
    const id = nextId++;
    if (draw.t === "create") {
      const parent = draw.under === null ? null : from[draw.under % from.length];
      const page: RawTitle = parent === null ? PAGES[draw.page] : pageOf(parent);
      const uid = uidOf(`tuid-new${id}`);
      pool.push(uid);
      madeOn.set(uid, stored(page));
      return { op: "create", uid, page_title: page, parent_uid: parent,
               order_idx: orderIdxOf(id), text: textOf(draw.mark, id) };
    }
    if (draw.t === "again") {
      const gone = [...deletedHere].filter((uid) => from.includes(uid));
      if (from === pool && gone.length > 0) {
        const uid = gone[draw.pick % gone.length];
        madeOn.set(uid, pageOf(uid));
        return { op: "create", uid, page_title: pageOf(uid), parent_uid: null,
                 order_idx: orderIdxOf(id), text: textOf(draw.mark, id) };
      }
      return opOf({ t: "text", pick: draw.pick, mark: draw.mark, titled: true },
                  from);
    }
    const uid = from[draw.pick % from.length];
    switch (draw.t) {
      case "text":
        return { op: "update_text", uid, text: textOf(draw.mark, id),
                 page_title: draw.titled ? pageOf(uid) : null };
      case "delete": return { op: "delete", uid };
      case "collapse": return { op: "set_collapsed", uid, collapsed: true };
      case "move":
        return { op: "move", uid, parent_uid: null, order_idx: orderIdxOf(id),
                 page_title: PAGES[draw.page] };
    }
  };
  const drawn = (
    draws: readonly OpDraw[], known: readonly BlockUid[],
  ): BlockOp[] => {
    const ops = draws.map((draw) => {
      const op = opOf(draw, known);
      if (known === pool && op.op !== "create_page") {
        if (op.op === "delete") deletedHere.add(op.uid);
        else if (isText(op) && deletedHere.delete(op.uid)
                 && op.op === "create") {
          reached.add("deleted block made again");
        }
      }
      return op;
    });
    for (const op of ops) {
      if (isText(op) && isTodoText(op.text)) everMattered.add(op.uid);
    }
    return ops;
  };

  /** Dispatches `event`, and checks what holds of any one event. */
  const send = (event: FeedEvent): void => {
    const before = state;
    state = reduce(state, event);
    if (state !== before && feedEntries(state) !== feedEntries(before)
        && JSON.stringify(feedEntries(state))
          === JSON.stringify(feedEntries(before))) {
      problems.push(`array: ${event.type} gave a new array for the same list`);
    }
  };

  /** A batch that only types plain text into blocks that were never todos nor
   * the line one is under. */
  const onlyTypes = (ops: readonly BlockOp[]): boolean =>
    ops.every((op) => op.op === "set_collapsed"
      || (isText(op) && !everMattered.has(op.uid)));
  const checkTyping = (
    name: string, ops: readonly BlockOp[], before: FeedState, idle: boolean,
  ): void => {
    if (!onlyTypes(ops)) return;
    if (state.wanted !== before.wanted
        || feedEntries(state) !== feedEntries(before)) {
      problems.push(`typing: ${name} of plain text wanted a load or a render`);
    }
    if (name === "delivery") return;
    const inert = ops.every((op) => op.op === "set_collapsed"
      || (idle && (name === "news" || op.op === "create")));
    if (inert) reached.add("unrelated batch");
    if (inert && state !== before) {
      problems.push(`unrelated: ${name} of a batch that cannot matter ` +
                    "changed the state");
    }
  };

  const arrive = (): void => {
    const next = queue.findIndex((q) => q.arrived === null);
    if (next < 0) return;
    delivering = true;
    receive(queue[next].ops);
    queue = queue.map((q, i) => i === next ? { ...q, arrived: now } : q);
  };
  const ack = (pick: number): void => {
    const ready = queue.filter((q) => q.arrived !== null);
    if (ready.length === 0) return;
    const batch = ready[pick % ready.length];
    const earlier = queue.slice(0, queue.indexOf(batch));
    if (earlier.some((q) => q.ops.some((op) => isText(op)
        && batch.ops.some((mine) => isText(mine) && mine.uid === op.uid)))) {
      reached.add("newer text reported before older");
    }
    if (neverKept(batch.ops) && earlier.some((q) => q.ops.some((op) =>
      (isText(op) || op.op === "delete")
        && batch.ops.some((mine) => isText(mine) && mine.uid === op.uid)))) {
      reached.add("unkept create reported before older edits");
    }
    queue = queue.filter((q) => q !== batch);
    edits = reported(edits, batch);
    const before = state;
    const lines = sectionLines();
    send({ type: "delivered", id: batch.id });
    checkLoads("delivery", edits.filter((e) =>
      e.batch === batch.id && e.typed !== null && !e.free), lines);
    checkTyping("delivery", batch.ops, before, false);
    if (live !== null && onlyTypes(batch.ops) && batch.ops.some(isText)) {
      reached.add("typing delivered during a load");
    }
  };
  const tell = (): void => {
    const [ops, ...rest] = untold;
    if (ops === undefined) return;
    untold = rest;
    const before = state;
    const typed = new Set(queue.flatMap((q) => q.ops)
      .filter((op) => op.op === "update_text").map((op) => op.uid));
    const shows = showing(edits);
    if (live !== null) reached.add("remote batch during a load");
    noteDeletes(ops);
    noteSections(ops, "elsewhere");
    const lines = sectionLines();
    if (ops.some((op) => isText(op) && isTodoText(op.text)
        && typed.has(op.uid) && shows.get(op.uid)?.text === null
        && shows.get(op.uid)?.delivered === false)) {
      reached.add("another device's todo under a plain local edit");
    }
    edits = told(edits, ops);
    send({ type: "remote", ops, nowMs: now });
    checkTyping("news", ops, before, landed && live === null);
    checkLoads("news", ops.filter(isText), lines);
    const news = new Map(ops.filter(isText).map((op) => [op.uid, op.text]));
    for (const [uid, typed] of news) {
      if (!edits.some((e) => e.uid === uid)) {
        checkSection("news-text", uid, typed);
      }
    }
  };
  /** Every todo under the line `uid` must show it as `typed`. */
  const checkSection = (
    invariant: string, uid: BlockUid, typed: string,
  ): void => {
    for (const { uid: todo, section } of feedEntries(state) ?? []) {
      if (section?.uid === uid && section.text !== typed) {
        problems.push(`${invariant}: ${todo} is under ${section.text}, ` +
                      `last typed as ${typed}`);
      }
    }
  };
  const sectionLines = () =>
    new Set(feedEntries(state)?.map((t) => t.section?.uid));
  /** The server has a new text of one of `lines`. */
  const checkLoads = (
    name: string, typed: readonly { uid: BlockUid }[],
    lines: ReturnType<typeof sectionLines>,
  ): void => {
    if (typed.some((e) => lines.has(e.uid)) && !state.wanted) {
      problems.push(`section-load: ${name} of a section line wanted no load`);
    }
  };
  const noteSections = (ops: readonly BlockOp[], where: string): void => {
    const lines = sectionLines();
    if (ops.some((op) => op.op === "update_text" && lines.has(op.uid))) {
      reached.add(`section line of a listed todo edited ${where}`);
    }
  };
  const noteDeletes = (ops: readonly BlockOp[]): void => {
    if (ops.some((op) => op.op === "delete"
        && feedEntries(state)?.some((t) => t.uid === op.uid))) {
      reached.add("listed todo deleted");
    }
  };
  const start = (): void => {
    if (live !== null) reached.add("load superseded");
    live = nextId++;
    loads.push({ id: live, read: null });
    edits = loadStarted(edits, live);
    send({ type: "load-started", load: live });
    if (state.wanted) problems.push("wanted: still set after a load started");
  };
  const answer = (load: Load, ok: boolean): void => {
    loads = loads.filter((l) => l !== load);
    const before = state;
    const read = load.read ?? { at: now, entries: serverList(server) };
    const current = load.id === live;
    if (current) {
      live = null;
      failed = !ok;
      landed ||= ok;
      if (ok) edits = loadLanded(edits, load.id);
      if (ok) noteLanding(read);
      else reached.add("load fails");
    } else reached.add("superseded load answers");
    send(ok ? { type: "loaded", load: load.id, entries: read.entries }
      : { type: "load-failed", load: load.id, message: "500" });
    if (current && !ok && !state.wanted) {
      problems.push("wanted: not set after a load failed");
    }
    if (!current && state !== before) {
      problems.push(`stale: a superseded load's ${ok ? "answer" : "failure"} ` +
                    "changed the state");
    }
  };
  const noteLanding = (read: NonNullable<Load["read"]>): void => {
    const texts = new Map(read.entries.map((t) => [t.uid, t.text]));
    for (const [uid, { text, free }] of showing(edits)) {
      if (!free && (texts.get(uid) ?? null) !== text) {
        reached.add("stale load lands over a pending edit");
      }
    }
    if (queue.some((q) => q.arrived !== null && q.arrived < read.at
        && q.ops.some((op) => isText(op) && texts.get(op.uid) === op.text))) {
      reached.add("answer already holds a pending edit");
    }
  };

  const take = (step: Step): void => {
    switch (step.t) {
      case "local": {
        const ops = drawn(step.ops, pool);
        const id = `b${nextId++}`;
        const first = ops.find((op) => op.op !== "create_page");
        const title = step.titled && first ? pageOf(first.uid) : null;
        const before = state;
        noteDeletes(ops);
        noteSections(ops, "here");
        const listed = new Set(feedEntries(state)?.map((t) => t.uid));
        if (ops.some((op) => op.op === "create" && listed.has(op.uid))) {
          reached.add("listed block made again");
        }
        queue.push({ id, ops, arrived: null });
        edits = made(edits, id, ops, (op) =>
          (op.page_title ?? title) !== null || listed.has(op.uid));
        send({ type: "local", id, ops, title, nowMs: now });
        checkTyping("local edit", ops, before, landed && live === null);
        return;
      }
      case "left": {
        if (delivering) return;
        const ops = drawn(step.ops, pool);
        const id = `b${nextId++}`;
        const before = state;
        const listed = new Set(feedEntries(state)?.map((t) => t.uid));
        const texts = new Set(ops.filter(isText).map((op) => op.uid));
        if (edits.some((e) => !left.has(e.batch) && texts.has(e.uid))) {
          reached.add("leftover told under a newer edit");
        }
        const mine = queue.filter((q) => !left.has(q.id));
        const newer = edits.filter((e) => !left.has(e.batch));
        queue = [...queue.filter((q) => left.has(q.id)),
                 { id, ops, arrived: null }, ...mine];
        edits = [...made(edits.filter((e) => left.has(e.batch)), id, ops,
                         (op) => op.page_title != null || listed.has(op.uid)),
                 ...newer];
        left.add(id);
        send({ type: "local", id, ops, title: null, nowMs: now,
               leftover: true });
        checkTyping("leftover", ops, before, landed && live === null);
        return;
      }
      case "remote": {
        const ops = drawn(step.ops, [...shared]);
        receive(ops);
        untold.push(ops);
        return;
      }
      case "tell": return tell();
      case "arrive": return arrive();
      case "ack": return ack(step.pick);
      case "refuse": {
        const next = queue.find((q) => q.arrived === null);
        if (next === undefined) return;
        delivering = true;
        queue = queue.filter((q) => q !== next);
        edits = refused(edits, next.id);
        send({ type: "dropped", id: next.id });
        reached.add("batch dropped");
        return;
      }
      case "store":
        if (queue.length === 0) return;
        send({ type: "stored", id: queue[step.pick % queue.length].id });
        return;
      case "want": return send({ type: "want" });
      case "start": return start();
      case "read": {
        if (loads.length === 0) return;
        const at = step.pick % loads.length;
        loads = loads.map((l, i) => i !== at || l.read !== null ? l
          : { ...l, read: { at: now, entries: serverList(server) } });
        return;
      }
      case "answer":
        if (loads.length === 0) return;
        return answer(loads[step.pick % loads.length], step.ok);
    }
  };

  const check = (): void => {
    const entries = feedEntries(state);
    if ((entries !== null) !== landed) {
      problems.push(`null: listed=${entries !== null}, a load landed=${landed}`);
    }
    if ((state.error !== null) !== failed) {
      problems.push(`error: shown=${state.error !== null}, model=${failed}`);
    }
    if (entries === null) return;
    for (const [uid, edit] of showing(edits)) {
      if (edit.free) continue;
      const { text, typed, placed, delivered } = edit;
      if (typed !== null) checkSection("local-text", uid, typed);
      const shown = entries.find((t) => t.uid === uid)?.text ?? null;
      if (shown !== text && (placed || shown !== null)) {
        problems.push(`local-text: ${uid} shows ${shown ?? "nothing"}, the ` +
                      `${delivered ? "delivered" : "undelivered"} edit says ` +
                      (text ?? "no todo"));
      }
    }
    if (queue.length > 0 || untold.length > 0 || live !== null) return;
    if (state.wanted) return;
    if (now < example.steps.length) reached.add("settled with no load wanted");
    const want = listOf(serverList(server));
    if (listOf(entries) !== want) {
      problems.push(`settled: ${listOf(entries)}\n  the server has ${want}`);
    }
  };

  for (const [i, step] of example.steps.entries()) {
    now = i;
    take(step);
    check();
    if (problems.length > 0) {
      return { problems: problems.map((p) => `${p} (step ${i})`), reached, at: i };
    }
  }

  now = example.steps.length;
  while (untold.length > 0) tell();
  while (queue.length > 0) {
    arrive();
    ack(0);
  }
  start();
  answer(loads[loads.length - 1], true);
  check();
  const want = listOf(serverList(server));
  if (listOf(feedEntries(state)) !== want || state.wanted) {
    problems.push(`converge: ${listOf(feedEntries(state))}, wanted=` +
                  `${state.wanted}\n  the server has ${want}`);
  }
  problems = problems.map((p) => `${p} (at the end)`);
  return { problems, reached, at: example.steps.length };
}
