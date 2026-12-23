import { fireEvent, render, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { SyncContext } from "../sync/SyncProvider";
import { makeSync } from "../test-helpers";
import { Todos } from "./Todos";

const chunk = vi.hoisted(() => ({ missing: true }));

vi.mock("../todos/TodosPage", () => {
  if (chunk.missing) throw new Error("no chunk");
  return { TodosPage: () => <p>the page</p> };
});

it("a page that did not load says so and offers Retry", async () => {
  render(
    <SyncContext.Provider value={makeSync()}><Todos /></SyncContext.Provider>);
  expect(await screen.findByRole("alert"))
    .toHaveTextContent("Could not load the page");
  chunk.missing = false;
  fireEvent.click(screen.getByRole("button", { name: "Retry" }));
  expect(screen.queryByRole("alert")).toBeNull();
  expect(await screen.findByText("the page")).toBeInTheDocument();
});
