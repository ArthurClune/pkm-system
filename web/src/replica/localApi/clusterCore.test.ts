// @vitest-environment node
// The limits and ties the seeded parity cases do not reach.
import { expect, it } from "vitest";
import type { BlockUid, PageId } from "../../api/brands";
import { canonicalTitleOf, pageIdOf, uidOf } from "../../test-helpers";
import { buildClusters, type EditedBlock, type TopBlock } from "./clusterCore";

const MIN = 60_000;

/** `[page, minute, ...links]` edits; a page is named by its number. */
function clustersOf(edits: [number, number, ...number[]][],
                    linkedFrom: [number, number][] = [], daily?: number) {
  const links = new Map<BlockUid, Set<PageId>>();
  const tops = new Map<BlockUid, TopBlock>();
  const blocks = edits.map(([page, minute, ...to], n): EditedBlock => {
    const uid = uidOf(`tuid-${n}`);
    links.set(uid, new Set(to.map((t) => pageIdOf(t))));
    tops.set(uid, { uid, text: `line ${n}` });
    return { uid, pageId: pageIdOf(page), updatedAt: minute * MIN,
             pageTitle: canonicalTitleOf(
               page === daily ? "July 10th, 2026" : `P${page}`) };
  });
  const out = buildClusters(14, blocks, links, new Map(
    linkedFrom.map(([page, n]) => [pageIdOf(page), n])), tops);
  return {
    clusters: out.clusters.map((c) => [c.title, c.pages.map((p) => p.id)]),
    lines: out.clusters.map((c) => c.lines.map((l) => l.text)),
    rest: out.rest.map((p) => p.id), bulk: out.bulk_pages,
  };
}

it.each([[30, [["P9", [9, 2, 1]]], []], [31, [], [9, 2, 1]]])(
  "a page %i others link to", (others, clusters, rest) => {
    expect(clustersOf([[1, 1, 9], [2, 2, 9], [9, 3]], [[9, others]]))
      .toMatchObject({ clusters, rest });
  });

it.each([[20, 0], [21, 21]])("%i pages changed in one minute",
  (pages, bulk) => {
    const edits = Array.from({ length: pages },
      (_, n): [number, number, number] => [n + 1, 5, 1]);
    const out = clustersOf(edits);
    expect(out.bulk).toBe(bulk);
    expect(out.clusters).toHaveLength(bulk === 0 ? 1 : 0);
    expect(out.rest).toEqual([]);
  });

it("a daily note counts towards a bulk edit, and shows no line of it", () => {
  const bulk = Array.from({ length: 20 },
    (_, n): [number, number] => [n + 10, 5]);
  const out = clustersOf([[1, 2, 2], [2, 2], [50, 5, 1], ...bulk], [], 50);
  expect(out).toMatchObject({ clusters: [["P1", [1, 2]]], lines: [[]],
                              rest: [], bulk: 20 });
});

it("a page many link to joins nothing by its own links either", () => {
  expect(clustersOf([[1, 5, 2], [2, 4]], [[1, 31]]))
    .toMatchObject({ clusters: [], rest: [1, 2] });
});

it("a page is as late as its latest edit", () => {
  expect(clustersOf([[1, 3], [1, 9], [1, 6], [2, 8], [3, 4]]).rest)
    .toEqual([1, 2, 3]);
});

it("a line is as late as the latest edit in it", () => {
  const day = { pageId: pageIdOf(50),
                pageTitle: canonicalTitleOf("July 10th, 2026") };
  const [a, b, c, p, q] = ["a", "b", "c", "p", "q"]
    .map((n) => uidOf(`tuid-${n}`));
  const page = (uid: BlockUid, n: number): EditedBlock => ({
    uid, pageId: pageIdOf(n), pageTitle: canonicalTitleOf(`P${n}`),
    updatedAt: MIN });
  const to = new Set([pageIdOf(1)]);
  const out = buildClusters(14, [
    page(p, 1), page(q, 2),
    { uid: a, updatedAt: 9 * MIN, ...day },
    { uid: b, updatedAt: 2 * MIN, ...day },
    { uid: c, updatedAt: 7 * MIN, ...day },
  ], new Map([[q, to], [a, to], [b, to], [c, to]]), new Map(),
  new Map([[a, { uid: a, text: "A" }], [b, { uid: a, text: "A" }],
           [c, { uid: c, text: "C" }]]));
  expect(out.clusters[0].lines.map((l) => l.text)).toEqual(["A", "C"]);
});

it("ties go to the latest edited, then the lowest id", () => {
  expect(clustersOf([[4, 5, 3], [3, 5], [1, 5, 2], [2, 6], [8, 6], [7, 6]]))
    .toMatchObject({ clusters: [["P2", [2, 1]], ["P3", [3, 4]]],
                     rest: [7, 8] });
});

it("a chain of thousands is one cluster", () => {
  const edits = Array.from({ length: 3000 },
    (_, n): [number, number, number] => [n + 1, n, n + 2]);
  expect(clustersOf(edits).clusters[0][1]).toHaveLength(3000);
});

it("a page that links to itself is no cluster", () => {
  expect(clustersOf([[1, 1, 1]])).toMatchObject({ clusters: [], rest: [1] });
});

it("lines go latest first, then by uid, and never join pages", () => {
  const out = clustersOf(
    [[1, 5, 2], [2, 5], [50, 1, 1], [50, 1, 2], [50, 3, 1], [3, 4]], [], 50);
  expect(out.lines).toEqual([["line 4", "line 2", "line 3"]]);
  expect(out.rest).toEqual([3]);
});
