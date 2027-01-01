// The views of a page that is renamed elsewhere go where it has gone.
import { act, fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import { BrowserRouter, Link, MemoryRouter, Route, Routes, useLocation, useNavigate,
         type NavigateFunction } from "react-router";
import { afterEach, expect, it, vi } from "vitest";
import type { BlockNode } from "../api/payloads";
import { EditableSidebarPanel } from "../components/EditableSidebarPanel";
import { hearPages } from "../outline/followPages";
import { resetKnownPages } from "../outline/knownPages";
import { applyOps } from "../outline/tree";
import { resetHistory } from "../outline/undoManager";
import { SyncContext } from "../sync/SyncProvider";
import { block, canonicalTitleOf, makeSync, pageIdOf, pagePayload, stubFetch } from "../test-helpers";
import { PageView } from "./PageView";

const A = canonicalTitleOf("Kestrel");
const B = canonicalTitleOf("Kestrel Hill");
const OTHER = canonicalTitleOf("Marsh");

const page = (name: typeof A, id: number, blocks: BlockNode[]) => {
  const payload = pagePayload(name, blocks);
  return { ...payload, page: { ...payload.page, id: pageIdOf(id), created_at: id } };
};
const moved = (...names: [number, typeof A][]) => hearPages({
  pages: names.map(([id, name]) => ({ id: pageIdOf(id), title: name, created_at: id })),
  blocks: [], tombstones: [], atHead: true, whole: false });
const lines = () => [block("tuid-a", "alpha"), block("tuid-b", "beta")];

let location!: ReturnType<typeof useLocation>;
let navigate!: NavigateFunction;
function Probe() {
  location = useLocation();
  navigate = useNavigate();
  return <Link to="/page/Marsh">go on</Link>;
}

function open(served: () => [string, unknown][]) {
  // The longer address first: a handler takes what starts with its own.
  const fetchMock = stubFetch([]);
  fetchMock.mockImplementation(async (input: RequestInfo | URL) => {
    const url = String(input);
    const hit = served().find(([path]) => url === path);
    return new Response(JSON.stringify(hit?.[1] ?? { detail: "none" }),
                        { status: hit ? 200 : 404 });
  });
  const sync = makeSync();
  window.history.replaceState(null, "", "/start");
  window.history.pushState(null, "", "/page/Kestrel");
  const ui = (resyncGeneration: number) => (
    <SyncContext.Provider value={{ ...sync, resyncGeneration }}>
      <BrowserRouter>
        <Probe />
        <Routes>
          <Route path="/start" element={<p>start</p>} />
          <Route path="/page/*" element={<PageView />} />
        </Routes>
      </BrowserRouter>
    </SyncContext.Provider>);
  const view = render(ui(0));
  const readAgain = async () => {
    const reads = fetchMock.mock.calls.length;
    view.rerender(ui(1));
    await vi.waitFor(() => {
      expect(fetchMock.mock.calls.length).toBeGreaterThan(reads);
    });
    await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
  };
  return { sync, fetchMock, readAgain, ...view };
}

const served = (...pages: [typeof A, number, BlockNode[]?][]) =>
  () => pages.map(([name, id, blocks]): [string, unknown] =>
    [`/api/page/${encodeURIComponent(name)}`, page(name, id, blocks ?? lines())]);

const textarea = () => document.querySelector("textarea");

afterEach(() => {
  resetHistory();
  resetKnownPages();
  vi.unstubAllGlobals();
});

it("takes the address and the title to the page's new one", async () => {
  open(served([A, 1], [B, 1]));
  await screen.findByRole("heading", { name: A });
  act(() => moved([1, B]));
  await screen.findByRole("heading", { name: B });
  expect(location.pathname).toBe("/page/Kestrel%20Hill");
  // In place of the old one, which Back would find nothing under.
  act(() => { void navigate(-1); });
  expect(await screen.findByText("start")).toBeInTheDocument();
});

it("puts the caret back in the block it was in", async () => {
  open(served([A, 1], [B, 1]));
  fireEvent.click(await screen.findByText("beta"));
  await vi.waitFor(() => { expect(textarea()).toHaveFocus(); });
  textarea()?.setSelectionRange(2, 2);
  act(() => moved([1, B]));
  await screen.findByRole("heading", { name: B });
  await vi.waitFor(() => { expect(textarea()).toHaveFocus(); });
  expect(textarea()).toHaveValue("beta");
  expect(textarea()?.selectionStart).toBe(2);
});

it("waits for the text being typed, which goes to the new title", async () => {
  const { sync } = open(served([A, 1], [B, 1]));
  fireEvent.click(await screen.findByText("beta"));
  await vi.waitFor(() => { expect(textarea()).toHaveFocus(); });
  fireEvent.change(textarea()!, { target: { value: "beta two" } });
  act(() => moved([1, B]));
  expect(location.pathname).toBe("/page/Kestrel");
  expect(screen.getByRole("heading", { name: B })).toBeInTheDocument();
  expect(textarea()).toHaveValue("beta two");
  fireEvent.blur(textarea()!);
  await vi.waitFor(() => {
    expect(location.pathname).toBe("/page/Kestrel%20Hill");
  });
  expect(sync.sent).toMatchObject([[{ text: "beta two", page_title: B }]]);
});

it("does not pull back a user who has gone on to another page", async () => {
  const { sync } = open(served([A, 1], [B, 1], [OTHER, 2]));
  fireEvent.click(await screen.findByText("beta"));
  await vi.waitFor(() => { expect(textarea()).toHaveFocus(); });
  fireEvent.change(textarea()!, { target: { value: "beta two" } });
  act(() => moved([1, B]));
  act(() => { void navigate("/page/Marsh"); });
  await screen.findByRole("heading", { name: OTHER });
  expect(sync.sent).toMatchObject([[{ page_title: B }]]);
  expect(location.pathname).toBe("/page/Marsh");
});

it("does not pull back a user whose next page has yet to be drawn", async () => {
  open(served([A, 1], [B, 1], [OTHER, 2]));
  await screen.findByRole("heading", { name: A });
  act(() => { void navigate("/page/Marsh"); moved([1, B]); });
  await screen.findByRole("heading", { name: OTHER });
  await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
  expect(location.pathname).toBe("/page/Marsh");
});

it("does not pull back a user who has left the pages", async () => {
  open(served([A, 1], [B, 1]));
  fireEvent.click(await screen.findByText("beta"));
  await vi.waitFor(() => { expect(textarea()).toHaveFocus(); });
  fireEvent.change(textarea()!, { target: { value: "beta two" } });
  act(() => moved([1, B]));
  act(() => { void navigate("/start"); });
  await screen.findByText("start");
  await Promise.resolve();
  expect(location.pathname).toBe("/start");
});

it("reads the page again when it comes back to the title before its view "
   + "has left", async () => {
  const { sync, fetchMock } = open(served([A, 1], [B, 1]));
  fireEvent.click(await screen.findByText("beta"));
  await vi.waitFor(() => { expect(textarea()).toHaveFocus(); });
  fireEvent.change(textarea()!, { target: { value: "beta two" } });
  act(() => moved([1, B]));
  act(() => moved([1, A]));
  const reads = fetchMock.mock.calls.length;
  fireEvent.blur(textarea()!);
  await vi.waitFor(() => {
    expect(fetchMock.mock.calls.length).toBeGreaterThan(reads);
  });
  await screen.findByRole("heading", { name: A });
  expect(sync.sent).toMatchObject([[{ page_title: A }]]);
  expect(location.pathname).toBe("/page/Kestrel");
});

const GONE = /page not found|request failed: 404/;

it("keeps the view while the server has nothing under the title and the feed "
   + "has yet to say why", async () => {
  const pages = vi.fn(served([A, 1]));
  const { readAgain } = open(pages);
  fireEvent.click(await screen.findByText("beta"));
  await vi.waitFor(() => { expect(textarea()).toHaveFocus(); });
  textarea()?.setSelectionRange(2, 2);
  pages.mockImplementation(served([B, 1]));
  await readAgain();
  expect(screen.queryByText(GONE)).toBeNull();
  expect(textarea()).toHaveFocus();
  act(() => moved([1, B]));
  await screen.findByRole("heading", { name: B });
  await vi.waitFor(() => { expect(textarea()).toHaveFocus(); });
  expect(textarea()?.selectionStart).toBe(2);
});

it("says that the page is gone once the feed has had its time", async () => {
  const pages = vi.fn(served([A, 1]));
  const { readAgain } = open(pages);
  await screen.findByText("beta");
  pages.mockImplementation(served());
  await readAgain();
  expect(await screen.findByText(GONE, {}, { timeout: 5000 }))
    .toBeInTheDocument();
});

it("keeps text being typed in the view when a read finds the page gone",
   async () => {
  const pages = vi.fn(served([A, 1], [B, 1]));
  const { sync, readAgain } = open(pages);
  fireEvent.click(await screen.findByText("beta"));
  await vi.waitFor(() => { expect(textarea()).toHaveFocus(); });
  // An open link is not saved while it is typed, so the view stays.
  fireEvent.change(textarea()!, { target: { value: "beta [[two" } });
  pages.mockImplementation(served([B, 1]));
  await readAgain();
  act(() => moved([1, B]));
  await act(async () => { await new Promise((r) => setTimeout(r, 2500)); });
  expect(screen.queryByText(GONE)).toBeNull();
  expect(textarea()).toHaveValue("beta [[two");
  expect(sync.sent).toEqual([]);
});

it("leaves the caret in the line that Enter makes in a side panel", async () => {
  const sync = makeSync();
  vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
    const name = String(input) === "/api/page/Kestrel" ? A : B;
    return new Response(JSON.stringify(page(name, 1,
      sync.sent.reduce((now, ops) => applyOps(now, ops, name), lines()))));
  });
  function Panel() {
    const [title, setTitle] = useState(A);
    return <><h2>{title}</h2>
      <EditableSidebarPanel title={title} onMoved={setTitle} /></>;
  }
  render(
    <SyncContext.Provider value={sync}>
      <MemoryRouter><Panel /></MemoryRouter>
    </SyncContext.Provider>);
  fireEvent.click(await screen.findByText("beta"));
  await vi.waitFor(() => { expect(textarea()).toHaveFocus(); });
  fireEvent.change(textarea()!, { target: { value: "beta two" } });
  act(() => moved([1, B]));
  textarea()!.setSelectionRange(8, 8);
  fireEvent.keyDown(textarea()!, { key: "Enter" });
  await screen.findByRole("heading", { name: B });
  await vi.waitFor(() => { expect(textarea()).toHaveFocus(); });
  expect(textarea()).toHaveValue("");
});

it("tells a side panel's owner", async () => {
  stubFetch([["/api/page/Kestrel", page(A, 1, lines())]]);
  const onMoved = vi.fn();
  render(
    <SyncContext.Provider value={makeSync()}>
      <MemoryRouter>
        <EditableSidebarPanel title={A} onMoved={onMoved} />
      </MemoryRouter>
    </SyncContext.Provider>);
  await screen.findByText("beta");
  act(() => moved([1, B]));
  expect(onMoved).toHaveBeenCalledExactlyOnceWith(B);
});
