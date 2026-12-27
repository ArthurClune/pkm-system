import { fireEvent, render, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { SyncContext } from "../sync/SyncProvider";
import { makeSync } from "../test-helpers";
import { Files } from "./Files";

const chunk = vi.hoisted(() => ({ missing: true }));

vi.mock("./FilesPage", () => {
  if (chunk.missing) throw new Error("no chunk");
  return { FilesPage: () => <p>the page</p> };
});

it("a page that did not load says so and offers Retry", async () => {
  render(
    <SyncContext.Provider value={makeSync()}><Files /></SyncContext.Provider>);
  expect(screen.getByRole("heading", { level: 1, name: "Files" }))
    .toBeInTheDocument();
  expect(screen.getByText("Loading…")).toBeInTheDocument();
  expect(await screen.findByRole("alert"))
    .toHaveTextContent("Could not load the page");
  chunk.missing = false;
  fireEvent.click(screen.getByRole("button", { name: "Retry" }));
  expect(screen.queryByRole("alert")).toBeNull();
  expect(await screen.findByText("the page")).toBeInTheDocument();
});
