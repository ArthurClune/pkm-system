import { fireEvent, render, screen, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { SyncContext, type Sync, type SyncProblem } from "../sync/SyncProvider";
import { OfflineIndicator } from "./OfflineIndicator";
import { uidOf, ticketIdOf, pendingRowIdOf, batchIdOf } from "../test-helpers";

function syncWith(overrides: Partial<Sync>): Sync {
  return {
    status: "connected",
    resyncGeneration: 0,
    replicaMode: "ready",
    canEdit: true,
    pending: 0,
    unsentInMemory: 0,
    keptOnDevice: 0,
    retryProblem: () => Promise.resolve(),
    dismissProblem: () => undefined,
    discardProblem: () => Promise.resolve(),
    resetReplica: () => Promise.resolve(),
    enqueue: () => ({
      id: ticketIdOf("test-write"), scope: [],
      settled: Promise.resolve({ status: "persisted", pending: 0 }),
      delivered: Promise.resolve({ status: "delivered" }),
    }),
    keepDraft: () => true,
    forgetDraft: () => undefined,
    attachOutlineReplay: () => undefined,
    subscribe: () => () => undefined,
    subscribeLocal: () => () => undefined,
    subscribeOtherWrites: () => () => undefined,
    settled: () => Promise.resolve(),
    storesAtOnce: () => true,
    ...overrides,
  };
}

function indicator(sync: Sync) {
  return (
    <SyncContext.Provider value={sync}>
      <OfflineIndicator />
    </SyncContext.Provider>
  );
}

function renderWith(overrides: Partial<Sync>) {
  return render(indicator(syncWith(overrides)));
}

it("renders nothing when connected with an empty queue", () => {
  const { container } = renderWith({ status: "connected", pending: 0 });
  expect(container).toBeEmptyDOMElement();
});

it("stays hidden for routine writes while connected", () => {
  const { container } = renderWith({ status: "connected", pending: 1 });
  expect(container).toBeEmptyDOMElement();
});

it("shows a syncing note while the queue drains after reconnect", () => {
  const { rerender } = renderWith({ status: "reconnecting", pending: 3 });

  rerender(indicator(syncWith({ status: "connected", pending: 3 })));

  expect(screen.getByRole("status"))
    .toHaveTextContent("Syncing — 3 changes pending…");
});

it("uses the singular for one pending change after reconnect", () => {
  const { rerender } = renderWith({ status: "reconnecting", pending: 1 });

  rerender(indicator(syncWith({ status: "connected", pending: 1 })));

  expect(screen.getByRole("status"))
    .toHaveTextContent("Syncing — 1 change pending…");
});

it("offline with pending edits reports the count", () => {
  renderWith({ status: "reconnecting", canEdit: true, pending: 2 });
  expect(screen.getByRole("status"))
    .toHaveTextContent("Offline — 2 changes pending");
});

it("offline with a clean queue promises sync on reconnect", () => {
  renderWith({ status: "reconnecting", canEdit: true, pending: 0 });
  expect(screen.getByRole("status"))
    .toHaveTextContent("Offline — changes will sync on reconnect");
});

it("offline without editing shows the read-only reason", () => {
  renderWith({
    status: "reconnecting",
    canEdit: false,
    readOnlyReason: "offline — this graph is not yet available locally",
  });
  expect(screen.getByRole("status")).toHaveTextContent(
    "Offline — editing paused: offline — this graph is not yet available locally");
});

it("names memory-only edits in the offline connectivity banner", () => {
  renderWith({ status: "reconnecting", canEdit: true, pending: 3, unsentInMemory: 2 });
  const banner = screen.getByRole("status");
  expect(banner).toHaveTextContent(
    "Offline — 3 changes pending. 2 unsent changes exist only in memory here. "
    + "Reloading or closing this tab discards them.");
});

const KEPT_ONE = "1 unsent change is kept on this device, and is sent when "
  + "the server can be reached.";
const KEPT_THREE = "3 unsent changes are kept on this device, and are sent "
  + "when the server can be reached.";

describe("unsent changes with a copy on the device", () => {
  it.each([[1, KEPT_ONE], [3, KEPT_THREE]])(
    "offline, %i kept says that it is safe", (keptOnDevice, sentence) => {
      renderWith({ status: "reconnecting", pending: 3, keptOnDevice });
      const banner = screen.getByRole("status");
      expect(banner).toHaveTextContent(`Offline — 3 changes pending. ${sentence}`);
      expect(banner).not.toHaveTextContent("only in memory");
      expect(banner).not.toHaveTextContent("discards");
    });

  it("come after those only in memory", () => {
    renderWith({ status: "reconnecting", pending: 5, unsentInMemory: 2,
                 keptOnDevice: 3 });
    expect(screen.getByRole("status")).toHaveTextContent(
      "Offline — 5 changes pending. 2 unsent changes exist only in memory "
      + "here. Reloading or closing this tab discards them. " + KEPT_THREE);
  });

  it("are named while editing is paused", () => {
    renderWith({ status: "reconnecting", canEdit: false,
                 readOnlyReason: "offline — not yet available locally",
                 keptOnDevice: 1 });
    expect(screen.getByRole("status")).toHaveTextContent(
      "Offline — editing paused: offline — not yet available locally. "
      + KEPT_ONE);
  });

  it("are not named while connected", () => {
    const { container } = renderWith({ status: "connected", keptOnDevice: 2 });
    expect(container).toBeEmptyDOMElement();
  });

  const unusable = { kind: "replica-unusable", error: "worker died" } as const;

  it("are named by an online-only session that is offline", () => {
    renderWith({ status: "reconnecting", problem: unusable, pending: 1,
                 keptOnDevice: 1 });
    expect(screen.getAllByRole("status")[0]).toHaveTextContent(
      `You are offline: ${KEPT_ONE}`);
  });

  it.each([
    [1, "1 unsent change is kept on this device, and is sent after you reload."],
    [3, "3 unsent changes are kept on this device, and are sent after you reload."],
  ])("paused, %i kept waits for the reload, not for the server",
     (keptOnDevice, sentence) => {
       renderWith({ problem: { ...unusable, paused: true }, pending: 3,
                    keptOnDevice });
       const banner = screen.getByRole("status");
       expect(banner).toHaveTextContent(
         `Changes are paused until you reload. ${sentence}`);
       expect(banner).not.toHaveTextContent("when the server can be reached");
     });

  it("Reload goes ahead unasked when every change is kept", async () => {
    const reload = vi.fn();
    const original = globalThis.location;
    Object.defineProperty(globalThis, "location", {
      configurable: true, value: { ...original, reload },
    });
    try {
      renderWith({ problem: unusable, pending: 3, keptOnDevice: 3 });
      fireEvent.click(screen.getByRole("button", { name: "Reload" }));
      await vi.waitFor(() => { expect(reload).toHaveBeenCalledTimes(1); });
      expect(screen.queryByRole("alertdialog")).toBeNull();
    } finally {
      Object.defineProperty(globalThis, "location", {
        configurable: true, value: original,
      });
    }
  });
});

it("does not name memory-only edits while connected", () => {
  const { container } = renderWith({ status: "connected", pending: 0, unsentInMemory: 2 });
  expect(container).toBeEmptyDOMElement();
});

it("says nothing about the lane when only durable rows are pending", () => {
  renderWith({ status: "reconnecting", canEdit: true, pending: 2, unsentInMemory: 0 });
  const banner = screen.getByRole("status");
  expect(banner).toHaveTextContent("Offline — 2 changes pending");
  expect(banner).not.toHaveTextContent("only in memory");
});

it("names memory-only edits even while editing is paused", () => {
  renderWith({
    status: "reconnecting", canEdit: false,
    readOnlyReason: "offline — this graph is not yet available locally",
    unsentInMemory: 1,
  });
  expect(screen.getByRole("status")).toHaveTextContent(
    "Offline — editing paused: offline — this graph is not yet available "
    + "locally. 1 unsent change exists only in memory here. Reloading or "
    + "closing this tab discards it.");
});

it("does not double a full stop when the read-only reason already ends with one", () => {
  renderWith({
    status: "reconnecting", canEdit: false,
    readOnlyReason: "offline — this graph is not yet available locally.",
    unsentInMemory: 1,
  });
  const banner = screen.getByRole("status");
  expect(banner).toHaveTextContent(
    "Offline — editing paused: offline — this graph is not yet available "
    + "locally. 1 unsent change exists only in memory here. Reloading or "
    + "closing this tab discards it.");
  expect(banner.textContent).not.toMatch(/\.\./);
});

const rejected = {
  kind: "rejected-batch" as const,
  event: {
    id: pendingRowIdOf(7), batch_id: batchIdOf("batch-rejected"),
    ops: [{ op: "delete" as const, uid: uidOf("uid_bad") }],
    status: 400, message: "request failed: 400 /api/ops",
  },
};

it("shows connected rejected-delivery details while repair is running", () => {
  renderWith({ problem: { ...rejected, repair: "running" } });
  expect(screen.getByRole("status")).toHaveTextContent(
    "Server rejected a change (HTTP 400). Repairing local state…" +
    " Keep the app open until this finishes.");
  expect(screen.getByText("Details")).toBeInTheDocument();
  expect(screen.getByText(/batch-rejected/)).toBeInTheDocument();
});

it("failed repair offers Retry but cannot be dismissed", () => {
  const retryProblem = vi.fn(async () => undefined);
  const dismissProblem = vi.fn();
  renderWith({
    problem: { ...rejected, repair: "failed", error: "snapshot unavailable" },
    retryProblem, dismissProblem,
  });
  expect(screen.getByRole("alert")).toHaveTextContent(
    "Local repair failed: snapshot unavailable");
  fireEvent.click(screen.getByRole("button", { name: "Retry" }));
  expect(retryProblem).toHaveBeenCalledTimes(1);
  expect(screen.queryByRole("button", { name: "Dismiss" })).toBeNull();
  expect(dismissProblem).not.toHaveBeenCalled();
});

it("failed durable poison marking is visible and offers Retry", () => {
  const retryProblem = vi.fn(async () => undefined);
  renderWith({
    problem: {
      ...rejected, repair: "mark-failed", error: "local worker unavailable",
    },
    retryProblem,
  });
  expect(screen.getByRole("alert")).toHaveTextContent(
    "Saving rejected-change recovery failed: local worker unavailable");
  fireEvent.click(screen.getByRole("button", { name: "Retry" }));
  expect(retryProblem).toHaveBeenCalledTimes(1);
  expect(screen.queryByRole("button", { name: "Dismiss" })).toBeNull();
});

it("failed durable poison marking offers a discard escape", () => {
  // Retry can never succeed while the replica stays unopenable, and the
  // intent it retries is what wedges every future session. Discard is the
  // way out; its label owns the consequence.
  const discardProblem = vi.fn(async () => undefined);
  const { rerender } = renderWith({
    problem: {
      ...rejected, repair: "mark-failed", error: "local worker unavailable",
    },
    discardProblem,
  });
  fireEvent.click(screen.getByRole("button", { name: "Discard rejected change" }));
  expect(discardProblem).toHaveBeenCalledTimes(1);

  // The escape belongs to the unmarkable-intent state alone: a failed local
  // repair has a working Retry and must not offer to give up instead.
  rerender(indicator(syncWith({
    problem: { ...rejected, repair: "failed", error: "snapshot unavailable" },
  })));
  expect(screen.queryByRole("button", { name: "Discard rejected change" }))
    .toBeNull();
});

it("an online-only session says so and offers a Reload, not a Retry", async () => {
  // This state must not be silent, or the user loses offline editing with no
  // notice. Reload rather than Retry because the failed open is latched for
  // the session and the queue has already delivered online.
  const reload = vi.fn();
  const original = globalThis.location;
  Object.defineProperty(globalThis, "location", {
    configurable: true, value: { ...original, reload },
  });
  try {
    renderWith({
      problem: {
        kind: "replica-unusable", error: "Access Handles cannot be created",
      },
    });
    expect(screen.getByRole("status")).toHaveTextContent(
      "Working online only — offline editing is unavailable for now.");
    // Connected, so the reassurance is true and is given: opQueue retains every
    // replica failure that raises this problem, and the socket is delivering.
    expect(screen.getByRole("status")).toHaveTextContent(
      "Your changes are still being saved to the server.");
    expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
    // Nothing pending here, so Reload goes straight through.
    fireEvent.click(screen.getByRole("button", { name: "Reload" }));
    await vi.waitFor(() => { expect(reload).toHaveBeenCalledTimes(1); });
  } finally {
    Object.defineProperty(globalThis, "location", {
      configurable: true, value: original,
    });
  }
});

describe("an online-only session whose delivery is paused", () => {
  // A repair or discovery that needs the dead worker holds the barrier, so
  // nothing is being saved: only a reload releases it.
  const paused = {
    kind: "replica-unusable", error: "worker died", paused: true,
  } as const;

  it("says changes are paused instead of being saved", () => {
    renderWith({ problem: paused });
    const banner = screen.getByRole("status");
    expect(banner).toHaveTextContent(
      "Working online only — offline editing is unavailable for now. "
      + "Changes are paused until you reload.");
    expect(banner).not.toHaveTextContent("still being saved");
    expect(banner).not.toHaveTextContent("unsent change");
    expect(within(banner).getByRole("button", { name: "Reload" })).toBeVisible();
  });

  it("names the changes held only in memory, connected or not", () => {
    for (const status of ["connected", "reconnecting"] as const) {
      const { unmount } = renderWith({
        status, canEdit: status === "connected", problem: paused,
        pending: 2, unsentInMemory: 2,
      });
      const banner = screen.getAllByRole("status")[0];
      expect(banner).toHaveTextContent(
        "Changes are paused until you reload. 2 unsent changes exist only "
        + "in memory here. Reloading or closing this tab discards them.");
      expect(banner).not.toHaveTextContent("still being saved");
      expect(banner).not.toHaveTextContent("You are offline");
      unmount();
    }
  });
});

it.each([true, false])("paused and offline, only the paused banner says when "
  + "kept changes go out (canEdit %s)", (canEdit) => {
  renderWith({
    status: "reconnecting", canEdit,
    readOnlyReason: canEdit ? undefined : "offline — not yet available locally",
    problem: { kind: "replica-unusable", error: "worker died", paused: true },
    pending: 3, unsentInMemory: 2, keptOnDevice: 1,
  });
  const [paused, connectivity] = screen.getAllByRole("status");
  expect(paused).toHaveTextContent("Changes are paused until you reload.");
  expect(paused).toHaveTextContent(
    "1 unsent change is kept on this device, and is sent after you reload.");
  expect(connectivity).toHaveTextContent("Offline — ");
  expect(connectivity).not.toHaveTextContent("kept on this device");
  expect(connectivity).toHaveTextContent(
    "2 unsent changes exist only in memory here.");
});

it("offline and not paused, the connectivity banner says it too", () => {
  renderWith({
    status: "reconnecting", pending: 1, keptOnDevice: 1,
    problem: { kind: "replica-unusable", error: "worker died" },
  });
  expect(screen.getAllByRole("status")[1]).toHaveTextContent(
    "1 unsent change is kept on this device, and is sent when the server can "
    + "be reached.");
});

it("an online-only session that is delivering keeps its reassurance", () => {
  renderWith({
    problem: { kind: "replica-unusable", error: "worker died" },
    pending: 1, unsentInMemory: 1,
  });
  const banner = screen.getByRole("status");
  expect(banner).toHaveTextContent(
    "Working online only — offline editing is unavailable for now. "
    + "Your changes are still being saved to the server.");
  expect(banner).not.toHaveTextContent("paused");
});

it("warns instead of reassuring when an online-only session goes offline", () => {
  // The reassurance is true only while the socket is up. Offline,
  // retained ops live in the in-memory fallback lane, and useUnloadGuard does
  // not hold on iPad, so a refresh or a closed tab can still take
  // them — the one case where the user can act on the warning.
  renderWith({
    status: "reconnecting",
    canEdit: false,
    problem: {
      kind: "replica-unusable", error: "Access Handles cannot be created",
    },
    pending: 2,
    unsentInMemory: 2,
  });
  // The problem banner renders before the connectivity banner.
  const banner = screen.getAllByRole("status")[0];
  expect(banner).toHaveTextContent(
    "Working online only — offline editing is unavailable for now.");
  expect(banner).toHaveTextContent(
    "You are offline: 2 unsent changes exist only in memory here. "
    + "Reloading or closing this tab discards them.");
  expect(banner).not.toHaveTextContent("still being saved");
});

it("uses the singular for one unsent change in an offline online-only session", () => {
  renderWith({
    status: "reconnecting",
    canEdit: false,
    problem: {
      kind: "replica-unusable", error: "Access Handles cannot be created",
    },
    pending: 1,
    unsentInMemory: 1,
  });
  expect(screen.getAllByRole("status")[0]).toHaveTextContent(
    "1 unsent change exists only in memory here. "
    + "Reloading or closing this tab discards it.");
});

it("says nothing about safety when an offline online-only session is clean", () => {
  // Nothing to lose and nothing to promise: a reassurance would be about
  // future edits, which this session cannot make (the editor is frozen).
  renderWith({
    status: "reconnecting",
    canEdit: false,
    problem: {
      kind: "replica-unusable", error: "Access Handles cannot be created",
    },
    pending: 0,
  });
  const banner = screen.getAllByRole("status")[0];
  expect(banner).toHaveTextContent(
    "Working online only — offline editing is unavailable for now.");
  expect(banner).not.toHaveTextContent("still being saved");
  expect(banner).not.toHaveTextContent("unsent change");
  expect(banner).not.toHaveTextContent("discards");
});

it("a dead worker with one persisted row and no lane entries shows no memory-only sentence", async () => {
  const reload = vi.fn();
  const original = globalThis.location;
  Object.defineProperty(globalThis, "location", {
    configurable: true, value: { ...original, reload },
  });
  try {
    renderWith({
      status: "reconnecting",
      canEdit: false,
      problem: {
        kind: "replica-unusable", error: "Access Handles cannot be created",
      },
      pending: 1,
      unsentInMemory: 0,
    });
    const banner = screen.getAllByRole("status")[0];
    expect(banner).not.toHaveTextContent("only in memory");
    fireEvent.click(screen.getByRole("button", { name: "Reload" }));
    await vi.waitFor(() => { expect(reload).toHaveBeenCalledTimes(1); });
    expect(screen.queryByRole("alertdialog")).toBeNull();
  } finally {
    Object.defineProperty(globalThis, "location", {
      configurable: true, value: original,
    });
  }
});

it("Reload confirms before discarding undelivered work", async () => {
  // location.reload() destroys the in-memory fallback lane,
  // which in an online-only session is the ONLY place undelivered ops live.
  // The banner's own wording invites the click, so it must ask first —
  // mirroring resetReplica's "N unsent changes" refusal. This confirm outlives
  // useUnloadGuard because beforeunload is unreliable on iPad.
  const reload = vi.fn();
  const original = globalThis.location;
  Object.defineProperty(globalThis, "location", {
    configurable: true, value: { ...original, reload },
  });
  try {
    renderWith({
      problem: {
        kind: "replica-unusable", error: "Access Handles cannot be created",
      },
      pending: 2,
      unsentInMemory: 2,
    });
    fireEvent.click(screen.getByRole("button", { name: "Reload" }));
    // A confirmation naming the cost, and nothing destroyed until answered.
    expect(await screen.findByRole("alertdialog")).toHaveTextContent(
      /2 unsent changes have not reached the server yet/);
    expect(reload).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Discard and reload" }));
    await vi.waitFor(() => { expect(reload).toHaveBeenCalledTimes(1); });
  } finally {
    Object.defineProperty(globalThis, "location", {
      configurable: true, value: original,
    });
  }
});

it("failed startup poison discovery is visible and offers Retry", () => {
  const retryProblem = vi.fn(async () => undefined);
  renderWith({
    problem: {
      kind: "poison-discovery", error: "worker read failed",
    },
    retryProblem,
  });
  expect(screen.getByRole("alert")).toHaveTextContent(
    "Checking rejected changes failed: worker read failed");
  fireEvent.click(screen.getByRole("button", { name: "Retry" }));
  expect(retryProblem).toHaveBeenCalledTimes(1);
});

it("failed outline authoritative repair is visible and offers Retry", () => {
  const retryProblem = vi.fn(async () => undefined);
  renderWith({
    problem: {
      kind: "outline-rejected", repair: "failed",
      error: "request failed: 400 /api/ops", repairError: "page read failed",
    },
    retryProblem,
  });
  expect(screen.getByRole("alert")).toHaveTextContent(
    "Authoritative repair failed: page read failed");
  fireEvent.click(screen.getByRole("button", { name: "Retry" }));
  expect(retryProblem).toHaveBeenCalledTimes(1);
});

it("repaired rejection keeps details until Dismiss", () => {
  const retryProblem = vi.fn(async () => undefined);
  const dismissProblem = vi.fn();
  renderWith({
    problem: { ...rejected, repair: "repaired" },
    retryProblem, dismissProblem,
  });
  expect(screen.getByRole("status")).toHaveTextContent("Local state repaired");
  expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
  expect(dismissProblem).toHaveBeenCalledTimes(1);
  expect(retryProblem).not.toHaveBeenCalled();
});

it("shows a stalled replica banner with a reset button", () => {
  renderWith({
    problem: {
      kind: "replica-stalled", error: "replica db locked", reset: "idle",
    },
  });
  expect(screen.getByRole("alert"))
    .toHaveTextContent("Local sync is stuck: replica db locked");
  expect(screen.getByRole("button", { name: "Reset local data" })).toBeEnabled();
});

it("clicking Reset local data calls resetReplica(false)", () => {
  const resetReplica = vi.fn(async () => undefined);
  renderWith({
    problem: {
      kind: "replica-stalled", error: "replica db locked", reset: "idle",
    },
    resetReplica,
  });
  fireEvent.click(screen.getByRole("button", { name: "Reset local data" }));
  expect(resetReplica).toHaveBeenCalledTimes(1);
  expect(resetReplica).toHaveBeenCalledWith(false);
});

it("disables the reset button while a reset is running", () => {
  renderWith({
    problem: {
      kind: "replica-stalled", error: "replica db locked", reset: "running",
    },
  });
  expect(screen.getByRole("button", { name: "Reset local data" })).toBeDisabled();
});

it("shows the reset failure message alongside the retry button", () => {
  renderWith({
    problem: {
      kind: "replica-stalled", error: "replica db locked", reset: "failed",
      resetError: "disk full",
    },
  });
  expect(screen.getByRole("alert")).toHaveTextContent(
    "Local sync is stuck: replica db locked Reset failed: disk full.");
  expect(screen.getByRole("button", { name: "Reset local data" })).toBeEnabled();
});

it("shows the blocked-reset banner with discard and keep-waiting actions", () => {
  const resetReplica = vi.fn(async () => undefined);
  const dismissProblem = vi.fn();
  renderWith({
    problem: {
      kind: "replica-stalled", error: "replica db locked", reset: "blocked", pending: 3,
    },
    resetReplica,
    dismissProblem,
  });
  expect(screen.getByRole("alert"))
    .toHaveTextContent("3 unsent changes could not be delivered.");

  fireEvent.click(screen.getByRole("button", { name: "Discard and reset" }));
  expect(resetReplica).toHaveBeenCalledTimes(1);
  expect(resetReplica).toHaveBeenCalledWith(true);

  fireEvent.click(screen.getByRole("button", { name: "Keep waiting" }));
  expect(dismissProblem).toHaveBeenCalledTimes(1);
});

it("uses the singular for one unsent blocked change", () => {
  renderWith({
    problem: {
      kind: "replica-stalled", error: "replica db locked", reset: "blocked", pending: 1,
    },
  });
  expect(screen.getByRole("alert"))
    .toHaveTextContent("1 unsent change could not be delivered.");
});

it("reports a running outline repair as a status, with no action offered", () => {
  renderWith({
    problem: {
      kind: "outline-rejected", repair: "running",
      error: "request failed: 400 /api/ops",
    },
  });
  expect(screen.getByRole("status")).toHaveTextContent(
    "Server rejected a change. Repairing active outlines…");
  expect(screen.queryByRole("button")).toBeNull();
});

it("a repaired outline rejection keeps its note until Dismiss", () => {
  const dismissProblem = vi.fn();
  renderWith({
    problem: {
      kind: "outline-rejected", repair: "repaired",
      error: "request failed: 400 /api/ops",
    },
    dismissProblem,
  });
  expect(screen.getByRole("status")).toHaveTextContent(
    "Server rejected a change. Active outlines repaired.");
  fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
  expect(dismissProblem).toHaveBeenCalledTimes(1);
});

// The banner matrix, pinned in one place: every problem kind in every state it
// can be rendered in, with the role that decides whether a screen reader
// interrupts the user, and the actions that state may offer. role="alert" is
// for states the user must act on; everything else is role="status".
const matrix: Array<[string, SyncProblem, "alert" | "status", string[], string]> = [
  ["poison-discovery", { kind: "poison-discovery", error: "worker read failed" },
   "alert", ["Retry"], "Checking rejected changes failed: worker read failed"],
  ["replica-unusable",
   { kind: "replica-unusable", error: "no access handles" },
   "status", ["Reload"],
   "Working online only — offline editing is unavailable for now."],
  ["outline-rejected/running",
   { kind: "outline-rejected", repair: "running", error: "400" },
   "status", [], "Repairing active outlines…"],
  ["outline-rejected/failed",
   { kind: "outline-rejected", repair: "failed", error: "400",
     repairError: "page read failed" },
   "alert", ["Retry"], "Authoritative repair failed: page read failed"],
  ["outline-rejected/repaired",
   { kind: "outline-rejected", repair: "repaired", error: "400" },
   "status", ["Dismiss"], "Active outlines repaired."],
  ["rejected-batch/running",
   { kind: "rejected-batch", event: rejected.event, repair: "running" },
   "status", [],
   "Repairing local state… Keep the app open until this finishes."],
  ["rejected-batch/mark-failed",
   { kind: "rejected-batch", event: rejected.event, repair: "mark-failed",
     error: "no worker" },
   "alert", ["Retry", "Discard rejected change"],
   "Saving rejected-change recovery failed: no worker"],
  ["rejected-batch/failed",
   { kind: "rejected-batch", event: rejected.event, repair: "failed",
     error: "snapshot 503" },
   "alert", ["Retry"], "Local repair failed: snapshot 503"],
  ["rejected-batch/repaired",
   { kind: "rejected-batch", event: rejected.event, repair: "repaired" },
   "status", ["Dismiss"], "Local state repaired."],
  ["replica-stalled/idle",
   { kind: "replica-stalled", error: "db locked", reset: "idle" },
   "alert", ["Reset local data"], "Local sync is stuck: db locked"],
  ["replica-stalled/running",
   { kind: "replica-stalled", error: "db locked", reset: "running" },
   "alert", ["Reset local data"], "Local sync is stuck: db locked"],
  ["replica-stalled/failed",
   { kind: "replica-stalled", error: "db locked", reset: "failed",
     resetError: "disk full" },
   "alert", ["Reset local data"], "Reset failed: disk full."],
  ["replica-stalled/blocked",
   { kind: "replica-stalled", error: "db locked", reset: "blocked", pending: 3 },
   "alert", ["Discard and reset", "Keep waiting"],
   "3 unsent changes could not be delivered."],
];

it.each(matrix)("%s renders one %s banner with its own actions",
(_name, problem, role, buttons, copy) => {
  // status "connected" with a clean queue keeps the connectivity banner off
  // the screen, so the only banner rendered is the one under test.
  renderWith({ problem, status: "connected", pending: 0 });
  const banner = screen.getByRole(role);
  expect(banner).toHaveTextContent(copy);
  expect(within(banner).queryAllByRole("button")
    .map((button) => button.textContent?.trim())).toEqual(buttons);
});

it("a problem banner renders above the connectivity banner", () => {
  // Order is the contract the offline online-only assertions above rely on
  // when they read getAllByRole("status")[0].
  renderWith({
    status: "reconnecting", canEdit: true, pending: 2,
    problem: { kind: "replica-unusable", error: "no access handles" },
  });
  const [problemBanner, connectivity] = screen.getAllByRole("status");
  expect(problemBanner).toHaveTextContent("Working online only");
  expect(connectivity).toHaveTextContent("Offline — 2 changes pending");
});
