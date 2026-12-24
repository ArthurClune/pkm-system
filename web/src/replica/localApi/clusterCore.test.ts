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
