// The model of a block against what the server made of the same edits
// (server/tooling/proptest/edit_landings_dump.py writes the fixture).
import { describe, expect, test } from "vitest";
import fixture from "../../../../shared/fixtures/edit_landings.json";
import { batchIdOf, canonicalTitleOf, pageIdOf, uidOf } from "../../test-helpers";
import { deleteWins } from "./deleteWins";
import { blockWrites, landings } from "./ownCopies";
import { pageEvents } from "./pageEvents";
import { parseAppliedLog, parseDeletes, parseRenames } from "./wire";

describe.each(fixture.cases)("$section: $name", (c) => {
  const applied = parseAppliedLog(c.applied);
  const [renames, deletes] = [parseRenames(c.renames), parseDeletes(c.deletes)];
  const committed = new Map(Object.entries(c.committed)
    .map(([batch, body]) => [batchIdOf(batch), JSON.stringify(body)]));

  test("each edit lands as the server landed it", () => {
    const edited = new Set<string>(c.edits.map((e) => e.batch));
    const writes = applied.filter((r) => edited.has(r.batch_id)).flatMap((r) =>
      blockWrites(r.batch_id, committed.get(r.batch_id) ?? "{}").map((w) => w.write));
    expect(landings(writes, pageEvents(renames, deletes), applied)
      .map(({ write, text, copy }) => ({ batch: write.batch, text, copy: copy !== null })))
      .toEqual(c.edits);
  });

  test("no page is back that a delete took", () => {
    expect(deleteWins({
      applied, renames, deletes, committed,
      snapshot: {
        pages: c.pages.map((p) => ({ id: pageIdOf(p.id), title: canonicalTitleOf(p.title) })),
        blocks: c.blocks.map((b) => ({ uid: uidOf(b.uid), page_id: pageIdOf(b.page_id) })),
      },
    })).toEqual([]);
  });
});
