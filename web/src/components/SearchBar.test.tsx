import type { ContextType } from "react";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router";
import { afterEach, expect, it, vi } from "vitest";
import { jsonResponse, stubFetch } from "../test-helpers";
import { SidebarContext } from "../contexts";
import { SearchBar } from "./SearchBar";

type SidebarApi = ContextType<typeof SidebarContext>;

afterEach(() => vi.unstubAllGlobals());

const results = {
  pages: [{ id: 4, title: "Paper" }],
  blocks: [{ uid: "uid_b3", page_title: "Machine Learning",
             snippet: "a <mark>paper</mark> about attention" }],
};

/** Renders the current path + hash so tests can assert navigation targets. */
function LocationProbe() {
  const { pathname, hash } = useLocation();
  const state: unknown = useLocation().state;
  return <>
    <p data-testid="location">{pathname + hash}</p>
    <p data-testid="state">{JSON.stringify(state) ?? ""}</p>
  </>;
}

function renderBar(openInSidebar: SidebarApi["openInSidebar"] = () => undefined) {
  render(
    <MemoryRouter initialEntries={["/"]}>
      <SidebarContext.Provider value={{ openInSidebar }}>
        <SearchBar />
        <LocationProbe />
        <Routes>
          <Route path="/" element={<p>home</p>} />
          <Route path="/page/*" element={<p>page view here</p>} />
          <Route path="/todos" element={<p>todos view here</p>} />
        </Routes>
      </SidebarContext.Provider>
    </MemoryRouter>,
  );
  return screen.getByPlaceholderText("Search…");
}

it("styles the search input with the shared field tokens", () => {
  stubFetch([]);
  renderBar();
  // the top-bar search is the same object as /files' search, icon and all
  const input = screen.getByLabelText("Search");
  expect(input).toHaveClass("search-field-input");
  expect(input.closest(".search-field")).not.toBeNull();
});

it("debounces input, lists pages before block snippets with real <mark>s", async () => {
  const fetchMock = stubFetch([["/api/search?q=paper", results]]);
  const input = renderBar();
  fireEvent.change(input, { target: { value: "pap" } });
  fireEvent.change(input, { target: { value: "pape" } });
  fireEvent.change(input, { target: { value: "paper" } });
  const items = await screen.findAllByRole("listitem");
  expect(fetchMock).toHaveBeenCalledTimes(1); // only the settled query fired
  expect(items[0].textContent).toContain("Paper");           // page hit first
  expect(items[1].textContent).toContain("Machine Learning"); // then block hit
  const mark = items[1].querySelector("mark");
  expect(mark).not.toBeNull();
  expect(mark!.textContent).toBe("paper");
});

it("Enter navigates to the selected hit and cancels the search", async () => {
  stubFetch([["/api/search?q=paper", results]]);
  const input = renderBar();
  fireEvent.change(input, { target: { value: "paper" } });
  await screen.findAllByRole("listitem");
  fireEvent.keyDown(input, { key: "ArrowDown" });
  fireEvent.keyDown(input, { key: "Enter" });
  expect(screen.getByText("page view here")).toBeInTheDocument();
  expect(input).toHaveValue("");                    // query cleared…
  expect(screen.queryByRole("listitem")).toBeNull(); // …dropdown closed
});

it("Shift+Enter on the selected page hit opens it in the sidebar, does not navigate", async () => {
  stubFetch([["/api/search?q=paper", results]]);
  const openInSidebar = vi.fn();
  const input = renderBar(openInSidebar);
  fireEvent.change(input, { target: { value: "paper" } });
  await screen.findAllByRole("listitem");
  fireEvent.keyDown(input, { key: "Enter", shiftKey: true });
  expect(openInSidebar).toHaveBeenCalledWith("Paper", undefined); // page hit: no block target
  expect(screen.getByText("home")).toBeInTheDocument(); // no navigation
  expect(input).toHaveValue("");                    // query cleared…
  expect(screen.queryByRole("listitem")).toBeNull(); // …dropdown closed
});

it("Shift+click on a result row opens it in the sidebar, does not navigate", async () => {
  stubFetch([["/api/search?q=paper", results]]);
  const openInSidebar = vi.fn();
  const input = renderBar(openInSidebar);
  fireEvent.change(input, { target: { value: "paper" } });
  const items = await screen.findAllByRole("listitem");
  fireEvent.click(items[0], { shiftKey: true });
  expect(openInSidebar).toHaveBeenCalledWith("Paper", undefined); // page hit: no block target
  expect(screen.getByText("home")).toBeInTheDocument(); // no navigation
  expect(input).toHaveValue("");
  expect(screen.queryByRole("listitem")).toBeNull();
});

it("Shift+Enter on a block-snippet row opens the containing "
  + "page in the sidebar with the block as flash target", async () => {
  stubFetch([["/api/search?q=paper", results]]);
  const openInSidebar = vi.fn();
  const input = renderBar(openInSidebar);
  fireEvent.change(input, { target: { value: "paper" } });
  await screen.findAllByRole("listitem");
  fireEvent.keyDown(input, { key: "ArrowDown" }); // move to the block hit
  fireEvent.keyDown(input, { key: "Enter", shiftKey: true });
  expect(openInSidebar).toHaveBeenCalledWith("Machine Learning", "uid_b3");
  expect(screen.getByText("home")).toBeInTheDocument();
});

it("Enter on a block-snippet row navigates with the block uid as the hash", async () => {
  stubFetch([["/api/search?q=paper", results]]);
  const input = renderBar();
  fireEvent.change(input, { target: { value: "paper" } });
  await screen.findAllByRole("listitem");
  fireEvent.keyDown(input, { key: "ArrowDown" }); // move to the block hit
  fireEvent.keyDown(input, { key: "Enter" });
  expect(screen.getByTestId("location").textContent)
    .toBe("/page/Machine%20Learning#uid_b3");
});

it("Enter on a page hit navigates without a hash", async () => {
  stubFetch([["/api/search?q=paper", results]]);
  const input = renderBar();
  fireEvent.change(input, { target: { value: "paper" } });
  await screen.findAllByRole("listitem");
  fireEvent.keyDown(input, { key: "Enter" }); // page hit is selected first
  expect(screen.getByTestId("location").textContent).toBe("/page/Paper");
});

it("Shift+Enter on the create-page row still creates and navigates", async () => {
  const fetchMock = stubFetch([
    ["/api/search?q=papers", results],
    ["/api/pages", { id: 42, title: "papers", created_at: 1, updated_at: 1 }],
  ]);
  const openInSidebar = vi.fn();
  const input = renderBar(openInSidebar);
  fireEvent.change(input, { target: { value: "papers" } });
  await screen.findByText('Create page "papers"');
  // Create row is now first (initial selection), so no arrow downs needed
  await act(async () => {
    fireEvent.keyDown(input, { key: "Enter", shiftKey: true });
  });
  expect(fetchMock).toHaveBeenCalledWith("/api/pages", expect.objectContaining({
    method: "POST",
    body: JSON.stringify({ title: "papers" }),
  }));
  expect(screen.getByText("page view here")).toBeInTheDocument();
  expect(openInSidebar).not.toHaveBeenCalled();
});

it("drops a stale response that resolves after a newer query's", async () => {
  // Controllable promises: each fetch call is resolved manually by the test.
  const resolvers = new Map<string, (r: Response) => void>();
  const fetchMock = vi.fn(
    (input: RequestInfo | URL) =>
      new Promise<Response>((resolve) => resolvers.set(String(input), resolve)),
  );
  vi.stubGlobal("fetch", fetchMock);
  const input = renderBar();

  fireEvent.change(input, { target: { value: "alpha" } });
  await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1)); // debounce fires
  fireEvent.change(input, { target: { value: "paper" } });
  await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));

  // NEWER query resolves first…
  await act(async () => {
    resolvers.get("/api/search?q=paper")!(jsonResponse(results));
  });
  await screen.findAllByRole("listitem");

  // …then the OLD query's slow response arrives late: it must be dropped.
  const stale = { pages: [{ id: 9, title: "Stale Alpha" }], blocks: [] };
  await act(async () => {
    resolvers.get("/api/search?q=alpha")!(jsonResponse(stale));
    await new Promise((r) => setTimeout(r, 0));
  });

  const items = screen.getAllByRole("listitem");
  expect(items[0].textContent).toContain("Paper");
  expect(screen.queryByText("Stale Alpha")).toBeNull();
});

it("Escape cancels the search: clears the query and closes the dropdown", async () => {
  stubFetch([["/api/search?q=paper", results]]);
  const input = renderBar();
  input.focus();
  fireEvent.change(input, { target: { value: "paper" } });
  await screen.findAllByRole("listitem");
  fireEvent.keyDown(input, { key: "Escape" });
  expect(input).toHaveValue("");
  expect(screen.queryByRole("listitem")).toBeNull();
  expect(input).not.toHaveFocus();
  expect(screen.getByText("home")).toBeInTheDocument(); // no navigation
});

it("Escape cancels even when focus has left the input", async () => {
  stubFetch([["/api/search?q=paper", results]]);
  const input = renderBar();
  fireEvent.change(input, { target: { value: "paper" } });
  await screen.findAllByRole("listitem");
  fireEvent.keyDown(document.body, { key: "Escape" });
  expect(input).toHaveValue("");
  expect(screen.queryByRole("listitem")).toBeNull();
});

it("a click outside the search bar cancels the search", async () => {
  stubFetch([["/api/search?q=paper", results]]);
  const input = renderBar();
  fireEvent.change(input, { target: { value: "paper" } });
  await screen.findAllByRole("listitem");
  fireEvent.mouseDown(document.body);
  expect(input).toHaveValue("");
  expect(screen.queryByRole("listitem")).toBeNull();
});

it("cmd-u focuses the search bar; pressing it again cancels", () => {
  stubFetch([]);
  const input = renderBar();
  fireEvent.keyDown(window, { key: "u", metaKey: true });
  expect(input).toHaveFocus();
  fireEvent.keyDown(window, { key: "u", metaKey: true });
  expect(input).not.toHaveFocus();
});

it("ctrl-u focuses the search bar", () => {
  stubFetch([]);
  const input = renderBar();
  fireEvent.keyDown(window, { key: "u", ctrlKey: true });
  expect(input).toHaveFocus();
});

it('shows a create-page row when no page hit matches the query exactly', async () => {
  stubFetch([["/api/search?q=papers", results]]); // page hit is "Paper", query is "papers"
  const input = renderBar();
  fireEvent.change(input, { target: { value: "papers" } });
  await screen.findAllByRole("listitem");
  expect(screen.getByText('Create page "papers"')).toBeInTheDocument();
});

it('shows a create-page row when there are no search results at all', async () => {
  stubFetch([["/api/search?q=nonexistent", { pages: [], blocks: [] }]]);
  const input = renderBar();
  fireEvent.change(input, { target: { value: "nonexistent" } });
  await waitFor(() =>
    expect(screen.getByText('Create page "nonexistent"')).toBeInTheDocument());
});

it("does NOT show a create-page row when a page hit matches case-insensitively", async () => {
  stubFetch([["/api/search?q=PAPER", results]]); // page hit "Paper" matches "PAPER" case-insensitively
  const input = renderBar();
  fireEvent.change(input, { target: { value: "PAPER" } });
  await screen.findAllByRole("listitem");
  expect(screen.queryByText(/Create page/)).toBeNull();
});

it("does not flash the create row while a newer query's results are in flight", async () => {
  const resolvers = new Map<string, (r: Response) => void>();
  const fetchMock = vi.fn(
    (input: RequestInfo | URL) =>
      new Promise<Response>((resolve) => resolvers.set(String(input), resolve)),
  );
  vi.stubGlobal("fetch", fetchMock);
  const input = renderBar();

  fireEvent.change(input, { target: { value: "zzz" } });
  await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
  await act(async () => {
    resolvers.get("/api/search?q=zzz")!(jsonResponse({ pages: [], blocks: [] }));
  });
  await waitFor(() => expect(screen.getByText('Create page "zzz"')).toBeInTheDocument());

  // Type more while the next fetch is still in flight: the stale create row
  // (for "zzz") must disappear until the new query's results settle.
  fireEvent.change(input, { target: { value: "zzzy" } });
  await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
  expect(screen.queryByText('Create page "zzz"')).toBeNull();
  expect(screen.queryByText('Create page "zzzy"')).toBeNull();
});

it('picking the create row POSTs the page and navigates to it', async () => {
  const fetchMock = stubFetch([
    ["/api/search?q=papers", results],
    ["/api/pages", { id: 42, title: "papers", created_at: 1, updated_at: 1 }],
  ]);
  const input = renderBar();
  fireEvent.change(input, { target: { value: "papers" } });
  const createRow = await screen.findByText('Create page "papers"');
  await act(async () => {
    fireEvent.click(createRow);
  });
  expect(fetchMock).toHaveBeenCalledWith("/api/pages", expect.objectContaining({
    method: "POST",
    body: JSON.stringify({ title: "papers" }),
  }));
  expect(screen.getByText("page view here")).toBeInTheDocument();
  expect(input).toHaveValue("");
});

it("a failed create POST keeps the search open and does not navigate", async () => {
  const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.startsWith("/api/search?q=papers")) return jsonResponse(results);
    if (url.startsWith("/api/pages")) return jsonResponse({ detail: "boom" }, 500);
    return jsonResponse({ detail: "not found" }, 404);
  });
  vi.stubGlobal("fetch", fetchMock);
  const input = renderBar();
  fireEvent.change(input, { target: { value: "papers" } });
  const createRow = await screen.findByText('Create page "papers"');
  await act(async () => {
    fireEvent.click(createRow);
  });
  expect(screen.queryByText("page view here")).toBeNull();
  expect(input).toHaveValue("papers");
  expect(screen.getAllByRole("listitem").length).toBeGreaterThan(0);
});

it("a refused create shows the reason and keeps the search open", async () => {
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.startsWith("/api/search?q=a%2Fb")) {
      return jsonResponse({ pages: [], blocks: [] });
    }
    if (url.startsWith("/api/pages")) {
      return jsonResponse({ detail: "Titles cannot contain /" }, 422);
    }
    return jsonResponse({ detail: "not found" }, 404);
  }));
  const input = renderBar();
  fireEvent.change(input, { target: { value: "a/b" } });
  await screen.findByText('Create page "a/b"');
  await act(async () => {
    fireEvent.keyDown(input, { key: "Enter" });
  });
  expect(await screen.findByRole("alert"))
    .toHaveTextContent("Titles cannot contain /");
  expect(input).toHaveValue("a/b");
  expect(screen.queryByText("page view here")).toBeNull();

  fireEvent.change(input, { target: { value: "a/bc" } });
  expect(screen.queryByRole("alert")).toBeNull();
});

it("creating a Paper/ page asks the page to seed its template", async () => {
  stubFetch([
    ["/api/search?q=Paper%2Fnew", { pages: [], blocks: [] }],
    ["/api/pages", { id: 43, title: "Paper/new", created_at: 1, updated_at: 1 }],
  ]);
  const input = renderBar();
  fireEvent.change(input, { target: { value: "Paper/new" } });
  await screen.findByText('Create page "Paper/new"');
  await act(async () => { fireEvent.keyDown(input, { key: "Enter" }); });
  expect(screen.getByTestId("location").textContent).toBe("/page/Paper/new");
  expect(screen.getByTestId("state").textContent)
    .toBe('{"seedTemplate":true}');
});

it("creating a page without a template carries no navigation state", async () => {
  stubFetch([
    ["/api/search?q=papers", results],
    ["/api/pages", { id: 42, title: "papers", created_at: 1, updated_at: 1 }],
  ]);
  const input = renderBar();
  fireEvent.change(input, { target: { value: "papers" } });
  await screen.findByText('Create page "papers"');
  await act(async () => { fireEvent.keyDown(input, { key: "Enter" }); });
  expect(screen.getByTestId("location").textContent).toBe("/page/papers");
  expect(screen.getByTestId("state").textContent).toBe("null");
});

it("a quoted result draws its quote, not its mark", async () => {
  stubFetch([["/api/search?q=paper", { pages: [], blocks: [
    { uid: "uid_b3", page_title: "Notes", snippet: "> a <mark>paper</mark>" }] }]]);
  fireEvent.change(renderBar(), { target: { value: "paper" } });
  const snippet = (await screen.findByText("paper")).closest(".result-snippet");
  expect(snippet?.querySelector(":scope > .quote")?.textContent).toBe("a paper");
  expect(snippet?.textContent).toBe("a paper");
});

const rowTexts = async () =>
  (await screen.findAllByRole("listitem")).map((li) => li.textContent);

it("offers the app's own view, not a new page of its name", async () => {
  const fetchMock = stubFetch([["/api/search?q=todos",
                                { pages: [], blocks: [] }]]);
  const input = renderBar();
  fireEvent.change(input, { target: { value: "todos" } });
  expect(await rowTexts()).toEqual(["TodosApp view"]);
  fireEvent.keyDown(input, { key: "Enter" });
  expect(screen.getByText("todos view here")).toBeInTheDocument();
  expect(input).toHaveValue("");
  expect(fetchMock).toHaveBeenCalledTimes(1); // the search, no create
});

it("puts a view above a page of the same name and tells them apart",
   async () => {
  stubFetch([["/api/search?q=Todos",
              { pages: [{ id: 9, title: "Todos" }], blocks: [] }]]);
  const input = renderBar();
  fireEvent.change(input, { target: { value: "Todos" } });
  expect(await rowTexts()).toEqual(["TodosApp view", "Todos"]);
  fireEvent.click(screen.getAllByRole("listitem")[1]);
  expect(screen.getByTestId("location")).toHaveTextContent("/page/Todos");
});

it("puts a view named only in part below the pages", async () => {
  stubFetch([["/api/search?q=todo", {
    pages: [{ id: 8, title: "TODO" }],
    blocks: [{ uid: "uid_b1", page_title: "Alpha", snippet: "a todo" }] }]]);
  const input = renderBar();
  fireEvent.change(input, { target: { value: "todo" } });
  expect(await rowTexts()).toEqual(["TODO", "TodosApp view", "Alphaa todo"]);
});

it("Shift+Enter on a view opens it in the main pane: the sidebar holds pages",
   async () => {
  stubFetch([["/api/search?q=todos", { pages: [], blocks: [] }]]);
  const openInSidebar = vi.fn();
  const input = renderBar(openInSidebar);
  fireEvent.change(input, { target: { value: "todos" } });
  await screen.findAllByRole("listitem");
  fireEvent.keyDown(input, { key: "Enter", shiftKey: true });
  expect(openInSidebar).not.toHaveBeenCalled();
  expect(screen.getByText("todos view here")).toBeInTheDocument();
});
