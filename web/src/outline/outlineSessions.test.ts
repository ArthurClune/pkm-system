import type { BlockNode } from "../api/payloads";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DeliveryOutcome, TicketId, WriteOutcome, WriteTicket } from "../sync/opQueue";
import type { RawTitle } from "../api/brands";
import type { BlockOp } from "../api/ops";
import { sha256Hex } from "../replica/sha256";
import { block, canonicalTitleOf, orderIdxOf, uidOf, ticketIdOf, clientIdOf, typeProbe,
         rawTitleOf } from "../test-helpers";
import { stampBaseTextHashes } from "./baseTextHash";
import { acquireOutlineSession, attachActiveOutlineWriteReplay,
         captureActiveOutlineReads, hearOutlineBatch, forgetLeftoverWrites,
         isOutlineEditorActive, isOutlineSessionActive,
         peekOutlineSession,
         repairActiveOutlineSessions,
         trackActiveOutlineWrite, trackLeftoverWrite,
         type OutlineLoader } from "./outlineSessions";
import { findNode, insertSubtree, removeSubtree } from "./tree";

const update = (text: string) => ({
  op: "update_text" as const, uid: uidOf("tuid-u1"), text,
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

// A page title cannot stand in for a ticket id.
typeProbe(() => {
  const title = "Some page" as const;
  // @ts-expect-error a page title is not a TicketId: the two kinds of key
  // unresolvedWrites/waiting and capturedByTitle use must not swap.
  const id: TicketId = title;
  void id;
});

it("shares each flushed tree with every handle of a title", () => {
  const first = acquireOutlineSession(rawTitleOf("Shared"), [block("tuid-u1", "initial")]);
  const second = acquireOutlineSession(rawTitleOf("Shared"), [block("tuid-other", "ignored")]);
  const onSecondChange = vi.fn();
  const unsubscribe = second.subscribe(onSecondChange);

  first.applyOptimistic([block("tuid-u1", "optimistic")]);

  expect(first.getSnapshot().blocks[0].text).toBe("optimistic");
  expect(second.getSnapshot()).toEqual(first.getSnapshot());
  expect(onSecondChange).toHaveBeenCalledTimes(1);
  unsubscribe();
  first.release();
  second.release();
});

it("grants one editor and hands ownership to the next live claimant", () => {
  const first = acquireOutlineSession(rawTitleOf("Lease"), []);
  const second = acquireOutlineSession(rawTitleOf("Lease"), []);
  const firstLease = first.claimEditor(Symbol("first"));
  const secondLease = second.claimEditor(Symbol("second"));
  const onHandoff = vi.fn();
  secondLease.subscribe(onHandoff);

  expect(firstLease.granted).toBe(true);
  expect(secondLease.granted).toBe(false);

  firstLease.release();

  expect(firstLease.granted).toBe(false);
  expect(secondLease.granted).toBe(true);
  expect(onHandoff).toHaveBeenCalledTimes(1);
  first.release();
  second.release();
});

it("lease and handle cleanup are idempotent and skip abandoned claimants", () => {
  const first = acquireOutlineSession(rawTitleOf("Cleanup"), []);
  const abandoned = acquireOutlineSession(rawTitleOf("Cleanup"), []);
  const remaining = acquireOutlineSession(rawTitleOf("Cleanup"), []);
  const firstLease = first.claimEditor(Symbol("first"));
  const abandonedLease = abandoned.claimEditor(Symbol("abandoned"));
  const remainingLease = remaining.claimEditor(Symbol("remaining"));

  abandonedLease.release();
  abandonedLease.release();
  abandoned.release();
  abandoned.release();
  first.release();
  first.release();

  expect(firstLease.granted).toBe(false);
  expect(remainingLease.granted).toBe(true);
  remaining.release();
});

it("deletes a released session so a later mount gets a fresh bootstrap", () => {
  const old = acquireOutlineSession(rawTitleOf("Fresh"), [block("tuid-old", "old")]);
  old.release();

  const fresh = acquireOutlineSession(rawTitleOf("Fresh"), [block("tuid-new", "new")]);

  expect(fresh.getSnapshot().blocks.map((node) => node.uid)).toEqual(["tuid-new"]);
  fresh.release();
});

it("retains delivery causality across release and reacquire", async () => {
  const delivered = deferred<DeliveryOutcome>();
  const first = acquireOutlineSession(rawTitleOf("Pinned write"), [block("tuid-u1", "old")]);
  first.applyLocal({
    id: ticketIdOf("slow-write"), scope: ["page", "Pinned write"],
    settled: Promise.resolve({ status: "persisted", pending: 1 }),
    delivered: delivered.promise,
  }, [update("local")]);
  first.release();

  const reopened = acquireOutlineSession(
    rawTitleOf("Pinned write"), [block("tuid-u1", "stale bootstrap")],
  );
  expect(reopened.getSnapshot().blocks[0].text).toBe("local");

  delivered.resolve({ status: "delivered" });
  await delivered.promise;
  await Promise.resolve();
  reopened.release();

  const fresh = acquireOutlineSession(
    rawTitleOf("Pinned write"), [block("tuid-u1", "fresh bootstrap")],
  );
  expect(fresh.getSnapshot().blocks[0].text).toBe("fresh bootstrap");
  fresh.release();
});

it("retains an authoritative read across release and reacquire", async () => {
  const response = deferred<ReturnType<typeof block>[]>();
  const first = acquireOutlineSession(
    rawTitleOf("Pinned read"), [block("tuid-u1", "before read")],
  );
  const reading = first.requestAuthoritative(() => response.promise);
  first.release();

  const reopened = acquireOutlineSession(
    rawTitleOf("Pinned read"), [block("tuid-u1", "stale bootstrap")],
  );
  expect(reopened.getSnapshot().blocks[0].text).toBe("before read");

  response.resolve([block("tuid-u1", "read result")]);
  await reading;
  expect(reopened.getSnapshot().blocks[0].text).toBe("read result");
  reopened.release();

  const fresh = acquireOutlineSession(
    rawTitleOf("Pinned read"), [block("tuid-u1", "fresh bootstrap")],
  );
  expect(fresh.getSnapshot().blocks[0].text).toBe("fresh bootstrap");
  fresh.release();
});

it("pins a token-based authoritative read across release and reacquire", () => {
  const first = acquireOutlineSession(
    rawTitleOf("Pinned manual read"), [block("tuid-u1", "before read")],
  );
  const token = first.beginAuthoritativeRead();
  first.release();

  const reopened = acquireOutlineSession(
    rawTitleOf("Pinned manual read"), [block("tuid-u1", "stale bootstrap")],
  );
  expect(reopened.getSnapshot().blocks[0].text).toBe("before read");

  first.receiveAuthoritative(token, [block("tuid-u1", "read result")]);
  expect(reopened.getSnapshot().blocks[0].text).toBe("read result");
  reopened.release();
});

it("cancels a failed token-based read so the session can be collected", () => {
  const first = acquireOutlineSession(
    rawTitleOf("Cancelled manual read"), [block("tuid-u1", "before read")],
  );
  const token = first.beginAuthoritativeRead();
  first.cancelAuthoritativeRead(token);
  first.release();

  const fresh = acquireOutlineSession(
    rawTitleOf("Cancelled manual read"), [block("tuid-u1", "fresh bootstrap")],
  );
  expect(fresh.getSnapshot().blocks[0].text).toBe("fresh bootstrap");
  first.receiveAuthoritative(token, [block("tuid-u1", "late result")]);
  expect(fresh.getSnapshot().blocks[0].text).toBe("fresh bootstrap");
  fresh.release();
});

it("coalesces overlapping authoritative reads and publishes their tree once", async () => {
  const first = acquireOutlineSession(rawTitleOf("Authoritative"), [block("tuid-old", "old")]);
  const second = acquireOutlineSession(rawTitleOf("Authoritative"), [block("tuid-old", "old")]);
  let resolve!: (blocks: ReturnType<typeof block>[]) => void;
  const response = new Promise<ReturnType<typeof block>[]>((done) => {
    resolve = done;
  });
  const load = vi.fn(() => response);
  const duplicateLoad = vi.fn(() => Promise.resolve([block("tuid-wrong", "wrong")]));
  const onChange = vi.fn();
  second.subscribe(onChange);

  const firstRead = first.requestAuthoritative(load);
  const secondRead = second.requestAuthoritative(duplicateLoad);
  resolve([block("tuid-new", "new")]);
  await Promise.all([firstRead, secondRead]);

  expect(load).toHaveBeenCalledTimes(1);
  expect(duplicateLoad).not.toHaveBeenCalled();
  expect(second.getSnapshot().blocks.map((node) => node.uid)).toEqual(["tuid-new"]);
  expect(onChange).toHaveBeenCalledTimes(1);
  first.release();
  second.release();
});

it("invalidates an automatic read at final delivery settlement before replacing it once", async () => {
  const delivered = deferred<DeliveryOutcome>();
  const stale = deferred<ReturnType<typeof block>[]>();
  const fresh = deferred<ReturnType<typeof block>[]>();
  const responses = [stale.promise, fresh.promise];
  const load = vi.fn(() => responses.shift()!);
  const session = acquireOutlineSession(
    rawTitleOf("Settlement supersedes"), [block("tuid-u1", "old")],
  );
  const removeLoader = session.setAuthoritativeLoader("editable", load);
  const published: string[] = [];
  session.subscribe(() => {
    published.push(session.getSnapshot().blocks[0]?.text ?? "empty");
  });
  session.applyLocal({
    id: ticketIdOf("settling"), scope: ["page", "Settlement supersedes"],
    settled: Promise.resolve({ status: "persisted", pending: 1 }),
    delivered: delivered.promise,
  }, [update("local")]);
  const firstRead = session.requestAuthoritative(load);
  expect(load).toHaveBeenCalledTimes(1);

  delivered.resolve({ status: "delivered" });
  await delivered.promise;
  await Promise.resolve();
  stale.resolve([block("tuid-u1", "stale pre-POST")]);
  await firstRead;
  await vi.waitFor(() => expect(load).toHaveBeenCalledTimes(2));

  expect(session.getSnapshot().blocks[0].text).toBe("local");
  expect(published).not.toContain("stale pre-POST");
  fresh.resolve([block("tuid-u1", "fresh post-POST")]);
  await vi.waitFor(() => {
    expect(session.getSnapshot().blocks[0].text).toBe("fresh post-POST");
  });
  expect(load).toHaveBeenCalledTimes(2);

  removeLoader();
  session.release();
});

it("a newer manual read expires an older handle reservation", () => {
  const first = acquireOutlineSession(
    rawTitleOf("Manual supersession"), [block("tuid-u1", "old")],
  );
  const second = acquireOutlineSession(rawTitleOf("Manual supersession"), null);
  const oldToken = first.beginAuthoritativeRead();
  const newToken = second.beginAuthoritativeRead();
  second.receiveAuthoritative(newToken, [block("tuid-u1", "new")]);
  first.release();
  second.release();

  expect(isOutlineSessionActive(rawTitleOf("Manual supersession"))).toBe(false);
  const fresh = acquireOutlineSession(
    rawTitleOf("Manual supersession"), [block("tuid-u1", "fresh bootstrap")],
  );
  first.receiveAuthoritative(oldToken, [block("tuid-u1", "late old")]);
  first.cancelAuthoritativeRead(oldToken);
  expect(fresh.getSnapshot().blocks[0].text).toBe("fresh bootstrap");
  fresh.release();
});

it("an expired unbootstrapped parent cannot reset the newer manual read", () => {
  const title = rawTitleOf("Overlapping empty parents");
  const older = acquireOutlineSession(title, null);
  const newer = acquireOutlineSession(title, null);
  const olderToken = older.beginAuthoritativeRead();
  const newerToken = newer.beginAuthoritativeRead();

  const olderAccepted = older.receiveAuthoritative(
    olderToken, [block("tuid-old", "expired")],
  );
  const child = acquireOutlineSession(title, []);
  const newerAccepted = newer.receiveAuthoritative(
    newerToken, [block("tuid-new", "newer response")],
  );
  const observed = {
    olderAccepted,
    newerAccepted,
    blocks: child.getSnapshot().blocks.map((node) => node.text),
  };

  child.release();
  newer.release();
  older.release();

  expect(observed).toEqual({
    olderAccepted: false,
    newerAccepted: true,
    blocks: ["newer response"],
  });
  expect(isOutlineSessionActive(title)).toBe(false);
});

it("an existing-session bootstrap cannot overwrite an unresolved local write", async () => {
  const title = rawTitleOf("Unbootstrapped relevant write");
  const delivered = deferred<DeliveryOutcome>();
  const session = acquireOutlineSession(title, null);
  session.applyLocal({
    id: ticketIdOf("unresolved-create"), scope: ["page", title],
    settled: Promise.resolve({ status: "persisted", pending: 1 }),
    delivered: delivered.promise,
  }, [{
    op: "create", uid: uidOf("tuid-local"), page_title: title,
    parent_uid: null, order_idx: orderIdxOf(0), text: "local write",
  }]);

  const child = acquireOutlineSession(title, [block("tuid-stale", "stale bootstrap")]);
  const observed = child.getSnapshot();

  delivered.resolve({ status: "delivered" });
  await delivered.promise;
  await Promise.resolve();
  child.release();
  session.release();

  expect(observed).toMatchObject({ tree: "unread", blocks: [] });
  expect(isOutlineSessionActive(title)).toBe(false);
});

it("a genuine later bootstrap preserves monotonic manual request ids", () => {
  const title = rawTitleOf("Bootstrap request identity");
  const first = acquireOutlineSession(title, null);
  const cancelled = first.beginAuthoritativeRead();
  first.cancelAuthoritativeRead(cancelled);
  const bootstrapped = acquireOutlineSession(
    title, [block("server", "genuine bootstrap")],
  );
  const next = bootstrapped.beginAuthoritativeRead();
  const observed = {
    text: bootstrapped.getSnapshot().blocks[0]?.text,
    cancelledRequestId: cancelled.requestId,
    nextRequestId: next.requestId,
  };

  bootstrapped.cancelAuthoritativeRead(next);
  bootstrapped.release();
  first.release();

  expect(observed.text).toBe("genuine bootstrap");
  expect(observed.nextRequestId).toBeGreaterThan(observed.cancelledRequestId);
  expect(isOutlineSessionActive(title)).toBe(false);
});

it("an automatic read expires an older manual reservation", async () => {
  const session = acquireOutlineSession(
    rawTitleOf("Automatic supersession"), [block("tuid-u1", "old")],
  );
  const oldToken = session.beginAuthoritativeRead();
  await session.requestAuthoritative(async () => [block("tuid-u1", "automatic")]);
  session.release();

  expect(isOutlineSessionActive(rawTitleOf("Automatic supersession"))).toBe(false);
  const fresh = acquireOutlineSession(
    rawTitleOf("Automatic supersession"), [block("tuid-u1", "fresh bootstrap")],
  );
  session.receiveAuthoritative(oldToken, [block("tuid-u1", "late old")]);
  session.cancelAuthoritativeRead(oldToken);
  expect(fresh.getSnapshot().blocks[0].text).toBe("fresh bootstrap");
  fresh.release();
});

it("routes a cross-page ticket to source and fallback target but not another title", async () => {
  const source = acquireOutlineSession(rawTitleOf("Source"), [block("tuid-s", "old source")]);
  const target = acquireOutlineSession(rawTitleOf("Target"), [block("tuid-t", "old target")]);
  const other = acquireOutlineSession(rawTitleOf("Other"), [block("tuid-o", "old other")]);
  const loadSource = vi.fn(async () => [block("tuid-s", "new source")]);
  const loadTarget = vi.fn(async () => [block("tuid-t", "new target")]);
  const removeSourceLoader = source.setAuthoritativeLoader("editable", loadSource);
  const removeTargetLoader = target.setAuthoritativeLoader("editable", loadTarget);
  const settled = deferred<WriteOutcome>();
  const delivered = deferred<DeliveryOutcome>();
  trackActiveOutlineWrite({
    id: ticketIdOf("cross-page"), scope: ["page", "Source", "Target"],
    settled: settled.promise, delivered: delivered.promise,
  }, []);
  const sourceToken = source.beginAuthoritativeRead();
  const targetToken = target.beginAuthoritativeRead();
  const otherToken = other.beginAuthoritativeRead();

  source.receiveAuthoritative(sourceToken, [block("tuid-s", "new source")]);
  target.receiveAuthoritative(targetToken, [block("tuid-t", "new target")]);
  other.receiveAuthoritative(otherToken, [block("tuid-o", "new other")]);

  expect(source.getSnapshot().blocks[0].text).toBe("old source");
  expect(target.getSnapshot().blocks[0].text).toBe("old target");
  expect(other.getSnapshot().blocks[0].text).toBe("new other");

  settled.resolve({ status: "persisted", pending: 0 });
  delivered.resolve({ status: "delivered" });
  await settled.promise;
  await vi.waitFor(() => {
    expect(loadSource).toHaveBeenCalledTimes(1);
    expect(loadTarget).toHaveBeenCalledTimes(1);
  });

  expect(source.getSnapshot().blocks[0].text).toBe("new source");
  expect(target.getSnapshot().blocks[0].text).toBe("new target");
  removeSourceLoader();
  removeTargetLoader();
  source.release();
  target.release();
  other.release();
});

it("attaches an unresolved scoped ticket when its target session opens later", async () => {
  const delivered = deferred<DeliveryOutcome>();
  trackActiveOutlineWrite({
    id: ticketIdOf("move-to-closed-target"), scope: ["page", "Source", "Late target"],
    settled: Promise.resolve({ status: "persisted", pending: 1 }),
    delivered: delivered.promise,
  }, []);

  const target = acquireOutlineSession(
    rawTitleOf("Late target"), [block("tuid-u1", "opened optimistic target")],
  );
  const loadTarget = vi.fn(async () => [block("tuid-u1", "post-delivery target")]);
  const removeLoader = target.setAuthoritativeLoader("editable", loadTarget);
  const staleToken = target.beginAuthoritativeRead();
  target.receiveAuthoritative(staleToken, [block("tuid-u1", "pre-POST target")]);

  expect(target.getSnapshot().blocks[0].text).toBe("opened optimistic target");
  expect(loadTarget).not.toHaveBeenCalled();

  delivered.resolve({ status: "delivered" });
  await vi.waitFor(() => expect(loadTarget).toHaveBeenCalledTimes(1));
  await vi.waitFor(() => {
    expect(target.getSnapshot().blocks[0].text).toBe("post-delivery target");
  });

  removeLoader();
  target.release();
});

it("waits for active session loaders at the outline repair boundary", async () => {
  const response = deferred<ReturnType<typeof block>[]>();
  const session = acquireOutlineSession(
    rawTitleOf("Outline repair"), [block("tuid-u1", "optimistic")],
  );
  const load = vi.fn(() => response.promise);
  const removeLoader = session.setAuthoritativeLoader("editable", load);

  const repairing = repairActiveOutlineSessions();
  let repaired = false;
  void repairing.then(() => { repaired = true; });
  await Promise.resolve();
  expect(load).toHaveBeenCalledTimes(1);
  expect(repaired).toBe(false);

  response.resolve([block("tuid-u1", "authoritative")]);
  await repairing;
  expect(session.getSnapshot().blocks[0].text).toBe("authoritative");

  removeLoader();
  session.release();
});

it("outline repair supersedes and awaits an existing automatic read", async () => {
  const stale = deferred<ReturnType<typeof block>[]>();
  const forced = deferred<ReturnType<typeof block>[]>();
  const session = acquireOutlineSession(
    rawTitleOf("Forced after existing"), [block("tuid-u1", "optimistic")],
  );
  const loadForced = vi.fn(() => forced.promise);
  const removeLoader = session.setAuthoritativeLoader("editable", loadForced);
  const existing = session.requestAuthoritative(() => stale.promise);

  const repairing = repairActiveOutlineSessions();
  let repaired = false;
  void repairing.then(() => { repaired = true; });
  stale.resolve([block("tuid-u1", "stale existing")]);
  await existing;
  await Promise.resolve();

  expect(repaired).toBe(false);
  expect(session.getSnapshot().blocks[0].text).toBe("optimistic");
  await vi.waitFor(() => expect(loadForced).toHaveBeenCalledTimes(1));

  forced.resolve([block("tuid-u1", "forced authoritative")]);
  await repairing;
  expect(session.getSnapshot().blocks[0].text).toBe("forced authoritative");
  removeLoader();
  session.release();
});

it("outline repair adopts server state and reapplies a wholly later ticket", async () => {
  const rejected = deferred<DeliveryOutcome>();
  const later = deferred<DeliveryOutcome>();
  const session = acquireOutlineSession(rawTitleOf("Repair rebase"), [
    block("tuid-u1", "old"), block("tuid-u2", "old other", { order_idx: orderIdxOf(1) }),
  ]);
  session.applyLocal({
    id: ticketIdOf("rejected"), scope: ["page", "Repair rebase"],
    settled: Promise.resolve({ status: "persisted", pending: 2 }),
    delivered: rejected.promise,
  }, [{ op: "update_text", uid: uidOf("tuid-u2"), text: "rejected local" }]);
  session.applyLocal({
    id: ticketIdOf("later"), scope: ["page", "Repair rebase"],
    settled: Promise.resolve({ status: "persisted", pending: 2 }),
    delivered: later.promise,
  }, [{ op: "update_text", uid: uidOf("tuid-u1"), text: "later local" }]);
  const load = vi.fn(async () => load.mock.calls.length === 1 ? [
    block("tuid-u1", "server before later"),
    block("tuid-u2", "server repaired", { order_idx: orderIdxOf(1) }),
  ] : [
    block("tuid-u1", "later local"),
    block("tuid-u2", "server repaired", { order_idx: orderIdxOf(1) }),
  ]);
  const removeLoader = session.setAuthoritativeLoader("editable", load);

  rejected.resolve({ status: "failed", error: new Error("rejected") });
  await rejected.promise;
  await Promise.resolve();
  await repairActiveOutlineSessions();

  expect(session.getSnapshot().blocks.map((node) => node.text)).toEqual([
    "later local", "server repaired",
  ]);
  expect(load).toHaveBeenCalledTimes(1);

  later.resolve({ status: "delivered" });
  await vi.waitFor(() => expect(load).toHaveBeenCalledTimes(2));
  removeLoader();
  session.release();
});

it("asks for authority when a remote batch moves a block off the page and back", () => {
  const title = rawTitleOf("Remote off and back");
  const session = acquireOutlineSession(title, [
    block("tuid-x1", "X", { order_idx: orderIdxOf(0) }),
  ]);
  try {
    const move = (pageTitle: RawTitle) => ({
      op: "move" as const, uid: uidOf("tuid-x1"), parent_uid: null,
      order_idx: orderIdxOf(0), page_title: pageTitle,
    });
    const load = vi.fn(async () => [block("tuid-x1", "X")]);
    session.setAuthoritativeLoader("editable", load);
    const batch = (...titles: RawTitle[]) => ({
      client_id: clientIdOf("remote"), ts: 1, ops: titles.map(move),
    });
    hearOutlineBatch(batch(title));
    expect(load).not.toHaveBeenCalled();
    hearOutlineBatch(batch(rawTitleOf("Elsewhere"), title));
    expect(load).toHaveBeenCalledTimes(1);
  } finally {
    session.release();
  }
});

it("outline repair rejects when an active session has no loader", async () => {
  const session = acquireOutlineSession(
    rawTitleOf("Missing repair loader"), [block("tuid-u1", "optimistic")],
  );
  try {
    await expect(repairActiveOutlineSessions()).rejects.toThrow(
      /authoritative loader.*Missing repair loader/i,
    );
  } finally {
    session.release();
  }
});

it("shows another device's edit as the server stored it, without a read", () => {
  // The device sent "see [[AI]] x", not having seen the page renamed.
  const title = rawTitleOf("Another device's edit");
  const outline = acquireOutlineSession(
    title, [block("tuid-u1", "see [[Cognition]]")]);
  const read = vi.fn(() => new Promise<BlockNode[]>(() => undefined));
  outline.setAuthoritativeLoader("editable", read);

  hearOutlineBatch({ client_id: clientIdOf("remote"), ts: 1,
    ops: [update("see [[Cognition]] x")] });

  const shown = outline.getSnapshot().blocks;
  expect(shown[0].text).toBe("see [[Cognition]] x");
  expect(read).not.toHaveBeenCalled();
  // so that is the text an edit made here says it replaces
  expect(stampBaseTextHashes(shown, canonicalTitleOf("Another device's edit"),
                             [update("see [[Cognition]] x y")])[0])
    .toMatchObject({ base_text_hash: sha256Hex("see [[Cognition]] x") });
  outline.release();
});

it("keeps repair pending when a remote revision advances during its GET", async () => {
  const stale = deferred<ReturnType<typeof block>[]>();
  const fresh = deferred<ReturnType<typeof block>[]>();
  const responses = [stale.promise, fresh.promise];
  const session = acquireOutlineSession(
    rawTitleOf("Repair remote advance"), [block("tuid-u1", "before repair")],
  );
  const load = vi.fn(() => responses.shift()!);
  const removeLoader = session.setAuthoritativeLoader("editable", load);
  const repairing = repairActiveOutlineSessions();
  try {
    await vi.waitFor(() => expect(load).toHaveBeenCalledTimes(1));
    hearOutlineBatch({
      client_id: clientIdOf("remote"), ts: 1, ops: [update("remote advance")],
    });

    stale.resolve([block("tuid-u1", "stale forced response")]);
    await Promise.resolve();
    await Promise.resolve();
    expect(session.getSnapshot().blocks[0].text).toBe("remote advance");
    await vi.waitFor(() => expect(load).toHaveBeenCalledTimes(2));

    let repaired = false;
    void repairing.then(() => { repaired = true; });
    await Promise.resolve();
    expect(repaired).toBe(false);
    fresh.resolve([block("tuid-u1", "fresh forced response")]);
    await repairing;
    expect(session.getSnapshot().blocks[0].text).toBe("fresh forced response");
  } finally {
    stale.resolve([block("tuid-u1", "cleanup stale")]);
    fresh.resolve([block("tuid-u1", "cleanup fresh")]);
    await repairing.catch(() => undefined);
    removeLoader();
    session.release();
  }
});

it("does not read a repaired page again for a batch heard while the repair "
   + "reads another", async () => {
  const first = acquireOutlineSession(
    rawTitleOf("Repaired first"), [block("tuid-u1", "old")]);
  const second = acquireOutlineSession(
    rawTitleOf("Repaired second"), [block("tuid-u2", "old")]);
  const slow = deferred<ReturnType<typeof block>[]>();
  const loadFirst = vi.fn(async () => [block("tuid-u1", "repaired")]);
  const removeLoaders = [
    first.setAuthoritativeLoader("editable", loadFirst),
    second.setAuthoritativeLoader("editable", () => slow.promise),
  ];
  const repairing = repairActiveOutlineSessions();
  await vi.waitFor(() =>
    expect(first.getSnapshot().blocks[0].text).toBe("repaired"));
  hearOutlineBatch({
    client_id: clientIdOf("remote"), ts: 1, ops: [update("theirs")] });
  slow.resolve([block("tuid-u2", "repaired")]);
  await repairing;
  expect(loadFirst).toHaveBeenCalledTimes(1);
  expect(first.getSnapshot().blocks[0].text).toBe("theirs");
  removeLoaders.forEach((remove) => { remove(); });
  first.release();
  second.release();
});

it("enrolls sessions acquired during a repair and ignores released newcomers", async () => {
  const firstResponse = deferred<ReturnType<typeof block>[]>();
  const secondResponse = deferred<ReturnType<typeof block>[]>();
  const first = acquireOutlineSession(rawTitleOf("Repair cohort first"), [
    block("tuid-u1", "first optimistic"),
  ]);
  const firstLoad = vi.fn(() => firstResponse.promise);
  const removeFirstLoader = first.setAuthoritativeLoader("editable", firstLoad);
  const repairing = repairActiveOutlineSessions();
  let second: ReturnType<typeof acquireOutlineSession> | undefined;
  let removeSecondLoader: (() => void) | undefined;
  try {
    await vi.waitFor(() => expect(firstLoad).toHaveBeenCalledTimes(1));
    second = acquireOutlineSession(rawTitleOf("Repair cohort second"), [
      block("tuid-u2", "second optimistic"),
    ]);
    const secondLoad = vi.fn(() => secondResponse.promise);
    removeSecondLoader = second.setAuthoritativeLoader("editable", secondLoad);
    const released = acquireOutlineSession(rawTitleOf("Repair cohort released"), [
      block("tuid-gone", "released immediately"),
    ]);
    released.release();

    firstResponse.resolve([block("tuid-u1", "first repaired")]);
    await vi.waitFor(() => expect(secondLoad).toHaveBeenCalledTimes(1));
    let repaired = false;
    void repairing.then(() => { repaired = true; });
    await Promise.resolve();
    expect(repaired).toBe(false);

    secondResponse.resolve([block("tuid-u2", "second repaired")]);
    await repairing;
    expect(first.getSnapshot().blocks[0].text).toBe("first repaired");
    expect(second.getSnapshot().blocks[0].text).toBe("second repaired");
    expect(isOutlineSessionActive(rawTitleOf("Repair cohort released"))).toBe(false);
  } finally {
    firstResponse.resolve([block("tuid-u1", "cleanup first")]);
    secondResponse.resolve([block("tuid-u2", "cleanup second")]);
    await repairing.catch(() => undefined);
    removeSecondLoader?.();
    second?.release();
    removeFirstLoader();
    first.release();
  }
});

it("reports a missing loader for a live session that joins a repair", async () => {
  const firstResponse = deferred<ReturnType<typeof block>[]>();
  const first = acquireOutlineSession(rawTitleOf("Repair loader first"), [
    block("tuid-u1", "first optimistic"),
  ]);
  const removeLoader = first.setAuthoritativeLoader(
    "editable", vi.fn(() => firstResponse.promise),
  );
  const repairing = repairActiveOutlineSessions();
  let missing: ReturnType<typeof acquireOutlineSession> | undefined;
  try {
    await Promise.resolve();
    missing = acquireOutlineSession(rawTitleOf("Repair loader late missing"), [
      block("tuid-u2", "late optimistic"),
    ]);
    firstResponse.resolve([block("tuid-u1", "first repaired")]);
    await expect(repairing).rejects.toThrow(
      /authoritative loader.*Repair loader late missing/i,
    );
  } finally {
    firstResponse.resolve([block("tuid-u1", "cleanup first")]);
    await repairing.catch(() => undefined);
    missing?.release();
    removeLoader();
    first.release();
  }
});

it("rebases a cross-page target subtree and later ticket in ticket order", async () => {
  const rejectedDelivery = deferred<DeliveryOutcome>();
  const moveDelivery = deferred<DeliveryOutcome>();
  const editDelivery = deferred<DeliveryOutcome>();
  const moved = block("tuid-moved", "moved", {
    children: [block("tuid-child", "child")],
  });
  const source = acquireOutlineSession(rawTitleOf("Replay source"), [
    block("source-root", "source", { children: [moved] }),
  ]);
  const target = acquireOutlineSession(rawTitleOf("Replay target"), [
    block("target-root", "target", { children: [] }),
  ]);
  source.applyLocal({
    id: ticketIdOf("rejected-before-move"), scope: ["page", "Replay source"],
    settled: Promise.resolve({ status: "persisted", pending: 3 }),
    delivered: rejectedDelivery.promise,
  }, [{ op: "update_text", uid: uidOf("source-root"), text: "rejected text" }]);

  const detached = removeSubtree(source.getSnapshot().blocks, uidOf("tuid-moved"));
  source.applyOptimistic(detached.tree);
  target.applyOptimistic(insertSubtree(
    target.getSnapshot().blocks, detached.node!, uidOf("target-root"), orderIdxOf(0),
  ));
  const move = {
    id: ticketIdOf("later-cross-page-move"),
    scope: ["page", "Replay source", "Replay target"],
    settled: Promise.resolve({ status: "persisted", pending: 3 }),
    delivered: moveDelivery.promise,
  } satisfies WriteTicket;
  const moveOps = [{
    op: "move" as const, uid: uidOf("tuid-moved"), parent_uid: uidOf("target-root"),
    order_idx: orderIdxOf(0), page_title: rawTitleOf("Replay target"),
  }];
  trackActiveOutlineWrite(move, moveOps);
  attachActiveOutlineWriteReplay(move, rawTitleOf("Replay target"), [{
    type: "insert-subtree", node: detached.node!,
    parentUid: uidOf("target-root"), orderIdx: orderIdxOf(0),
  }]);
  target.applyLocal({
    id: ticketIdOf("later-child-edit"), scope: ["page", "Replay target"],
    settled: Promise.resolve({ status: "persisted", pending: 3 }),
    delivered: editDelivery.promise,
  }, [{ op: "update_text", uid: uidOf("tuid-child"), text: "later child edit" }]);

  const removeSourceLoader = source.setAuthoritativeLoader("editable", async () => [
    block("source-root", "server repaired", { children: [moved] }),
  ]);
  const removeTargetLoader = target.setAuthoritativeLoader("editable", async () => [
    block("target-root", "target", { children: [] }),
  ]);
  try {
    rejectedDelivery.resolve({
      status: "failed", error: new Error("rejected before move"),
    });
    await rejectedDelivery.promise;
    await Promise.resolve();
    await repairActiveOutlineSessions();

    expect(source.getSnapshot().blocks[0].text).toBe("server repaired");
    expect(findNode(source.getSnapshot().blocks, uidOf("tuid-moved"))).toBeNull();
    expect(findNode(target.getSnapshot().blocks, uidOf("tuid-moved"))).toMatchObject({
      children: [expect.objectContaining({
        uid: "tuid-child", text: "later child edit",
      })],
    });
    expect(findNode(target.getSnapshot().blocks, uidOf("tuid-moved"))?.order_idx).toBe(0);
  } finally {
    removeSourceLoader();
    removeTargetLoader();
    moveDelivery.resolve({ status: "delivered" });
    editDelivery.resolve({ status: "delivered" });
    await Promise.all([moveDelivery.promise, editDelivery.promise]);
    await Promise.resolve();
    source.release();
    target.release();
  }
});

// applyLocal records the write's replay itself and then hands the
// same ticket to write tracking. Tracking must announce that write with the
// ops it just applied, never with an empty replay, or a repair rebase drops
// the local edit for any ticket the delivery registry has not pre-tracked.
it("rebases a local write tracked only through applyLocal", async () => {
  const delivered = deferred<DeliveryOutcome>();
  const session = acquireOutlineSession(rawTitleOf("Self-tracked replay"), [
    block("tuid-u1", "server"),
  ]);
  session.applyLocal({
    id: ticketIdOf("self-tracked"), scope: ["page", "Self-tracked replay"],
    settled: Promise.resolve({ status: "persisted", pending: 1 }),
    delivered: delivered.promise,
  }, [update("local edit")]);
  const removeLoader = session.setAuthoritativeLoader(
    "editable", async () => [block("tuid-u1", "server")],
  );
  try {
    await repairActiveOutlineSessions();

    expect(session.getSnapshot().blocks[0].text).toBe("local edit");
  } finally {
    removeLoader();
    delivered.resolve({ status: "delivered" });
    await delivered.promise;
    await Promise.resolve();
    session.release();
  }
});

/** Settle a write on `title` so its settlement effect asks the session for an
 * authoritative read — the production path that elects a registered loader. */
async function settleWriteOn(
  session: ReturnType<typeof acquireOutlineSession>,
  title: RawTitle,
  id: string,
): Promise<void> {
  const delivered = deferred<DeliveryOutcome>();
  session.applyLocal({
    id: ticketIdOf(id), scope: ["page", title],
    settled: Promise.resolve({ status: "persisted", pending: 1 }),
    delivered: delivered.promise,
  }, [update(`edit for ${id}`)]);
  delivered.resolve({ status: "delivered" });
  await delivered.promise;
  await Promise.resolve();
}

it("elects the page loader over an editable one whatever the mount order", async () => {
  const title = rawTitleOf("Loader precedence");
  const pageLoad = vi.fn(async () => [block("tuid-u1", "page loader")]);
  const editableLoad = vi.fn(async () => [block("tuid-u1", "editable loader")]);
  const first = acquireOutlineSession(title, [block("tuid-u1", "old")]);
  const second = acquireOutlineSession(title, null);
  const removePage = first.setAuthoritativeLoader("page", pageLoad);
  // Registered last, so "last mounted wins" would have elected this one.
  const removeEditable = second.setAuthoritativeLoader(
    "editable", editableLoad,
  );

  await settleWriteOn(first, title, "precedence-write");

  await vi.waitFor(() => expect(pageLoad).toHaveBeenCalledTimes(1));
  expect(editableLoad).not.toHaveBeenCalled();
  await vi.waitFor(() => {
    expect(first.getSnapshot().blocks[0].text).toBe("page loader");
  });
  removeEditable();
  removePage();
  second.release();
  first.release();
});

it("falls back through day to editable as higher-precedence loaders go away", async () => {
  const title = rawTitleOf("Loader fallback");
  const dayLoad = vi.fn(async () => [block("tuid-u1", "day loader")]);
  const editableLoad = vi.fn(async () => [block("tuid-u1", "editable loader")]);
  const session = acquireOutlineSession(title, [block("tuid-u1", "old")]);
  const removeDay = session.setAuthoritativeLoader("day", dayLoad);
  // Registered after the day loader, so registration order would elect it.
  const removeEditable = session.setAuthoritativeLoader(
    "editable", editableLoad,
  );

  await settleWriteOn(session, title, "fallback-day");
  await vi.waitFor(() => expect(dayLoad).toHaveBeenCalledTimes(1));
  expect(editableLoad).not.toHaveBeenCalled();

  removeDay();
  await settleWriteOn(session, title, "fallback-editable");

  await vi.waitFor(() => expect(editableLoad).toHaveBeenCalledTimes(1));
  await vi.waitFor(() => {
    expect(session.getSnapshot().blocks[0].text).toBe("editable loader");
  });
  removeEditable();
  session.release();
});

it("elects the newest loader of the winning kind", async () => {
  const title = rawTitleOf("Loader same kind");
  const older = vi.fn(async () => [block("tuid-u1", "older page")]);
  const newer = vi.fn(async () => [block("tuid-u1", "newer page")]);
  const session = acquireOutlineSession(title, [block("tuid-u1", "old")]);
  const removeOlder = session.setAuthoritativeLoader("page", older);
  const removeNewer = session.setAuthoritativeLoader("page", newer);

  await settleWriteOn(session, title, "same-kind-write");

  await vi.waitFor(() => expect(newer).toHaveBeenCalledTimes(1));
  expect(older).not.toHaveBeenCalled();
  removeNewer();
  removeOlder();
  session.release();
});

it("repairs through the elected loader, not the last one registered", async () => {
  const title = rawTitleOf("Repair precedence");
  const pageLoad = vi.fn(async () => [block("tuid-u1", "page repaired")]);
  const editableLoad = vi.fn(async () => [block("tuid-u1", "editable repaired")]);
  const session = acquireOutlineSession(title, [block("tuid-u1", "optimistic")]);
  const removePage = session.setAuthoritativeLoader("page", pageLoad);
  const removeEditable = session.setAuthoritativeLoader(
    "editable", editableLoad,
  );
  try {
    await repairActiveOutlineSessions();

    expect(pageLoad).toHaveBeenCalledTimes(1);
    expect(editableLoad).not.toHaveBeenCalled();
    expect(session.getSnapshot().blocks[0].text).toBe("page repaired");
  } finally {
    removeEditable();
    removePage();
    session.release();
  }
});

it("lets nobody edit a page until its tree is read", () => {
  const title = rawTitleOf("Unread lease");
  const handle = acquireOutlineSession(title, null);
  const first = handle.claimEditor(Symbol("first"));
  const second = handle.claimEditor(Symbol("second"));
  const seen: string[] = [];
  first.subscribe(() => {
    seen.push(handle.getSnapshot().blocks[0]?.text ?? "nothing");
  });
  expect(first.granted).toBe(false);
  expect(isOutlineEditorActive(title)).toBe(false);

  const token = handle.beginAuthoritativeRead();
  handle.receiveAuthoritative(token, [block("tuid-u1", "read")]);

  expect(first.granted).toBe(true);
  expect(second.granted).toBe(false);
  expect(seen).toEqual(["read"]);
  handle.release();
});

it("a claim handed on before the page is read waits for it too", () => {
  const handle = acquireOutlineSession(rawTitleOf("Unread handover"), null);
  const first = handle.claimEditor(Symbol("first"));
  const second = handle.claimEditor(Symbol("second"));
  first.release();
  expect(second.granted).toBe(false);
  const token = handle.beginAuthoritativeRead();
  handle.receiveAuthoritative(token, []);
  expect(second.granted).toBe(true);
  handle.release();
});

it("does not take an unread session's own empty snapshot for the page", () => {
  const title = rawTitleOf("Unread snapshot");
  const parent = acquireOutlineSession(title, null);
  const child = acquireOutlineSession(title, parent.getSnapshot().blocks);
  const lease = child.claimEditor(Symbol("child"));
  expect(lease.granted).toBe(false);

  const other = acquireOutlineSession(title, [block("tuid-u1", "the page")]);
  expect(lease.granted).toBe(true);
  expect(child.getSnapshot().blocks[0].text).toBe("the page");
  other.release();
  child.release();
  parent.release();
});

/** An outline of `title` as useOutline mounts one, with an edit waiting. */
function editedOutline(title: RawTitle, id: string) {
  const delivery = deferred<DeliveryOutcome>();
  const outline = acquireOutlineSession(title, [block("tuid-u1", "old")]);
  outline.setAuthoritativeLoader("editable", () => new Promise(() => undefined));
  outline.applyLocal({
    id: ticketIdOf(id), scope: ["page", title],
    settled: Promise.resolve<WriteOutcome>({ status: "persisted", pending: 1 }),
    delivered: delivery.promise,
  }, [update("edited")]);
  return { outline, deliver: async () => {
    delivery.resolve({ status: "delivered" });
    await delivery.promise;
  } };
}

it("reads a page left from the replica, and one whose outline is open from "
   + "the server", async () => {
  const title = rawTitleOf("Left page");
  const { outline, deliver } = editedOutline(title, "left-page");
  await Promise.resolve();
  expect(outline.readSource()).toBe("server");
  outline.release();

  // Undo and the lists still plan from the tree as it was left.
  const peeked = peekOutlineSession(title);
  expect(peeked?.getSnapshot().blocks[0].text).toBe("edited");
  peeked?.release();

  const again = acquireOutlineSession(title, null);
  expect(again.readSource()).toBe("replica");
  const lease = again.claimEditor(Symbol("again"));
  expect(lease.granted).toBe(false);
  const token = again.beginAuthoritativeRead("replica");
  again.receiveAuthoritative(token, [block("tuid-u1", "as the replica has it")]);
  expect(again.getSnapshot()).toMatchObject({
    tree: "current", blocks: [{ text: "as the replica has it" }],
  });
  expect(lease.granted).toBe(true);
  again.release();
  await deliver();
});

it("counts a page as left while its outline is away, though its view still "
   + "holds it and it is read again", async () => {
  const title = rawTitleOf("Errored page");
  const view = acquireOutlineSession(title, null);
  view.setAuthoritativeLoader("page", async () => [block("tuid-u1", "read")]);
  const outline = acquireOutlineSession(title, [block("tuid-u1", "old")]);
  outline.setAuthoritativeLoader("editable", () => new Promise(() => undefined));
  expect(view.getSnapshot().tree).toBe("current");
  outline.release();
  expect(view.getSnapshot().tree).toBe("behind");
  const published = vi.fn();
  view.subscribe(published);
  await view.requestAuthoritative();
  expect(view.getSnapshot()).toMatchObject({
    tree: "behind", blocks: [{ text: "read" }],
  });
  expect(published).toHaveBeenCalledTimes(1);
  view.release();
});

it("leaves a page on screen to be edited when an offline repair finds none of "
   + "its blocks, and reads it later", async () => {
  const title = rawTitleOf("Repaired offline");
  const { outline, deliver } = editedOutline(title, "repaired-offline");
  await Promise.resolve();
  const lease = outline.claimEditor(Symbol("outline"));
  let offline = true;
  outline.setAuthoritativeLoader("editable", async (_source, onBehind) => {
    if (!offline) {
      return [block("tuid-u1", "edited"), block("tuid-u2", "from elsewhere")];
    }
    onBehind("offline");
    return [];
  });
  const withdrawn = vi.fn();
  lease.subscribe(withdrawn);
  await repairActiveOutlineSessions();
  expect(outline.getSnapshot()).toMatchObject({
    tree: "current", blocks: [{ text: "edited" }] });
  expect(outline.mayTakeTemplate()).toBe(false);

  offline = false;
  await deliver();
  await vi.waitFor(() => {
    expect(outline.getSnapshot().blocks).toMatchObject([
      { text: "edited" }, { text: "from elsewhere" }]);
  });
  expect(lease.granted).toBe(true);
  expect(withdrawn).not.toHaveBeenCalled();
  outline.release();
});

it("tries a repaired page again that the replica had without its blocks",
   async () => {
     vi.useFakeTimers();
     const title = rawTitleOf("Repaired out of reach");
     const theirs = block("tuid-u2", "from elsewhere");
     const outline =
       acquireOutlineSession(title, [block("tuid-u1", "old"), theirs]);
     const stored = deferred<WriteOutcome>();
     const answer = deferred<undefined>();
     let reached = false;
     outline.setAuthoritativeLoader("editable", async (_source, onBehind) => {
       if (reached) return [theirs, block("tuid-u3", "later")];
       await answer.promise;
       onBehind("offline");
       return [];
     });
     outline.applyLocal({
       id: ticketIdOf("out-of-reach"), scope: ["page", title],
       settled: stored.promise, delivered: new Promise(() => undefined),
     }, [{ op: "delete", uid: uidOf("tuid-u1") }]);
     const repaired = repairActiveOutlineSessions();
     await vi.advanceTimersByTimeAsync(0);
     stored.resolve({ status: "persisted", pending: 1 });
     answer.resolve(undefined);
     await repaired;
     expect(outline.getSnapshot()).toMatchObject({
       tree: "current", blocks: [{ text: "from elsewhere" }] });

     reached = true;
     await vi.advanceTimersByTimeAsync(1_000);
     expect(outline.getSnapshot()).toMatchObject({
       tree: "current", blocks: [{ text: "from elsewhere" }, { text: "later" }] });
     outline.release();
     vi.useRealTimers();
   });

it("tries a page again that a repair found no blocks of before it was shown",
   async () => {
     vi.useFakeTimers();
     const title = rawTitleOf("Unread out of reach");
     const outline = acquireOutlineSession(title, null);
     let reached = false;
     outline.setAuthoritativeLoader("editable", async (_source, onBehind) => {
       if (reached) return [block("tuid-u1", "from elsewhere")];
       onBehind("offline");
       return [];
     });
     const made: BlockOp = { op: "create", uid: uidOf("tuid-u1"),
       page_title: title, parent_uid: null, order_idx: orderIdxOf(0),
       text: "from elsewhere" };
     hearOutlineBatch({
       client_id: clientIdOf("elsewhere"), ts: 1, ops: [made] });
     outline.applyLocal({
       id: ticketIdOf("unread-out-of-reach"), scope: ["page", title],
       settled: Promise.resolve({ status: "persisted", pending: 1 }),
       delivered: new Promise(() => undefined),
     }, [{ op: "delete", uid: uidOf("tuid-gone") }]);
     await repairActiveOutlineSessions();
     expect(outline.getSnapshot().tree).toBe("unread");

     reached = true;
     await vi.advanceTimersByTimeAsync(1_000);
     expect(outline.getSnapshot()).toMatchObject({
       tree: "current", blocks: [{ text: "from elsewhere" }] });
     outline.release();
     vi.useRealTimers();
   });

it("keeps a tree up to date while another outline of it is open", () => {
  const title = rawTitleOf("Two outlines");
  const page = acquireOutlineSession(title, [block("tuid-u1", "old")]);
  page.setAuthoritativeLoader("editable", () => new Promise(() => undefined));
  const panel = acquireOutlineSession(title, null);
  panel.setAuthoritativeLoader("editable", () => new Promise(() => undefined));
  page.release();
  expect(panel.getSnapshot().tree).toBe("current");
  panel.release();
});

it("runs a read put off until the writes settle, even if they have", async () => {
  const handle = acquireOutlineSession(rawTitleOf("Settled already"), null);
  const read = vi.fn();
  handle.putOff("answerable", read, false);
  await Promise.resolve();
  expect(read).toHaveBeenCalledTimes(1);
  const cancelled = vi.fn();
  handle.putOff("answerable", cancelled, false)();
  handle.putOff("answerable", cancelled, false);
  handle.release();
  await Promise.resolve();
  expect(cancelled).not.toHaveBeenCalled();
});

it("reads a page again when a batch came during a request that read it, "
  + "though no view was left to hear it", async () => {
  const title = rawTitleOf("Left while reading");
  const left = acquireOutlineSession(title, null);
  const own = deferred<BlockNode[]>();
  left.setAuthoritativeLoader("page", () => own.promise);
  void left.requestAuthoritative();
  left.release();

  const reads = captureActiveOutlineReads();
  hearOutlineBatch({ client_id: clientIdOf("other"), ts: 1, ops: [{
    op: "update_text", uid: uidOf("tuid-u1"), text: "new",
  }] });
  const day = acquireOutlineSession(title, null);
  const load = vi.fn(async () => [block("tuid-u1", "new")]);
  day.setAuthoritativeLoader("day", load);
  reads.receive(title, [block("tuid-u1", "old")], () => day, load);
  own.resolve([block("tuid-u1", "old")]);
  await vi.waitFor(() => {
    expect(day.getSnapshot().blocks[0]?.text).toBe("new");
  });
  reads.release();
  day.release();
});

it("keeps a page current for the outline about to mount when a read of its "
  + "own answers first", async () => {
  const view = acquireOutlineSession(rawTitleOf("Read again at once"), null);
  view.setAuthoritativeLoader("page", async () => [block("tuid-u1", "new")]);
  const token = view.beginAuthoritativeRead();
  hearOutlineBatch({ client_id: clientIdOf("other"), ts: 1, ops: [{
    op: "update_text", uid: uidOf("tuid-u1"), text: "new",
  }] });
  view.receiveAuthoritative(token, [block("tuid-u1", "old")]);
  expect(view.getSnapshot()).toMatchObject(
    { tree: "current", blocks: [{ text: "old" }] });
  await vi.waitFor(() => expect(view.getSnapshot()).toMatchObject(
    { tree: "current", blocks: [{ text: "new" }] }));
  view.release();
});

it("runs a read put off until the replica catches up once, if still wanted",
   async () => {
     const title = rawTitleOf("Caught up");
     const delivered = deferred<DeliveryOutcome>();
     const handle = acquireOutlineSession(title, null);
     trackActiveOutlineWrite({
       id: ticketIdOf("caught-up"), scope: ["page", title],
       settled: Promise.resolve({ status: "persisted", pending: 1 }),
       delivered: delivered.promise,
     }, []);
     const caughtUp = deferred<void>();
     const [read, cancelled] = [vi.fn(), vi.fn()];
     handle.putOff("answerable", read, caughtUp.promise);
     handle.putOff("answerable", cancelled, caughtUp.promise)();
     await Promise.resolve();
     expect(read).not.toHaveBeenCalled();
     caughtUp.resolve(undefined);
     await caughtUp.promise;
     expect(read).toHaveBeenCalledTimes(1);
     delivered.resolve({ status: "delivered" });
     await vi.waitFor(() =>
       expect(handle.readSource()).toBe("server"));
     expect(read).toHaveBeenCalledTimes(1);
     expect(cancelled).not.toHaveBeenCalled();
     handle.release();
   });

it("says why its own read failed until one is asked for again", async () => {
  const handle = acquireOutlineSession(rawTitleOf("Failed own read"), null);
  const load = vi.fn(async () => {
    if (load.mock.calls.length === 1) throw new Error("down");
    return [block("tuid-u1", "read")];
  });
  handle.setAuthoritativeLoader("editable", load);
  await vi.waitFor(() => {
    expect(handle.getSnapshot().readError).toBe("Error: down");
  });
  expect(load).toHaveBeenCalledTimes(1);

  // Asked for again, it is loading, even while it has to wait for a write.
  const settled = deferred<WriteOutcome>();
  const delivered = deferred<DeliveryOutcome>();
  trackActiveOutlineWrite({
    id: ticketIdOf("failed-own-read"), scope: ["page", "Failed own read"],
    settled: settled.promise, delivered: delivered.promise,
  }, []);
  await handle.requestAuthoritative();
  expect(handle.getSnapshot()).toMatchObject({ tree: "unread", readError: null });
  expect(load).toHaveBeenCalledTimes(1);

  settled.resolve({ status: "persisted", pending: 1 });
  await vi.waitFor(() => {
    expect(handle.getSnapshot()).toMatchObject({
      tree: "current", readError: null, blocks: [{ text: "read" }],
    });
  });
  expect(load).toHaveBeenLastCalledWith("replica", expect.any(Function));
  handle.release();
  delivered.resolve({ status: "delivered" });
  await delivered.promise;
});

it("drops the failure of its own read once another read shows the page",
   async () => {
     const handle = acquireOutlineSession(rawTitleOf("Failed then read"), null);
     handle.setAuthoritativeLoader("editable", () =>
       Promise.reject(new Error("down")));
     await vi.waitFor(() => {
       expect(handle.getSnapshot().readError).toBe("Error: down");
     });
     handle.receiveAuthoritative(handle.beginAuthoritativeRead(), []);
     expect(handle.getSnapshot().readError).toBeNull();
     handle.release();
   });

it("counts a page as left when its view goes before its outline mounts, and "
   + "when a read outlives its every view", async () => {
  const title = rawTitleOf("Closed early");
  const { outline, deliver } = editedOutline(title, "closed-early");
  await Promise.resolve();
  outline.release();
  const view = acquireOutlineSession(title, null);
  const read = view.beginAuthoritativeRead("replica");
  view.receiveAuthoritative(read, [block("tuid-u1", "edited")]);
  expect(view.getSnapshot().tree).toBe("current");
  const outlived = view.beginAuthoritativeRead("replica");
  view.release();
  const again = acquireOutlineSession(title, null);
  expect(again.getSnapshot().tree).toBe("behind");
  again.release();
  view.receiveAuthoritative(outlived, [block("tuid-u1", "edited")]);
  const last = acquireOutlineSession(title, null);
  expect(last.getSnapshot().tree).toBe("behind");
  last.release();
  await deliver();
});

it("reads a page again when a write to it settled during a request that read "
   + "it before it had a session", async () => {
  const title = rawTitleOf("Settled meanwhile");
  const delivered = deferred<DeliveryOutcome>();
  trackActiveOutlineWrite({
    id: ticketIdOf("settled-meanwhile"), scope: ["page", title],
    settled: Promise.resolve({ status: "persisted", pending: 1 }),
    delivered: delivered.promise,
  }, [update("ticked")]);
  const reads = captureActiveOutlineReads();
  delivered.resolve({ status: "delivered" });
  await delivered.promise;
  await Promise.resolve();
  let handle!: ReturnType<typeof acquireOutlineSession>;
  const load = vi.fn(async () => [block("tuid-u1", "ticked")]);
  reads.receive(title, [block("tuid-u1", "old")],
                () => (handle = acquireOutlineSession(title, null)), load);
  reads.release();
  expect(handle.getSnapshot().tree).toBe("unread");
  await vi.waitFor(() => {
    expect(handle.getSnapshot().blocks[0]?.text).toBe("ticked");
  });
  expect(load).toHaveBeenCalledExactlyOnceWith("server", expect.any(Function));
  handle.release();
});

it("peeks at a session only once it holds its page", () => {
  const title = rawTitleOf("Unread peek");
  const handle = acquireOutlineSession(title, null);
  expect(peekOutlineSession(title)).toBeNull();
  const token = handle.beginAuthoritativeRead();
  handle.receiveAuthoritative(token, []);
  const peeked = peekOutlineSession(title);
  expect(peeked).not.toBeNull();
  peeked?.release();
  handle.release();
});

it("peekOutlineSession returns a handle only for live sessions", () => {
  expect(peekOutlineSession(rawTitleOf("Peek Test"))).toBeNull();
  const handle = acquireOutlineSession(rawTitleOf("Peek Test"), []);
  const peeked = peekOutlineSession(rawTitleOf("Peek Test"));
  expect(peeked).not.toBeNull();
  expect(peeked!.getSnapshot()).toEqual(handle.getSnapshot());
  peeked!.release();
  handle.release();
  expect(peekOutlineSession(rawTitleOf("Peek Test"))).toBeNull(); // released -> evicted
});

describe("a write an earlier page load left", () => {
  let ends: ((outcome: DeliveryOutcome) => void)[] = [];
  let n = 0;
  const leave = (...ops: BlockOp[]) => {
    const delivered = deferred<DeliveryOutcome>();
    ends.push(delivered.resolve);
    trackLeftoverWrite({
      id: ticketIdOf(`left-${n++}`), scope: [],
      settled: Promise.resolve({ status: "persisted", pending: 1 }),
      delivered: delivered.promise,
    }, ops);
    return async () => {
      delivered.resolve({ status: "delivered" });
      await delivered.promise;
      await Promise.resolve();
    };
  };
  const remove: BlockOp = { op: "delete", uid: uidOf("tuid-gone") };
  const OLD = [block("tuid-u1", "old"), block("tuid-gone", "gone")];
  const NEW = [block("tuid-u1", "old")];
  /** The server has none of it, the replica all. */
  const loader = () => vi.fn(async (source: string) =>
    source === "replica" ? NEW : OLD);

  afterEach(async () => {
    for (const end of ends) end({ status: "delivered" });
    ends = [];
    await Promise.resolve();
  });

  it("is on the pages its ops name, before they are read", () => {
    leave({ ...update("typed"), page_title: rawTitleOf("Left here") });
    const here = acquireOutlineSession(rawTitleOf("Left here"), null);
    const elsewhere = acquireOutlineSession(rawTitleOf("Not left"), null);
    expect(here.readSource()).toBe("replica");
    expect(elsewhere.readSource()).toBe("server");
    here.release();
    elsewhere.release();
  });

  it("that names no page is found in the server's answer", async () => {
    leave(remove);
    const handle = acquireOutlineSession(rawTitleOf("Left delete"), null);
    const load = loader();
    handle.setAuthoritativeLoader("editable", load);
    await vi.waitFor(() => expect(handle.getSnapshot())
      .toMatchObject({ tree: "current", blocks: NEW }));
    expect(load.mock.calls.map(([source]) => source))
      .toEqual(["server", "replica"]);
    handle.release();
  });

  it("is read onto a page that is on screen when it is told of", async () => {
    const handle = acquireOutlineSession(rawTitleOf("Left late"), OLD);
    handle.setAuthoritativeLoader("editable", loader());
    leave(remove);
    await vi.waitFor(() =>
      expect(handle.getSnapshot().blocks).toEqual(NEW));
    handle.release();
  });

  it("is on the page whose line it moved, though that was deleted here since",
    async () => {
      const title = rawTitleOf("Left moved");
      const parent = { ...block("tuid-u1", "old"),
                       children: [block("tuid-gone", "gone")] };
      const kept = { ...block("tuid-u2", "kept"), order_idx: orderIdxOf(1) };
      const handle = acquireOutlineSession(title, [parent, kept]);
      const shifted = [{ ...kept, order_idx: orderIdxOf(2) }];
      handle.setAuthoritativeLoader("editable", async (source) =>
        source === "replica" ? shifted : [parent, kept]);
      const delivered = deferred<DeliveryOutcome>();
      ends.push(delivered.resolve);
      handle.applyLocal({
        id: ticketIdOf("deleted-here"), scope: ["page", title],
        settled: Promise.resolve({ status: "persisted", pending: 2 }),
        delivered: delivered.promise,
      }, [{ op: "delete", uid: parent.uid }]);
      leave({ op: "move", uid: uidOf("tuid-gone"), parent_uid: null,
              order_idx: orderIdxOf(0) });
      await vi.waitFor(() =>
        expect(handle.getSnapshot().blocks).toEqual(shifted));
      handle.release();
    });

  it("brings the later ones to the blocks it made", () => {
    const title = rawTitleOf("Left chain");
    leave({ op: "create", uid: uidOf("tuid-made"), page_title: title,
            parent_uid: null, order_idx: orderIdxOf(0), text: "" });
    const last = leave({ op: "delete", uid: uidOf("tuid-made") });
    const handle = acquireOutlineSession(title, null);
    ends[0]({ status: "delivered" });
    return vi.waitFor(() => expect(handle.readSource()).toBe("replica"))
      .then(last).finally(() => { handle.release(); });
  });

  it("delivered while a page was read is not put on a repair's answer",
    async () => {
      const handle = acquireOutlineSession(rawTitleOf("Left repair"), null);
      const answers = [deferred<BlockNode[]>(), deferred<BlockNode[]>()];
      const load = vi.fn(() => answers[load.mock.calls.length - 1].promise);
      const deliver = leave(remove);
      const repair = repairActiveOutlineSessions();
      handle.setAuthoritativeLoader("editable", load);
      await vi.waitFor(() => expect(load).toHaveBeenCalledTimes(1));
      await deliver();
      answers[0].resolve(OLD);
      await vi.waitFor(() => expect(load).toHaveBeenCalledTimes(2));
      expect(handle.getSnapshot().tree).toBe("unread");
      answers[1].resolve(OLD);
      await repair;
      expect(handle.getSnapshot().blocks).toEqual(OLD);
      handle.release();
    });

  describe("that no read shows, as it deleted the page's only line", () => {
    const THEIRS = [block("tuid-theirs", "theirs")];
    const open = (name: string, behind: boolean) => {
      const title = rawTitleOf(name);
      const handle = acquireOutlineSession(title, null);
      const asked = deferred<undefined>();
      let offline = behind;
      const load = vi.fn<OutlineLoader>(async (_source, onBehind) => {
        await asked.promise;
        if (offline) onBehind("offline");
        return offline || !behind ? [] : THEIRS;
      });
      handle.setAuthoritativeLoader("page", load);
      void handle.requestAuthoritative();
      return {
        handle, load, answer: () => { asked.resolve(undefined); },
        reconnect: () => { offline = false; },
        hear: () => { hearOutlineBatch({
          client_id: clientIdOf("other"), ts: 1, ops: [{
            op: "create", uid: uidOf("tuid-theirs"), page_title: title,
            parent_uid: null, order_idx: orderIdxOf(0), text: "theirs" }] });
        },
      };
    };

    it("keeps the page loading offline if another device put one there",
      async () => {
        const deliver = leave(remove);
        const page = open("Left none offline", true);
        page.hear();
        page.answer();
        await vi.waitFor(() => expect(page.load).toHaveBeenCalledTimes(2));
        await new Promise((resolve) => { setTimeout(resolve); });
        expect(page.load).toHaveBeenCalledTimes(2);
        expect(page.handle.getSnapshot().tree).toBe("unread");

        page.reconnect();
        await deliver();
        await vi.waitFor(() =>
          expect(page.handle.getSnapshot().blocks).toEqual(THEIRS));
        page.handle.release();
      });

    it("leaves the page to be shown empty offline if none was heard of",
      async () => {
        leave(remove);
        const page = open("Left none unheard", true);
        page.answer();
        await vi.waitFor(() => expect(page.handle.getSnapshot())
          .toMatchObject({ tree: "behind", blocks: [] }));
        expect(page.load).toHaveBeenCalledTimes(1);
        page.handle.release();
      });

    it("leaves the page to be shown as empty as the server has it", async () => {
      leave(remove);
      const page = open("Left none at all", false);
      page.hear();
      page.answer();
      await vi.waitFor(() => expect(page.handle.getSnapshot().tree)
        .not.toBe("unread"));
      expect(page.handle.getSnapshot().blocks).toEqual([]);
      expect(page.handle.readSource()).toBe("server");
      page.handle.release();
    });
  });

  it("is forgotten when the replica is gone, and its pages are the server's",
    async () => {
      leave(remove);
      const open = acquireOutlineSession(rawTitleOf("Left open"), null);
      open.setAuthoritativeLoader("editable", loader());
      await vi.waitFor(() =>
        expect(open.getSnapshot().blocks).toEqual(NEW));
      const stuck = acquireOutlineSession(rawTitleOf("Left stuck"), null);
      const gone = vi.fn(async (source: string) =>
        source === "replica" ? null : OLD);
      stuck.setAuthoritativeLoader("editable", gone);
      await vi.waitFor(() => expect(gone).toHaveBeenCalledTimes(2));
      expect(stuck.getSnapshot().tree).toBe("unread");

      forgetLeftoverWrites();
      for (const handle of [open, stuck]) {
        await vi.waitFor(() => expect(handle.getSnapshot().blocks).toEqual(OLD));
        expect(handle.readSource()).toBe("server");
        handle.release();
      }
      const later = acquireOutlineSession(rawTitleOf("Left later"), OLD);
      expect(later.readSource()).toBe("server");
      later.release();
    });

  it("is not on a page that was asked for before the replica was lost",
    async () => {
      const title = rawTitleOf("Left out");
      const outline = acquireOutlineSession(title, null);
      const answer = deferred<undefined>();
      let lost = false;
      outline.setAuthoritativeLoader("editable", async (_source, onBehind) => {
        if (lost) return OLD;
        await answer.promise;
        onBehind("offline");
        return NEW;
      });
      leave(remove);
      forgetLeftoverWrites();
      lost = true;
      answer.resolve(undefined);
      await vi.waitFor(() =>
        expect(outline.getSnapshot().blocks).toEqual(OLD));
      outline.release();
    });

  it("is not on a journal day that was asked for before the replica was lost",
    async () => {
      const title = rawTitleOf("Left day");
      leave(remove);
      const reads = captureActiveOutlineReads();
      forgetLeftoverWrites();
      let day: ReturnType<typeof acquireOutlineSession> | undefined;
      const open = () => day = acquireOutlineSession(title, null);
      reads.receive(title, NEW, open, async () => OLD, "offline");
      await vi.waitFor(() =>
        expect(day?.getSnapshot().blocks).toEqual(OLD));
      reads.release();
      day?.release();
    });

  it("that moved a block here is read again after a repair", async () => {
    const title = rawTitleOf("Left move");
    const moved = [block("tuid-u1", "old"),
                   { ...block("tuid-x", "moved"), order_idx: orderIdxOf(1) }];
    leave({ op: "move", uid: uidOf("tuid-x"), parent_uid: null,
            order_idx: orderIdxOf(1), page_title: title });
    const handle = acquireOutlineSession(title, null);
    handle.setAuthoritativeLoader("editable", async (source) =>
      source === "replica" ? moved : NEW);
    await vi.waitFor(() =>
      expect(handle.getSnapshot().blocks).toEqual(moved));
    await repairActiveOutlineSessions();
    await vi.waitFor(() =>
      expect(handle.getSnapshot().blocks).toEqual(moved));
    handle.release();
  });

  it("refused, has a page read again that shows no sign of it", async () => {
    leave(remove);
    const refuse = ends[0];
    const handle = acquireOutlineSession(rawTitleOf("Left refused"), NEW);
    const load = vi.fn(async () => OLD);
    handle.setAuthoritativeLoader("editable", load);
    expect(load).not.toHaveBeenCalled();
    refuse({ status: "failed", error: new Error("refused") });
    await vi.waitFor(() =>
      expect(handle.getSnapshot().blocks).toEqual(OLD));
    handle.release();
  });

  it("delivered while a request read many pages sends them back", async () => {
    const title = rawTitleOf("Left day");
    const deliver = leave(remove);
    const reads = captureActiveOutlineReads();
    await deliver();
    const load = vi.fn(async () => NEW);
    let handle!: ReturnType<typeof acquireOutlineSession>;
    reads.receive(title, OLD,
                  () => (handle = acquireOutlineSession(title, null)), load);
    reads.release();
    await vi.waitFor(() => expect(handle.getSnapshot().blocks).toEqual(NEW));
    expect(load).toHaveBeenCalledTimes(1);
    handle.release();
  });
});

it("tells a page of another device's batch while a view or a request holds it, "
   + "and not while only its write does", async () => {
  const title = rawTitleOf("Who hears");
  const theirs = (text: string) => hearOutlineBatch({
    client_id: clientIdOf("other"), ts: 1,
    ops: [{ op: "update_text", uid: uidOf("tuid-u1"), text }] });
  const shown = () => {
    const page = acquireOutlineSession(title, null);
    const [{ text }] = page.getSnapshot().blocks;
    page.release();
    return text;
  };
  let deliver!: () => void;
  const view = acquireOutlineSession(title, [block("tuid-u1", "old")]);
  view.setAuthoritativeLoader("editable", async () => []);
  theirs("viewed");
  expect(shown()).toBe("viewed");

  view.applyLocal({
    id: ticketIdOf("who-hears"), scope: ["page", title],
    settled: Promise.resolve({ status: "persisted", pending: 1 }),
    delivered: new Promise((resolve) => {
      deliver = () => { resolve({ status: "delivered" }); };
    }),
  }, []);
  view.release();
  theirs("nobody looks");
  expect(shown()).toBe("viewed");

  const reads = captureActiveOutlineReads();
  theirs("requested");
  expect(shown()).toBe("requested");
  reads.release();
  theirs("nobody looks");
  expect(shown()).toBe("requested");

  deliver();
  await vi.waitFor(() => { expect(isOutlineSessionActive(title)).toBe(false); });
});
