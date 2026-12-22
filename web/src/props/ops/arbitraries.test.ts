import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { BlockNode } from "../../api/payloads";
import type { BlockOp } from "../../api/ops";
import { applyOps } from "../../outline/tree";
import { sha256Hex } from "../../replica/sha256";
import { subtreeHash } from "../../replica/subtreeHash";
import { findOpTextLimitViolation } from "../../grammar/textLimits";
import { findOpTitleViolation } from "../../replica/titles";
import { orderIdxOf, rawTitleOf } from "../../test-helpers";
import { treeProblems } from "../outline/reading";
import type { NormalBlock, NormalGraph } from "../sync/normalise";
import {
  AT_CAP_TEXT, OPS_PAGES, OVER_LIMIT_TEXTS, TITLE_POOL, UID_POOL, exampleArb, rawBatchArb,
  rawUidMinter, resolveRaw, seedOps,
  startStateArb, type MovePage, type RawDraft, type RawParent, type RawSlot, type StartState,
} from "./arbitraries";

const UID_RE = /^[a-zA-Z0-9_-]{6,32}$/;
const SEED = 20261005;

const allNodes = (nodes: readonly BlockNode[]): BlockNode[] =>
  nodes.flatMap((n) => [n, ...allNodes(n.children)]);

const depth = (nodes: readonly BlockNode[]): number =>
  nodes.length === 0 ? 0 : 1 + Math.max(...nodes.map((n) => depth(n.children)));

const startNodes = (s: StartState): BlockNode[] =>
  OPS_PAGES.flatMap((p) => allNodes(s.pages[p]));

const nb = (key: string, page: string, parentKey: string | null, order: number,
            text: string): NormalBlock => ({
  key, page, parentKey, order_idx: orderIdxOf(order), text, heading: null, collapsed: 0, view_type: null,
  refs: [],
});

// Outline Props: opsb00 > opsb01 > opsb02; Ops Two: opsb03 (2), opsb04 (5) at
// the top; the reset's Proptest page holds pt_seed_1, which no draft may name.
const GRAPH: NormalGraph = {
  pages: ["Ops Two", "Outline Props", "Proptest"],
  blocks: [
    nb("opsb00", "Outline Props", null, 0, "a"),
    nb("opsb01", "Outline Props", "opsb00", 0, "b"),
    nb("opsb02", "Outline Props", "opsb01", 0, "c"),
    nb("opsb03", "Ops Two", null, 2, "d"),
    nb("opsb04", "Ops Two", null, 5, "e"),
    nb("pt_seed_1", "Proptest", null, 0, "seed"),
  ],
};

const resolve = (drafts: RawDraft[]): BlockOp[] => resolveRaw(drafts, GRAPH, rawUidMinter());

const textHashOf = (op: BlockOp | undefined): string | null | undefined =>
  op !== undefined && "base_text_hash" in op ? op.base_text_hash : undefined;
const subtreeHashOf = (op: BlockOp | undefined): string | null | undefined =>
  op !== undefined && "base_subtree_hash" in op ? op.base_subtree_hash : undefined;

const uidOf = (op: BlockOp): string | null => (op.op === "create_page" ? null : op.uid);

describe("ops start states", async () => {
  const samples = await fc.sample(startStateArb, { numRuns: 200, seed: SEED });

  it("draws unique server-valid uids from the pool into well-formed trees", () => {
    for (const s of samples) {
      const uids = startNodes(s).map((n) => n.uid);
      expect(new Set(uids).size).toBe(uids.length);
      for (const uid of uids) {
        expect(uid).toMatch(UID_RE);
        expect(UID_POOL).toContain(uid);
      }
      for (const p of OPS_PAGES) {
        expect(treeProblems(s.pages[p])).toEqual([]);
        expect(allNodes(s.pages[p]).length).toBeLessThanOrEqual(10);
        expect(depth(s.pages[p])).toBeLessThanOrEqual(4);
      }
    }
  });

  it("hands out uids in an order that does not follow the tree's", () => {
    const firstUid = (s: StartState): string | undefined => startNodes(s)[0]?.uid;
    expect(samples.some((s) => firstUid(s) !== undefined && firstUid(s) !== "opsb00")).toBe(true);
  });

  it("never names Ops Four in seed text", () => {
    for (const s of samples) {
      for (const n of startNodes(s)) expect(n.text).not.toContain("Ops Four");
    }
  });

  it("reaches refs, gaps, nesting, empty pages and every page", () => {
    const texts = samples.flatMap((s) => startNodes(s).map((n) => n.text));
    expect(texts.some((t) => t.includes("[[Outline Props]]"))).toBe(true);
    expect(texts.some((t) => t.includes("[[Ops Two]]"))).toBe(true);
    expect(texts.some((t) => t.includes("#[[Ops Three]]"))).toBe(true);
    expect(texts.some((t) => /\(\(opsb\d\d\)\)/.test(t))).toBe(true);
    expect(samples.some((s) => OPS_PAGES.some((p) => s.pages[p].length === 0))).toBe(true);
    expect(samples.some((s) => OPS_PAGES.some((p) => depth(s.pages[p]) >= 3))).toBe(true);
    expect(samples.some((s) => OPS_PAGES.some((p) => allNodes(s.pages[p]).length === 10)))
      .toBe(true);
    const gapped = (sibs: BlockNode[]): boolean =>
      sibs.some((n, i) => (i === 0 ? n.order_idx > 0 : n.order_idx - sibs[i - 1].order_idx > 1)
        || gapped(n.children));
    expect(samples.some((s) => OPS_PAGES.some((p) => gapped(s.pages[p])))).toBe(true);
    const nodes = samples.flatMap(startNodes);
    expect(nodes.some((n) => n.collapsed)).toBe(true);
    expect(nodes.some((n) => n.heading !== null)).toBe(true);
    expect(nodes.some((n) => n.view_type !== null)).toBe(true);
  });

  it("seedOps rebuilds each page's start tree, keys included", () => {
    for (const s of samples) {
      const ops = seedOps(s);
      expect(ops.filter((o) => o.op === "create_page").map((o) => o.page_title))
        .toEqual([...OPS_PAGES]);
      for (const p of OPS_PAGES) expect(applyOps([], ops, rawTitleOf(p))).toEqual(s.pages[p]);
    }
  });

  it("seedOps creates every parent before its children", () => {
    for (const s of samples) {
      const made = new Set<string>();
      for (const op of seedOps(s)) {
        if (op.op !== "create") continue;
        if (op.parent_uid != null) expect(made.has(op.parent_uid)).toBe(true);
        made.add(op.uid);
      }
    }
  });
});

describe("resolveRaw", () => {
  it("names only the pool pages' blocks", async () => {
    for (const drafts of await fc.sample(rawBatchArb, { numRuns: 300, seed: SEED })) {
      for (const op of resolve(drafts)) {
        expect(JSON.stringify(op)).not.toContain("pt_seed_1");
      }
    }
  });

  it("resolves a cycle draft to a move under the block's own child", () => {
    const [op] = resolve([{
      kind: "move", target: { of: "live", n: 0 }, parent: { to: "cycle", n: 1 },
      page: null, slot: { at: "zero" },
    }]);
    expect(op).toMatchObject({ op: "move", uid: "opsb00", parent_uid: "opsb01", order_idx: 0 });
  });

  it("resolves a missing-parent draft to a uid outside the graph", () => {
    const ops = resolve([
      { kind: "create", claim: null, parent: { to: "missing", n: 3 }, page: "Ops Two",
        slot: { at: "zero" }, text: "x", heading: null, view_type: null },
      { kind: "move", target: { of: "live", n: 1 }, parent: { to: "missing", n: 0 },
        page: null, slot: { at: "zero" } },
    ]);
    const known = new Set(GRAPH.blocks.map((b) => b.key));
    for (const op of ops) {
      expect(op.op === "create" || op.op === "move").toBe(true);
      const parent = "parent_uid" in op ? op.parent_uid : undefined;
      expect(parent).not.toBeNull();
      expect(parent).toMatch(UID_RE);
      expect(known.has(parent as string)).toBe(false);
      expect(ops.some((o) => uidOf(o) === parent)).toBe(false);
    }
    expect(ops[0]).toMatchObject({ op: "create", uid: "opsc00", page_title: "Ops Two" });
  });

  it("resolves a double-named pair to two ops on one uid", () => {
    const create: RawDraft = {
      kind: "create", claim: null, parent: { to: "top" }, page: null, slot: { at: "end", n: 0 },
      text: "", heading: null, view_type: null,
    };
    const move: RawDraft = {
      kind: "move", target: { of: "live", n: 3 }, parent: { to: "same" }, page: null,
      slot: { at: "zero" },
    };
    const again: RawDraft = {
      kind: "move", target: { of: "first" }, parent: { to: "top" }, page: null,
      slot: { at: "zero" },
    };
    for (const first of [create, move]) {
      const ops = resolve([first, again]);
      expect(ops).toHaveLength(2);
      expect(ops[1].op).toBe("move");
      expect(uidOf(ops[1])).toBe(uidOf(ops[0]));
    }
  });

  it("resolves stale hashes to differ from the live text's, matching ones to equal it", () => {
    const upd = (hash: "none" | "match" | "stale"): RawDraft =>
      ({ kind: "update_text", target: { of: "live", n: 0 }, text: "new", hash });
    const del = (hash: "none" | "match" | "stale"): RawDraft =>
      ({ kind: "delete", target: { of: "live", n: 0 }, hash });
    const [stale] = resolve([upd("stale")]);
    const [match] = resolve([upd("match")]);
    const [none] = resolve([upd("none")]);
    expect(stale).toMatchObject({ op: "update_text", uid: "opsb00" });
    expect(textHashOf(stale)).not.toBe(sha256Hex("a"));
    expect(textHashOf(match)).toBe(sha256Hex("a"));
    expect("base_text_hash" in none).toBe(false);
    const live = subtreeHash([["opsb00", "a"], ["opsb01", "b"], ["opsb02", "c"]]);
    const [dStale] = resolve([del("stale")]);
    const [dMatch] = resolve([del("match")]);
    expect(subtreeHashOf(dMatch)).toBe(live);
    expect(subtreeHashOf(dStale)).not.toBe(live);
  });

  it("matches against text the batch itself wrote", () => {
    const ops = resolve([
      { kind: "update_text", target: { of: "live", n: 1 }, text: "B", hash: "none" },
      { kind: "update_text", target: { of: "live", n: 1 }, text: "C", hash: "match" },
      { kind: "delete", target: { of: "live", n: 0 }, hash: "match" },
    ]);
    expect(textHashOf(ops[1])).toBe(sha256Hex("B"));
    expect(subtreeHashOf(ops[2]))
      .toBe(subtreeHash([["opsb00", "a"], ["opsb01", "C"], ["opsb02", "c"]]));
  });

  it("aims a gone target at a block the batch deleted", () => {
    const ops = resolve([
      { kind: "delete", target: { of: "live", n: 3 }, hash: "none" },
      { kind: "update_text", target: { of: "gone", n: 0 }, text: "late", hash: "none" },
    ]);
    expect(ops[1]).toMatchObject({ op: "update_text", uid: "opsb03" });
  });

  it("places slots at zero, on a sibling, in a gap and past the end", () => {
    const slot = (s: RawSlot) =>
      resolve([{ kind: "move", target: { of: "live", n: 0 }, parent: { to: "top" },
                 page: "Ops Two", slot: s }])[0];
    expect(slot({ at: "zero" })).toMatchObject({ order_idx: 0, page_title: "Ops Two" });
    expect(slot({ at: "sibling", n: 1 })).toMatchObject({ order_idx: 5 });
    // Ops Two's free keys below its last are 0, 1, 3 and 4.
    expect(slot({ at: "gap", n: 2 })).toMatchObject({ order_idx: 3 });
    expect(slot({ at: "end", n: 1 })).toMatchObject({ order_idx: 7 });
  });

  it("titles a move with the page it lands on, or with the drawn title", () => {
    const move = (parent: RawParent, page: MovePage) =>
      resolve([{ kind: "move", target: { of: "live", n: 3 }, parent, page, slot: { at: "zero" } }])[0];
    // opsb03 (Ops Two) under opsb00 (Outline Props).
    expect(move({ to: "live", n: 0 }, { landing: true }))
      .toMatchObject({ uid: "opsb03", parent_uid: "opsb00", page_title: "Outline Props" });
    expect(move({ to: "live", n: 0 }, "Ops Three"))
      .toMatchObject({ parent_uid: "opsb00", page_title: "Ops Three" });
    expect(move({ to: "live", n: 0 }, null)).not.toHaveProperty("page_title");
    expect(move({ to: "top" }, { landing: true }))
      .toMatchObject({ parent_uid: null, page_title: "Ops Two" });
    expect(move({ to: "top" }, "Ops Four"))
      .toMatchObject({ parent_uid: null, page_title: "Ops Four" });
  });

  it("can create a live uid, the rare 400", () => {
    const [op] = resolve([{ kind: "create", claim: { of: "live", n: 2 }, parent: { to: "top" },
                            page: null, slot: { at: "zero" }, text: "", heading: null,
                            view_type: null }]);
    expect(op).toMatchObject({ op: "create", uid: "opsb02", page_title: "Outline Props" });
  });
});

describe("rawUidMinter", () => {
  it("mints distinct server-valid opsc uids, each minter from the start", () => {
    const mint = rawUidMinter();
    const uids = Array.from({ length: 150 }, mint);
    expect(new Set(uids).size).toBe(150);
    for (const uid of uids) expect(uid).toMatch(/^opsc\d+$/);
    for (const uid of uids) expect(uid).toMatch(UID_RE);
    expect(rawUidMinter()()).toBe(uids[0]);
  });
});

describe("raw batches", async () => {
  const batches = await fc.sample(rawBatchArb, { numRuns: 2000, seed: SEED });
  const share = (pred: (d: RawDraft[]) => boolean): number =>
    batches.filter(pred).length / batches.length;

  it("hold 1 to 6 drafts", () => {
    for (const b of batches) {
      expect(b.length).toBeGreaterThanOrEqual(1);
      expect(b.length).toBeLessThanOrEqual(6);
    }
  });

  it("name one block twice about one time in four", () => {
    const s = share((b) => b.some((d) => "target" in d && d.target.of === "first"));
    expect(s).toBeGreaterThanOrEqual(0.15);
    expect(s).toBeLessThanOrEqual(0.35);
  });

  it("carry a forbidden title about one time in sixty, as a page title or a text ref", () => {
    // The texts at and past the length cap hold no title, and scanning
    // megabytes for one is slow under coverage.
    const huge = new Set<string>([...OVER_LIMIT_TEXTS, AT_CAP_TEXT]);
    const violations = batches.map((b) => findOpTitleViolation(
      resolve(b).filter((op) => !("text" in op) || !huge.has(op.text))));
    const s = violations.filter((v) => v !== null).length / batches.length;
    expect(s).toBeGreaterThanOrEqual(0.005);
    expect(s).toBeLessThanOrEqual(0.035);
    const sources = new Set(violations.map((v) => v?.source).filter((x) => x !== undefined));
    expect([...sources].sort()).toEqual(["page_title", "reference"]);
  });

  it("carry a text past each limit about one time in sixty, in a create and in an edit", () => {
    const violations = batches.map((b) => findOpTextLimitViolation(resolve(b)));
    const s = violations.filter((v) => v !== null).length / batches.length;
    expect(s).toBeGreaterThanOrEqual(0.005);
    expect(s).toBeLessThanOrEqual(0.035);
    const pastLimits = new Set<string>(OVER_LIMIT_TEXTS);
    const over = batches.flat().flatMap((d) =>
      (d.kind === "create" || d.kind === "update_text") && pastLimits.has(d.text) ? [d] : []);
    expect(new Set(over.map((d) => d.kind))).toEqual(new Set(["create", "update_text"]));
    const kinds = new Set(violations.map((v) => v?.violation.kind).filter((x) => x !== undefined));
    expect([...kinds].sort()).toEqual(["length", "nesting"]);
  });

  it("carry the text at the length cap about one time in 300, which both sides store", () => {
    const atCap = batches.filter((b) => b.some((d) =>
      (d.kind === "create" || d.kind === "update_text") && d.text === AT_CAP_TEXT));
    expect(atCap.length / batches.length).toBeGreaterThanOrEqual(0.001);
    expect(atCap.length / batches.length).toBeLessThanOrEqual(0.008);
    expect([...AT_CAP_TEXT].length).toBe(1_000_000);
    expect(AT_CAP_TEXT.length).toBe(2_000_000);
    for (const b of atCap) {
      const ops = resolve(b).filter((op) => "text" in op && op.text === AT_CAP_TEXT);
      expect(findOpTextLimitViolation(ops)).toBeNull();
    }
  });

  it("title about half of parented moves, with the parent's page or another", () => {
    const pageOf = new Map(GRAPH.blocks.map((b) => [b.key, b.page]));
    const parented = batches.slice(0, 1000).flatMap((b) => resolve(b))
      .flatMap((op) => (op.op === "move" ? [op] : []))
      .filter((op) => op.parent_uid != null && pageOf.has(op.parent_uid));
    const titled = parented.filter((op) => op.page_title != null);
    const share = titled.length / parented.length;
    expect(share).toBeGreaterThan(0.35);
    expect(share).toBeLessThan(0.65);
    expect(titled.some((op) => op.page_title === pageOf.get(op.parent_uid!))).toBe(true);
    expect(titled.some((op) => op.page_title !== pageOf.get(op.parent_uid!))).toBe(true);
  });

  it("reach every op kind and variation", () => {
    const drafts = batches.flat();
    const kinds = new Set(drafts.map((d) => d.kind));
    expect([...kinds].sort()).toEqual(["create", "create_page", "delete", "move", "set_collapsed",
                                       "set_heading", "set_view_type", "update_text"]);
    const has = (pred: (d: RawDraft) => boolean): boolean => drafts.some(pred);
    for (const to of ["top", "same", "live", "cycle", "missing"]) {
      expect(has((d) => d.kind === "move" && d.parent.to === to)).toBe(true);
    }
    for (const to of ["top", "live", "missing"]) {
      expect(has((d) => d.kind === "create" && d.parent.to === to)).toBe(true);
    }
    for (const at of ["zero", "sibling", "gap", "end"]) {
      expect(has((d) => "slot" in d && d.slot.at === at)).toBe(true);
    }
    for (const hash of ["none", "match", "stale"]) {
      expect(has((d) => d.kind === "update_text" && d.hash === hash)).toBe(true);
      expect(has((d) => d.kind === "delete" && d.hash === hash)).toBe(true);
    }
    expect(has((d) => d.kind === "update_text" && d.target.of === "gone")).toBe(true);
    expect(has((d) => d.kind === "create" && d.claim !== null)).toBe(true);
    expect(has((d) => d.kind === "move" && d.parent.to === "top" && d.page === "Ops Four"))
      .toBe(true);
    for (const title of TITLE_POOL) {
      expect(has((d) => d.kind === "create" && d.page === title)).toBe(true);
    }
  });

  it("never write Ops Four into text", () => {
    for (const d of batches.flat()) {
      if (d.kind === "create" || d.kind === "update_text") expect(d.text).not.toContain("Ops Four");
    }
  });

  it("resolve to server-valid fresh uids", () => {
    for (const b of batches.slice(0, 300)) {
      for (const op of resolve(b)) {
        const uid = uidOf(op);
        if (uid !== null) expect(uid).toMatch(UID_RE);
      }
    }
  });
});

describe("examples", async () => {
  const examples = await fc.sample(exampleArb, { numRuns: 500, seed: SEED });

  it("mix raw and command examples about 3 to 2", () => {
    const raw = examples.filter((e) => e.kind === "raw").length / examples.length;
    expect(raw).toBeGreaterThan(0.45);
    expect(raw).toBeLessThan(0.75);
  });

  it("hold 1 to 3 raw steps, with another device's batch about half the time", () => {
    const steps = examples.flatMap((e) => (e.kind === "raw" ? e.steps : []));
    for (const e of examples) {
      if (e.kind !== "raw") continue;
      expect(e.steps.length).toBeGreaterThanOrEqual(1);
      expect(e.steps.length).toBeLessThanOrEqual(3);
    }
    const other = steps.filter((s) => s.other !== null).length / steps.length;
    expect(other).toBeGreaterThan(0.35);
    expect(other).toBeLessThan(0.65);
  });

  it("hold 1 to 5 commands, on an Outline Props page that holds a block", () => {
    for (const e of examples) {
      if (e.kind !== "command") continue;
      expect(e.start.pages["Outline Props"].length).toBeGreaterThan(0);
      expect(e.commands.length).toBeGreaterThanOrEqual(1);
      expect(e.commands.length).toBeLessThanOrEqual(5);
    }
  });
});
