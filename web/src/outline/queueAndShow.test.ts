import { expect, it } from "vitest";
import type { BlockOp } from "../api/ops";
import { MAX_PAGE_TITLE_CHARS,
         TITLE_LENGTH_NOTICE } from "../grammar/titleLength";
import { block, canonicalTitleOf, makeSync, uidOf } from "../test-helpers";
import { acquireOutlineSession } from "./outlineSessions";
import { queueAndShow, unsentNotice,
         WriteRefusedError } from "./queueAndShow";

const PAGE = canonicalTitleOf("Queue and show");
const write = (text: string): BlockOp[] =>
  [{ op: "update_text", uid: uidOf("tuid-u1"), text }];

it("neither queues nor shows a write the server would refuse", () => {
  const sync = makeSync();
  const open = acquireOutlineSession(PAGE, [block("tuid-u1", "old")]);
  const tooLong = `[[${"x".repeat(MAX_PAGE_TITLE_CHARS + 1)}]]`;
  expect(() => queueAndShow(sync, write(tooLong), [PAGE]))
    .toThrow(new WriteRefusedError(TITLE_LENGTH_NOTICE));
  expect(sync.sent).toEqual([]);
  expect(open.getSnapshot().blocks[0].text).toBe("old");

  queueAndShow(sync, write("[[fine]]"), [PAGE]);
  expect(sync.sent).toHaveLength(1);
  expect(open.getSnapshot().blocks[0].text).toBe("[[fine]]");
  open.release();
});

it("gives a refusal's notice bare, and names any other error", () => {
  expect(unsentNotice(new WriteRefusedError(TITLE_LENGTH_NOTICE)))
    .toBe(TITLE_LENGTH_NOTICE);
  expect(unsentNotice(new Error("disposed"))).toBe("Error: disposed");
});
