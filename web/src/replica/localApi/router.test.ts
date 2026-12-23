// @vitest-environment node
// Edge cases beyond the parity fixture (which pins happy-path responses):
// error statuses, daily auto-creation, the POST create-page path and its
// enqueued op, and unmatched routes reporting handled:false.
import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, test } from "vitest";
import type { BatchId } from "../../api/brands";
import { titleForDate } from "../daily";
import { setPlainSpaceTitleCanonicalization } from "../meta";
import { openTestDb, type TestDb } from "../testDb";
import { handleLocalApi, type LocalApiResult } from "./router";
import { batchIdOf, fixtureText } from "../../test-helpers";

const NOW = 1752403200000; // 2025-07-13 (mid-day UTC, same day in local time)

// The fixture's JSON, read row by row: `titleText` is the fixture's `title`,
// text for the parser under test.
interface TitleSyntaxCase {
  name: string;
  titleText: string;
  reason: "forbidden_syntax" | null;
}

const titleSyntaxCase = (row: unknown): TitleSyntaxCase => ({
  name: fixtureText(row, "name"),
  titleText: fixtureText(row, "title"),
  reason: (row as Pick<TitleSyntaxCase, "reason">).reason,
});

const forbiddenTitleCases = (JSON.parse(readFileSync(new URL(
  "../../../../shared/fixtures/title_syntax.json", import.meta.url,
), "utf-8")) as { cases: unknown[] }).cases
  .map(titleSyntaxCase)
  .filter((c) => c.reason === "forbidden_syntax");

let t: TestDb;
beforeEach(async () => {
  t = await openTestDb();
});

function call(method: string, path: string, body?: unknown,
              deps: { newBatchId(): BatchId } =
                { newBatchId: () => batchIdOf("batch-test-1") }): LocalApiResult {
  return handleLocalApi(t.db, { method, path, body, nowMs: NOW }, deps);
}

function expectStatus(result: LocalApiResult, status: number): unknown {
  expect(result.handled).toBe(true);
  if (!result.handled) throw new Error("unreachable");
  expect(result.status).toBe(status);
  return result.body;
}

describe("unmatched routes", () => {
  test("unknown paths report handled:false", () => {
    expect(call("GET", "/api/query?expr=x")).toEqual({ handled: false });
    expect(call("DELETE", "/api/page/X")).toEqual({ handled: false });
  });
});

describe("activation-aware title reads", () => {
  test("inactive page lookup preserves exact boundary U+0020", () => {
    t.db.exec("INSERT INTO pages(id, title) VALUES (1, ' Exact Page ')");

    expectStatus(call("GET", "/api/page/%20Exact%20Page%20"), 200);
    expectStatus(call("GET", "/api/page/Exact%20Page"), 404);
  });

  test("active page and unlinked lookup canonicalize boundary U+0020", () => {
    setPlainSpaceTitleCanonicalization(t.db, true);
    t.db.exec("INSERT INTO pages(id, title) VALUES (1, 'Canonical Read')");

    expectStatus(call("GET", "/api/page/%20%20Canonical%20Read%20%20"), 200);
    expectStatus(
      call("GET", "/api/unlinked?title=%20%20Canonical%20Read%20%20"), 200);
  });

  test("page lookup always normalizes control whitespace", () => {
    t.db.exec("INSERT INTO pages(id, title) VALUES (1, 'Control Title')");

    expectStatus(call("GET", "/api/page/Control%0ATitle"), 200);
  });
});

describe("error statuses", () => {
  test("missing page 404s", () => {
    expectStatus(call("GET", "/api/page/No%20Such%20Page"), 404);
  });

  test("unlinked for a missing page 404s", () => {
    expectStatus(call("GET", "/api/unlinked?title=No%20Such%20Page"), 404);
  });

  test("journal with a malformed before date 400s", () => {
    expectStatus(call("GET", "/api/journal?before=yesterday"), 400);
  });

  test("block-refs rejects more than 50 uids", () => {
    const uids = Array.from({ length: 51 }, (_, i) => `uid_ok${i}`).join(",");
    expectStatus(call("GET", `/api/block-refs?uids=${uids}`), 422);
  });

  test("block-refs rejects malformed uids", () => {
    expectStatus(call("GET", "/api/block-refs?uids=bad!uid"), 422);
  });

  test("block-refs rejects a uid with a trailing newline", () => {
    // JS's $ (no /m flag) anchors to true end-of-input, unlike Python's,
    // which also matches just before a trailing "\n" -- pinning that this
    // surface was never exposed to the server-side bug (contracts/ops.py's
    // UID_RE under re.match).
    expectStatus(
      call("GET", `/api/block-refs?uids=${encodeURIComponent("abcdef\n")}`),
      422,
    );
  });

  test("create page with a blank title 422s", () => {
    const deps = { newBatchId: () => batchIdOf("b1") };
    expectStatus(call("POST", "/api/pages", { title: "   " }, deps), 422);
    expectStatus(call("POST", "/api/pages", {}, deps), 422);
    // whitespace-only stays a 422 rather than normalizing to ""
    expectStatus(call("POST", "/api/pages", { title: "\n\t" }, deps), 422);
  });
});

describe("daily auto-creation", () => {
  test("today's page materializes locally on GET without being pushed", () => {
    const title = titleForDate(new Date(NOW));
    const body = expectStatus(
      call("GET", `/api/page/${encodeURIComponent(title)}`), 200,
    ) as { page: { id: number } };
    expect(body).toMatchObject({ page: { title } });
    expect(body.page.id).toBeLessThan(0); // local negative id
    expect(t.db.select(
      "SELECT id AS pending_row_id, batch_id, ops_json, poisoned, error AS pending_error"
      + " FROM pending_ops", ["pending_row_id", "batch_id", "ops_json", "poisoned", "pending_error"])).toEqual([]);
  });

  test("missing past daily 404s locally and creates no row", () => {
    const yesterday = titleForDate(new Date(NOW - 24 * 60 * 60 * 1000));
    expectStatus(call("GET", `/api/page/${encodeURIComponent(yesterday)}`),
                 404);
    expectStatus(call("GET", `/api/page/${encodeURIComponent(yesterday)}`),
                 404);
    expect(t.db.select(
      "SELECT id AS page_id, title, created_at, updated_at FROM pages WHERE title = ?",
        ["page_id", "title", "created_at", "updated_at"],
      [yesterday]))
      .toEqual([]);
  });

  test("missing future daily 404s locally and creates no row", () => {
    const tomorrow = titleForDate(new Date(NOW + 24 * 60 * 60 * 1000));
    expectStatus(call("GET", `/api/page/${encodeURIComponent(tomorrow)}`),
                 404);
    expect(t.db.select(
      "SELECT id AS page_id, title, created_at, updated_at FROM pages WHERE title = ?",
        ["page_id", "title", "created_at", "updated_at"],
      [tomorrow]))
      .toEqual([]);
  });

  test("journal without before includes an auto-created today", () => {
    const title = titleForDate(new Date(NOW));
    const body = expectStatus(call("GET", "/api/journal?days=1"), 200) as {
      days: { exists: boolean; blocks: unknown[] }[];
    };
    expect(body.days).toHaveLength(1);
    expect(body.days[0]).toMatchObject({ title, exists: true });
  });

  function addDaily(id: number, titleText: string, texts: string[]) {
    t.db.exec("INSERT INTO pages(id, title, created_at, updated_at)"
      + " VALUES (?,?,NULL,NULL)", [id, titleText]);
    texts.forEach((text, i) => {
      t.db.exec(
        "INSERT INTO blocks(uid, page_id, parent_uid, order_idx, text,"
        + " heading, collapsed, created_at, updated_at)"
        + " VALUES (?,?,NULL,?,?,NULL,0,0,0)", [`uid_${id}_${i}`, id, i, text]);
    });
  }

  test("journal with before returns only non-empty dailies, newest first "
    + "(empty and whitespace-only days are omitted)", () => {
    addDaily(11, "July 9th, 2026", ["entry nine"]);
    addDaily(12, "July 8th, 2026", [" ", "\t\n"]);
    addDaily(13, "July 5th, 2026", ["entry five"]);
    const body = expectStatus(
      call("GET", "/api/journal?before=2026-07-10&days=2"), 200) as {
      days: { date: string; exists: boolean }[];
    };
    expect(body.days.map((d) => d.date)).toEqual(["2026-07-09", "2026-07-05"]);
    expect(body.days.every((d) => d.exists)).toBe(true);
  });

  test("journal head is today plus the most recent non-empty days", () => {
    addDaily(11, "July 9th, 2025", ["entry nine"]);
    const body = expectStatus(call("GET", "/api/journal?days=2"), 200) as {
      days: { date: string }[];
    };
    expect(body.days.map((d) => d.date)).toEqual(["2025-07-13", "2025-07-09"]);
  });

  test("journal returns a short batch when the past is exhausted", () => {
    addDaily(11, "July 9th, 2026", ["entry nine"]);
    const body = expectStatus(
      call("GET", "/api/journal?before=2026-07-09&days=5"), 200) as {
      days: unknown[];
    };
    expect(body.days).toEqual([]);
  });

  function addRef(srcUid: string, rawTargetPageId: number, kind = "link") {
    t.db.exec("INSERT INTO refs VALUES (?,?,?)", [srcUid, rawTargetPageId, kind]);
  }

  test("journal surfaces an empty day referenced from elsewhere",
    () => {
      addDaily(11, "July 9th, 2026", ["entry nine"]);
      // July 8th has no blocks of its own, but a reminder on July 9th's
      // page [[links]] to it.
      t.db.exec("INSERT INTO pages(id, title, created_at, updated_at)"
        + " VALUES (?,?,NULL,NULL)", [12, "July 8th, 2026"]);
      addRef("uid_11_0", 12);
      const body = expectStatus(
        call("GET", "/api/journal?before=2026-07-10&days=5"), 200) as {
        days: { date: string; exists: boolean; blocks: unknown[] }[];
      };
      expect(body.days.map((d) => d.date))
        .toEqual(["2026-07-09", "2026-07-08"]);
      const referenced = body.days[1];
      expect(referenced.exists).toBe(true);
      expect(referenced.blocks).toEqual([]);
    });

  test("journal does not surface an unreferenced empty day", () => {
    addDaily(11, "July 9th, 2026", ["entry nine"]);
    t.db.exec("INSERT INTO pages(id, title, created_at, updated_at)"
      + " VALUES (?,?,NULL,NULL)", [12, "July 8th, 2026"]);
    const body = expectStatus(
      call("GET", "/api/journal?before=2026-07-10&days=5"), 200) as {
      days: { date: string }[];
    };
    expect(body.days.map((d) => d.date)).toEqual(["2026-07-09"]);
  });

  test("a day that is both non-empty and referenced is not duplicated",
    () => {
      addDaily(11, "July 9th, 2026", ["entry nine"]);
      addRef("uid_11_0", 11); // self-reference-ish: still just one day
      const body = expectStatus(
        call("GET", "/api/journal?before=2026-07-10&days=5"), 200) as {
        days: { date: string }[];
      };
      expect(body.days.map((d) => d.date)).toEqual(["2026-07-09"]);
    });
});

describe("block backlinks", () => {
  test("groups referencing blocks, 404s unknown uids, 422s malformed ones", () => {
    t.db.exec("INSERT INTO pages(id, title) VALUES (1, 'Target'), (2, 'Source')");
    t.db.exec(
      "INSERT INTO blocks(uid, page_id, parent_uid, order_idx, text) VALUES" +
      " ('uid_t1', 1, NULL, 0, 'the target')," +
      " ('uid_s1', 2, NULL, 0, 'see ((uid_t1))')");
    // rows are derived at write time, so a hand-seeded graph seeds them too
    t.db.exec("INSERT INTO block_refs VALUES ('uid_s1', 'uid_t1')");

    expect(call("GET", "/api/block/uid_t1/backlinks")).toEqual({
      handled: true, status: 200, body: { groups: [{
        page_id: 2, page_title: "Source",
        items: [{ uid: "uid_s1", text: "see ((uid_t1))" }],
      }] },
    });
    expect(call("GET", "/api/block/uid_nope99/backlinks")).toEqual({
      handled: true, status: 404, body: { detail: "block not found" },
    });
    expect(call("GET", "/api/block/x!/backlinks")).toEqual({
      handled: true, status: 422, body: { detail: "malformed uid: 'x!'" },
    });
  });

  test("a referenced block with no referrers returns no groups", () => {
    t.db.exec("INSERT INTO pages(id, title) VALUES (1, 'Target')");
    t.db.exec(
      "INSERT INTO blocks(uid, page_id, parent_uid, order_idx, text)" +
      " VALUES ('uid_t1', 1, NULL, 0, 'the target')");

    expect(expectStatus(call("GET", "/api/block/uid_t1/backlinks"), 200))
      .toEqual({ groups: [] });
  });
});

describe("current work", () => {
  test("groups pages into exclusive changed-time windows", () => {
    const hour = 60 * 60 * 1000;
    t.db.exec(
      "INSERT INTO pages(id, title, created_at, updated_at) VALUES (?,?,?,?)",
      [1, "Recent B", null, NOW - hour],
    );
    t.db.exec(
      "INSERT INTO pages(id, title, created_at, updated_at) VALUES (?,?,?,?)",
      [2, "Recent A", null, NOW - hour],
    );
    t.db.exec(
      "INSERT INTO pages(id, title, created_at, updated_at) VALUES (?,?,?,?)",
      [3, "Exactly 24h", null, NOW - 24 * hour],
    );
    t.db.exec(
      "INSERT INTO pages(id, title, created_at, updated_at) VALUES (?,?,?,?)",
      [4, "Exactly 48h", null, NOW - 48 * hour],
    );
    t.db.exec(
      "INSERT INTO pages(id, title, created_at, updated_at) VALUES (?,?,?,?)",
      [5, "Exactly 7d", null, NOW - 7 * 24 * hour],
    );
    t.db.exec(
      "INSERT INTO pages(id, title, created_at, updated_at) VALUES (?,?,?,?)",
      [6, "Old", null, NOW - 8 * 24 * hour],
    );
    t.db.exec(
      "INSERT INTO pages(id, title, created_at, updated_at) VALUES (?,?,?,?)",
      [7, "Never Changed", null, null],
    );

    expect(expectStatus(call("GET", "/api/current-work"), 200)).toEqual({
      sections: [
        { id: "last-24-hours", heading: "Last 24 hours", pages: [
          { id: 2, title: "Recent A", updated_at: NOW - hour },
          { id: 1, title: "Recent B", updated_at: NOW - hour },
        ] },
        { id: "24-to-48-hours", heading: "24–48 hours", pages: [
          { id: 3, title: "Exactly 24h", updated_at: NOW - 24 * hour },
        ] },
        { id: "48-hours-to-7-days", heading: "48 hours–7 days", pages: [
          { id: 4, title: "Exactly 48h", updated_at: NOW - 48 * hour },
          { id: 5, title: "Exactly 7d", updated_at: NOW - 7 * 24 * hour },
        ] },
      ],
    });
  });
});

describe("titles", () => {
  test("empty query returns no titles", () => {
    expect(expectStatus(call("GET", "/api/titles?q="), 200))
      .toEqual({ titles: [] });
    expect(expectStatus(call("GET", "/api/titles"), 200))
      .toEqual({ titles: [] });
  });

  test("LIKE metacharacters in the query are escaped", () => {
    t.db.exec("INSERT INTO pages(id, title) VALUES (1, '100% Done')");
    t.db.exec("INSERT INTO pages(id, title) VALUES (2, '100x Done')");
    expect(expectStatus(call("GET", "/api/titles?q=100%25"), 200))
      .toEqual({ titles: ["100% Done"] });
  });

  test("prefix matches rank before substring matches", () => {
    t.db.exec("INSERT INTO pages(id, title) VALUES (1, 'A Note')");
    t.db.exec("INSERT INTO pages(id, title) VALUES (2, 'Note')");
    expect(expectStatus(call("GET", "/api/titles?q=Note"), 200))
      .toEqual({ titles: ["Note", "A Note"] });
  });
});

describe("create page", () => {
  test.each(forbiddenTitleCases)(
    "rejects shared forbidden title case $name before local or durable creation",
    (c) => {
      const result = call("POST", "/api/pages", { title: c.titleText }, {
        newBatchId: () => batchIdOf("batch-forbidden"),
      });

      expectStatus(result, 422);
      expect(t.db.select("SELECT id AS page_id, title FROM pages WHERE id < 0", ["page_id", "title"])).toEqual([]);
      expect(t.db.select(
      "SELECT id AS pending_row_id, batch_id, ops_json, poisoned, error AS pending_error"
      + " FROM pending_ops", ["pending_row_id", "batch_id", "ops_json", "poisoned", "pending_error"])).toEqual([]);
    },
  );

  test("offline POST /api/pages past the title cap is a 422", () => {
    const body = expectStatus(
      call("POST", "/api/pages", { title: "t".repeat(1001) },
           { newBatchId: () => batchIdOf("batch-long") }), 422);
    expect(body).toEqual(
      { detail: "title of 1001 characters is over the limit of 1000" });
    expect(t.db.select("SELECT id AS page_id FROM pages", ["page_id"]))
      .toEqual([]);
    expect(t.db.select("SELECT batch_id FROM pending_ops", ["batch_id"]))
      .toEqual([]);
  });

  test("offline POST /api/pages judges a title's length before its syntax", () => {
    // too long and of unsupported syntax: the syntax detail echoes the
    // title, so the length is judged first and the 422 names only it
    const title = "#" + "t".repeat(2_000_000);
    const body = expectStatus(
      call("POST", "/api/pages", { title },
           { newBatchId: () => batchIdOf("batch-long-syntax") }), 422);
    expect(body).toEqual(
      { detail: "title of 2000001 characters is over the limit of 1000" });
    expect(JSON.stringify(body).length).toBeLessThan(500);
    expect(t.db.select("SELECT batch_id FROM pending_ops", ["batch_id"]))
      .toEqual([]);
  });

  test("preserves exact boundary U+0020 while inactive", () => {
    const body = expectStatus(
      call("POST", "/api/pages", { title: " Fresh Page " },
           { newBatchId: () => batchIdOf("batch-1") }), 200,
    ) as { id: number };
    expect(body).toMatchObject({ title: " Fresh Page " });
    expect(body.id).toBeLessThan(0);
    const rows = (t.db.select(
      "SELECT batch_id, ops_json FROM pending_ops", ["batch_id", "ops_json"]));
    expect(rows).toHaveLength(1);
    expect(rows[0].batch_id).toBe("batch-1");
    expect(JSON.parse(rows[0].ops_json)).toEqual(
      [{ op: "create_page", page_title: " Fresh Page " }]);
  });

  test("active POST returns and enqueues the canonical title", () => {
    setPlainSpaceTitleCanonicalization(t.db, true);

    const body = expectStatus(
      call("POST", "/api/pages", { title: "  Active Post  " },
           { newBatchId: () => batchIdOf("batch-active") }), 200,
    ) as { id: number };
    expect(body).toMatchObject({ title: "Active Post" });
    expect(body.id).toBeLessThan(0);
    const queued = (t.db.select(
      "SELECT ops_json FROM pending_ops", ["ops_json"]));
    expect(JSON.parse(queued[0].ops_json)).toEqual(
      [{ op: "create_page", page_title: "Active Post" }]);
  });

  test("normalizes a multi-line title, like the server does", () => {
    // The queued create_page op reaches a server that normalizes in
    // get_or_create_page, so the local row and the op must both already
    // carry the normalized title -- otherwise the two never agree, and the
    // title would be unreachable through /api/page/<title> anyway.
    const body = expectStatus(
      call("POST", "/api/pages", { title: "Levels of AGI:\nthe Path" },
           { newBatchId: () => batchIdOf("batch-nl") }), 200,
    ) as { id: number };
    expect(body).toMatchObject({ title: "Levels of AGI: the Path" });
    expect((t.db.select(
      "SELECT title FROM pages WHERE title LIKE 'Levels%'", ["title"],
    ))).toEqual([{ title: "Levels of AGI: the Path" }]);
    const rows = (t.db.select(
      "SELECT ops_json FROM pending_ops", ["ops_json"]));
    expect(JSON.parse(rows[0].ops_json)).toEqual(
      [{ op: "create_page", page_title: "Levels of AGI: the Path" }]);
  });

  test("stores and enqueues a lone surrogate as U+FFFD", () => {
    // The page row through sqlite-wasm's UTF-8 binding, the queued op
    // through enqueueBatch's normalisation.
    const body = expectStatus(
      call("POST", "/api/pages", { title: "Odd \uD800 Page" },
           { newBatchId: () => batchIdOf("batch-odd") }), 200,
    );
    expect(body).toMatchObject({ title: "Odd \uFFFD Page" });
    const queued = t.db.select("SELECT ops_json FROM pending_ops", ["ops_json"]);
    expect(JSON.parse(queued[0].ops_json)).toEqual(
      [{ op: "create_page", page_title: "Odd \uFFFD Page" }]);
  });
});

describe("GET /api/todos", () => {
  const seed = (): void => {
    t.db.exec("INSERT INTO pages(id, title) VALUES (1, 'Shed Jobs')");
    ["TODO", "DOING", "WAITING", "DONE"].forEach((state, i) => {
      t.db.exec(
        "INSERT INTO blocks(uid, page_id, order_idx, text)"
        + " VALUES (?, 1, ?, ?)",
        [`uid_${state.toLowerCase()}`, i, `{{${state}}} job`]);
    });
  };
  const texts = (path: string): string[] =>
    (expectStatus(call("GET", path), 200) as
      { groups: { items: { text: string }[] }[] })
      .groups.flatMap((g) => g.items.map((item) => item.text));

  test.each(["todo", "doing", "waiting", "done"])(
    "status=%s lists that state alone", (status) => {
      seed();
      expect(texts(`/api/todos?status=${status}`))
        .toEqual([`{{${status.toUpperCase()}}} job`]);
    });

  test.each(["", "DONE", "later", "constructor"])(
    "refuses the status %j with a 422", (status) => {
      seed();
      expectStatus(call("GET", `/api/todos?status=${status}`), 422);
    });

  test("canonicalises the page title as a page lookup does", () => {
    setPlainSpaceTitleCanonicalization(t.db, true);
    seed();

    expect(texts("/api/todos?page=%20Shed%C2%A0%20Jobs%20&status=todo"))
      .toEqual(["{{TODO}} job"]);
  });
});
