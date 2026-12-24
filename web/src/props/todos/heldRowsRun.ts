// pattern: Functional Core
// The due strip's rows property: drawn events run through the strip's own
// rules (todos/heldRows.ts, todos/stripHold.ts), over the real feed and a
// model server, and what the strip shows is checked against
// docs/architecture/contracts/frontend.md, "The due strip's rows". When it is
// held is worked out here from that section, by counting the browser's tasks.
import * as fc from "fast-check";
import type { BlockUid } from "../../api/brands";
import type { BlockOp } from "../../api/ops";
import { addDays } from "../../grammar/isoDate";
import { todoOf } from "../../grammar/todo";
import { titleReaderFor } from "../../replica/titles";
import { canonicalTitleOf, isoDateOf, orderIdxOf,
         uidOf } from "../../test-mint";
import { feedEntries, initialFeed, stepFeed,
         type FeedEvent } from "../../todos/feed";
import { heldRows } from "../../todos/heldRows";
import { stripEntries, type TodoEntry } from "../../todos/sections";
import { isHeld, pressSign, stepHold, still, UNHELD,
         type Hold } from "../../todos/stripHold";
import { applied, todosOf, type Server } from "./model";

const START = isoDateOf("2026-12-23");
const PAGES = ["Alpha", "Beta"].map(canonicalTitleOf);

export interface Machine {
  pressSign: typeof pressSign;
  stepHold: typeof stepHold;
  heldRows: typeof heldRows;
  /** For the line that says it failed. */
  stillFailed: (held: boolean, shown: boolean, now: boolean) => boolean;
}
export const REAL: Machine = {
  pressSign, stepHold, heldRows, stillFailed: still };

/** `failed`: the line that says so stands in for the rows. */
interface StripView {
  readonly rows: readonly TodoEntry[];
  readonly failed: boolean;
}
const NOTHING_SHOWN: StripView = { rows: [], failed: false };

/** What a block's marker becomes. A `half` one has a date that lacks its last
 * digit. */
export type Mark =
  | { readonly m: "due"; readonly state: "TODO" | "WAITING" | "DONE";
      /** Days from the note's first day. */
      readonly day: number }
  | { readonly m: "undated" | "half" | "gone" };

const ENDS =
  ["contextmenu", "dragend", "drop", "blur", "keydown"] as const;

export type Step =
  | { readonly t: "focus"; readonly pick: number }
  | { readonly t: "leave" }
  /** Typing in the block that has the focus. */
  | { readonly t: "type"; readonly mark: Mark; readonly acked: boolean }
  | { readonly t: "down" }
  /** `lost`: the button comes up unheard. */
  | { readonly t: "up"; readonly lost: boolean }
  /** A drag starts, by touch with no button down. The browser cancels the
   * pointer, and tells of no release. */
  | { readonly t: "drag" }
  /** A move of the mouse, which tells whether a button is down. */
  | { readonly t: "mouse" }
  /** A modifier key, which says nothing. */
  | { readonly t: "modifier" }
  /** Over, whatever the button does. */
  | { readonly t: "end"; readonly by: typeof ENDS[number] }
  /** The next task. */
  | { readonly t: "tick" }
  /** A row ticked in the strip itself. */
  | { readonly t: "own"; readonly pick: number; readonly by: "mouse" | "key" }
  /** Another device. */
  | { readonly t: "edit"; readonly pick: number; readonly mark: Mark }
  | { readonly t: "add"; readonly page: number; readonly mark: Mark }
  | { readonly t: "move"; readonly pick: number; readonly page: number }
  | { readonly t: "delete"; readonly pick: number }
  /** A load that reads now; its answer is a step of its own. */
  | { readonly t: "read" | "answer" | "no answer" }
  /** What draws the rows. */
  | { readonly t: "chunk" | "no chunk" }
  | { readonly t: "midnight" | "unmount" | "mount" };

export interface Example {
  readonly later: boolean;
  /** Whether the first answer, and what draws the rows, are there. */
  readonly start: "ready" | "loading" | "failed";
  readonly marks: readonly Mark[];
  readonly steps: readonly Step[];
}

const markArb: fc.Arbitrary<Mark> = fc.oneof(
  { weight: 6, arbitrary: fc.record({
    m: fc.constant("due" as const),
    state: fc.constantFrom("TODO" as const, "TODO" as const,
                           "WAITING" as const, "DONE" as const),
    day: fc.constantFrom(-1, 0, 0, 1) }) },
  { weight: 3, arbitrary: fc.record(
    { m: fc.constantFrom("undated" as const, "half" as const,
                         "half" as const, "gone" as const) }) });
/** Mostly rows the strip lists. */
const firstMarkArb: fc.Arbitrary<Mark> = fc.oneof(
  { weight: 4, arbitrary: fc.record({
    m: fc.constant("due" as const), state: fc.constant("TODO" as const),
    day: fc.constantFrom(-1, 0, 0) }) },
  { weight: 1, arbitrary: markArb });
const pick = fc.nat({ max: 5 });
const page = fc.nat({ max: 1 });

const just = (...ts: ("leave" | "down" | "drag" | "mouse" | "modifier" | "tick" | "read"
  | "answer" | "no answer" | "chunk" | "no chunk" | "midnight" | "unmount"
  | "mount")[]) => fc.record({ t: fc.constantFrom(...ts) });

export const exampleArb: fc.Arbitrary<Example> = fc.record({
  later: fc.boolean(),
  start: fc.constantFrom("ready" as const, "ready" as const,
                         "loading" as const, "failed" as const),
  marks: fc.array(firstMarkArb, { minLength: 1, maxLength: 5 }),
  steps: fc.array(fc.oneof(
    { weight: 6, arbitrary: fc.record({ t: fc.constant("focus" as const),
                                        pick }) },
    { weight: 5, arbitrary: fc.record({ t: fc.constant("type" as const),
      mark: markArb, acked: fc.boolean() }) },
    { weight: 8, arbitrary: just("leave", "down", "down", "drag") },
    { weight: 3, arbitrary: fc.record({ t: fc.constant("up" as const),
                                        lost: fc.boolean() }) },
    { weight: 2, arbitrary: just("mouse", "mouse", "modifier") },
    { weight: 2, arbitrary: fc.record({ t: fc.constant("end" as const),
                                        by: fc.constantFrom(...ENDS) }) },
    { weight: 7, arbitrary: just("tick") },
    { weight: 3, arbitrary: fc.record({ t: fc.constant("own" as const),
      pick, by: fc.constantFrom("mouse" as const, "key" as const) }) },
    { weight: 6, arbitrary: fc.record({ t: fc.constant("edit" as const),
                                        pick, mark: markArb }) },
    { weight: 2, arbitrary: fc.record({ t: fc.constant("add" as const),
                                        page, mark: markArb }) },
    { weight: 1, arbitrary: fc.record({ t: fc.constant("move" as const),
                                        pick, page }) },
    { weight: 2, arbitrary: fc.record({ t: fc.constant("delete" as const),
                                        pick }) },
    { weight: 5, arbitrary: just("read", "answer", "answer", "no answer") },
    { weight: 4, arbitrary: just("chunk", "chunk", "no chunk") },
    { weight: 2, arbitrary: just("midnight", "unmount", "mount") },
  ), { maxLength: 24 }),
});

export interface HeldRun { problems: string[]; reached: Set<string> }

export function runHeld({ later, start, marks, steps }: Example,
                        machine: Machine = REAL): HeldRun {
  const problems: string[] = [];
  const reached = new Set<string>();
  const day = later ? addDays(START, 1) : START;
  const note = later ? day : "today";
  let today = START;
  let words = 0;
  const textOf = (mark: Mark): string => {
    const body = `words ${words++}`;
    if (mark.m === "due") {
      return `{{${mark.state} | due: ${addDays(day, mark.day)}}} ${body}`;
    }
    if (mark.m === "gone") return body;
    return mark.m === "undated" ? `{{TODO}} ${body}`
      : `{{TODO | due: ${START.slice(0, -1)}}} ${body}`;
  };
  const answer = (): TodoEntry[] => todosOf(server)
    .filter((b) => todoOf(b.text) !== null)
    .map((b) => ({ uid: b.uid, text: b.text, page_title: b.page,
                   created_at: 1, updated_at: 1 }));

  let server: Server = marks.map((mark, i) => ({
    uid: uidOf(`tuid-${i}`), text: textOf(mark), page: PAGES[i % 2],
    parent: null }));
  let feed = initialFeed;
  let batches = 0;
  let loads = 0;
  let read: { id: number; entries: TodoEntry[] } | null = null;
  const tell = (event: FeedEvent) => { feed = stepFeed(feed, event); };
  const load = () => {
    tell({ type: "load-started", load: ++loads });
    read = { id: loads, entries: answer() };
  };
  const land = () => {
    if (read) tell({ type: "loaded", load: read.id, entries: read.entries });
    read = null;
  };
  const miss = () => {
    if (read) tell({ type: "load-failed", load: read.id, message: "no" });
    read = null;
  };
  let chunk: "loading" | "ok" | "error" = start === "ready" ? "ok" : "loading";
  load();
  if (start === "ready") land();
  if (start === "failed") miss();

  // The strip: what its hooks keep, and the timer they set.
  let mounted = true;
  let hold: Hold = UNHELD;
  let timer = false;
  let shown: StripView = NOTHING_SHOWN;
  let dragged = false;
  const hear = (type: string, more: { buttons?: number; key?: string } = {}) => {
    if (!mounted) return;
    const sign = machine.pressSign({ type, ...more });
    if (sign === null) return;
    tellHold({ t: sign });
    if (sign === "end") timer = true;
  };
  const tellHold = (event: Parameters<typeof stepHold>[1]) => {
    if (mounted) hold = machine.stepHold(hold, event);
  };
  // The page.
  let focus: BlockUid | null = null;
  let button = false;
  // The contract's reading: a hold lasts to the end of the task it ends in.
  let task = 0;
  let editedIn = -1;
  let pressed = false;
  let pressedIn = -1;
  const holds = () => focus !== null || editedIn === task
    || pressed || pressedIn === task;
  /** What the strip last knew of each block. */
  const known = new Map<BlockUid, string>();
  const keyOf = (e: TodoEntry) => `${e.uid} ${e.page_title} ${e.text}`;

  const enter = (uid: BlockUid) => {
    if (focus === null && editedIn === task) reached.add("block to block");
    focus = uid;
    tellHold({ t: "edit" });
  };
  const leave = () => {
    if (focus === null) return;
    focus = null;
    if (mounted) editedIn = task;
    timer = mounted;
  };
  const down = () => {
    if (pressed) reached.add("pressed after a lost release");
    button = true;
    pressed = mounted;
    dragged = false;
    hear("mousedown");
  };
  /** The press is over by the contract; `type` tells the strip. */
  const end = (type: string, buttons?: number) => {
    if (pressed) pressedIn = task;
    pressed = false;
    hear(type, { buttons, key: "x" });
  };

  const render = (what: string) => {
    if (!mounted) return;
    const entries = feedEntries(feed);
    for (const e of entries ?? []) known.set(e.uid, keyOf(e));
    const due = entries === null ? [] : stripEntries(entries, note, today);
    const now: StripView = {
      rows: chunk === "ok" ? due : [],
      failed: entries === null ? feed.error !== null
        : chunk === "error",
    };
    const before = shown;
    const held = holds();
    const fold = (from: StripView): StripView => ({
      rows: machine.heldRows({ held: isHeld(hold), shown: from.rows,
                               due: now.rows, entries: entries ?? [] }),
      failed: machine.stillFailed(isHeld(hold), from.failed, now.failed),
    });
    const view = fold(before);
    const say = (problem: string) => problems.push(`${problem} (after ${what}; ${
      held ? "" : "not "}held, shows ${JSON.stringify(view)})`);
    const uids = (v: StripView) => v.rows.map((e) => e.uid).join();
    const all = (v: StripView) =>
      `${String(v.failed)} ${v.rows.map(keyOf).join("\n")}`;

    if (isHeld(hold) && !held) say("stuck: held with nothing to hold it");
    if (!isHeld(hold) && held) say("early: let go of too soon");
    if (held && uids(view) !== uids(before)) {
      say("frozen: a row came, went or moved");
    }
    if (held && view.failed !== before.failed) {
      say("frozen: the line that it failed came or went");
    }
    if (!held && all(view) !== all(now)) {
      say("exact: does not show what is due");
    }
    if (view.rows.some((e) => keyOf(e) !== known.get(e.uid))) {
      say("live: a row is out of date");
    }
    if (all(fold(view)) !== all(view)) {
      say("still: it changes with nothing to change it");
    }

    if (held) {
      const kept = before.rows.filter((e) =>
        !now.rows.some((n) => n.uid === e.uid));
      const out = now.rows.filter((n) =>
        !before.rows.some((e) => e.uid === n.uid));
      if (kept.length > 0) reached.add("a row kept");
      if (kept.length > 0 && now.rows.length === 0) reached.add("strip kept");
      if (kept.some((e) => !entries?.some((n) => n.uid === e.uid))) {
        reached.add("a row kept that the feed lost");
      }
      if (out.length > 0 && before.rows.length > 0) reached.add("a row waits");
      if (out.length > 0 && before.rows.length === 0) {
        reached.add("strip waits");
        if (what === "answer") reached.add("a late answer waits");
        if (what === "chunk") reached.add("a late chunk waits");
      }
      if (kept.length + out.length === 0 && uids(now) !== uids(before)) {
        reached.add("the order kept");
      }
      if (now.failed && !before.failed) reached.add("a failure waits");
      if (before.failed && !now.failed) reached.add("a failure's line kept");
      if (what === "midnight" && kept.length > 0) {
        reached.add("kept over midnight");
      }
      if (focus === null && pressed && kept.length + out.length > 0) {
        reached.add("held by a press alone");
        if (dragged) reached.add("held by a drag alone");
      }
    }
    shown = view;
  };

  const write = (uid: BlockUid, text: string, acked: boolean) => {
    const ops: BlockOp[] = [{ op: "update_text", uid, text }];
    const title = server.find((b) => b.uid === uid)?.page ?? null;
    const id = `local-${batches++}`;
    server = applied(server, ops, titleReaderFor(false));
    tell({ type: "local", id, ops, title, nowMs: 2 });
    if (acked) tell({ type: "delivered", id });
  };
  const remote = (ops: BlockOp[]) => {
    server = applied(server, ops, titleReaderFor(false));
    tell({ type: "remote", ops, nowMs: 2 });
  };
  const blockAt = (n: number) => server[n % server.length];
  const tick = () => {
    task += 1;
    if (timer) tellHold({ t: "settle", editing: focus !== null });
    timer = false;
  };

  const take = (step: Step): void => {
    switch (step.t) {
      case "focus":
        if (server.length > 0) enter(blockAt(step.pick).uid);
        return;
      case "leave": leave(); return;
      case "type":
        if (focus !== null) write(focus, textOf(step.mark), step.acked);
        return;
      case "down":
        if (!button) down();
        return;
      case "up":
        if (button && step.lost && pressed) reached.add("release lost");
        if (button && !step.lost && !dragged) end("mouseup");
        button = false;
        return;
      case "drag":
        if (!button) reached.add("dragged by touch");
        pressed = dragged = mounted;
        hear("dragstart");
        hear("pointercancel");
        return;
      case "mouse":
        hear("mousemove", { buttons: button ? 1 : 0 });
        if (!button) end("mousemove", 0);
        return;
      case "modifier": hear("keydown", { key: "Shift" }); return;
      case "end": end(step.by); return;
      case "tick": tick(); return;
      case "own": {
        const row = shown.rows[step.pick % (shown.rows.length || 1)];
        if (!mounted || button || row === undefined) return;
        if (step.by === "key") {
          if (focus !== null) return;
          end("keydown");
          tick();
        } else {
          down();
          leave();
          button = false;
          end("mouseup");
        }
        // The write has nothing to start from for a block that is gone.
        if (!server.some((b) => b.uid === row.uid)) return;
        write(row.uid, textOf({ m: "due", state: "DONE", day: 0 }), true);
        reached.add(`ticked by ${step.by}`);
        return;
      }
      case "edit":
        if (server.length === 0) return;
        remote([{ op: "update_text", uid: blockAt(step.pick).uid,
                  text: textOf(step.mark) }]);
        return;
      case "add":
        remote([{ op: "create", uid: uidOf(`tuid-new${batches++}`),
                  page_title: PAGES[step.page], parent_uid: null,
                  order_idx: orderIdxOf(1), text: textOf(step.mark) }]);
        return;
      case "move":
        if (server.length === 0) return;
        remote([{ op: "move", uid: blockAt(step.pick).uid, parent_uid: null,
                  order_idx: orderIdxOf(1), page_title: PAGES[step.page] }]);
        return;
      case "delete": {
        if (server.length === 0) return;
        const { uid } = blockAt(step.pick);
        remote([{ op: "delete", uid }]);
        if (uid === focus) leave();
        return;
      }
      case "read": load(); return;
      case "answer": land(); return;
      case "no answer": miss(); return;
      case "chunk": chunk = "ok"; return;
      case "no chunk":
        // It is asked for once there is any todo.
        if (chunk !== "ok" && feedEntries(feed)?.length) chunk = "error";
        return;
      case "midnight": today = addDays(today, 1); return;
      case "unmount":
        mounted = false;
        timer = false;
        pressed = false;
        editedIn = pressedIn = -1;
        shown = NOTHING_SHOWN;
        return;
      case "mount":
        if (mounted) return;
        mounted = true;
        hold = { ...UNHELD, editing: focus !== null };
        return;
      default: {
        const exhaustive: never = step;
        return exhaustive;
      }
    }
  };

  render("the start");
  const last: Step[] = [{ t: "mount" }, { t: "leave" },
                        { t: "up", lost: true }, { t: "mouse" }, { t: "tick" }];
  for (const step of [...steps, ...last]) {
    if (problems.length > 0) break;
    take(step);
    render(step.t);
  }
  if (problems.length === 0 && holds()) problems.push("stuck: never let go of");
  return { problems, reached };
}
