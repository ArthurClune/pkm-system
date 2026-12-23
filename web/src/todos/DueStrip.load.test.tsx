import { fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, expect, it, vi } from "vitest";
import { SyncContext } from "../sync/SyncProvider";
import { canonicalTitleOf, jsonResponse, makeSync, pageIdOf,
         uidOf } from "../test-helpers";
import { DueStrip } from "./DueStrip";
import { TodoFeedProvider } from "./TodoFeedProvider";

const chunk = vi.hoisted(() => ({ missing: true }));
vi.mock("./DueStripBox", () => {
  if (chunk.missing) throw new Error("no chunk");
  return { DueStripBox: () => <p>the rows</p> };
});
afterEach(() => vi.unstubAllGlobals());

it("rows that fail to load leave one line with Retry", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => jsonResponse({
    total: 1, groups: [{
      page_id: pageIdOf(1), page_title: canonicalTitleOf("Alpha"),
      items: [{ uid: uidOf("tuid-a"), text: "{{TODO | due: 2000-01-01}} a",
                created_at: 1, updated_at: 1 }],
    }],
  })));
  render(
    <SyncContext.Provider value={makeSync()}>
      <MemoryRouter>
        <TodoFeedProvider><DueStrip note="today" /></TodoFeedProvider>
      </MemoryRouter>
    </SyncContext.Provider>);
  expect(await screen.findByText(/Could not load what is due/))
    .toBeInTheDocument();
  chunk.missing = false;
  fireEvent.click(screen.getByRole("button", { name: "Retry" }));
  expect(await screen.findByText("the rows")).toBeInTheDocument();
});
