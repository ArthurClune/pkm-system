import { fireEvent, render, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { Help } from "./Help";

const chunk = vi.hoisted(() => ({ missing: true }));

vi.mock("../help/HelpPage", () => {
  if (chunk.missing) throw new Error("no chunk");
  return { HelpPage: () => <p>the page</p> };
});

it("a page that did not load says so and offers Retry", async () => {
  render(<Help />);
  expect(screen.getByRole("heading", { level: 1, name: "Help" }))
    .toBeInTheDocument();
  expect(screen.getByText("Loading…")).toBeInTheDocument();
  expect(await screen.findByRole("alert"))
    .toHaveTextContent("Could not load the page");
  chunk.missing = false;
  fireEvent.click(screen.getByRole("button", { name: "Retry" }));
  expect(screen.queryByRole("alert")).toBeNull();
  expect(await screen.findByText("the page")).toBeInTheDocument();
});
