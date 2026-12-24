import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, expect, it, vi } from "vitest";
import type { CurrentWorkPayload } from "../api/payloads";
import { SidebarContext } from "../contexts";
import { SyncContext } from "../sync/SyncProvider";
import { canonicalTitleOf, defer, jsonResponse, makeSync, pageIdOf, stubFetch }
  from "../test-helpers";
import { CurrentWork } from "./CurrentWork";

afterEach(() => vi.unstubAllGlobals());

it("renders changed pages grouped into exclusive current-work sections", async () => {
  stubFetch([["/api/current-work", { sections: [
    { id: "last-24-hours", heading: "Last 24 hours", pages: [
      { id: 1, title: "Recent A", updated_at: 1800000000000 },
    ] },
    { id: "24-to-48-hours", heading: "24–48 hours", pages: [
      { id: 2, title: "Yesterday", updated_at: 1799910000000 },
    ] },
    { id: "48-hours-to-7-days", heading: "48 hours–7 days", pages: [] },
  ] }]]);

  render(
    <MemoryRouter>
      <CurrentWork />
    </MemoryRouter>,
  );

  expect(await screen.findByRole("heading", { name: "Current Work" })).toBeInTheDocument();
  const recent = screen.getByRole("region", { name: "Last 24 hours" });
  expect(within(recent).getByRole("link", { name: "Recent A" }))
    .toHaveAttribute("href", "/page/Recent%20A");
  const yesterday = screen.getByRole("region", { name: "24–48 hours" });
  expect(within(yesterday).getByRole("link", { name: "Yesterday" }))
    .toHaveAttribute("href", "/page/Yesterday");
  const older = screen.getByRole("region", { name: "48 hours–7 days" });
  expect(within(older).getByText("No pages changed in this window.")).toBeInTheDocument();
});

it("shows an error when current work cannot be loaded", async () => {
  stubFetch([]);

  render(
    <MemoryRouter>
      <CurrentWork />
    </MemoryRouter>,
  );

  expect(await screen.findByText(/could not load current work/i)).toBeInTheDocument();
});

it("a slow first load answered after a resync's load does not overwrite it",
   async () => {
  const titled = (text: string): CurrentWorkPayload => ({ sections: [
    { id: "last-24-hours", heading: "Last 24 hours",
      pages: [{ id: pageIdOf(1), title: canonicalTitleOf(text),
                updated_at: 1800000000000 }] },
  ] });
  const first = defer<Response>();
  let calls = 0;
  vi.stubGlobal("fetch", vi.fn(() => {
    calls += 1;
    return calls === 1
      ? first.promise
      : Promise.resolve(jsonResponse(titled("After resync")));
  }));
  const sync = makeSync();
  const inSync = (s: typeof sync) => (
    <SyncContext.Provider value={s}>
      <MemoryRouter><CurrentWork /></MemoryRouter>
    </SyncContext.Provider>
  );
  const { rerender } = render(inSync(sync));
  rerender(inSync({ ...sync, resyncGeneration: 1 }));
  expect(await screen.findByRole("link", { name: "After resync" }))
    .toBeInTheDocument();

  await act(async () => { first.resolve(jsonResponse(titled("Stale"))); });
  expect(screen.queryByRole("link", { name: "Stale" })).not.toBeInTheDocument();
  expect(screen.getByRole("link", { name: "After resync" })).toBeInTheDocument();
});

it("shift-click opens the page in the sidebar; the link stays unstyled",
   async () => {
  stubFetch([["/api/current-work", { sections: [
    { id: "last-24-hours", heading: "Last 24 hours", pages: [
      { id: 1, title: "AWS/Recent", updated_at: 1800000000000 },
    ] },
  ] }]]);
  const openInSidebar = vi.fn();
  render(
    <MemoryRouter>
      <SidebarContext.Provider value={{ openInSidebar }}>
        <CurrentWork />
      </SidebarContext.Provider>
    </MemoryRouter>,
  );
  const link = await screen.findByRole("link", { name: "AWS/Recent" });
  // false: the browser's own shift-click (a second window) is called off
  expect(fireEvent.click(link, { shiftKey: true })).toBe(false);
  expect(openInSidebar.mock.calls[0]?.[0]).toBe("AWS/Recent");
  expect(link).not.toHaveAttribute("class");
  expect(link).not.toHaveAttribute("data-ns");
});
