// pattern: Functional Core
// The example space of the page-read property, and the page as its rules
// define it (pageReadHarness.tsx runs an example).
import * as fc from "fast-check";
import type { BlockOp } from "../../api/ops";
import type { BlockUid } from "../../api/brands";
import type { BlockNode } from "../../api/payloads";
import { applyOps, findNode } from "../../outline/tree";
import { commandArb, PAGE_TITLE, treeArb, type Command } from "./arbitraries";
import { runSequence } from "./run";

export type Step =
  /** This tab changes the page: in its outline, or from a list if the page
   * is not on screen to edit. */
  | { kind: "write"; command: Command }
  /** The oldest write not yet stored goes into the replica, or stays in
   * memory. */
  | { kind: "store"; memory: boolean }
  /** The oldest write reaches the server, which takes or refuses it. */
  | { kind: "land"; refused: boolean }
  | { kind: "elsewhere"; command: Command }
  /** The batches other devices sent reach this one. */
  | { kind: "hear" }
  /** Whether a pull hangs, so that the replica answers with what it has. */
  | { kind: "link"; slow: boolean }
  /** A pull finishes, late or not. */
  | { kind: "pull" }
  /** As a page, or as a day of the journal. */
  | { kind: "open"; day: boolean }
  /** The oldest read still out answers. */
  | { kind: "answer" }
  | { kind: "leave" }
  | { kind: "replica"; ready: boolean };

export interface PageReadExample {
  start: BlockNode[];
  steps: Step[];
  /** One more edit, planned on the page as each read shows it. */
  edit: Command;
}

const constant = <K extends string>(kind: K) => fc.constant({ kind });
const stepArb: fc.Arbitrary<Step> = fc.oneof(
  { weight: 5, arbitrary: fc.record({
    kind: fc.constant("write" as const), command: commandArb }) },
  { weight: 5, arbitrary: fc.record({
    kind: fc.constant("store" as const),
    memory: fc.integer({ min: 0, max: 5 }).map((n) => n === 0) }) },
  { weight: 2, arbitrary: fc.record({
    kind: fc.constant("land" as const),
    refused: fc.integer({ min: 0, max: 5 }).map((n) => n === 0) }) },
  { weight: 3, arbitrary: fc.record({
    kind: fc.constant("elsewhere" as const), command: commandArb }) },
  { weight: 3, arbitrary: constant("hear") },
  { weight: 2, arbitrary: fc.record({
    kind: fc.constant("link" as const), slow: fc.boolean() }) },
  { weight: 1, arbitrary: constant("pull") },
  { weight: 4, arbitrary: fc.record({
    kind: fc.constant("open" as const), day: fc.boolean() }) },
  { weight: 5, arbitrary: constant("answer") },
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
    { kind: "link", slow: true }, { kind: "open", day: false },
    { kind: "answer" }, { kind: "link", slow: false }, { kind: "pull" },
    { kind: "write", command: second }, { kind: "answer" },
  ]);

export const pageReadArb: fc.Arbitrary<PageReadExample> = fc.record({
  start: treeArb,
  steps: fc.array(fc.oneof(
    { weight: 12, arbitrary: stepArb.map((step) => [step]) },
    { weight: 1, arbitrary: visitArb },
    { weight: 1, arbitrary: lateArb },
  ), { minLength: 1, maxLength: 16, size: "max" }).map((parts) => parts.flat()),
  edit: commandArb,
});

export const applyAll = (tree: BlockNode[],
                         batches: readonly (readonly BlockOp[])[]) =>
  batches.reduce((page, ops) => applyOps(page, [...ops], PAGE_TITLE), tree);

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

const uidsOf = (nodes: readonly BlockNode[]): string[] =>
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

export function showPageRead({ start, steps, edit }: PageReadExample): string {
  return ["counterexample", `start\n${pageOf(start)}`, "steps",
          ...steps.map((step, i) => `  ${i} ${JSON.stringify(step)}`),
          `edit ${JSON.stringify(edit)}`].join("\n");
}
