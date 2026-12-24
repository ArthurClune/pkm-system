import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { MemoryRouter, useLocation, useNavigate } from "react-router";
import { afterEach, expect, it, vi } from "vitest";
import type { WorkClustersPayload, WorkDays } from "../api/payloads";
import { canonicalTitleOf, defer, jsonResponse, makeSync, pageIdOf,
         uidOf }
  from "../test-helpers";
import { SyncContext } from "../sync/SyncProvider";
import { CurrentWork } from "./CurrentWork";

afterEach(() => vi.unstubAllGlobals());

const page = (id: number, name: string) =>
  ({ id: pageIdOf(id), title: canonicalTitleOf(name), updated_at: 100 - id });

const answer = (days: WorkDays,
                more: Partial<WorkClustersPayload> = {}): WorkClustersPayload =>
  ({ days, clusters: [], rest: [page(9, `Edited in ${days}`)], bulk_pages: 0,
     ...more });

const FULL: Partial<WorkClustersPayload> = {
  clusters: [{
    title: canonicalTitleOf("Kiln"), pages: [page(1, "Glue"), page(2, "Kiln")],
    lines: [{ uid: uidOf("tuid-line"), text: "**Lit** the [[Kiln]]",
              page_title: canonicalTitleOf("July 8th, 2025") }],
  }],
};

/** Answers every request, and keeps what was asked for. */
function serve(respond: (path: string) => Promise<Response> | Response) {
  const asked: string[] = [];
  vi.stubGlobal("fetch", vi.fn((path: string) => {
    asked.push(path);
    return Promise.resolve(respond(path));
  }));
  return asked;
}

const daysOf = (path: string): WorkDays =>
  path.includes("days=28") ? 28 : path.includes("days=7") ? 7 : 14;

function Address() {
  const { pathname, search } = useLocation();
  const navigate = useNavigate();
  return <button onClick={() => void navigate(-1)}>{pathname + search}</button>;
}

const open = (at = "/current-work") => render(
  <MemoryRouter initialEntries={[at]}><CurrentWork /><Address /></MemoryRouter>);

it("opens on the clusters of the last 14 days", async () => {
  const asked = serve((path) => jsonResponse(answer(daysOf(path), FULL)));
  open();
  const kiln = await screen.findByRole("region", { name: "Kiln" });
  expect(within(kiln).getByText("2 pages")).toBeInTheDocument();
  const [pages, lines] = within(kiln).getAllByRole("list");
  expect(within(pages).getAllByRole("link").map((a) => a.textContent))
    .toEqual(["Glue", "Kiln"]);
  expect(within(lines).getByRole("link", { name: "July 8th, 2025" }))
    .toHaveAttribute("href", "/page/July%208th%2C%202025#tuid-line");
  expect(within(lines).getByText("Lit").tagName).toBe("STRONG");
  const rest = screen.getByRole("region", { name: "Not in a cluster" });
  expect(within(rest).getByText("1 page")).toBeInTheDocument();
  expect(asked).toEqual(["/api/current-work/clusters?days=14"]);
  expect(screen.getByRole("button", { name: "14 days" }))
    .toHaveAttribute("aria-pressed", "true");
});

it("the window and the view are in the address, and Back returns", async () => {
  serve((path) => jsonResponse(path.includes("clusters")
    ? answer(daysOf(path)) : { sections: [
      { id: "last-24-hours", heading: "Last 24 hours", pages: [] }] }));
  open();
  await screen.findByRole("link", { name: "Edited in 14" });
  fireEvent.click(screen.getByRole("button", { name: "28 days" }));
  await screen.findByRole("link", { name: "Edited in 28" });
  fireEvent.click(screen.getByRole("button", { name: "28 days" }));
  fireEvent.click(screen.getByRole("button", { name: "By time" }));
  await screen.findByRole("region", { name: "Last 24 hours" });
  expect(screen.queryByRole("button", { name: "28 days" })).toBeNull();
  fireEvent.click(screen.getByRole("button",
    { name: "/current-work?view=time&days=28" }));
  await screen.findByRole("link", { name: "Edited in 28" });
  fireEvent.click(screen.getByRole("button", { name: "/current-work?days=28" }));
  await screen.findByRole("link", { name: "Edited in 14" });
});

it("says when nothing links, and what a bulk edit left out", async () => {
  serve(() => jsonResponse(answer(7, { bulk_pages: 21 })));
  open("/current-work?days=7");
  expect(await screen.findByText(
    "No clusters in the last 7 days."))
    .toBeInTheDocument();
  expect(screen.getByText(
    "21 pages changed only by a bulk edit are left out."))
    .toBeInTheDocument();
});

it("says when the clusters cannot be loaded", async () => {
  serve(() => jsonResponse({ detail: "no" }, 500));
  open();
  expect(await screen.findByText(/could not load the clusters/i))
    .toBeInTheDocument();
});

it("a late answer for another window is dropped", async () => {
  const slow = defer<Response>();
  serve((path) => daysOf(path) === 14 ? slow.promise
    : jsonResponse(answer(28)));
  open();
  fireEvent.click(screen.getByRole("button", { name: "28 days" }));
  await screen.findByRole("link", { name: "Edited in 28" });
  await act(async () => { slow.resolve(jsonResponse(answer(14))); });
  expect(screen.queryByRole("link", { name: "Edited in 14" })).toBeNull();
  expect(screen.getByRole("link", { name: "Edited in 28" })).toBeInTheDocument();
});

it("the old window is gone while the new one loads", async () => {
  const slow = defer<Response>();
  serve((path) => daysOf(path) === 28 ? slow.promise
    : jsonResponse(answer(14)));
  open();
  await screen.findByRole("link", { name: "Edited in 14" });
  fireEvent.click(screen.getByRole("button", { name: "28 days" }));
  expect(screen.queryByRole("link", { name: "Edited in 14" })).toBeNull();
  expect(screen.getByText("Loading…")).toBeInTheDocument();
  await act(async () => { slow.resolve(jsonResponse(answer(28))); });
  expect(screen.getByRole("link", { name: "Edited in 28" })).toBeInTheDocument();
});

it("a resync reads the clusters again", async () => {
  let title = "Before";
  serve(() => jsonResponse(answer(14, { rest: [page(9, title)] })));
  const sync = makeSync();
  const inSync = (s: typeof sync) => (
    <SyncContext.Provider value={s}>
      <MemoryRouter><CurrentWork /></MemoryRouter>
    </SyncContext.Provider>
  );
  const { rerender } = render(inSync(sync));
  await screen.findByRole("link", { name: "Before" });
  title = "After";
  rerender(inSync({ ...sync, resyncGeneration: 1 }));
  expect(await screen.findByRole("link", { name: "After" }))
    .toBeInTheDocument();
});
