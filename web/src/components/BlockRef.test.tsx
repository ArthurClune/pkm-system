// Click-to-navigate on resolved ((block refs)).
import { fireEvent, render, screen, within } from "@testing-library/react";
import { MemoryRouter, useLocation } from "react-router";
import { expect, it, vi } from "vitest";
import type { BlockRefText } from "../api/payloads";
import { BlockRefContext, SidebarContext } from "../contexts";
import { BlockRef } from "./BlockRef";
import { canonicalTitleOf, uidOf } from "../test-helpers";

function Probe() {
  const loc = useLocation();
  return <p data-testid="loc">{loc.pathname + loc.hash}</p>;
}

function mount(refTexts: Record<string, BlockRefText>,
               openInSidebar = vi.fn()) {
  render(
    <MemoryRouter initialEntries={["/"]}>
      <SidebarContext.Provider value={{ openInSidebar }}>
        <BlockRefContext.Provider value={refTexts}>
          <BlockRef uid={uidOf("ref_aa1")} depth={0} />
        </BlockRefContext.Provider>
      </SidebarContext.Provider>
      <Probe />
    </MemoryRouter>);
  return openInSidebar;
}

const RESOLVED: Record<string, BlockRefText> = {
  "ref_aa1": { text: "target text", page_title: canonicalTitleOf("Paper") },
};

it("clicking a resolved ref navigates to its page with the uid as hash", () => {
  mount(RESOLVED);
  fireEvent.click(screen.getByText("target text"));
  expect(screen.getByTestId("loc")).toHaveTextContent("/page/Paper#ref_aa1");
});

it("encodes the target page title in the path", () => {
  mount({ "ref_aa1": { text: "x", page_title: canonicalTitleOf("Machine Learning") } });
  fireEvent.click(screen.getByText("x"));
  expect(screen.getByTestId("loc"))
    .toHaveTextContent("/page/Machine%20Learning#ref_aa1");
});

it("shift-click opens the target page in the sidebar instead, scrolled to this uid", () => {
  const openInSidebar = mount(RESOLVED);
  fireEvent.click(screen.getByText("target text"), { shiftKey: true });
  expect(openInSidebar).toHaveBeenCalledWith("Paper", "ref_aa1");
  expect(screen.getByTestId("loc")).toHaveTextContent(/^\/$/);
});

it("Enter on a focused ref navigates like a click", () => {
  mount(RESOLVED);
  const ref = screen.getByRole("link", { name: "target text" });
  fireEvent.keyDown(ref, { key: "Enter" });
  expect(screen.getByTestId("loc")).toHaveTextContent("/page/Paper#ref_aa1");
});

it("an inner [[link]] in the resolved text navigates to ITS page, not the ref target", () => {
  mount({ "ref_aa1": { text: "see [[World]]", page_title: canonicalTitleOf("Paper") } });
  fireEvent.click(screen.getByRole("link", { name: "World" }));
  expect(screen.getByTestId("loc")).toHaveTextContent(/\/page\/World$/);
});

it("an unresolved ref is not a link", () => {
  mount({});
  expect(screen.getByText("((ref_aa1))")).toBeInTheDocument();
  expect(screen.queryByRole("link")).toBeNull();
});

function refTo(text: string) {
  mount({ "ref_aa1": { text, page_title: canonicalTitleOf("Paper") } });
  // by title: a todo target holds a checkbox, so the name varies
  return screen.getByTitle("from Paper");
}

it("a ref to a quote drops the prefix and is marked as a quote", () => {
  const ref = refTo("> quoted words");
  expect(ref.textContent).toBe("quoted words");
  expect(ref).toHaveClass("block-ref", "quote-ref");
});

it("a ref to ordinary text is not marked as a quote", () => {
  expect(refTo(">not a quote")).not.toHaveClass("quote-ref");
});

it("a ref to a quoted todo keeps its checkbox", () => {
  const ref = refTo("> {{TODO}} x");
  expect(within(ref).getByRole("checkbox")).toBeInTheDocument();
  expect(ref.textContent).not.toContain(">");
});

it("a ref to a quote is the quote itself, with none drawn inside", () => {
  mount({ ref_aa1: { text: "> said", page_title: canonicalTitleOf("Paper") } });
  const ref = screen.getByRole("link", { name: "said" });
  expect(ref).toHaveClass("quote-ref");
  expect(ref.querySelector(".quote")).toBeNull();
});
