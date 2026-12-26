// A quoted block, `> ` first, drawn where its own page is not.
import { render } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { expect, test } from "vitest";
import { tokenizeBlock } from "../grammar/tokenize";
import { canonicalTitleOf, pageIdOf, uidOf } from "../test-helpers";
import { BacklinkGroupList } from "./BacklinkGroupList";
import { InlineSegments } from "./InlineSegments";
import { TableOfContents } from "./TableOfContents";

test("a quoted block's segments render inside one quote", () => {
  const { container } = render(
    <MemoryRouter>
      <InlineSegments segments={tokenizeBlock("> {{TODO}} see **this** \nand that")} />
    </MemoryRouter>);
  const quote = container.querySelector(":scope > .quote");
  expect(quote).toHaveTextContent("see this and that");
  expect(quote?.querySelector("input[type=checkbox]")).not.toBeNull();
  expect(container.textContent).not.toContain(">");
});

test("a reference and its breadcrumb draw a quote as a quote", () => {
  const { container } = render(
    <MemoryRouter>
      <BacklinkGroupList groups={[{
        page_id: pageIdOf(1), page_title: canonicalTitleOf("Source"),
        items: [{ uid: uidOf("tuid-uid_a"), text: "> child",
                  crumbs: ["> parent [[A]]", "plain"] }],
      }]} />
    </MemoryRouter>);
  expect(container.querySelector(".backlink-text > .quote")?.textContent)
    .toBe("child");
  const crumbs = container.querySelector(".breadcrumbs");
  expect(crumbs?.textContent).toBe("parent [[A]] › plain");
  expect(crumbs?.querySelector(".quote")?.textContent).toBe("parent [[A]]");
});

test("the contents list draws a quoted heading as a quote", () => {
  const { container } = render(
    <MemoryRouter>
      <TableOfContents entries={[
        { uid: uidOf("tuid-a"), text: "Said", quote: true, level: 1, children: [] },
        { uid: uidOf("tuid-b"), text: "Plain", quote: false, level: 1, children: [] },
      ]} />
    </MemoryRouter>);
  expect([...container.querySelectorAll(".toc-link .quote")]
    .map((q) => q.textContent)).toEqual(["Said"]);
});
