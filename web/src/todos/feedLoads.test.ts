import { describe, expect, it } from "vitest";
import type { TodosPayload } from "../api/payloads";
import { canonicalTitleOf, pageIdOf, uidOf } from "../test-mint";
import { answerEntries, failureCause, onlyPage, planLoad,
         type LoadCause } from "./feedLoads";

const IDLE = { load: null, wanted: false };
const WANTED = { load: null, wanted: true };
const LOADING = { load: 3, wanted: false };
const LOADING_WANTED = { load: 3, wanted: true };
const OPEN_ONLY = { needed: false, live: false };

describe("planLoad", () => {
  it.each<[LoadCause, typeof IDLE | typeof LOADING, string]>([
    ["ask", IDLE, "now"],
    ["ask", WANTED, "now"],
    ["ask", LOADING, "none"],
    ["ask", LOADING_WANTED, "none"],
    ["resync", IDLE, "now"],
    ["resync", LOADING, "now"],
    ["change", IDLE, "none"],
    ["change", WANTED, "soon"],
    ["change", LOADING, "none"],
    ["change", LOADING_WANTED, "none"],
    ["failure", IDLE, "none"],
    ["failure", WANTED, "none"],
  ])("%s with %o: %s", (cause, feed, plan) => {
    expect(planLoad(cause, feed, OPEN_ONLY)).toBe(plan);
  });

  it("replaces a live load that leaves out the finished todos asked for",
     () => {
    expect(planLoad("ask", LOADING, { needed: true, live: false })).toBe("now");
    expect(planLoad("ask", LOADING, { needed: true, live: true })).toBe("none");
    expect(planLoad("ask", LOADING, { needed: false, live: true }))
      .toBe("none");
  });
});

describe("failureCause", () => {
  it("is a change only when something was wanted since the load began", () => {
    expect(failureCause(LOADING_WANTED, false)).toBe("change");
    expect(failureCause(LOADING, false)).toBe("failure");
  });

  it("is a change when the load is to be tried again", () => {
    expect(failureCause(LOADING, true)).toBe("change");
  });
});

describe("onlyPage", () => {
  it.each<[readonly string[], string | null]>([
    [["page", "Alpha"], "Alpha"],
    [["page", "Alpha", "Alpha"], "Alpha"],
    [["page", "Alpha", "Beta"], null],
    [["page"], null],
    [[], null],
    [["other", "Alpha"], null],
  ])("%j is %s", (scope, page) => {
    expect(onlyPage(scope)).toBe(page);
  });
});

describe("answerEntries", () => {
  const answer = (
    page: string, ...items: [tag: string, text: string, updated: number][]
  ): TodosPayload => ({
    total: items.length,
    groups: [{
      page_id: pageIdOf(1), page_title: canonicalTitleOf(page),
      items: items.map(([tag, text, updated_at]) =>
        ({ uid: uidOf(`tuid-${tag}`), text, created_at: 1, updated_at })),
    }],
  });

  it("lists every item in order, with its page", () => {
    const entries = answerEntries([
      answer("Alpha", ["a", "{{TODO}} a", 1], ["b", "{{TODO}} b", 1]),
      answer("Alpha", ["c", "{{DONE}} c", 1]),
    ]);
    expect(entries).toEqual([
      { uid: uidOf("tuid-a"), text: "{{TODO}} a", page_title: "Alpha",
        created_at: 1, updated_at: 1 },
      { uid: uidOf("tuid-b"), text: "{{TODO}} b", page_title: "Alpha",
        created_at: 1, updated_at: 1 },
      { uid: uidOf("tuid-c"), text: "{{DONE}} c", page_title: "Alpha",
        created_at: 1, updated_at: 1 },
    ]);
  });

  it("lists a todo changed between the two reads once, as last changed", () => {
    const older = answer("Alpha", ["a", "{{TODO}} a", 1]);
    const newer = answer("Alpha", ["a", "{{DONE}} a", 2]);
    const texts = (...answers: TodosPayload[]) =>
      answerEntries(answers).map((e) => e.text);
    expect(texts(older, newer)).toEqual(["{{DONE}} a"]);
    expect(texts(newer, older)).toEqual(["{{DONE}} a"]);
  });
});
