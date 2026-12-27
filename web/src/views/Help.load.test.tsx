import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Help } from "./Help";

const chunk = vi.hoisted(() => ({ missing: true }));

vi.mock("../help/HelpPage", () => {
  if (chunk.missing) throw new Error("no chunk");
  return { HelpPage: () => <p>the page</p> };
});

beforeEach(() => { chunk.missing = true; });
afterEach(() => vi.unstubAllGlobals());

it("a retry that fails too reloads nothing until the reload is pressed",
   async () => {
  const reload = vi.fn();
  const fetched = vi.fn(async () => new Response("ok"));
  vi.stubGlobal("location", { reload });
  vi.stubGlobal("fetch", fetched);
  render(<Help />);
  fireEvent.click(await screen.findByRole("button", { name: "Retry" }));
  const button =
    await screen.findByRole("button", { name: "Reload the page" });
  await act(async () => { await new Promise((r) => { setTimeout(r, 50); }); });
  expect(fetched).not.toHaveBeenCalled();
  expect(reload).not.toHaveBeenCalled();
  fireEvent.click(button);
  await waitFor(() => { expect(reload).toHaveBeenCalledOnce(); });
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
