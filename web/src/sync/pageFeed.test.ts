import { describe, expect, it } from "vitest";
import type { Changes } from "../replica/apply";
import { canonicalTitleOf, defer, pageIdOf, seqOf } from "../test-helpers";
import { createPageFeed, PAST_ANY_HEAD } from "./pageFeed";
import type { PageWindow } from "./pageMoves";

const feed = (over: Partial<Changes> = {}): Changes => ({
  reset: false, generation: "g1", plain_space_title_canonicalization: false,
  next_since: seqOf(5), latest_seq: seqOf(5),
  pages: [], blocks: [], sidebar: [], tombstones: [], ...over,
});
const head = (latest: number, generation = "g1") => feed({
  reset: true, next_since: seqOf(0), latest_seq: seqOf(latest), generation });
const page = (name: string) => ({
  id: pageIdOf(1), title: canonicalTitleOf(name), created_at: 1, updated_at: 1 });

function rig(...answers: (Changes | Promise<Changes> | Error)[]) {
  const asked: string[] = [];
  const told: (PageWindow | null)[] = [];
  const pageFeed = createPageFeed({
    fetchJson: async (path) => {
      asked.push(path);
      const answer = answers.shift();
      if (answer === undefined) throw new Error(`unexpected ${path}`);
      if (answer instanceof Error) throw answer;
      return answer;
    },
    hearPages: (window) => { told.push(window); },
  });
  return { pageFeed, asked, told };
}
const since = (from: number | string) => `/api/sync/changes?since=${from}`;

describe("the feed as a tab without a replica reads it", () => {
  it("starts at the head, and reads on from there to the head", async () => {
    const { pageFeed, asked, told } = rig(
      head(5), feed({ next_since: seqOf(7), latest_seq: seqOf(9), pages: [page("B")] }),
      feed({ next_since: seqOf(9), latest_seq: seqOf(9) }));
    await pageFeed.catchUp();
    expect(told).toEqual([]);
    await pageFeed.catchUp();
    expect(asked).toEqual([since(PAST_ANY_HEAD), since(5), since(7)]);
    expect(told.map((window) => window?.atHead)).toEqual([false, true]);
    expect(told[0]?.pages).toEqual([page("B")]);
  });

  it("reads once more for a call made while it reads", async () => {
    const slow = defer<Changes>();
    const { pageFeed, asked } = rig(
      head(5), slow.promise, feed({ next_since: seqOf(6), latest_seq: seqOf(6) }));
    await pageFeed.catchUp();
    const first = pageFeed.catchUp();
    const second = pageFeed.catchUp();
    slow.resolve(feed());
    await Promise.all([first, second]);
    expect(asked).toEqual([since(PAST_ANY_HEAD), since(5), since(5)]);
  });

  it("asks for the same window again after a read that failed", async () => {
    const { pageFeed, asked } = rig(head(5), new Error("down"), feed());
    await pageFeed.catchUp();
    await pageFeed.catchUp();
    await pageFeed.catchUp();
    expect(asked).toEqual([since(PAST_ANY_HEAD), since(5), since(5)]);
  });

  it("forgets the pages of a database that was replaced", async () => {
    const { pageFeed, told, asked } = rig(
      head(5), feed({ generation: "g2", latest_seq: seqOf(8), pages: [page("B")] }),
      feed({ generation: "g2", next_since: seqOf(8), latest_seq: seqOf(8) }));
    await pageFeed.catchUp();
    await pageFeed.catchUp();
    expect(told).toEqual([null]);
    await pageFeed.catchUp();
    expect(asked.at(-1)).toBe(since(8));
  });
});
