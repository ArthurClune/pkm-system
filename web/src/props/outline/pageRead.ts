// pattern: Functional Core
// The example space of the page-read property, and the page as its rules
// define it (pageReadHarness.tsx runs an example).
import * as fc from "fast-check";
import type { BlockOp } from "../../api/ops";
import type { BlockUid } from "../../api/brands";
import type { BlockNode } from "../../api/payloads";
import { applyOps, findNode } from "../../outline/tree";
import { canonicalTitleOf, orderIdxOf, uidOf } from "../../test-helpers";
import { commandArb, PAGE_TITLE, treeArb, type Command } from "./arbitraries";
import { runSequence } from "./run";

export type Step =
  /** This tab changes the page: in its outline, or from a list if the page
   * is not on screen to edit. */
  | { kind: "write"; command: Command }
  /** The oldest write not yet stored goes into the replica, or stays in
   * memory. */
  | { kind: "store"; memory: boolean }
  /** The replica refuses the oldest write not yet stored, which starts a
   * repair whatever else waits. */
  | { kind: "deny" }
  /** This tab hears of the writes an earlier page load left. */
  | { kind: "tell" }
  /** The replica is gone for good, and what an earlier page load left with
   * it. Not while a write made here is stored, which would go too. */
  | { kind: "lose" }
  /** The oldest write reaches the server, which takes or refuses it.
   * `unmarked`: a stored one it refuses is not marked in the replica yet. */
  | { kind: "land"; refused: boolean; unmarked?: boolean }
  /** The mark lands. */
  | { kind: "mark" }
  | { kind: "elsewhere"; command: Command }
  /** The batches other devices sent reach this one. */
  | { kind: "hear" }
  /** Another device changes other pages, and its batch arrives. */
  | { kind: "aside" }
  /** What a pull does from now on. `offline`: the socket is known to be
   * down, so nothing comes or goes, and every read is the replica's. */
  | { kind: "link"; pull: Link }
  /** Requests to the server fail from now on, or no longer do, though the
   * socket counts as connected. */
  | { kind: "reach"; ok: boolean }
  /** Long enough for any wait before a read is tried again. */
  | { kind: "wait" }
  /** A pull finishes, late or not, and with it the repair of a refused
   * write that is marked. */
  | { kind: "pull" }
  /** Every view refetches. */
  | { kind: "refetch" }
  /** As a page, or as a day of the journal. */
  | { kind: "open"; day: boolean }
  /** The oldest read still out answers. `heard`: the batches other devices
   * sent arrive once it is in, before the outline that shows it mounts, or
   * before the one on screen is drawn with it. */
  | { kind: "answer"; heard?: boolean }
  | { kind: "leave" }
  | { kind: "replica"; ready: boolean };

export type Link = "works" | "hangs" | "fails" | "offline";

export interface PageReadExample {
  start: BlockNode[];
  /** This device made the page, and the server first tells it so with the
   * first pull. Another one may have made it too. */
  mine: boolean;
  /** What an earlier page load changed, stored and left undelivered. */
  left: Command[];
  steps: Step[];
  /** One more edit, planned on the page as each read shows it. */
  edit: Command;
}

const ELSEWHERE = canonicalTitleOf("Elsewhere");

const constant = <K extends string>(kind: K) => fc.constant({ kind });
const stepArb: fc.Arbitrary<Step> = fc.oneof(
  { weight: 5, arbitrary: fc.record({
    kind: fc.constant("write" as const), command: commandArb }) },
  { weight: 5, arbitrary: fc.record({
    kind: fc.constant("store" as const),
    memory: fc.integer({ min: 0, max: 5 }).map((n) => n === 0) }) },
  { weight: 1, arbitrary: constant("deny") },
  { weight: 2, arbitrary: constant("tell") },
  { weight: 1, arbitrary: constant("lose") },
  { weight: 2, arbitrary: fc.record({
    kind: fc.constant("land" as const),
    refused: fc.integer({ min: 0, max: 5 }).map((n) => n === 0),
    unmarked: fc.boolean() }) },
  { weight: 1, arbitrary: constant("mark") },
  { weight: 3, arbitrary: fc.record({
    kind: fc.constant("elsewhere" as const), command: commandArb }) },
  { weight: 3, arbitrary: constant("hear") },
  { weight: 2, arbitrary: fc.record({
    kind: fc.constant("link" as const),
    pull: fc.constantFrom<Link>(
      "works", "works", "hangs", "fails", "offline") }) },
  { weight: 1, arbitrary: constant("pull") },
  { weight: 1, arbitrary: fc.record({
    kind: fc.constant("reach" as const), ok: fc.boolean() }) },
  { weight: 1, arbitrary: constant("wait") },
  { weight: 2, arbitrary: constant("aside") },
  { weight: 1, arbitrary: constant("refetch") },
  { weight: 4, arbitrary: fc.record({
    kind: fc.constant("open" as const), day: fc.boolean() }) },
  { weight: 5, arbitrary: fc.record({
    kind: fc.constant("answer" as const), heard: fc.boolean() }) },
  { weight: 2, arbitrary: constant("leave") },
  { weight: 1, arbitrary: fc.record({
    kind: fc.constant("replica" as const), ready: fc.boolean() }) },
);

/** Opens the page, changes it and leaves: rare from single steps. */
const visitArb: fc.Arbitrary<Step[]> = fc.tuple(fc.boolean(), commandArb).map(
  ([day, command]) => [
    { kind: "open", day }, { kind: "answer" }, { kind: "write", command },
    { kind: "leave" },
  ]);

/** Reads the page while a pull hangs, and changes it before the read that
 * follows the pull has answered. */
const lateArb: fc.Arbitrary<Step[]> = fc.tuple(commandArb, commandArb).map(
  ([first, second]) => [
    { kind: "write", command: first }, { kind: "store", memory: false },
    { kind: "link", pull: "hangs" }, { kind: "open", day: false },
    { kind: "answer" }, { kind: "link", pull: "works" }, { kind: "pull" },
    { kind: "write", command: second }, { kind: "answer" },
  ]);

/** The page is emptied, and opened again while a pull hangs because the
 * network has gone; then the socket is known to be down. Another device may
 * put a line on the page before, and the pull end before the read does. */
const droppedArb: fc.Arbitrary<Step[]> = fc.record({
  theirs: fc.boolean(), command: commandArb, day: fc.boolean(),
  rows: fc.integer({ min: 1, max: 4 }), pulled: fc.boolean(),
}).map(({ theirs, command, day, rows, pulled }) => [
  { kind: "open", day: false }, { kind: "answer" },
  ...Array.from({ length: rows }, (): Step[] => [
    { kind: "write", command: { kind: "deleteSel", row: 0, span: 8 } },
    { kind: "store", memory: false },
  ]).flat(),
  { kind: "leave" }, { kind: "link", pull: "hangs" }, { kind: "open", day },
  ...theirs ? [{ kind: "elsewhere", command }, { kind: "hear" }] as Step[] : [],
  { kind: pulled ? "pull" : "answer" }, { kind: "link", pull: "offline" },
  { kind: "answer" }, { kind: "answer" },
]);

/** The page is read, for the first time or on screen, while the server cannot
 * be reached. Another device has changed it, and its batch may be here, or
 * come while the read is out. */
const unreachedArb: fc.Arbitrary<Step[]> = fc.record({
  first: fc.boolean(), day: fc.boolean(),
  // A line it adds is what a template would be put above.
  command: fc.oneof(commandArb, fc.record({
    kind: fc.constant("split" as const), row: fc.nat({ max: 8 }),
    caret: fc.nat(),
  })),
  heard: fc.constantFrom("no", "before", "during"),
  waits: fc.integer({ min: 0, max: 4 }),
}).map(({ first, command, day, heard, waits }): Step[] => [
  ...first ? [{ kind: "leave" }] as Step[]
    : [{ kind: "open", day }, { kind: "answer" }] as Step[],
  { kind: "elsewhere", command }, { kind: "reach", ok: false },
  ...heard === "before" ? [{ kind: "hear" }] as Step[] : [],
  first ? { kind: "open", day } : { kind: "refetch" },
  ...heard === "during" ? [{ kind: "hear" }] as Step[] : [],
  { kind: "answer" },
  ...Array.from({ length: waits },
                (): Step[] => [{ kind: "wait" }, { kind: "answer" }]).flat(),
  { kind: "reach", ok: true }, { kind: "wait" }, { kind: "answer" },
]);

/** A new line, typed in and put under the one above it, waits; another
 * device deletes the one above; the page is opened again. */
const orphanArb: fc.Arbitrary<Step[]> = fc.record({
  row: fc.nat({ max: 8 }), caret: fc.nat(), day: fc.boolean(),
}).map(({ row, caret, day }) => [
  { kind: "open", day: false }, { kind: "answer" },
  { kind: "write", command: { kind: "split", row, caret } },
  { kind: "write", command: { kind: "type", row: row + 1, text: "new" } },
  { kind: "write", command: { kind: "indent", row: row + 1 } },
  { kind: "store", memory: false }, { kind: "store", memory: false },
  { kind: "store", memory: false }, { kind: "leave" },
  { kind: "elsewhere", command: { kind: "deleteSel", row, span: 0 } },
  { kind: "open", day }, { kind: "answer" },
]);

/** The server refuses a write that is in memory only, and other devices'
 * batches arrive faster than the repair reads. */
const stormArb: fc.Arbitrary<Step[]> = fc.tuple(
  commandArb, fc.array(fc.oneof(
    commandArb.map((command): Step[] => [
      { kind: "elsewhere", command }, { kind: "hear" }]),
    fc.constant<Step[]>([{ kind: "aside" }]),
  ), { minLength: 2, maxLength: 4 }),
).map(([command, batches]) => [
  { kind: "open", day: false }, { kind: "answer" },
  { kind: "write", command }, { kind: "store", memory: true },
  { kind: "land", refused: true },
  ...batches.flatMap((steps): Step[] => [...steps, { kind: "answer" }]),
]);

/** The server refuses a stored write while a later one waits, and the page
 * is opened before its repair ends, or before it is marked. */
const refusedArb: fc.Arbitrary<Step[]> = fc.tuple(
  commandArb, commandArb, fc.constantFrom<Link>("works", "hangs", "fails"),
  fc.boolean(),
).map(([first, second, pull, unmarked]) => [
  { kind: "write", command: first }, { kind: "store", memory: false },
  { kind: "write", command: second }, { kind: "store", memory: false },
  { kind: "link", pull }, { kind: "land", refused: true, unmarked },
  { kind: "open", day: false }, { kind: "answer" }, { kind: "mark" },
  { kind: "answer" },
]);

/** The server refuses a delete, and another device changes the block while
 * the page is read again. */
const undeletedArb: fc.Arbitrary<Step[]> = fc.record({
  row: fc.nat({ max: 8 }), memory: fc.boolean(), text: fc.string(),
}).map(({ row, memory, text }) => [
  { kind: "open", day: false }, { kind: "answer" },
  { kind: "write", command: { kind: "deleteSel", row, span: 0 } },
  { kind: "store", memory }, { kind: "land", refused: true },
  { kind: "elsewhere", command: { kind: "type", row, text } },
  { kind: "hear" }, { kind: "answer" },
]);

/** Another device changes the page twice, and its batches come just after the
 * page has been read with both. */
const lateBatchArb: fc.Arbitrary<Step[]> = fc.tuple(
  commandArb, commandArb, fc.boolean(),
).map(([first, second, day]) => [
  { kind: "leave" }, { kind: "elsewhere", command: first },
  { kind: "elsewhere", command: second }, { kind: "open", day },
  { kind: "answer", heard: true },
]);

/** The page on screen is read again with one change of another device's, and
 * the next one comes before it is drawn. */
const undrawnArb: fc.Arbitrary<Step[]> = fc.tuple(commandArb, commandArb).map(
  ([first, second]) => [
    { kind: "open", day: false }, { kind: "answer" },
    { kind: "elsewhere", command: first }, { kind: "refetch" },
    { kind: "elsewhere", command: second }, { kind: "answer", heard: true },
  ]);

/** This tab hears of the writes an earlier page load left with the page on
 * screen. */
const leftArb: fc.Arbitrary<Step[]> = fc.boolean().map((day) => [
  { kind: "open", day }, { kind: "answer" }, { kind: "tell" },
]);

/** The replica is lost before or after a page has been read with the writes an
 * earlier page load left on it, or while it is. */
const lostArb: fc.Arbitrary<Step[]> = fc.tuple(
  fc.boolean(), fc.boolean(), fc.integer({ min: 0, max: 2 }),
).map(
  ([day, first, during]) => {
    const open: Step[] = [{ kind: "open", day }, { kind: "answer" }];
    if (during === 0) {
      return [{ kind: "leave" }, { kind: "tell" }, { kind: "reach", ok: false },
              { kind: "open", day: true }, { kind: "lose" },
              { kind: "answer" }, { kind: "answer" }];
    }
    return first ? [{ kind: "tell" }, { kind: "lose" }, ...open]
      : [{ kind: "tell" }, ...open, { kind: "lose" }, { kind: "answer" }];
  });

/** The replica refuses a write after this tab has heard, later than it made
 * another, of those an earlier page load left. */
const deniedArb: fc.Arbitrary<Step[]> = fc.tuple(commandArb, commandArb).map(
  ([first, second]) => [
    { kind: "open", day: false }, { kind: "answer" },
    { kind: "write", command: first }, { kind: "store", memory: false },
    { kind: "tell" },
    { kind: "write", command: second }, { kind: "deny" }, { kind: "answer" },
  ]);

/** Offline, the replica refuses a write, and one that waits behind it is stored
 * while the repair reads the page. The socket is back before the replica
 * answers, but the server is not, so the replica is asked again. */
const outrunArb: fc.Arbitrary<Step[]> = fc.tuple(
  commandArb, fc.oneof(commandArb, fc.record({
    kind: fc.constant("moveUp" as const), row: fc.nat({ max: 8 }) })),
).map(([first, second]) => [
  { kind: "open", day: false }, { kind: "answer" }, { kind: "reach", ok: false },
  { kind: "link", pull: "offline" },
  { kind: "write", command: first }, { kind: "write", command: second },
  { kind: "deny" }, { kind: "store", memory: false },
  { kind: "link", pull: "works" }, { kind: "answer" }, { kind: "answer" },
  { kind: "answer" },
]);

/** Nothing happens to the page but what an earlier page load left, which this
 * tab is told of as the network goes. */
const leftOfflineArb: fc.Arbitrary<Step[]> = fc.record({
  first: fc.boolean(), day: fc.boolean(),
}).map(({ first, day }): Step[] => {
  const open: Step[] = [{ kind: "open", day }, { kind: "answer" }];
  const told: Step[] = [{ kind: "tell" }, { kind: "link", pull: "offline" }];
  return [...first ? [...open, ...told] : [...told, ...open],
          { kind: "answer" }, { kind: "answer" }];
});

/** A page stays this device's own only until the first pull, so the server may
 * be out of reach from the start. */
const mixedArb: fc.Arbitrary<Step[]> = fc.tuple(fc.oneof(
  { weight: 4, arbitrary: fc.constant<Step[]>([]) },
  { weight: 1, arbitrary: unreachedArb },
), fc.array(fc.oneof(
  { weight: 12, arbitrary: stepArb.map((step) => [step]) },
  { weight: 1, arbitrary: visitArb },
  { weight: 1, arbitrary: lateArb },
  { weight: 1, arbitrary: orphanArb },
  { weight: 1, arbitrary: droppedArb },
  { weight: 1, arbitrary: unreachedArb },
  { weight: 1, arbitrary: stormArb },
  { weight: 1, arbitrary: refusedArb },
  { weight: 1, arbitrary: undeletedArb },
  { weight: 1, arbitrary: lateBatchArb },
  { weight: 1, arbitrary: undrawnArb },
  { weight: 1, arbitrary: leftArb },
  { weight: 1, arbitrary: lostArb },
  { weight: 1, arbitrary: deniedArb },
  { weight: 1, arbitrary: outrunArb },
), { minLength: 1, maxLength: 16, size: "max" }))
  .map(([first, parts]) => [...first, ...parts.flat()]);

/** What an earlier page load left takes every line off the page, which goes on
 * screen from the server before this tab is told of it. */
const leftEmptyArb: fc.Arbitrary<PageReadExample> = fc.record({
  start: treeArb,
  mine: fc.boolean(),
  left: fc.constant<Command[]>([{ kind: "deleteSel", row: 0, span: 8 },
                                { kind: "deleteSel", row: 0, span: 8 }]),
  steps: fc.oneof(leftOfflineArb, fc.tuple(leftArb, mixedArb)
    .map(([first, then]) => [...first, ...then])),
  edit: commandArb,
});

const anyPageArb: fc.Arbitrary<PageReadExample> = fc.record({
  start: treeArb,
  mine: fc.boolean(),
  left: fc.oneof(fc.constant<Command[]>([]),
                 fc.array(commandArb, { minLength: 1, maxLength: 3 })),
  steps: fc.oneof({ weight: 19, arbitrary: mixedArb },
                  { weight: 1, arbitrary: leftOfflineArb }),
  edit: commandArb,
});

/** An earlier page load moved a line up, and this tab deletes it before it
 * hears so, just as the network goes. */
const leftMovedArb: fc.Arbitrary<PageReadExample> = fc.record({
  start: treeArb, mine: fc.boolean(),
  row: fc.nat({ max: 8 }), edit: commandArb,
  then: fc.oneof(fc.constant<Step[]>([]), mixedArb),
}).map(({ start, mine, row, then, edit }) => ({
  start, mine, edit, left: [{ kind: "moveUp", row }],
  steps: [
    { kind: "open", day: false }, { kind: "answer" },
    { kind: "write", command: { kind: "deleteSel", row, span: 0 } },
    { kind: "store", memory: false }, { kind: "tell" },
    { kind: "link", pull: "offline" }, { kind: "answer" }, ...then,
  ],
}));

/** An earlier page load deleted the page's only line, and this tab hears of
 * another device's while it reads the page with the server out of reach, or
 * before the outline that shows it mounts. */
const leftLastArb: fc.Arbitrary<PageReadExample> = fc.record({
  start: treeArb.map(([line]) => [{ ...line, children: [] }]),
  mine: fc.boolean(),
  left: fc.constant<Command[]>([{ kind: "deleteSel", row: 0, span: 0 }]),
  steps: fc.record({
    caret: fc.nat(), day: fc.boolean(), mounting: fc.boolean(),
    then: mixedArb,
  }).map(({ caret, day, mounting, then }): Step[] => [
    { kind: "tell" },
    { kind: "elsewhere", command: { kind: "split", row: 0, caret } },
    { kind: "reach", ok: false }, { kind: "open", day },
    ...mounting ? [] : [{ kind: "hear" }] as Step[],
    { kind: "answer", heard: mounting }, { kind: "answer" }, ...then,
  ]),
  edit: commandArb,
});

/** This device made the page, which another one has made too, and hears of a
 * line there while it reads its own with the server out of reach. */
const madeTwiceArb: fc.Arbitrary<PageReadExample> = fc.record({
  start: treeArb,
  mine: fc.constant(true),
  left: fc.constant<Command[]>([]),
  steps: fc.record({
    row: fc.nat({ max: 8 }), caret: fc.nat(), day: fc.boolean(),
    then: mixedArb,
  }).map(({ row, caret, day, then }): Step[] => [
    { kind: "reach", ok: false }, { kind: "open", day },
    { kind: "elsewhere", command: { kind: "split", row, caret } },
    { kind: "hear" }, { kind: "answer" }, ...then,
  ]),
  edit: commandArb,
});

/** Another device adds a line that no pull has brought, and the one the
 * replica has is deleted here. Then it refuses a write, with no server to
 * repair the page from. */
const strandedArb: fc.Arbitrary<PageReadExample> = fc.record({
  start: treeArb.map(([line]) => [{ ...line, children: [] }]),
  mine: fc.boolean(),
  left: fc.constant<Command[]>([]),
  steps: fc.record({
    caret: fc.nat(), day: fc.boolean(), text: fc.string(),
    row: fc.nat({ max: 1 }),
    gone: fc.constantFrom<Step>({ kind: "link", pull: "offline" },
                                { kind: "reach", ok: false }),
    then: mixedArb,
  }).map(({ caret, day, text, row, gone, then }): Step[] => [
    { kind: "open", day }, { kind: "answer" }, { kind: "link", pull: "hangs" },
    { kind: "elsewhere", command: { kind: "split", row: 0, caret } },
    { kind: "hear" },
    { kind: "write", command: { kind: "deleteSel", row, span: 0 } },
    { kind: "store", memory: false }, gone,
    { kind: "write", command: { kind: "type", row: 0, text } },
    { kind: "deny" }, { kind: "answer" }, ...then,
  ]),
  edit: commandArb,
});

export const pageReadArb: fc.Arbitrary<PageReadExample> = fc.oneof(
  { weight: 28, arbitrary: anyPageArb },
  { weight: 1, arbitrary: leftEmptyArb },
  { weight: 1, arbitrary: madeTwiceArb },
  { weight: 1, arbitrary: strandedArb },
  { weight: 1, arbitrary: leftMovedArb },
  { weight: 1, arbitrary: leftLastArb });

export const applyAll = (tree: BlockNode[],
                         batches: readonly (readonly BlockOp[])[]) =>
  batches.reduce((page, ops) => applyOps(page, [...ops], PAGE_TITLE), tree);

/** Whether a waiting write puts a block under one that neither `page` nor a
 * waiting write has. */
export function hasOrphan(page: BlockNode[],
                          waiting: readonly (readonly BlockOp[])[]): boolean {
  const ops = waiting.flat();
  const made = new Set(ops.flatMap((op) => op.op === "create" ? [op.uid] : []));
  return ops.some((op) => "parent_uid" in op && op.parent_uid != null &&
    made.has(op.uid) && !made.has(op.parent_uid) &&
    findNode(page, op.parent_uid) === null);
}

/** What another device does to other pages: it names a block none of this
 * page's reads has. */
export const asideOps = (prefix: string): BlockOp[] => [
  { op: "create", uid: uidOf(`tuid-${prefix}a`), page_title: ELSEWHERE,
    parent_uid: null, order_idx: orderIdxOf(0), text: "elsewhere" },
  { op: "update_text", uid: uidOf(`tuid-${prefix}b`), text: "elsewhere" },
  { op: "delete", uid: uidOf(`tuid-${prefix}c`) },
];

/** The batches one command sends from `tree`, and what the editor shows
 * after them. */
export function editOf(tree: BlockNode[], command: Command, mintPrefix: string,
): { batches: BlockOp[][]; end: BlockNode[] } {
  const run = runSequence(tree, [command], { mintPrefix });
  return { batches: run.batches.map((batch) => batch.ops), end: run.end };
}

/** What a write touches on the page it was made on: the blocks it
 * names, and all below those it moves or deletes. */
export function touchedBy(ops: readonly BlockOp[],
                          page: readonly BlockNode[]): string[] {
  const parents = ops.flatMap((op) =>
    "parent_uid" in op && op.parent_uid != null ? [op.parent_uid] : []);
  const uids = ops.flatMap((op) => "uid" in op ? [op.uid] : []);
  return [...parents, ...uids, ...uids.flatMap((uid) =>
    uidsOf(findNode([...page], uid)?.children ?? []))];
}

/** `touched`, with the blocks another device's `ops` put into a touched one
 * or took out of it: made on `page`, in this order. */
export function alsoTouched(touched: ReadonlySet<string>, page: BlockNode[],
                            ops: readonly BlockOp[]): Set<string> {
  const found = new Set(touched);
  let before = page;
  for (const op of ops) {
    const after = applyAll(before, [[op]]);
    if ("uid" in op && [before, after].some((tree) =>
      [op.uid, ...ancestorsOf(tree, op.uid)].some((at) => found.has(at)))) {
      touchedBy([{ op: "delete", uid: op.uid }], before)
        .forEach((touch) => { found.add(touch); });
    }
    before = after;
  }
  return found;
}

function ancestorsOf(nodes: readonly BlockNode[], uid: BlockUid): string[] {
  for (const n of nodes) {
    if (n.children.some((child) => child.uid === uid)) return [n.uid];
    const above = ancestorsOf(n.children, uid);
    if (above.length > 0) return [n.uid, ...above];
  }
  return [];
}

export const uidsOf = (nodes: readonly BlockNode[]): BlockUid[] =>
  nodes.flatMap((n) => [n.uid, ...uidsOf(n.children)]);

/** The blocks of `page` as uid and text, without those in `touched` and all
 * below them. Where a waiting write and another device's meet, as when one
 * deletes a block and the other moves a child out of it, the page shows what
 * comes of it once the write settles. */
export function untouchedOf(page: readonly BlockNode[],
                            touched: ReadonlySet<string>): string[] {
  const found: string[] = [];
  const walk = (nodes: readonly BlockNode[]): void => {
    for (const n of nodes) {
      if (touched.has(n.uid)) continue;
      found.push(`${n.uid} ${JSON.stringify(n.text)}`);
      walk(n.children);
    }
  };
  walk(page);
  return found;
}

/** Every block with its parent, key and content, in page order. */
export function pageOf(tree: readonly BlockNode[]): string {
  const lines: string[] = [];
  const walk = (nodes: readonly BlockNode[], parent: string): void => {
    for (const n of nodes) {
      lines.push([parent, `@${n.order_idx}`, n.uid, JSON.stringify(n.text),
                  n.heading, n.view_type ?? "document", n.collapsed].join(" "));
      walk(n.children, n.uid);
    }
  };
  walk(tree, "page");
  return lines.join("\n");
}

export function showPageRead(
  { start, mine, left, steps, edit }: PageReadExample,
): string {
  return ["counterexample", `start\n${pageOf(start)}`, `mine ${mine}`,
          `left ${JSON.stringify(left)}`, "steps",
          ...steps.map((step, i) => `  ${i} ${JSON.stringify(step)}`),
          `edit ${JSON.stringify(edit)}`].join("\n");
}
