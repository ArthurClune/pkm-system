import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { JournalDay } from "../api/payloads";
import {
  acquireOutlineSession,
  isOutlineSessionActive,
  repairActiveOutlineSessions,
} from "../outline/outlineSessions";
import { SidebarContext } from "../contexts";
import { SyncContext } from "../sync/SyncProvider";
import {
  READ_INIT,
  block,
  journalBacklinks,
  jsonResponse,
  makeSync,
  pageIdOf,
  stubFetch,
  canonicalTitleOf,
  uidOf, rawTitleOf,
} from "../test-helpers";
import { Journal } from "./Journal";

class FakeIntersectionObserver {
  static instances: FakeIntersectionObserver[] = [];
  readonly callback: IntersectionObserverCallback;
  root = null;
  rootMargin = "";
  thresholds: number[] = [];
  constructor(callback: IntersectionObserverCallback) {
    this.callback = callback;
    FakeIntersectionObserver.instances.push(this);
  }
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
  takeRecords(): IntersectionObserverEntry[] { return []; }
}

beforeEach(() => {
  FakeIntersectionObserver.instances = [];
  vi.stubGlobal("IntersectionObserver", FakeIntersectionObserver);
});
afterEach(() => vi.unstubAllGlobals());

function day(date: string, titleText: string, blocks = [block(`uid_${date}`, `entry ${date}`)],
             exists = true, refs: JournalDay["backlinks"] = journalBacklinks()): JournalDay {
  return { date, title: canonicalTitleOf(titleText), exists, blocks: exists ? blocks : [], backlinks: refs };
}

function intersect() {
  const entries = [{ isIntersecting: true }] as unknown as IntersectionObserverEntry[];
  act(() => {
    for (const o of FakeIntersectionObserver.instances) {
      o.callback(entries, o as unknown as IntersectionObserver);
    }
  });
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

it("renders the first batch newest-first and loads older days on intersect", async () => {
  const fetchMock = stubFetch([
    // more-specific prefix FIRST (plain ?days=5 also prefixes the before-url)
    ["/api/journal?days=5&before=2026-07-04", { days: [
      day("2026-07-03", "July 3rd, 2026"),
      day("2026-07-02", "July 2nd, 2026", [], false),
    ] }],
    ["/api/journal?days=5", { days: [
      day("2026-07-08", "July 8th, 2026"),
      day("2026-07-07", "July 7th, 2026", [], false),
      day("2026-07-06", "July 6th, 2026"),
      day("2026-07-05", "July 5th, 2026", [], false),
      day("2026-07-04", "July 4th, 2026"),
    ] }],
  ]);
  render(<MemoryRouter><Journal /></MemoryRouter>);
  expect(await screen.findByRole("link", { name: "July 8th, 2026" }))
    .toHaveAttribute("href", "/page/July%208th%2C%202026");
  expect(screen.getByText("entry 2026-07-06")).toBeInTheDocument();
  expect(screen.queryByRole("link", { name: "July 7th, 2026" })).not.toBeInTheDocument();
  expect(screen.queryByRole("link", { name: "July 5th, 2026" })).not.toBeInTheDocument();
  expect(screen.queryAllByRole("button", { name: /start writing/i })).toHaveLength(0);

  intersect();
  expect(await screen.findByRole("link", { name: "July 3rd, 2026" })).toBeInTheDocument();
  expect(screen.queryByRole("link", { name: "July 2nd, 2026" })).not.toBeInTheDocument();
  // oldest already-loaded date is passed as the exclusive `before`. Not
  // necessarily the LAST call: each rendered day also lazily fetches its
  // own linked references, and that fetch can land after this
  // one settles.
  expect(fetchMock).toHaveBeenCalledWith(
    "/api/journal?days=5&before=2026-07-04", READ_INIT);
});

it("keeps today visible for composing even when its page does not exist yet", async () => {
  stubFetch([
    ["/api/journal?days=5", { days: [
      day("2026-07-08", "July 8th, 2026", [], false),
      day("2026-07-07", "July 7th, 2026", [], false),
    ] }],
  ]);
  render(<MemoryRouter><Journal /></MemoryRouter>);

  expect(await screen.findByRole("link", { name: "July 8th, 2026" }))
    .toHaveAttribute("href", "/page/July%208th%2C%202026");
  expect(screen.getAllByRole("button", { name: /start writing/i })).toHaveLength(1);
  expect(screen.queryByRole("link", { name: "July 7th, 2026" })).not.toBeInTheDocument();
});

it("resolves ((block refs)) from every batch's block_ref_texts", async () => {
  stubFetch([
    ["/api/journal?days=5&before=2026-07-08", {
      days: [day("2026-07-07", "July 7th, 2026",
                 [block("tuid-u2", "older ((ref_bbbb))")])],
      block_ref_texts: { ref_bbbb: { text: "resolved beta", page_title: "B" } },
    }],
    // A full batch: a short one would mean nothing older exists.
    ["/api/journal?days=5", {
      days: [day("2026-07-12", "July 12th, 2026"),
             day("2026-07-11", "July 11th, 2026"),
             day("2026-07-10", "July 10th, 2026"),
             day("2026-07-09", "July 9th, 2026"),
             day("2026-07-08", "July 8th, 2026",
                 [block("tuid-u1", "see ((ref_aaaa))")])],
      block_ref_texts: { ref_aaaa: { text: "resolved alpha", page_title: "A" } },
    }],
  ]);
  render(<MemoryRouter><Journal /></MemoryRouter>);
  expect(await screen.findByText("resolved alpha")).toBeInTheDocument();

  intersect();
  expect(await screen.findByText("resolved beta")).toBeInTheDocument();
  // maps merge across batches: the first batch's refs still resolve
  expect(screen.getByText("resolved alpha")).toBeInTheDocument();
  expect(screen.queryByText(/\(\(ref_/)).not.toBeInTheDocument();
});

it("discards a stale in-flight load when a resync resets the journal", async () => {
  // First /api/journal fetch is gated (held in flight); every later journal
  // fetch resolves immediately with the fresh post-resync day. The cleanup
  // POST is answered separately so it can't consume a journal response.
  let releaseStale!: (r: Response) => void;
  const gated = new Promise<Response>((res) => { releaseStale = res; });
  let journalCalls = 0;
  const fetchMock = vi.fn((input: RequestInfo | URL) => {
    if (String(input) === "/api/journal/cleanup") {
      return Promise.resolve(jsonResponse({ deleted: [] }));
    }
    journalCalls += 1;
    return journalCalls === 1
      ? gated
      : Promise.resolve(jsonResponse({ days: [day("2026-07-08", "Fresh day")] }));
  });
  vi.stubGlobal("fetch", fetchMock);

  const sync = makeSync();
  const inSync = (s: typeof sync) => (
    <SyncContext.Provider value={s}>
      <MemoryRouter><Journal /></MemoryRouter>
    </SyncContext.Provider>
  );
  const { rerender } = render(inSync(sync));
  // resync arrives while the initial fetch is still in flight
  rerender(inSync({ ...sync, resyncGeneration: 1 }));
  expect(await screen.findByRole("link", { name: "Fresh day" })).toBeInTheDocument();

  // the superseded response lands late: dropped, not rendered
  await act(async () => {
    releaseStale(jsonResponse({ days: [day("2026-07-07", "Stale day")] }));
  });
  expect(screen.queryByText("Stale day")).not.toBeInTheDocument();
  expect(screen.getByRole("link", { name: "Fresh day" })).toBeInTheDocument();
  // exactly two journal loads: the gated original and the resync reload
  // (the mount also fires one /api/journal/cleanup POST, excluded here)
  const journalLoads = fetchMock.mock.calls.filter(
    ([url]) => String(url).startsWith("/api/journal?"));
  expect(journalLoads).toHaveLength(2);
});

it("keeps day sections mounted across a resync (no remount churn)", async () => {
  // A resync bump must refresh content in place. Blanking the day
  // list first unmounts every .journal-day and remounts it after the refetch,
  // which detaches the DOM mid-interaction (Playwright "not stable" flake).
  let journalCalls = 0;
  const fetchMock = vi.fn((input: RequestInfo | URL) => {
    if (String(input) === "/api/journal/cleanup") {
      return Promise.resolve(jsonResponse({ deleted: [] }));
    }
    journalCalls += 1;
    return Promise.resolve(jsonResponse({ days: [
      day("2026-07-08", "July 8th, 2026",
          [block("tuid-u1", journalCalls === 1 ? "before resync" : "after resync")]),
    ] }));
  });
  vi.stubGlobal("fetch", fetchMock);

  const sync = makeSync();
  const inSync = (s: typeof sync) => (
    <SyncContext.Provider value={s}>
      <MemoryRouter><Journal /></MemoryRouter>
    </SyncContext.Provider>
  );
  const { rerender } = render(inSync(sync));
  await screen.findByText("before resync");
  const section = document.querySelector(".journal-day");
  expect(section).not.toBeNull();

  rerender(inSync({ ...sync, resyncGeneration: 1 }));
  // the authoritative refetch replaces the content...
  expect(await screen.findByText("after resync")).toBeInTheDocument();
  expect(screen.queryByText("before resync")).not.toBeInTheDocument();
  // ...inside the SAME section element: no unmount/remount cycle
  expect(document.querySelector(".journal-day")).toBe(section);
});

it("does not adopt a journal payload over an active session changed in flight", async () => {
  const title = rawTitleOf("July 8th, 2026");
  const journal = deferred<Response>();
  const freshPage = deferred<Response>();
  const fetchMock = vi.fn((input: RequestInfo | URL) => {
    const url = String(input);
    if (url === "/api/journal/cleanup") {
      return Promise.resolve(jsonResponse({ deleted: [] }));
    }
    return url.startsWith("/api/journal?") ? journal.promise : freshPage.promise;
  });
  vi.stubGlobal("fetch", fetchMock);
  const active = acquireOutlineSession(title, [block("tuid-u1", "before")]);
  const view = render(
    <MemoryRouter><Journal /></MemoryRouter>,
  );
  await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledWith(
    "/api/journal?days=5", READ_INIT,
  ));

  active.applyOptimistic([block("tuid-u1", "local during request")]);
  await act(async () => {
    journal.resolve(jsonResponse({ days: [day(
      "2026-07-08", title, [block("tuid-u1", "stale journal")],
    )] }));
    await journal.promise;
  });

  expect(screen.getByText("local during request")).toBeInTheDocument();
  expect(screen.queryByText("stale journal")).not.toBeInTheDocument();
  await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledWith(
    "/api/page/July%208th%2C%202026", READ_INIT,
  ));
  freshPage.resolve(jsonResponse({
    page: { id: 1, title, created_at: 1, updated_at: 1 },
    blocks: [block("tuid-u1", "fresh page")], backlinks: {
      groups: [], total_pages: 0, offset: 0, limit: 20,
    }, block_ref_texts: {},
  }));
  await vi.waitFor(() => expect(screen.getByText("fresh page")).toBeInTheDocument());
  view.unmount();
  active.release();
});

it("does not adopt an old journal payload into a session created mid-flight", async () => {
  const title = rawTitleOf("July 9th, 2026");
  const journal = deferred<Response>();
  const freshPage = deferred<Response>();
  const fetchMock = vi.fn((input: RequestInfo | URL) => {
    const url = String(input);
    if (url === "/api/journal/cleanup") {
      return Promise.resolve(jsonResponse({ deleted: [] }));
    }
    return url.startsWith("/api/journal?") ? journal.promise : freshPage.promise;
  });
  vi.stubGlobal("fetch", fetchMock);
  const view = render(
    <MemoryRouter><Journal /></MemoryRouter>,
  );
  await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledWith(
    "/api/journal?days=5", READ_INIT,
  ));
  const active = acquireOutlineSession(
    title, [block("tuid-u1", "opened during request")],
  );

  await act(async () => {
    journal.resolve(jsonResponse({ days: [day(
      "2026-07-09", title, [block("tuid-u1", "stale journal")],
    )] }));
    await journal.promise;
  });

  expect(screen.getByText("opened during request")).toBeInTheDocument();
  expect(screen.queryByText("stale journal")).not.toBeInTheDocument();
  await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledWith(
    "/api/page/July%209th%2C%202026", READ_INIT,
  ));
  freshPage.resolve(jsonResponse({
    page: { id: 1, title, created_at: 1, updated_at: 1 },
    blocks: [block("tuid-u1", "fresh page")], backlinks: {
      groups: [], total_pages: 0, offset: 0, limit: 20,
    }, block_ref_texts: {},
  }));
  await vi.waitFor(() => expect(screen.getByText("fresh page")).toBeInTheDocument());
  view.unmount();
  active.release();
});

it("does not create a session from a response received after unmount", async () => {
  const title = rawTitleOf("Late Journal Leak");
  const journal = deferred<Response>();
  const fetchMock = vi.fn((input: RequestInfo | URL) => {
    const url = String(input);
    if (url === "/api/journal/cleanup") {
      return Promise.resolve(jsonResponse({ deleted: [] }));
    }
    if (url.startsWith("/api/journal?")) return journal.promise;
    return Promise.reject(new Error(`unexpected fetch ${url}`));
  });
  vi.stubGlobal("fetch", fetchMock);
  const view = render(
    <MemoryRouter><Journal /></MemoryRouter>,
  );
  await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledWith(
    "/api/journal?days=5", READ_INIT,
  ));

  view.unmount();
  await act(async () => {
    journal.resolve(jsonResponse({
      days: [day("2026-07-09", title, [block("tuid-late", "late journal")])],
      block_ref_texts: {},
    }));
    await journal.promise;
    await Promise.resolve();
    await Promise.resolve();
  });

  expect(isOutlineSessionActive(title)).toBe(false);
  expect(fetchMock).toHaveBeenCalledTimes(2);
});

it("releases captured session reservations when unmounted in flight", async () => {
  const title = rawTitleOf("Journal Unmount Reservation");
  const journal = deferred<Response>();
  const fetchMock = vi.fn((input: RequestInfo | URL) => {
    const url = String(input);
    if (url === "/api/journal/cleanup") {
      return Promise.resolve(jsonResponse({ deleted: [] }));
    }
    if (url.startsWith("/api/journal?")) return journal.promise;
    return Promise.reject(new Error(`unexpected fetch ${url}`));
  });
  vi.stubGlobal("fetch", fetchMock);
  const active = acquireOutlineSession(title, [block("active", "active")]);
  const view = render(
    <MemoryRouter><Journal /></MemoryRouter>,
  );
  await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledWith(
    "/api/journal?days=5", READ_INIT,
  ));

  view.unmount();
  active.release();

  expect(isOutlineSessionActive(title)).toBe(false);
  journal.resolve(jsonResponse({ days: [], block_ref_texts: {} }));
  await journal.promise;
});

it("stops auto-loading when a batch comes back short (journal exhausted)", async () => {
  // The API returns only non-empty days; fewer than requested
  // means there is nothing older, so the journal stops asking entirely.
  const fetchMock = stubFetch([
    ["/api/journal?days=5&before=2026-07-04", { days: [
      day("2026-06-20", "June 20th, 2026"),
    ] }],
    ["/api/journal?days=5", { days: [
      day("2026-07-08", "July 8th, 2026"),
      day("2026-07-07", "July 7th, 2026"),
      day("2026-07-06", "July 6th, 2026"),
      day("2026-07-05", "July 5th, 2026"),
      day("2026-07-04", "July 4th, 2026"),
    ] }],
  ]);
  render(<MemoryRouter><Journal /></MemoryRouter>);
  await screen.findByRole("link", { name: "July 8th, 2026" });
  intersect();
  expect(await screen.findByRole("link", { name: "June 20th, 2026" }))
    .toBeInTheDocument();
  await waitFor(() => expect(fetchMock).toHaveBeenCalledWith(
    "/api/journal?days=5&before=2026-07-04", READ_INIT));
  // exhausted: no sentinel to keep polling, and no manual button either
  await waitFor(() =>
    expect(document.querySelector(".journal-sentinel")).toBeNull());
  expect(screen.queryByRole("button", { name: /load older days/i }))
    .not.toBeInTheDocument();
});

it("a resync reloads the whole scrolled window, not just the head batch",
   async () => {
  const head = [
    day("2026-07-22", "July 22nd, 2026"),
    day("2026-07-14", "July 14th, 2026"),
    day("2026-07-09", "July 9th, 2026"),
    day("2026-07-07", "July 7th, 2026"),
    day("2026-07-04", "July 4th, 2026"),
  ];
  const older = [
    day("2026-07-02", "July 2nd, 2026"),
    day("2026-06-30", "June 30th, 2026"),
    day("2026-06-29", "June 29th, 2026"),
    day("2026-06-22", "June 22nd, 2026"),
    day("2026-06-20", "June 20th, 2026"),
  ];
  const fetchMock = stubFetch([
    ["/api/journal?days=10", { days: [...head, ...older] }],
    ["/api/journal?days=5&before=2026-07-04", { days: older }],
    ["/api/journal?days=5", { days: head }],
  ]);
  const sync = makeSync();
  const inSync = (s: typeof sync) => (
    <SyncContext.Provider value={s}>
      <MemoryRouter><Journal /></MemoryRouter>
    </SyncContext.Provider>
  );
  const { rerender } = render(inSync(sync));
  await screen.findByRole("link", { name: "July 22nd, 2026" });
  intersect();
  await screen.findByRole("link", { name: "June 20th, 2026" });

  rerender(inSync({ ...sync, resyncGeneration: 1 }));
  // ten days were on screen, so the reload asks for all ten in one batch
  await waitFor(() => expect(fetchMock).toHaveBeenCalledWith(
    "/api/journal?days=10", READ_INIT));
  expect(await screen.findByRole("link", { name: "June 20th, 2026" }))
    .toBeInTheDocument();
  expect(screen.getByRole("link", { name: "July 22nd, 2026" }))
    .toBeInTheDocument();
});

it("loads a scrolled window of days with no request per day",
async () => {
  // The journal payload carries everything a day renders — blocks AND its
  // linked references — so N days on screen must cost the N/BATCH journal
  // requests that fetched them and nothing else.
  const head = ["2026-07-22", "2026-07-21", "2026-07-20", "2026-07-19",
                "2026-07-18"].map((d) => day(d, `Day ${d}`));
  const older = ["2026-07-17", "2026-07-16", "2026-07-15", "2026-07-14",
                 "2026-07-13"].map((d) => day(d, `Day ${d}`));
  const fetchMock = stubFetch([
    ["/api/journal/cleanup", { deleted: [] }],
    ["/api/journal?days=5&before=2026-07-18", { days: older }],
    ["/api/journal?days=5", { days: head }],
  ]);
  render(<MemoryRouter><Journal /></MemoryRouter>);
  await screen.findByRole("link", { name: "Day 2026-07-22" });
  intersect();
  await screen.findByRole("link", { name: "Day 2026-07-13" });

  const perDay = fetchMock.mock.calls
    .map(([url]) => String(url))
    .filter((url) => url.startsWith("/api/page/"));
  expect(perDay).toEqual([]);
});

it("refetches a resynced window in one request, not one per day",
async () => {
  const days = ["2026-07-22", "2026-07-21", "2026-07-20", "2026-07-19",
                "2026-07-18"].map((d) => day(d, `Day ${d}`));
  const fetchMock = stubFetch([
    ["/api/journal/cleanup", { deleted: [] }],
    ["/api/journal?days=5", { days }],
  ]);
  const sync = makeSync();
  const inSync = (s: typeof sync) => (
    <SyncContext.Provider value={s}>
      <MemoryRouter><Journal /></MemoryRouter>
    </SyncContext.Provider>
  );
  const { rerender } = render(inSync(sync));
  await screen.findByRole("link", { name: "Day 2026-07-22" });
  const before = fetchMock.mock.calls.length;

  rerender(inSync({ ...sync, resyncGeneration: 1 }));
  await waitFor(() => expect(fetchMock.mock.calls.length).toBeGreaterThan(before));
  // The whole on-screen window comes back as one batch, and the
  // five days it replaces add nothing of their own.
  const sinceResync = fetchMock.mock.calls.slice(before).map(([u]) => String(u));
  expect(sinceResync).toEqual(["/api/journal?days=5"]);
});

it("treats a 404 on an active session's authoritative refetch as an empty day, " +
   "not a failed load (day deleted underneath us)", async () => {
  const title = rawTitleOf("July 8th, 2026");
  const journal = deferred<Response>();
  const fetchMock = vi.fn((input: RequestInfo | URL) => {
    const url = String(input);
    if (url === "/api/journal/cleanup") {
      return Promise.resolve(jsonResponse({ deleted: [] }));
    }
    if (url.startsWith("/api/journal?")) return journal.promise;
    if (url.startsWith("/api/page/")) {
      return Promise.resolve(jsonResponse({ detail: "not found" }, 404));
    }
    return Promise.reject(new Error(`unexpected fetch ${url}`));
  });
  vi.stubGlobal("fetch", fetchMock);
  const view = render(
    <MemoryRouter><Journal /></MemoryRouter>,
  );
  let active: ReturnType<typeof acquireOutlineSession> | null = null;
  try {
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledWith(
      "/api/journal?days=5", READ_INIT,
    ));
    // Opened mid-flight (after the journal fetch dispatched, before it
    // resolved): the response processes this title via the "active at
    // response" branch, which re-fetches the day's own page rather than
    // trusting the journal payload.
    active = acquireOutlineSession(title, [block("tuid-u1", "existing content")]);
    await act(async () => {
      journal.resolve(jsonResponse({
        days: [day("2026-07-08", title, [block("tuid-u1", "journal-sent content")])],
        block_ref_texts: {},
      }));
      await journal.promise;
      await Promise.resolve();
      await Promise.resolve();
    });
    // The journal's own payload for this title must never be trusted once
    // a session was already active — and the resulting authoritative
    // refetch 404s (the page was deleted underneath us), which must
    // resolve to an empty day, not surface an error or keep stale content.
    expect(screen.queryByText("journal-sent content")).not.toBeInTheDocument();
    await waitFor(() => expect(
      screen.queryByText("existing content"),
    ).not.toBeInTheDocument());
    expect(document.querySelectorAll(".error")).toHaveLength(0);
  } finally {
    journal.resolve(jsonResponse({ days: [], block_ref_texts: {} }));
    view.unmount();
    active?.release();
  }
});

it("a repair-triggered day reload treats a 404 as an empty day", async () => {
  const title = rawTitleOf("July 8th, 2026");
  const fetchMock = vi.fn((input: RequestInfo | URL) => {
    const url = String(input);
    if (url === "/api/journal/cleanup") {
      return Promise.resolve(jsonResponse({ deleted: [] }));
    }
    if (url.startsWith("/api/journal?")) {
      return Promise.resolve(jsonResponse({
        days: [day("2026-07-08", title)], block_ref_texts: {},
      }));
    }
    if (url.startsWith("/api/page/")) {
      return Promise.resolve(jsonResponse({ detail: "not found" }, 404));
    }
    return Promise.reject(new Error(`unexpected fetch ${url}`));
  });
  vi.stubGlobal("fetch", fetchMock);
  const view = render(
    <MemoryRouter><Journal /></MemoryRouter>,
  );
  try {
    expect(await screen.findByText("entry 2026-07-08")).toBeInTheDocument();

    // A repair epoch forces every active session through its stored
    // authoritative loader (no explicit override) — the other 404 call site.
    await act(async () => { await repairActiveOutlineSessions(); });

    expect(screen.queryByText("entry 2026-07-08")).not.toBeInTheDocument();
    expect(document.querySelectorAll(".error")).toHaveLength(0);
  } finally {
    view.unmount();
  }
});

it("shows a day's linked references from the journal payload, but not for a " +
   "day with none", async () => {
  // The references ride along with the day, so they are on screen
  // as soon as it renders — no second request, and none for the empty day.
  const fetchMock = stubFetch([
    ["/api/journal/cleanup", { deleted: [] }],
    ["/api/journal?days=5", { days: [
      day("2026-07-08", "July 8th, 2026", undefined, true, journalBacklinks([
        { page_id: pageIdOf(9), page_title: canonicalTitleOf("Plans"), items: [
          { uid: uidOf("uid_p1"), text: "Remind me on [[July 8th, 2026]]" }] },
      ], { limit: 5 })),
      day("2026-07-07", "July 7th, 2026"),
    ] }],
  ]);
  render(<MemoryRouter><Journal /></MemoryRouter>);
  // Not findByRole("link", ...): the reference's own "[[July 8th, 2026]]"
  // renders as a second link with the same name once the day is on screen.
  const daySection = (titleText: string) => [...document.querySelectorAll(".journal-day")]
    .find((el) => el.querySelector(".page-title")?.textContent === titleText);
  await waitFor(() => expect(daySection("July 7th, 2026")).not.toBeUndefined());

  expect(await screen.findByText(/linked references \(1\)/i))
    .toBeInTheDocument();
  expect(daySection("July 8th, 2026")?.querySelector(".backlinks"))
    .not.toBeNull();
  expect(daySection("July 7th, 2026")?.querySelector(".backlinks"))
    .toBeNull();
  expect(fetchMock.mock.calls.map(([url]) => String(url)))
    .not.toContain("/api/page/July%208th%2C%202026?bl_limit=5");
});

it("resolves a ((block ref)) inside a day's linked reference",
async () => {
  // The server merges each day's backlink item texts into the journal
  // payload's block_ref_texts, so the refs inside them resolve from the one
  // map the Journal seeds — the per-day fetch used to carry its own.
  stubFetch([
    ["/api/journal/cleanup", { deleted: [] }],
    ["/api/journal?days=5", {
      days: [day("2026-07-08", "July 8th, 2026", undefined, true, journalBacklinks([
        { page_id: pageIdOf(9), page_title: canonicalTitleOf("Plans"), items: [
          { uid: uidOf("uid_p1"), text: "see ((ref_cccc))" }] },
      ], { limit: 5 }))],
      block_ref_texts: {
        ref_cccc: { text: "resolved gamma", page_title: "C" },
      },
    }],
  ]);
  render(<MemoryRouter><Journal /></MemoryRouter>);

  expect(await screen.findByText("resolved gamma")).toBeInTheDocument();
});

it("fires the empty-daily cleanup once on mount", async () => {
  const fetchMock = stubFetch([
    ["/api/journal/cleanup", { deleted: [] }],
    ["/api/journal?days=5", { days: [day("2026-07-08", "July 8th, 2026")] }],
  ]);
  render(<MemoryRouter><Journal /></MemoryRouter>);
  await screen.findByRole("link", { name: "July 8th, 2026" });

  const cleanups = fetchMock.mock.calls.filter(
    ([url]) => String(url) === "/api/journal/cleanup");
  expect(cleanups).toEqual([["/api/journal/cleanup", { method: "POST" }]]);
});

it("clears a load error once a later load succeeds", async () => {
  const head = [
    day("2026-07-08", "July 8th, 2026"),
    day("2026-07-07", "July 7th, 2026"),
    day("2026-07-06", "July 6th, 2026"),
    day("2026-07-05", "July 5th, 2026"),
    day("2026-07-04", "July 4th, 2026"),
  ];
  let olderCalls = 0;
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url === "/api/journal/cleanup") return jsonResponse({ deleted: [] });
    if (url.startsWith("/api/journal?days=5&before=2026-07-04")) {
      olderCalls += 1;
      return olderCalls === 1
        ? jsonResponse({ detail: "boom" }, 500)
        : jsonResponse({ days: [day("2026-07-03", "July 3rd, 2026")] });
    }
    if (url.startsWith("/api/journal?days=5")) return jsonResponse({ days: head });
    return jsonResponse({ detail: "not found" }, 404);
  }));
  render(<MemoryRouter><Journal /></MemoryRouter>);
  await screen.findByRole("link", { name: "July 8th, 2026" });
  intersect();
  const retry = await screen.findByRole("button", { name: /load older days/i });
  expect(document.querySelector(".journal .error")).not.toBeNull();

  act(() => { retry.click(); });
  await screen.findByRole("link", { name: "July 3rd, 2026" });
  expect(document.querySelector(".journal .error")).toBeNull();
});

it("a failed resync reload keeps the window, so Load older days continues " +
   "from the oldest day shown", async () => {
  const head = [
    day("2026-07-22", "July 22nd, 2026"),
    day("2026-07-14", "July 14th, 2026"),
    day("2026-07-09", "July 9th, 2026"),
    day("2026-07-07", "July 7th, 2026"),
    day("2026-07-04", "July 4th, 2026"),
  ];
  const older = [
    day("2026-07-02", "July 2nd, 2026"),
    day("2026-06-30", "June 30th, 2026"),
    day("2026-06-29", "June 29th, 2026"),
    day("2026-06-22", "June 22nd, 2026"),
    day("2026-06-20", "June 20th, 2026"),
  ];
  const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url === "/api/journal/cleanup") return jsonResponse({ deleted: [] });
    if (url.startsWith("/api/journal?days=10")) {
      return jsonResponse({ detail: "boom" }, 500);
    }
    if (url.startsWith("/api/journal?days=5&before=2026-07-04")) {
      return jsonResponse({ days: older });
    }
    if (url.startsWith("/api/journal?days=5&before=2026-06-20")) {
      return jsonResponse({ days: [day("2026-06-18", "June 18th, 2026")] });
    }
    if (url.startsWith("/api/journal?days=5")) return jsonResponse({ days: head });
    return jsonResponse({ detail: "not found" }, 404);
  });
  vi.stubGlobal("fetch", fetchMock);
  const sync = makeSync();
  const inSync = (s: typeof sync) => (
    <SyncContext.Provider value={s}>
      <MemoryRouter><Journal /></MemoryRouter>
    </SyncContext.Provider>
  );
  const { rerender } = render(inSync(sync));
  await screen.findByRole("link", { name: "July 22nd, 2026" });
  intersect();
  await screen.findByRole("link", { name: "June 20th, 2026" });

  rerender(inSync({ ...sync, resyncGeneration: 1 }));
  const loadOlder = await screen.findByRole("button", { name: /load older days/i });
  act(() => { loadOlder.click(); });

  expect(await screen.findByRole("link", { name: "June 18th, 2026" }))
    .toBeInTheDocument();
  expect(fetchMock).toHaveBeenCalledWith(
    "/api/journal?days=5&before=2026-06-20", READ_INIT);
  expect(screen.getByRole("link", { name: "July 22nd, 2026" })).toBeInTheDocument();
  expect(screen.getByRole("link", { name: "June 20th, 2026" })).toBeInTheDocument();
});

it("shift-click on a day heading opens the day in the sidebar", async () => {
  stubFetch([["/api/journal?days=5", { days: [
    day("2026-07-08", "July 8th, 2026"),
  ] }]]);
  const openInSidebar = vi.fn();
  render(
    <MemoryRouter>
      <SidebarContext.Provider value={{ openInSidebar }}>
        <Journal />
      </SidebarContext.Provider>
    </MemoryRouter>,
  );
  const link = await screen.findByRole("link", { name: "July 8th, 2026" });
  expect(fireEvent.click(link, { shiftKey: true })).toBe(false);
  expect(openInSidebar.mock.calls[0]?.[0]).toBe("July 8th, 2026");
  expect(link).not.toHaveAttribute("class");
});
