import { act, fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { canonicalTitleOf, defer, jsonResponse, makeSync, pageIdOf,
         uidOf } from "../test-helpers";

const chunk = { missing: false, late: undefined as Promise<void> | undefined };

beforeEach(() => {
  // Anew for each test, since a chunk loads once.
  vi.resetModules();
  vi.doMock("./DueStripBox", async () => {
    await chunk.late;
    if (chunk.missing) throw new Error("no chunk");
    return vi.importActual("./DueStripBox");
  });
  chunk.missing = false;
  chunk.late = undefined;
  vi.stubGlobal("fetch", vi.fn(async () => jsonResponse({
    total: 1, groups: [{
      page_id: pageIdOf(1), page_title: canonicalTitleOf("Alpha"),
      items: [{ uid: uidOf("tuid-a"), text: "{{TODO | due: 2000-01-01}} a",
                created_at: 1, updated_at: 1 }],
    }],
  })));
});
afterEach(() => vi.unstubAllGlobals());

async function mount() {
  const { DueStrip } = await import("./DueStrip");
  const { TodoFeedProvider } = await import("./TodoFeedProvider");
  const { SyncContext: Context } = await import("../sync/SyncProvider");
  render(
    <Context.Provider value={makeSync()}>
      <MemoryRouter>
        <TodoFeedProvider><DueStrip note="today" titleRef={{ current: null }} /></TodoFeedProvider>
        <textarea className="block-input" aria-label="editor" />
      </MemoryRouter>
    </Context.Provider>);
}
const wait = () => act(async () => {
  await new Promise((r) => { setTimeout(r, 50); });
});

it("rows that fail to load leave one line with Retry", async () => {
  chunk.missing = true;
  await mount();
  expect(await screen.findByText(/Could not load what is due/))
    .toBeInTheDocument();
  chunk.missing = false;
  fireEvent.click(screen.getByRole("button", { name: "Retry" }));
  expect(await screen.findByRole("region", { name: "Due" })).toBeInTheDocument();
});

it("offers a reload once a retry has failed, for the rows only", async () => {
  chunk.missing = true;
  await mount();
  const reload = () => screen.queryByRole("button", { name: "Reload the page" });
  await screen.findByText(/Could not load what is due/);
  expect(reload()).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Retry" }));
  expect(await screen.findByText(/Todos not loaded/)).toBeInTheDocument();
  expect(reload()).toBeInTheDocument();
});

it.each([
  ["rows that load", false, "1 overdue"],
  ["a failure to load them", true, /Could not load what is due/],
])("%s while a block is typed in wait", async (_, missing, shown) => {
  const late = defer<void>();
  chunk.late = late.promise;
  chunk.missing = missing;
  await mount();
  await wait();
  act(() => { screen.getByLabelText("editor").focus(); });
  late.resolve();
  await wait();
  expect(screen.queryByText(shown)).toBeNull();
  act(() => { screen.getByLabelText("editor").blur(); });
  expect(await screen.findByText(shown)).toBeInTheDocument();
});
