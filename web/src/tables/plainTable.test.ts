import { describe, expect, it } from "vitest";
import { block, orderIdxOf } from "../test-helpers";
import { roamTable } from "../outline/roamTableRows";
import { tokenizeBlock } from "../grammar/tokenize";
import { tableMacroOptions } from "../grammar/macroOptions";
import {
  bodyRows, headerSegments, planTableSave, shownTableRows, tableColumns, tableSavedView,
} from "./plainTable";
import type { ViewFields } from "./viewState";

function row(id: string, ...texts: string[]) {
  const [first, ...rest] = texts;
  let child: ReturnType<typeof block> | undefined;
  rest.reverse().forEach((text, i) => {
    child = block(`${id}-c${rest.length - i}`, text,
                  { children: child ? [child] : [] });
  });
  return block(id, first!, { children: child ? [child] : [] });
}

const TABLE = block("tuid-table", "{{table}}", { children: [
  row("tuid-h", "Lab", "Cache hit"),
  row("tuid-a", "apache", "40"),
  row("tuid-b", "nginx", "7"),
  block("tuid-c", "zeta", { order_idx: orderIdxOf(3) }),
] });
const ROWS = roamTable(TABLE)!.rows;

const view = (over: Partial<ViewFields> = {}): ViewFields =>
  ({ filter: "", sort: null, view: "table", columns: [], ...over });

const ids = (r: ReturnType<typeof shownTableRows>) => r.rows.map((s) => s.item.id);

describe("tableColumns", () => {
  it("names each column by its header's text", () => {
    expect(tableColumns(ROWS[0]!).map((c) => c.key)).toEqual(["Lab", "Cache hit"]);
  });

  it("names an empty or repeated header by its position", () => {
    const t = roamTable(block("tuid-t", "{{table}}", { children: [
      row("tuid-hh", "Column 2", " ", "A", "A"),
      row("tuid-rr", "1", "2", "3", "4"),
    ] }))!;
    expect(tableColumns(t.rows[0]!).map((c) => c.key))
      .toEqual(["Column 2", "Column 2'", "A", "Column 4"]);
  });
});

describe("shownTableRows", () => {
  const columns = tableColumns(ROWS[0]!);
  const body = bodyRows(ROWS);

  it("keeps the header out of the body and counts every body row", () => {
    expect(body.map((r) => r.id)).toEqual(["tuid-a", "tuid-b", "tuid-c"]);
    expect(body.map((r) => r.index)).toEqual([1, 2, 3]);
  });

  it("sorts body rows by a column, blanks last", () => {
    const asc = shownTableRows(body, columns,
      view({ sort: { col: "Cache hit", dir: "asc" } }), null);
    expect(ids(asc)).toEqual(["tuid-b", "tuid-a", "tuid-c"]);
    const desc = shownTableRows(body, columns,
      view({ sort: { col: "Lab", dir: "desc" } }), null);
    expect(ids(desc)).toEqual(["tuid-c", "tuid-b", "tuid-a"]);
  });

  it("sorts a quoted cell by the words it draws, an empty one as a blank", () => {
    const { rows } = roamTable(block("tuid-qt", "{{table}}", { children: [
      row("tuid-qh", "Said"), row("tuid-qe", "> "), row("tuid-qz", "> zinc"),
      row("tuid-qn", "> 12"), row("tuid-qa", "apple"), row("tuid-q3", "3"),
    ] }))!;
    const by = (dir: "asc" | "desc") => ids(shownTableRows(
      bodyRows(rows), tableColumns(rows[0]!),
      view({ sort: { col: "Said", dir } }), null));
    expect(by("asc"))
      .toEqual(["tuid-q3", "tuid-qn", "tuid-qa", "tuid-qz", "tuid-qe"]);
    expect(by("desc"))
      .toEqual(["tuid-qz", "tuid-qa", "tuid-qn", "tuid-q3", "tuid-qe"]);
  });

  it("filters body rows and counts the matches", () => {
    const r = shownTableRows(body, columns, view({ filter: "ng" }), null);
    expect(ids(r)).toEqual(["tuid-b"]);
    expect(r.matching).toBe(1);
    expect(ids(shownTableRows(body, columns, view({ filter: "cache:4" }), null)))
      .toEqual(["tuid-a"]);
  });

  it("holds frozen rows in place and marks the ones that no longer match", () => {
    const r = shownTableRows(body, columns, view({ filter: "ng" }),
                             ["tuid-c", "tuid-a"]);
    expect(ids(r)).toEqual(["tuid-c", "tuid-a"]);
    expect(r.rows.map((s) => s.stale)).toEqual([true, true]);
    expect(r.matching).toBe(0);
  });
});

describe("tableSavedView", () => {
  it("reads only filter and sort from a table's options", () => {
    expect(tableSavedView({ view: "cards", columns: ["Lab"], filter: "x",
                            sort: { col: "Lab", dir: "asc" } }))
      .toEqual(view({ filter: "x", sort: { col: "Lab", dir: "asc" } }));
  });
});

describe("planTableSave", () => {
  const next = { filter: "apache", sort: { col: "Cache hit", dir: "asc" as const } };

  it("writes the view into the macro's options", () => {
    expect(planTableSave("{{table}}", next))
      .toEqual({ text: "{{table | filter: apache | sort: Cache hit asc}}" });
  });

  it("keeps the macro's spelling and the whitespace around it", () => {
    const plan = planTableSave("  {{[[TABLE]] | sort: Lab desc}} \n", next);
    expect(plan).toEqual(
      { text: "  {{[[TABLE]] | filter: apache | sort: Cache hit asc}} \n" });
    if ("text" in plan) {
      expect(tableMacroOptions(plan.text)).toEqual(next);
    }
  });

  it("removes every option when the view has none", () => {
    expect(planTableSave("{{table | filter: x}}", {})).toEqual({ text: "{{table}}" });
  });

  it("refuses a view the macro text cannot hold", () => {
    expect(planTableSave("{{table}}", { filter: "a | b" }))
      .toEqual({ refusal: "A saved view cannot contain '|': 'a | b'" });
  });

  it("refuses a block that is not a table macro", () => {
    expect(planTableSave("{{table}} and more", next)).toHaveProperty("refusal");
  });

  it("refuses a view that would not read back", () => {
    const dir = "up" as "asc";
    expect(planTableSave("{{table}}", { sort: { col: "Lab", dir } }))
      .toHaveProperty("refusal");
  });
});

describe("headerSegments", () => {
  const plain = headerSegments;

  it.each([
    ["{{DOING | due: 2026-12-25}} x", " doing 2026-12-25"],
    ["{{TODO | due: 2026-12-25}} x", " 2026-12-25"],
    ["{{WAITING}} x", " waiting"],
  ])("says the status and date of %j in words", (text, words) => {
    expect(headerSegments(text).at(-1)).toEqual({ kind: "text", text: words });
  });

  it("leaves an undated todo header as it was", () => {
    expect(plain("{{TODO}} x")).toEqual([
      { kind: "text", text: "[ ]" }, { kind: "text", text: "x" },
    ]);
  });

  it("turns a page ref, a tag and a block ref into text", () => {
    expect(plain("[[Page X]]")).toEqual([{ kind: "text", text: "Page X" }]);
    expect(plain("#tag")).toEqual([{ kind: "text", text: "#tag" }]);
    expect(plain("((abcDEF123))"))
      .toEqual([{ kind: "text", text: "((abcDEF123))" }]);
  });

  it("turns an attribute into its name", () => {
    expect(tokenizeBlock("Owner::")[0]).toMatchObject({ kind: "attribute" });
    expect(plain("Owner::")[0]).toEqual({ kind: "text", text: "Owner" });
  });

  it("turns a markdown link and a bare URL into their text", () => {
    expect(plain("[label](https://e.com/a)"))
      .toEqual([{ kind: "text", text: "label" }]);
    expect(plain("https://e.com/a"))
      .toEqual([{ kind: "text", text: "https://e.com/a" }]);
  });

  it("turns an uploaded file link and a pdf embed into text", () => {
    const sha = "a".repeat(64);
    const asset = `/assets/${sha}/notes.txt`;
    expect(tokenizeBlock(asset)[0]).toMatchObject({ kind: "asset-link" });
    expect(plain(asset)).toEqual([{ kind: "text", text: "notes.txt" }]);
    expect(tokenizeBlock("{{pdf: https://e.com/a.pdf}}")[0])
      .toMatchObject({ kind: "pdf-embed" });
    expect(plain("{{pdf: https://e.com/a.pdf}}"))
      .toEqual([{ kind: "text", text: "https://e.com/a.pdf" }]);
  });

  // An image's expand trigger is a button, which cannot sit in the sort
  // button; its alt text is what the header can show.
  it("turns an image into its alt text, and drops one without", () => {
    expect(plain("![chart](https://e.com/a.png)"))
      .toEqual([{ kind: "text", text: "chart" }]);
    expect(plain("![](https://e.com/a.png) Hits"))
      .toEqual([{ kind: "text", text: " Hits" }]);
  });

  // A checkbox in the sort button would toggle nothing the header owns.
  it("turns a TODO and a DONE into a bracketed mark", () => {
    expect(plain("{{[[TODO]]}} Open")[0]).toEqual({ kind: "text", text: "[ ]" });
    expect(plain("{{[[DONE]]}} Shut")[0]).toEqual({ kind: "text", text: "[x]" });
  });

  it("turns a query into its source and a code block into its code", () => {
    expect(plain("n {{query: [[Book]] | view: cards}}")).toEqual([
      { kind: "text", text: "n " },
      { kind: "text", text: "{{query: [[Book]] | view: cards}}" }]);
    expect(plain("```js\nlet a\n```")).toEqual([
      { kind: "inline-code", code: "let a" }]);
  });

  it("reaches links nested in emphasis and keeps the emphasis", () => {
    expect(plain("**[[Deep]]**")).toEqual([
      { kind: "bold", children: [{ kind: "text", text: "Deep" }] }]);
  });

  it("leaves code, math, line breaks and plain text alone", () => {
    const text = "a `b` c $$x^2$$ d\ne";
    const segs = tokenizeBlock(text);
    expect(segs.map((s) => s.kind)).toEqual(
      ["text", "inline-code", "text", "math", "text", "linebreak", "text"]);
    expect(headerSegments(text)).toEqual(segs);
  });
});

describe("a quoted header", () => {
  it("stays a quote with nothing interactive in it", () => {
    expect(headerSegments("> Lab [[Glaze]] {{query: {and: [[A]]}}}")).toEqual([
      { kind: "quote", children: [
        { kind: "text", text: "Lab " }, { kind: "text", text: "Glaze" },
        { kind: "text", text: " " },
        { kind: "text", text: "{{query: {and: [[A]]}}}" }] }]);
  });
});
