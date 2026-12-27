// The rendered side of {{toc}}: a nested list of links to
// #<uid>, which the page's existing hash scroll-and-flash consumes.
import { render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { expect, it } from "vitest";
import { TableOfContents, TocBlock } from "./TableOfContents";
import { FloatingTocContext, RootBlocksContext } from "../contexts";
import { block, uidOf } from "../test-helpers";
import type { TocEntry } from "./tocEntries";

function entry(entryUid: string, text: string, level: 1 | 2 | 3,
               children: TocEntry[] = []): TocEntry {
  return { uid: uidOf(entryUid), text, quote: false, level, children };
}

function mount(entries: TocEntry[]) {
  const { container } = render(
    <MemoryRouter initialEntries={["/page/Notes"]}>
      <TableOfContents entries={entries} />
    </MemoryRouter>);
  return container;
}

it("renders a nested list of links, each pointing at its block's hash", () => {
  const container = mount([
    entry("tuid-aaa", "Intro", 1),
    entry("tuid-bbb", "Setup", 1, [entry("tuid-ccc", "Install", 2)]),
  ]);

  const links = Array.from(container.querySelectorAll("a.toc-link"));
  expect(links.map((a) => a.textContent))
    .toEqual(["Intro", "Setup", "Install"]);
  // The router resolves a hash-only target against the current location, so
  // an entry stays on this page and only sets the hash PageView watches.
  expect(links.map((a) => a.getAttribute("href")))
    .toEqual(["/page/Notes#tuid-aaa", "/page/Notes#tuid-bbb", "/page/Notes#tuid-ccc"]);
  // "Install" is nested inside the "Setup" item, not a sibling of it.
  const outer = container.querySelectorAll(":scope > nav > ol > li");
  expect(outer).toHaveLength(2);
  expect(Array.from(outer[1].querySelectorAll(":scope > ol > li > a"))
    .map((a) => a.textContent)).toEqual(["Install"]);
  expect(outer[0].querySelector("ol")).toBeNull();
});

it("labels the nav and marks each item with its heading level", () => {
  const container = mount([entry("tuid-aaa", "Intro", 1),
                           entry("tuid-bbb", "Deep", 3)]);
  expect(screen.getByRole("navigation", { name: "Table of contents" }))
    .toBeTruthy();
  const items = container.querySelectorAll("li.toc-item");
  expect(items[0].className).toContain("toc-level-1");
  expect(items[1].className).toContain("toc-level-3");
});

it("says so when the page has no headings", () => {
  const container = mount([]);
  expect(container.querySelector(".toc-empty")?.textContent)
    .toBe("no headings on this page");
  expect(container.querySelector("a")).toBeNull();
});

// The card's title: the list indents under it, and it stays put
// when there is nothing to list, so an empty toc still reads as a toc.
it("titles the card, before the list and before the empty state alike", () => {
  const withEntries = mount([entry("tuid-aaa", "Intro", 1)]);
  const header = withEntries.querySelector("nav.toc > .toc-header");
  expect(header?.textContent).toBe("Table of Contents");
  expect(header?.nextElementSibling?.matches("ol.toc-list")).toBe(true);

  const empty = mount([]);
  expect(empty.querySelector("nav.toc > .toc-header + .toc-empty")).not.toBeNull();
});

// While its list floats beside the page, the block keeps only the card's
// title, so the list is never on screen twice.
it("renders a marker for the floating toc, the list for any other", () => {
  const tree = [block("tuid-h", "Intro", { heading: 1 })];
  const at = (floating: string) => render(
    <MemoryRouter>
      <RootBlocksContext.Provider value={tree}>
        <FloatingTocContext.Provider value={uidOf(floating)}>
          <TocBlock selfUid={uidOf("tuid-self")} />
        </FloatingTocContext.Provider>
      </RootBlocksContext.Provider>
    </MemoryRouter>).container;

  const marker = at("tuid-self");
  expect(marker.querySelector(".toc-marker")?.textContent)
    .toBe("Table of Contents");
  expect(marker.querySelector("ol, a")).toBeNull();

  const other = at("tuid-other");
  expect(other.querySelector(".toc-marker")).toBeNull();
  expect(Array.from(other.querySelectorAll("a.toc-link"))
    .map((a) => a.textContent)).toEqual(["Intro"]);
});
