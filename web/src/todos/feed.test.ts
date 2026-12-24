import { describe, expect, it } from "vitest";
import type { BlockOp } from "../api/ops";
import { canonicalTitleOf, orderIdxOf, rawTitleOf, uidOf } from "../test-mint";
import { feedEntries, initialFeed, stepFeed, type FeedEvent,
         type FeedState } from "./feed";
import type { TodoEntry } from "./sections";

const NOW = 5_000;

const entry = (tag: string, text: string, page = "Alpha"): TodoEntry => ({
  uid: uidOf(`tuid-${tag}`), text, page_title: canonicalTitleOf(page),
  created_at: 1, updated_at: 1,
});
const text = (tag: string, to: string, page?: string): BlockOp => ({
  op: "update_text", uid: uidOf(`tuid-${tag}`), text: to,
  ...(page === undefined ? {} : { page_title: rawTitleOf(page) }),
});
const create = (tag: string, to: string, page = "Alpha"): BlockOp => ({
  op: "create", uid: uidOf(`tuid-${tag}`), page_title: rawTitleOf(page),
  parent_uid: null, order_idx: orderIdxOf(0), text: to,
});
const del = (tag: string): BlockOp =>
  ({ op: "delete", uid: uidOf(`tuid-${tag}`) });
const move = (tag: string): BlockOp => ({
  op: "move", uid: uidOf(`tuid-${tag}`), parent_uid: null,
  order_idx: orderIdxOf(0), page_title: rawTitleOf("Beta"),
});
const collapse = (tag: string): BlockOp =>
  ({ op: "set_collapsed", uid: uidOf(`tuid-${tag}`), collapsed: true });

const local = (
  id: string, ops: BlockOp[], page: string | null = "Alpha",
): FeedEvent => ({
  type: "local", id, ops, nowMs: NOW,
  title: page === null ? null : canonicalTitleOf(page),
});
const leftover = (id: string, ...ops: BlockOp[]): FeedEvent =>
  ({ type: "local", id, ops, nowMs: NOW, title: null, leftover: true });
const remote = (...ops: BlockOp[]): FeedEvent =>
  ({ type: "remote", ops, nowMs: NOW });
const start = (load: number): FeedEvent => ({ type: "load-started", load });
const landed = (load: number, ...entries: TodoEntry[]): FeedEvent =>
  ({ type: "loaded", load, entries });
const delivered = (id: string): FeedEvent => ({ type: "delivered", id });
const dropped = (id: string): FeedEvent => ({ type: "dropped", id });

const run = (state: FeedState, ...events: FeedEvent[]): FeedState =>
  events.reduce(stepFeed, state);

const A = entry("a", "{{TODO}} milk");
const B = entry("b", "{{TODO}} bread", "Beta");
const DONE = "{{DONE}} milk";

/** A and B listed, nothing pending, nothing wanted. */
const ready = run(initialFeed, start(0), landed(0, A, B));

const shown = (state: FeedState): string[] | undefined =>
  feedEntries(state)?.map((e) => `${e.page_title}: ${e.text}`);

describe("before the first load", () => {
  it("lists nothing yet and wants a load", () => {
    expect(feedEntries(initialFeed)).toBeNull();
    expect(initialFeed.wanted).toBe(true);
  });

  it("replays an edit made before the first load over its answer", () => {
    const state = run(initialFeed, local("1", [text("a", DONE)]));
    expect(feedEntries(state)).toBeNull();
    expect(shown(run(state, start(0), landed(0, A, B))))
      .toEqual(["Alpha: {{DONE}} milk", "Beta: {{TODO}} bread"]);
  });
});

describe("a batch over the list", () => {
  it.each([
    ["local", local("1", [text("a", DONE)])],
    ["remote", remote(text("a", DONE))],
  ])("shows a %s edit of a listed todo at once, changed now", (_, event) => {
    expect(feedEntries(stepFeed(ready, event)))
      .toEqual([{ ...A, text: DONE, updated_at: NOW }, B]);
  });

  it("drops a todo whose text is no todo any more", () => {
    expect(shown(run(ready, local("1", [text("a", "milk")]))))
      .toEqual(["Beta: {{TODO}} bread"]);
  });

  it("lists a block that became a todo last on the op's page", () => {
    const state = run(ready, local("1", [text("c", "{{TODO}} c", "Alpha")],
                                   "Beta"));
    expect(shown(state)).toEqual(
      ["Alpha: {{TODO}} milk", "Alpha: {{TODO}} c", "Beta: {{TODO}} bread"]);
  });

  it("takes the batch's title when the op has none", () => {
    expect(shown(run(ready, local("1", [text("c", "{{TODO}} c")], "Beta"))))
      .toEqual(["Alpha: {{TODO}} milk", "Beta: {{TODO}} bread",
                "Beta: {{TODO}} c"]);
  });

  it("puts a page not listed yet in title order", () => {
    expect(shown(run(ready, local("1", [create("c", "{{TODO}} c", "Amber")]))))
      .toEqual(["Alpha: {{TODO}} milk", "Amber: {{TODO}} c",
                "Beta: {{TODO}} bread"]);
  });

  it("only wants a load for a new todo with no title, and keeps it", () => {
    const state = run(ready, local("1", [text("c", "{{TODO}} c")], null));
    expect(feedEntries(state)).toBe(feedEntries(ready));
    expect(state.wanted).toBe(true);
    const listed = entry("c", "{{TODO}} older");
    expect(shown(run(state, start(1), landed(1, listed))))
      .toEqual(["Alpha: {{TODO}} c"]);
  });

  it("lists a created todo last on its page, made now", () => {
    expect(feedEntries(run(ready, local("1", [create("c", "{{TODO}} c")]))))
      .toEqual([A, { ...entry("c", "{{TODO}} c"),
                     created_at: NOW, updated_at: NOW }, B]);
  });

  it("sets a listed block's text from an undelivered create", () => {
    const state = run(ready, local("1", [create("c", "{{TODO}} mine")]),
                      start(1), landed(1, entry("c", "{{TODO}} theirs"), A));
    expect(shown(state)).toEqual(
      ["Alpha: {{TODO}} mine", "Alpha: {{TODO}} milk"]);
  });

  it("shows an undone delete over an older edit told late", () => {
    const state = run(ready, local("1", [del("a")]), delivered("1"),
                      remote(text("a", "{{TODO}} theirs", "Alpha")),
                      local("2", [create("a", "{{TODO}} mine")]));
    expect(shown(state)?.[0]).toBe("Alpha: {{TODO}} mine");
  });

  it("keeps an untitled edit on the page the list had it on", () => {
    const state = run(ready, local("1", [text("a", DONE)], null),
                      remote(text("a", "milk")), start(1), landed(1, B));
    expect(shown(state)).toEqual(
      ["Alpha: {{DONE}} milk", "Beta: {{TODO}} bread"]);
  });

  it("takes a deleted todo off, and an undo puts it back", () => {
    const state = run(ready, local("1", [del("a")]));
    expect(shown(state)).toEqual(["Beta: {{TODO}} bread"]);
    expect(shown(run(state, local("2", [create("a", A.text)]))))
      .toEqual(["Alpha: {{TODO}} milk", "Beta: {{TODO}} bread"]);
  });

  it("keeps an undelivered edit over a later remote one", () => {
    const state = run(ready, local("1", [text("a", DONE)]),
                      remote(text("a", "{{TODO}} theirs")));
    expect(shown(state)?.[0]).toBe("Alpha: {{DONE}} milk");
  });
});

describe("a batch an earlier page load left", () => {
  const OLD = text("a", "{{TODO}} oat milk");

  it("shows over an answer that lacks it", () => {
    expect(shown(run(ready, leftover("left", OLD))))
      .toEqual(["Alpha: {{TODO}} oat milk", "Beta: {{TODO}} bread"]);
  });

  it("stays under an edit made before it was told of, delivered or not", () => {
    const both = run(ready, local("1", [text("a", DONE)]),
                     leftover("left", OLD));
    const list = ["Alpha: {{DONE}} milk", "Beta: {{TODO}} bread"];
    expect(shown(both)).toEqual(list);
    expect(shown(run(both, delivered("left")))).toEqual(list);
    expect(shown(run(both, delivered("left"), delivered("1")))).toEqual(list);
  });

  it("stays over the one left before it", () => {
    expect(shown(run(ready, leftover("1", OLD),
                     leftover("2", text("a", DONE)))))
      .toEqual(["Alpha: {{DONE}} milk", "Beta: {{TODO}} bread"]);
  });
});

describe("the line a todo is under", () => {
  const line = (to: string) => ({ uid: uidOf("tuid-line"), text: to });
  const under = (tag: string, to: string): TodoEntry =>
    ({ ...entry(tag, "{{TODO}} task"), section: line(to) });
  const C = { ...under("c", "Garden"), parent: uidOf("tuid-a") };
  const other: TodoEntry = { ...entry("o", "{{TODO}} other"),
                             section: { uid: uidOf("tuid-o1"), text: "Shed" } };
  const listed = run(initialFeed, start(0),
                     landed(0, A, under("d", "Garden"), C, other));
  const sections = (state: FeedState) =>
    feedEntries(state)?.map((e) => e.section?.text);

  it.each([
    ["local", local("1", [text("line", "Allotment")])],
    ["remote", remote(text("line", "Allotment"))],
  ])("shows a %s edit at once on every todo under it", (_, event) => {
    const state = stepFeed(listed, event);
    expect(feedEntries(state)).toEqual(
      [A, under("d", "Allotment"), { ...C, section: line("Allotment") },
       other]);
  });

  it("wants a load for a remote edit, and a local one once delivered", () => {
    const edit = text("line", "Allotment");
    expect(run(listed, remote(edit)).wanted).toBe(true);
    const mine = run(listed, local("1", [edit]));
    expect(mine.wanted).toBe(false);
    expect(run(mine, delivered("1")).wanted).toBe(true);
  });

  it("wants another load when its answer names a line typed over", () => {
    const state = run(ready, start(1), remote(text("line", "Allotment")),
                      landed(1, C));
    expect(sections(state)).toEqual(["Allotment"]);
    expect(state.wanted).toBe(true);
  });

  it("keeps an undelivered edit over an answer, and drops a refused one", () => {
    const mine = run(listed, local("1", [text("line", "Allotment")]),
                     start(1), landed(1, C));
    expect(sections(mine)).toEqual(["Allotment"]);
    expect(sections(run(mine, dropped("1")))).toEqual(["Garden"]);
  });

  it("stays while its todo is edited", () => {
    expect(feedEntries(run(listed, local("1", [text("c", DONE)])))?.[2])
      .toEqual({ ...C, text: DONE, updated_at: NOW });
  });

  it("gives the same array when nothing changed", () => {
    expect(feedEntries(run(listed, remote(text("line", "Garden")))))
      .toBe(feedEntries(listed));
    const same = run(listed, start(1), landed(
      1, { ...A }, under("d", "Garden"), { ...C, section: line("Garden") },
      { ...other }));
    expect(feedEntries(same)).toBe(feedEntries(listed));
  });

  it.each<[string, TodoEntry]>([
    ["text", { ...C, section: line("Allotment") }],
    ["uid", { ...C, section: { uid: uidOf("tuid-l2"), text: "Garden" } }],
    ["parent", { ...C, parent: uidOf("tuid-d") }],
    ["place at the top level", entry("c", "{{TODO}} task")],
  ])("changes with an answer that has another %s", (_, now) => {
    const from = run(initialFeed, start(0), landed(0, C));
    expect(feedEntries(run(from, start(1), landed(1, now)))).toEqual([now]);
  });
});

describe("a batch that cannot change the list", () => {
  it.each([
    ["no text, delete or move", local("1", [collapse("a")])],
    ["a plain local create", local("1", [create("c", "c")])],
    ["a plain local create during a load", local("1", [create("c", "c")]),
     run(ready, start(1))],
    ["a plain remote edit of an unlisted block", remote(text("c", "c"))],
    ["a remote collapse", remote(collapse("a"))],
  ])("returns the same state for %s", (_, event, from = ready) => {
    expect(stepFeed(from, event)).toBe(from);
  });

  it("keeps a plain local edit, with the same array and no load wanted", () => {
    const state = run(ready, local("1", [text("c", "c")]),
                      local("2", [text("c", "cc")]));
    expect(feedEntries(state)).toBe(feedEntries(ready));
    expect(state.wanted).toBe(false);
    const after = run(state, delivered("1"), delivered("2"));
    expect(feedEntries(after)).toBe(feedEntries(ready));
    expect(after.wanted).toBe(false);
    expect(after.pending).toEqual([]);
  });

  it("holds a plain local edit over another device's todo until it lands", () => {
    const theirs = "{{TODO}} theirs";
    const state = run(ready, local("1", [text("c", "mine")]),
                      remote(text("c", theirs, "Alpha")));
    expect(shown(state)).toEqual(shown(ready));
    const early = run(state, start(1), landed(1, A, entry("c", theirs), B));
    expect(shown(early)).toEqual(shown(ready));
    expect(early.wanted).toBe(false);
    expect(run(early, delivered("1")).wanted).toBe(true);
    expect(shown(run(early, delivered("1")))).toEqual(shown(ready));
  });
});

describe("what wants a load", () => {
  it.each([
    ["a kept remote text", [remote(text("a", DONE))]],
    ["a remote delete of an unlisted block", [remote(del("z"))]],
    ["a remote move", [remote(move("z"))]],
    ["a delivered edit", [local("1", [text("a", DONE)]), delivered("1")]],
    ["a delivered delete of an unlisted block",
     [local("1", [del("z")]), delivered("1")]],
    ["a delivered move", [local("1", [move("z")]), delivered("1")]],
    ["a stored delete",
     [local("1", [del("z")]), { type: "stored", id: "1" } as const]],
    ["a stored move",
     [local("1", [move("z")]), { type: "stored", id: "1" } as const]],
    ["being asked", [{ type: "want" } as const]],
  ])("is %s", (_, events) => {
    expect(run(ready, ...events).wanted).toBe(true);
  });

  it("is not a local batch before it is delivered", () => {
    expect(run(ready, local("1", [text("a", DONE)]), local("2", [del("z")]),
               { type: "stored", id: "1" }).wanted).toBe(false);
  });

  it("keeps a stored delete over a load from before the server had it", () => {
    const state = run(ready, local("1", [del("a")]),
                      { type: "stored", id: "1" }, start(1), landed(1, A, B));
    expect(shown(state)).toEqual(["Beta: {{TODO}} bread"]);
  });

  it.each(["delivered", "dropped", "stored"] as const)(
    "ignores %s for a batch it never kept", (type) => {
      expect(stepFeed(ready, { type, id: "9" })).toBe(ready);
    });

  it("returns the same state when a load is already wanted", () => {
    const state = run(ready, { type: "want" });
    expect(stepFeed(state, { type: "want" })).toBe(state);
  });
});

describe("deliveries", () => {
  const one = local("1", [text("a", "{{TODO}} one"), text("b", DONE, "Beta")]);
  const two = local("2", [text("a", "{{TODO}} one two")]);

  it("show the later of two edits, both delivered", () => {
    const state = run(ready, one, two, delivered("1"), delivered("2"));
    expect(shown(state)?.[0]).toBe("Alpha: {{TODO}} one two");
  });

  it("reported late keep the newer text, and a load does not undo it", () => {
    const state = run(ready, one, two, delivered("2"));
    expect(shown(state)).toEqual(
      ["Alpha: {{TODO}} one two", "Beta: {{DONE}} milk"]);
    const reloaded = run(state, start(1),
                         landed(1, { ...A, text: "{{TODO}} one two" }, B));
    expect(shown(reloaded)).toEqual(shown(state));
    expect(shown(run(reloaded, delivered("1")))).toEqual(shown(state));
    expect(run(reloaded, delivered("1")).wanted).toBe(true);
  });

  it("reported late, with nothing left to show, want no load", () => {
    const state = run(ready, local("1", [text("a", "{{TODO}} one")]), two,
                      delivered("2"), start(1),
                      landed(1, { ...A, text: "{{TODO}} one two" }, B));
    const late = run(state, delivered("1"));
    expect(feedEntries(late)).toBe(feedEntries(state));
    expect(late.wanted).toBe(false);
    expect(late.pending).toEqual([]);
  });

  it("reported late still want a load for a delete", () => {
    const state = run(ready, local("1", [del("a")]),
                      local("2", [create("a", "{{TODO}} back")]),
                      delivered("2"), start(1),
                      landed(1, { ...A, text: "{{TODO}} back" }, B));
    expect(shown(state)?.[0]).toBe("Alpha: {{TODO}} back");
    expect(run(state, { type: "stored", id: "1" }).wanted).toBe(true);
    expect(run(state, delivered("1")).wanted).toBe(true);
  });

  it("drop an earlier batch without bringing its text back", () => {
    const state = run(ready, one, two, delivered("2"), dropped("1"));
    expect(shown(state)).toEqual(
      ["Alpha: {{TODO}} one two", "Beta: {{TODO}} bread"]);
    expect(state.wanted).toBe(true);
  });
});

describe("a dropped batch", () => {
  it("goes, and shows what was there before it", () => {
    const state = run(ready, local("1", [text("a", DONE)]),
                      local("2", [text("b", "bread")]), dropped("1"));
    expect(shown(state)).toEqual(["Alpha: {{TODO}} milk"]);
    expect(state.wanted).toBe(true);
  });

  it("shows no older text than an edit still undelivered", () => {
    const state = run(ready, local("1", [text("a", "milk")]),
                      local("2", [text("a", "more milk")]), dropped("1"));
    expect(shown(state)).toEqual(["Beta: {{TODO}} bread"]);
  });
});

describe("a load", () => {
  it("clears what was wanted when it starts", () => {
    expect(run(ready, { type: "want" }, start(1)).wanted).toBe(false);
  });

  it("leaves a todo ticked when it answers from before the tick", () => {
    const state = run(ready, start(1), local("1", [text("a", DONE)]),
                      delivered("1"), landed(1, A, B));
    expect(shown(state)?.[0]).toBe("Alpha: {{DONE}} milk");
    expect(state.wanted).toBe(true);
  });

  it("replaces the edits delivered before it started", () => {
    const state = run(ready, local("1", [text("a", DONE)]), delivered("1"),
                      start(1), landed(1, B));
    expect(feedEntries(state)).toEqual([B]);
    expect(state.pending).toEqual([]);
    expect(state.wanted).toBe(false);
  });

  it("does not cover an edit that is not delivered", () => {
    const state = run(ready, local("1", [text("a", DONE)]), start(1),
                      landed(1, A, B));
    expect(shown(state)?.[0]).toBe("Alpha: {{DONE}} milk");
  });

  it("keeps a remote edit told while it was in flight", () => {
    const state = run(ready, start(1), remote(text("a", DONE)),
                      landed(1, A, B));
    expect(shown(state)?.[0]).toBe("Alpha: {{DONE}} milk");
    expect(state.wanted).toBe(true);
  });

  it("asks for no other load after typing through it", () => {
    const state = run(ready, start(1), local("1", [create("c", "c")]),
                      local("2", [text("c", "cc")]), delivered("1"),
                      delivered("2"), remote(text("d", "d")),
                      landed(1, A, B));
    expect(state.wanted).toBe(false);
    expect(state.pending).toEqual([]);
  });

  it("asks for another when its answer lists a block typed over", () => {
    const state = run(ready, start(1), local("1", [text("c", "plain")]),
                      delivered("1"),
                      landed(1, A, entry("c", "{{TODO}} c"), B));
    expect(shown(state)).toEqual(shown(ready));
    expect(state.wanted).toBe(true);
  });

  it("gives the same array when its answer is what is listed", () => {
    const state = run(ready, start(1), landed(1, { ...A }, { ...B }));
    expect(feedEntries(state)).toBe(feedEntries(ready));
  });

  it("changes nothing once superseded", () => {
    const state = run(ready, start(1), start(2));
    expect(stepFeed(state, landed(1))).toBe(state);
    expect(stepFeed(state, { type: "load-failed", load: 1, message: "x" }))
      .toBe(state);
    expect(stepFeed(ready, landed(0))).toBe(ready);
  });

  it("covers, when it supersedes another, what that one covered", () => {
    const state = run(ready, remote(text("a", DONE)), start(1), start(2),
                      landed(2, B));
    expect(feedEntries(state)).toEqual([B]);
  });

  it("keeps the list and the edits when it fails, and is still wanted", () => {
    const failed = run(ready, local("1", [text("a", DONE)]), start(1),
                       { type: "load-failed", load: 1, message: "500" });
    expect(failed.error).toBe("500");
    expect(failed.wanted).toBe(true);
    expect(shown(failed)?.[0]).toBe("Alpha: {{DONE}} milk");
    const next = run(failed, start(2));
    expect(next.error).toBe("500");
    expect(run(next, landed(2, A, B)).error).toBeNull();
  });
});
