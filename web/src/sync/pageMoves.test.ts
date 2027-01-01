import { describe, expect, it } from "vitest";
import { canonicalTitleOf, pageIdOf, uidOf } from "../test-helpers";
import { foldWindow, NO_PAGES, notePage, renamedHere, type KnownPages,
         type PageWindow } from "./pageMoves";

const t = canonicalTitleOf;
const u = (name: string) => uidOf(name.padEnd(9, "0"));
const page = (id: number, name: string, createdAt = id * 100) =>
  ({ id: pageIdOf(id), title: t(name), created_at: createdAt });
const on = (id: number, ...names: string[]) =>
  names.map((name) => ({ uid: u(name), page_id: pageIdOf(id) }));
const gone = (kind: "page" | "block", id: string | number) =>
  ({ kind, entity_id: kind === "block" ? u(String(id)) : String(id) });

const window = (w: Partial<PageWindow>): PageWindow =>
  ({ pages: [], blocks: [], tombstones: [], atHead: true, whole: false, ...w });

const read = (known: KnownPages, p: ReturnType<typeof page>, ...names: string[]) =>
  notePage(known, p, names.map(u));

describe("the pages a tab has read, followed through the feed", () => {
  const a = read(NO_PAGES, page(1, "A"), "u1", "u2", "u3");

  it("tells a rename", () => {
    const { moves, known } = foldWindow(a, window({ pages: [page(1, "B", 100)] }));
    expect(moves).toEqual([{ from: "A", to: "B" }]);
    expect(foldWindow(known, window({ pages: [page(1, "B", 100)] })).moves).toEqual([]);
  });

  it("says nothing of a page that only changed, nor of one never read", () => {
    const { moves } = foldWindow(a, window({
      pages: [page(1, "A"), page(2, "Other")], blocks: on(1, "u1", "u9") }));
    expect(moves).toEqual([]);
  });

  it("does not take a page given the id of a deleted one for it", () => {
    const { moves } = foldWindow(a, window({
      pages: [page(1, "Stranger", 999)],
      tombstones: [gone("page", 1), gone("block", "u1"), gone("block", "u2"),
                   gone("block", "u3")] }));
    expect(moves).toEqual([]);
  });

  it("keeps the renamed page and a new one under its old title apart", () => {
    const { moves, known } = foldWindow(a, window({
      pages: [page(1, "B", 100), page(2, "A")] }));
    expect(moves).toEqual([{ from: "A", to: "B" }]);
    const both = read(known, page(2, "A"), "v1");
    expect(foldWindow(both, window({ pages: [page(2, "C")] })).moves)
      .toEqual([{ from: "A", to: "C" }]);
  });

  it("does not send a new page to where the old one of its title went", () => {
    const reread = read(a, page(2, "A"), "v1");
    expect(foldWindow(reread, window({
      pages: [page(1, "B", 100), page(2, "A")] })).moves).toEqual([]);
  });

  it("tells two pages that swap titles together", () => {
    const both = read(a, page(2, "B"), "v1");
    expect(foldWindow(both, window({
      pages: [page(1, "B", 100), page(2, "A")] })).moves)
      .toEqual([{ from: "A", to: "B" }, { from: "B", to: "A" }]);
  });

  it("holds a move to a title until the page it knew there has left it", () => {
    const both = read(a, page(2, "B"), "v1");
    const first = foldWindow(both, window({
      pages: [page(1, "B", 100)], atHead: false }));
    expect(first.moves).toEqual([]);
    expect(foldWindow(first.known, window({ pages: [page(2, "C")] })).moves)
      .toEqual([{ from: "A", to: "B" }, { from: "B", to: "C" }]);
  });

  describe("a merge", () => {
    const blocks = on(2, "u1", "u2", "u3");

    it("is told once the page is gone and its blocks are on another", () => {
      expect(foldWindow(a, window({
        pages: [page(2, "B")], blocks, tombstones: [gone("page", 1)] })).moves)
        .toEqual([{ from: "A", to: "B" }]);
    });

    it("is told across windows, the blocks first or the page first", () => {
      const half = window({ pages: [page(2, "B")], blocks, atHead: false });
      const rest = window({ tombstones: [gone("page", 1)], atHead: false });
      for (const [first, then] of [[half, rest], [rest, half]]) {
        const one = foldWindow(a, first);
        expect(one.moves).toEqual([]);
        expect(foldWindow(one.known, then).moves).toEqual([{ from: "A", to: "B" }]);
      }
    });

    it("has what was on the page go on from there", () => {
      const { known } = foldWindow(a, window({
        pages: [page(2, "B")], blocks, tombstones: [gone("page", 1)] }));
      expect(foldWindow(known, window({ pages: [page(2, "C")] })).moves)
        .toEqual([{ from: "B", to: "C" }]);
    });

    it("is not what one block dragged off a deleted page looks like", () => {
      expect(foldWindow(a, window({
        pages: [page(2, "B")], blocks: on(2, "u1"),
        tombstones: [gone("page", 1), gone("block", "u2"), gone("block", "u3")],
      })).moves).toEqual([]);
    });
  });

  it("reads a snapshot as all there is", () => {
    expect(foldWindow(a, window({
      whole: true, pages: [page(1, "B", 100)], blocks: on(1, "u1") })).moves)
      .toEqual([{ from: "A", to: "B" }]);
    expect(foldWindow(a, window({
      whole: true, pages: [page(2, "B")], blocks: on(2, "u1", "u2") })).moves)
      .toEqual([{ from: "A", to: "B" }]);
    expect(foldWindow(a, window({ whole: true })).moves).toEqual([]);
  });

  it("gives a page made on this device its identity when the server has it", () => {
    const made = notePage(NO_PAGES, page(-1, "A", 5), [u("u1")]);
    const { known, moves } = foldWindow(made, window({ pages: [page(7, "A")] }));
    expect(moves).toEqual([]);
    expect(foldWindow(known, window({ pages: [page(7, "B")] })).moves)
      .toEqual([{ from: "A", to: "B" }]);
  });

  it("knows a page again that is made again under a deleted one's title", () => {
    const { known } = foldWindow(a, window({ tombstones: [gone("page", 1)] }));
    const again = foldWindow(known, window({ pages: [page(8, "A")] }));
    expect(again.moves).toEqual([]);
    expect(foldWindow(again.known, window({ pages: [page(8, "B")] })).moves)
      .toEqual([{ from: "A", to: "B" }]);
  });

  it("knows one made again under the title before the tab heard", () => {
    const { known, moves } = foldWindow(a, window({
      pages: [page(8, "A")], tombstones: [gone("page", 1)] }));
    expect(moves).toEqual([]);
    expect(foldWindow(known, window({ pages: [page(8, "B")] })).moves)
      .toEqual([{ from: "A", to: "B" }]);
  });

  it("does not tell a rename made in this tab again", () => {
    const { known, moves } = renamedHere(a, t("A"), t("B"), false);
    expect(moves).toEqual([{ from: "A", to: "B" }]);
    expect(foldWindow(known, window({ pages: [page(1, "B", 100)] })).moves).toEqual([]);
  });

  it("does not tell a merge made in this tab again", () => {
    const { known } = renamedHere(a, t("A"), t("B"), true);
    expect(foldWindow(known, window({
      pages: [page(2, "B")], blocks: on(2, "u1", "u2", "u3"),
      tombstones: [gone("page", 1)] })).moves).toEqual([]);
  });
});
