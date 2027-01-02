import { act, fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, expect, it, vi } from "vitest";
import type { BlockGroup } from "../api/payloads";
import { MAX_PAGE_TITLE_CHARS,
         TITLE_LENGTH_NOTICE } from "../grammar/titleLength";
import { acquireOutlineSession } from "../outline/outlineSessions";
import { WriteDiscardedError, type DeliveryOutcome, type WriteOutcome,
         type WriteTicket } from "../sync/opQueue";
import { SyncContext, type Sync } from "../sync/SyncProvider";
import {
  block, canonicalTitleOf, defer, jsonResponse, makeSync, pageIdOf, ticketIdOf,
  uidOf,
} from "../test-helpers";
import { UnlinkedSection } from "./UnlinkedSection";

afterEach(() => vi.unstubAllGlobals());

const ACME = canonicalTitleOf("ACME");
const item = (n: number) =>
  ({ uid: uidOf(`uid_u${n}`), text: `Acme mention ${n}` });
const listing = (ns: number[], total: number) => ({
  groups: [{ page_id: pageIdOf(2), page_title: canonicalTitleOf("Source"),
             items: ns.map(item) }] satisfies BlockGroup[],
  total,
});

/** A sync whose tickets settle and deliver when the test says. */
function controlledSync() {
  const sync = makeSync();
  const settled = defer<WriteOutcome>();
  const delivered = defer<DeliveryOutcome>();
  sync.enqueue = vi.fn<Sync["enqueue"]>((ops, scope) => {
    sync.sent.push(ops);
    const ticket = {
      id: ticketIdOf(`controlled-write-${sync.tickets.length + 1}`),
      scope: scope ?? [], settled: settled.promise,
      delivered: delivered.promise,
    } satisfies WriteTicket;
    sync.tickets.push(ticket);
    return ticket;
  });
  return { sync, settled, delivered };
}

function renderSection(sync: Sync, title = ACME) {
  render(
    <SyncContext.Provider value={sync}>
      <MemoryRouter>
        <UnlinkedSection title={title} />
      </MemoryRouter>
    </SyncContext.Provider>,
  );
  fireEvent.click(screen.getByText(/unlinked references/i));
}

it("two Link clicks before a re-render enqueue once", async () => {
  vi.stubGlobal("fetch", vi.fn(() =>
    Promise.resolve(jsonResponse(listing([1, 2], 2)))));
  const { sync } = controlledSync();
  renderSection(sync);
  const [first] = await screen.findAllByRole("button", { name: "Link" });

  act(() => {
    first!.click();
    first!.click();
  });

  expect(sync.enqueue).toHaveBeenCalledTimes(1);
  expect(screen.getByRole("button", { name: "Linking…" })).toBeDisabled();
});

it("a batch answered before a link was delivered neither brings the block " +
   "back nor shifts the next offset", async () => {
  // The server lists blocks 1 to 3 until block 1's link is delivered, then
  // 2 and 3. The offset-1 batch is answered from the old list, late.
  const late = defer<Response>();
  let delivered = false;
  const fetchMock = vi.fn((input: RequestInfo | URL) => {
    const offset = Number(
      new URL(String(input), "http://x").searchParams.get("offset"));
    if (offset === 1 && !delivered) return late.promise;
    const listed = delivered ? [2, 3] : [1, 2, 3];
    return Promise.resolve(
      jsonResponse(listing(listed.slice(offset, offset + 1), listed.length)));
  });
  vi.stubGlobal("fetch", fetchMock);
  const ticket = controlledSync();
  renderSection(ticket.sync);
  fireEvent.click(await screen.findByRole("button", { name: "Show more" }));
  fireEvent.click(screen.getByRole("button", { name: "Link" }));
  await act(async () => {
    ticket.settled.resolve({ status: "persisted", pending: 1 });
    await ticket.settled.promise;
  });
  delivered = true;
  await act(async () => {
    ticket.delivered.resolve({ status: "delivered" });
    await ticket.delivered.promise;
  });
  expect(screen.queryByText("Acme mention 1")).toBeNull();

  await act(async () => {
    late.resolve(jsonResponse(listing([1, 2], 3)));
    await late.promise;
  });
  expect(await screen.findByText("Acme mention 2")).toBeInTheDocument();
  expect(screen.queryByText("Acme mention 1")).toBeNull();

  fireEvent.click(screen.getByRole("button", { name: "Show more" }));
  expect(await screen.findByText("Acme mention 3")).toBeInTheDocument();
  expect(String(fetchMock.mock.calls.at(-1)?.[0])).toContain("offset=1");
});

it("a failed local persist is not a failed link: only delivery decides",
   async () => {
  vi.stubGlobal("fetch", vi.fn(() =>
    Promise.resolve(jsonResponse(listing([1, 2], 2)))));
  const ticket = controlledSync();
  renderSection(ticket.sync);
  const [first] = await screen.findAllByRole("button", { name: "Link" });

  fireEvent.click(first!);
  await act(async () => {
    ticket.settled.resolve(
      { status: "failed", error: new Error("SQLITE_CANTOPEN") });
    await ticket.settled.promise;
  });
  // The queue still holds the write: the block is hidden, with no error and
  // no Link left to queue a second conversion.
  expect(screen.queryByText(/SQLITE_CANTOPEN/)).toBeNull();
  expect(screen.queryByText("Acme mention 1")).toBeNull();
  expect(screen.getAllByRole("button", { name: "Link" })).toHaveLength(1);

  await act(async () => {
    ticket.delivered.resolve({ status: "delivered" });
    await ticket.delivered.promise;
  });
  expect(screen.queryByText(/SQLITE_CANTOPEN/)).toBeNull();
  expect(screen.queryByText("Acme mention 1")).toBeNull();
  expect(screen.getByText("Acme mention 2")).toBeInTheDocument();
  expect(screen.getByRole("button", { name: /unlinked references \(1\)/i }))
    .toBeInTheDocument();
});

it("a link the queue drops shows its error and lists the block again",
   async () => {
  vi.stubGlobal("fetch", vi.fn(() =>
    Promise.resolve(jsonResponse(listing([1, 2], 2)))));
  const ticket = controlledSync();
  renderSection(ticket.sync);
  const [first] = await screen.findAllByRole("button", { name: "Link" });

  fireEvent.click(first!);
  const refused = new Error("replica rejected the op");
  await act(async () => {
    ticket.settled.resolve({ status: "failed", error: refused });
    await ticket.settled.promise;
  });
  await act(async () => {
    ticket.delivered.resolve({ status: "failed", error: refused });
    await ticket.delivered.promise;
  });

  expect(screen.getByText("Error: replica rejected the op"))
    .toBeInTheDocument();
  expect(screen.getByText("Acme mention 1")).toBeInTheDocument();
  expect(screen.getAllByRole("button", { name: "Link" })[0]).toBeEnabled();
  expect(screen.getByRole("button", { name: /unlinked references \(2\)/i }))
    .toBeInTheDocument();
});

it("a link that a reset discards lists the block again without an error",
   async () => {
  vi.stubGlobal("fetch", vi.fn(() =>
    Promise.resolve(jsonResponse(listing([1, 2], 2)))));
  const ticket = controlledSync();
  renderSection(ticket.sync);
  const [first] = await screen.findAllByRole("button", { name: "Link" });

  fireEvent.click(first!);
  await act(async () => {
    ticket.settled.resolve({ status: "persisted", pending: 1 });
    await ticket.settled.promise;
  });
  expect(screen.queryByText("Acme mention 1")).toBeNull();
  await act(async () => {
    ticket.delivered.resolve(
      { status: "failed", error: new WriteDiscardedError() });
    await ticket.delivered.promise;
  });

  expect(screen.getByText("Acme mention 1")).toBeInTheDocument();
  expect(screen.getAllByRole("button", { name: "Link" })[0]).toBeEnabled();
  expect(document.querySelector(".error")).toBeNull();
});

it("shows the link in the open page before the write is delivered", async () => {
  vi.stubGlobal("fetch", vi.fn(() =>
    Promise.resolve(jsonResponse(listing([1], 1)))));
  const { sync } = controlledSync();
  const open = acquireOutlineSession(canonicalTitleOf("Source"),
                                     [block("uid_u1", "Acme mention 1")]);
  renderSection(sync);
  fireEvent.click(await screen.findByRole("button", { name: "Link" }));

  // An edit made there now is made on the linked text.
  expect(open.getSnapshot().blocks!.map((b) => b.text))
    .toEqual(["[[ACME]] mention 1"]);
  open.release();
});

it("sends no link to a page whose title is too long, and says why", async () => {
  // As a page stored before the cap has.
  const title = canonicalTitleOf("long ".repeat(MAX_PAGE_TITLE_CHARS).trim());
  const listed = listing([1], 1);
  listed.groups[0].items[0].text = `see ${title}`;
  vi.stubGlobal("fetch", vi.fn(() => Promise.resolve(jsonResponse(listed))));
  const { sync } = controlledSync();
  renderSection(sync, title);
  fireEvent.click(await screen.findByRole("button", { name: "Link" }));

  expect(await screen.findByText(TITLE_LENGTH_NOTICE)).toBeInTheDocument();
  expect(sync.sent).toEqual([]);
  expect(screen.getByRole("button", { name: "Link" })).toBeEnabled();
});
