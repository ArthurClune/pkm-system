// @vitest-environment node
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { BlockUid } from "./api/brands";
import type { BlockOp } from "./api/ops";
import type { BlockNode } from "./api/payloads";
import { nodeSubtreePairs } from "./outline/baseTextHash";
import { applyOps, findNode } from "./outline/tree";
import { BlockAuthors, type Authors } from "./test-authors";
import { canonicalTitleOf, clientIdOf, orderIdxOf, uidOf } from "./test-mint";

interface Event {
  by: string; does: string; block: string; under?: string;
}
interface Case {
  name: string;
  events: Event[];
  authors: Record<string, Record<keyof Authors, string | null>>;
  deletes: { by: string; copy_unless: "made_here" | "placed_here";
             keeps_copy: boolean }[];
}
const { cases } = JSON.parse(readFileSync(new URL(
  "../../shared/fixtures/block_authors.json", import.meta.url), "utf8")) as {
  cases: Case[] };

const PAGE = canonicalTitleOf("Shopping");
const uid = (block: string): BlockUid => uidOf(`tuid-${block}`);

/** The record after the events, and what then takes an op. */
function play(events: readonly Event[]) {
  const authors = new BlockAuthors();
  let tree: BlockNode[] = [];
  const texts = new Map<string, string[]>();
  const under = (of: BlockUid) => {
    const node = findNode(tree, of);
    return node ? nodeSubtreePairs(node) : [];
  };
  const take = (by: string, op: BlockOp & { uid: BlockUid }): boolean => {
    const before = under(op.uid);
    tree = applyOps(tree, [op], PAGE);
    return authors.take(op, clientIdOf(by), before, under(op.uid));
  };
  for (const { by, does, block, under: parent } of events) {
    const said = texts.get(block) ?? [block];
    texts.set(block, said);
    const write = () => take(by, { op: "update_text", uid: uid(block),
                                   text: said.at(-1)! });
    switch (does) {
      case "create":
        take(by, { op: "create", uid: uid(block), page_title: PAGE,
                   parent_uid: parent === undefined ? null : uid(parent),
                   order_idx: orderIdxOf(0), text: said.at(-1)! });
        break;
      case "delete": take(by, { op: "delete", uid: uid(block) }); break;
      case "move":
        take(by, { op: "move", uid: uid(block), parent_uid: null,
                   order_idx: orderIdxOf(1) });
        break;
      case "write": said.push(`${said.at(-1)} ${said.length}`); write(); break;
      case "write_same": write(); break;
      case "write_back": said.push(said.at(-2)!); write(); break;
      case "copied_in": authors.copiedIn(uid(block)); break;
      default: throw new Error(does);
    }
  }
  return { authors, take };
}

describe.each(cases)("$name", ({ events, authors: rows, deletes }) => {
  it("leaves the record that the server has", () => {
    const { authors } = play(events);
    for (const [block, row] of Object.entries(rows)) {
      expect(authors.of(uid(block))).toEqual(row);
    }
  });

  it("keeps a copy when the server does", () => {
    for (const { by, copy_unless, keeps_copy } of deletes) {
      const { take } = play(events);
      expect(take(by, { op: "delete", uid: uid("top"), copy_unless }),
             `${copy_unless} by ${by}`).toBe(keeps_copy);
    }
  });
});
