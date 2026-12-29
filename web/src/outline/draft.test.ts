import { describe, expect, it } from "vitest";
import { sha256Hex } from "../replica/sha256";
import { batchIdOf, block, canonicalTitleOf, uidOf } from "../test-helpers";
import { draftOp, draftSends, openDraft, pendingTextOps } from "./draft";

const D1 = batchIdOf("d1");

describe("pendingTextOps", () => {
  it("flushes a changed pending draft before a structural op", () => {
    const ops = pendingTextOps(
      { id: D1, uid: uidOf("tuid-u1"), text: "typed", base: "old" },
      [block("tuid-u1", "old")], canonicalTitleOf("Page"),
    );
    expect(ops).toEqual([{
      op: "update_text", uid: "tuid-u1", text: "typed",
      base_text_hash: sha256Hex("old"), page_title: "Page",
    }]);
  });

  it("drops a no-op pending draft whose text is unchanged", () => {
    expect(pendingTextOps(
      { id: D1, uid: uidOf("tuid-u1"), text: "same", base: "same" },
      [block("tuid-u1", "same")], canonicalTitleOf("Page"),
    )).toEqual([]);
  });

  it("flushes a draft whose block a remote batch deleted, stamped with its base", () => {
    expect(pendingTextOps(
      { id: D1, uid: uidOf("tuid-gone"), text: "typed", base: "old" },
      [block("tuid-u1", "old")], canonicalTitleOf("Page"),
    )).toEqual([{
      op: "update_text", uid: "tuid-gone", text: "typed",
      base_text_hash: sha256Hex("old"), page_title: "Page",
    }]);
  });

  it("has nothing to flush without a pending draft", () => {
    expect(pendingTextOps(null, [block("tuid-u1", "old")], canonicalTitleOf("Page"))).toEqual([]);
  });

  it("stamps the base, not the tree, when a remote edit landed under the draft", () => {
    const ops = pendingTextOps(
      { id: D1, uid: uidOf("tuid-u1"), text: "typed", base: "old" },
      [block("tuid-u1", "remote")], canonicalTitleOf("Page"),
    );
    expect(ops).toEqual([{
      op: "update_text", uid: "tuid-u1", text: "typed",
      base_text_hash: sha256Hex("old"), page_title: "Page",
    }]);
  });

  it("drops a draft typed back to its base, even over a remote edit", () => {
    expect(pendingTextOps(
      { id: D1, uid: uidOf("tuid-u1"), text: "old", base: "old" },
      [block("tuid-u1", "remote")], canonicalTitleOf("Page"),
    )).toEqual([]);
  });

  it("drops a draft a remote edit already made", () => {
    expect(pendingTextOps(
      { id: D1, uid: uidOf("tuid-u1"), text: "same", base: "old" },
      [block("tuid-u1", "same")], canonicalTitleOf("Page"),
    )).toEqual([]);
  });
});

describe("draftSends", () => {
  const typed = { id: D1, uid: uidOf("tuid-u1"), text: "typed", base: "old" };

  it.each([
    ["an edit", typed, "old", true],
    ["an edit over text that changed since", typed, "remote", true],
    ["a draft typed back to its base", { ...typed, text: "old" }, "remote", false],
    ["text the tree has already", typed, "typed", false],
    ["an edit of a line that is gone", { ...typed, uid: uidOf("tuid-gone") },
     "typed", true],
  ])("%s, as pendingTextOps has it", (_, draft, inTree, sends) => {
    const blocks = [block("tuid-u1", inTree)];
    expect(draftSends(draft, blocks)).toBe(sends);
    expect(pendingTextOps(draft, blocks, canonicalTitleOf("Page")))
      .toHaveLength(sends ? 1 : 0);
  });
});

describe("openDraft", () => {
  it("opens on the shown text as both base and text", () => {
    expect(openDraft(D1, uidOf("tuid-u1"), "shown"))
      .toEqual({ id: "d1", uid: "tuid-u1", text: "shown", base: "shown" });
  });
});

describe("draftOp", () => {
  it("guards the text with the hash of the text it was typed over", () => {
    expect(draftOp({ id: D1, uid: uidOf("tuid-u1"), text: "new", base: "old" },
                   canonicalTitleOf("Page"))).toEqual({
      op: "update_text", uid: "tuid-u1", text: "new",
      base_text_hash: sha256Hex("old"), page_title: "Page",
    });
  });
});
