// pattern: Imperative Shell
// Replaces the read-only reconnect banner: offline editing
// stays enabled, so the indicator just reports state — "offline, N changes
// pending" while disconnected, a brief syncing note while the queue
// drains after reconnect, nothing when clean.
//
// Two independent banners, in this order: a delivery-health banner (one
// component per SyncProblem kind below, dispatched exhaustively) and the
// connectivity banner. `role="alert"` is reserved for states the user must act
// on — a failed repair, a failed durable mark, a stalled replica; everything
// else is `role="status"`.
import { useEffect, useState } from "react";
import { useSyncActions, useSyncEditability, useSyncHealth,
         type SyncHealth, type SyncProblem, type SyncStatus } from "../sync/SyncProvider";
import { useConfirm } from "./ConfirmDialog";

type ProblemOf<K extends SyncProblem["kind"]> = Extract<SyncProblem, { kind: K }>;

/** Actions the delivery banners can offer. Which of them a given problem
 * state actually shows is the banner's own business; the provider decides
 * what each one means (SyncProvider.retryProblem / retryPolicy.ts). */
interface BannerActions {
  retry: () => void;
  dismiss: () => void;
  discard: () => void;
  reset: (discardPending: boolean) => void;
  reload: () => void;
}

function PoisonDiscoveryBanner({ problem, actions }: {
  problem: ProblemOf<"poison-discovery">;
  actions: BannerActions;
}) {
  return (
    <div className="ws-banner" role="alert">
      Checking rejected changes failed: {problem.error}
      <button type="button" onClick={actions.retry}>Retry</button>
    </div>
  );
}

type Unsent = Pick<SyncHealth, "unsentInMemory" | "keptOnDevice">;

/** The sentences about the edits that neither the replica nor the server has:
 * first those that live only in this tab's memory, then those with a copy on
 * the device, which the next page load puts back. Shared by the
 * replica-unusable banner and the offline connectivity banner (a replica can
 * keep failing writes to the fallback lane beside healthy durable rows), so
 * both say it in the same words. `sentWhen` says when the kept ones go out.
 * Null when there are none. */
function unsentSentences(
  { unsentInMemory: lost, keptOnDevice: kept }: Unsent,
  sentWhen: "when the server can be reached" | "after you reload",
): string | null {
  const sentences: string[] = [];
  if (lost > 0) {
    sentences.push(
      `${lost} unsent change${lost === 1 ? " exists" : "s exist"} only in memory here.`,
      `Reloading or closing this tab discards ${lost === 1 ? "it" : "them"}.`);
  }
  if (kept > 0) {
    sentences.push(
      `${kept} unsent change${kept === 1 ? " is" : "s are"} kept on this device, `
      + `and ${kept === 1 ? "is" : "are"} sent ${sentWhen}.`);
  }
  return sentences.length === 0 ? null : sentences.join(" ");
}

/** The second sentence turns on connectivity, because the truth does.
 * This problem is a session-fatal replica error (a failed open, or a worker
 * that died), which is never `rejected`, so opQueue always retains here —
 * but retained ops live in the in-memory fallback lane. So "still being
 * saved" is true while the socket is up and delivering, and false the moment
 * it is not: a refresh or a closed tab then takes those with no copy on the
 * device. The copy stays conditional even with useUnloadGuard installed,
 * because the guard does not hold on iPad, so the unconditional reassurance
 * would be a promise we cannot keep there. Offline with nothing pending is
 * neither a promise to make nor a loss to warn about, so the first sentence
 * stands alone. A paused problem delivers nothing whatever the socket does,
 * so it says so and names what is unsent, without "You are offline". */
function onlineOnlySafetyCopy(
  status: SyncStatus, unsent: Unsent, paused: boolean,
): string | null {
  if (paused) {
    const sentences = unsentSentences(unsent, "after you reload");
    return " Changes are paused until you reload."
      + (sentences === null ? "" : ` ${sentences}`);
  }
  if (status === "connected") {
    return " Your changes are still being saved to the server.";
  }
  const sentences = unsentSentences(unsent, "when the server can be reached");
  return sentences === null ? null : ` You are offline: ${sentences}`;
}

function ReplicaUnusableBanner({ problem, status, unsent, actions }: {
  problem: ProblemOf<"replica-unusable">;
  status: SyncStatus;
  unsent: Unsent;
  actions: BannerActions;
}) {
  // Reload, not Retry: the worker latches a failed open for the session,
  // and by now the queue has already delivered online, so
  // reopening mid-session could flush a previous session's stale durable
  // queue on top of those writes. A fresh page load gets a fresh worker
  // and runs startup's poison discovery in the right order.
  return (
    <div className="ws-banner" role="status">
      Working online only — offline editing is unavailable for now.
      {onlineOnlySafetyCopy(status, unsent, problem.paused === true)}
      <button type="button" onClick={actions.reload}>
        Reload
      </button>
    </div>
  );
}

function OutlineRejectedMessage({ problem, actions }: {
  problem: ProblemOf<"outline-rejected">;
  actions: BannerActions;
}) {
  switch (problem.repair) {
    case "running":
      return <>Server rejected a change. Repairing active outlines…</>;
    case "failed":
      return (
        <>Server rejected a change: {problem.error}.{" "}
          Authoritative repair failed: {problem.repairError}
          <button type="button" onClick={actions.retry}>
            Retry
          </button>
        </>
      );
    case "repaired":
      return (
        <>Server rejected a change. Active outlines repaired.
          <button type="button" onClick={actions.dismiss}>Dismiss</button>
        </>
      );
  }
}

function OutlineRejectedBanner({ problem, actions }: {
  problem: ProblemOf<"outline-rejected">;
  actions: BannerActions;
}) {
  return (
    <div className="ws-banner" role={
      problem.repair === "failed" ? "alert" : "status"
    }>
      <OutlineRejectedMessage problem={problem} actions={actions} />
    </div>
  );
}

function RejectedBatchMessage({ problem, actions }: {
  problem: ProblemOf<"rejected-batch">;
  actions: BannerActions;
}) {
  switch (problem.repair) {
    case "running":
      // The repair rebuilds the whole replica from a snapshot, and iOS
      // freezes a backgrounded PWA mid-rebuild; each relaunch then starts
      // over, which reads as sync being stuck forever.
      return (
        <>Server rejected a change (HTTP {problem.event.status}).
          {" "}Repairing local state… Keep the app open until this finishes.</>
      );
    case "mark-failed":
      // Retry cannot succeed while the replica stays unopenable, and the
      // retained intent it retries wedges every future session with it.
      // Discard is the escape: the rejected change is already
      // lost server-side, so giving up on marking it loses nothing more.
      return (
        <>Server rejected a change (HTTP {problem.event.status}): {problem.event.message}.{" "}
          Saving rejected-change recovery failed: {problem.error}
          <button type="button" onClick={actions.retry}>Retry</button>
          <button type="button" onClick={actions.discard}>
            Discard rejected change
          </button>
        </>
      );
    case "failed":
      return (
        <>Server rejected a change (HTTP {problem.event.status}): {problem.event.message}.{" "}
          Local repair failed: {problem.error}
          <button type="button" onClick={actions.retry}>Retry</button>
        </>
      );
    case "repaired":
      return (
        <>Server rejected a change (HTTP {problem.event.status}): {problem.event.message}.{" "}
          Local state repaired.
          <button type="button" onClick={actions.dismiss}>Dismiss</button>
        </>
      );
  }
}

function RejectedBatchBanner({ problem, actions }: {
  problem: ProblemOf<"rejected-batch">;
  actions: BannerActions;
}) {
  return (
    <div className="ws-banner" role={
      problem.repair === "failed" || problem.repair === "mark-failed"
        ? "alert" : "status"
    }>
      <RejectedBatchMessage problem={problem} actions={actions} />
      <details>
        <summary>Details</summary>
        <div>Batch {problem.event.batch_id}</div>
        <pre>{JSON.stringify(problem.event.ops, null, 2)}</pre>
      </details>
    </div>
  );
}

function ReplicaStalledBanner({ problem, actions }: {
  problem: ProblemOf<"replica-stalled">;
  actions: BannerActions;
}) {
  return (
    <div className="ws-banner" role="alert">
      {problem.reset === "blocked" ? (
        <>{problem.pending} unsent change{problem.pending === 1 ? "" : "s"} could
          not be delivered.{" "}
          <button type="button" onClick={() => { actions.reset(true); }}>
            Discard and reset
          </button>
          <button type="button" onClick={actions.dismiss}>Keep waiting</button>
        </>
      ) : (
        <>Local sync is stuck: {problem.error}{" "}
          {problem.reset === "failed" && <>Reset failed: {problem.resetError}.{" "}</>}
          <button type="button" disabled={problem.reset === "running"}
                  onClick={() => { actions.reset(false); }}>
            Reset local data
          </button>
        </>
      )}
    </div>
  );
}

/** One banner per problem kind, dispatched exhaustively: a new SyncProblem
 * kind fails to typecheck here rather than rendering nothing. */
function DeliveryProblemBanner({ problem, status, unsent, actions }: {
  problem: SyncProblem;
  status: SyncStatus;
  unsent: Unsent;
  actions: BannerActions;
}) {
  switch (problem.kind) {
    case "poison-discovery":
      return <PoisonDiscoveryBanner problem={problem} actions={actions} />;
    case "replica-unusable":
      return <ReplicaUnusableBanner problem={problem} status={status}
                                    unsent={unsent} actions={actions} />;
    case "outline-rejected":
      return <OutlineRejectedBanner problem={problem} actions={actions} />;
    case "rejected-batch":
      return <RejectedBatchBanner problem={problem} actions={actions} />;
    case "replica-stalled":
      return <ReplicaStalledBanner problem={problem} actions={actions} />;
  }
}

function ConnectivityBanner({ status, canEdit, pending, unsent,
                              readOnlyReason, syncingAfterReconnect }: {
  status: SyncStatus;
  canEdit: boolean;
  pending: number;
  unsent: Unsent;
  readOnlyReason?: string;
  syncingAfterReconnect: boolean;
}) {
  if (status === "connected") {
    if (!syncingAfterReconnect || pending === 0) return null;
    return (
      <div className="ws-banner" role="status">
        Syncing — {pending} change{pending === 1 ? "" : "s"} pending…
      </div>
    );
  }
  // `unsent` counts the lane's share of `pending` (a replica that opens and
  // then fails every write), so it is named regardless of whether editing is
  // currently allowed.
  const sentences = unsentSentences(unsent, "when the server can be reached");
  if (!canEdit) {
    // A full stop already closing readOnlyReason must not double up when
    // the unsent sentences are appended after it.
    const reasonEndsSentence = readOnlyReason?.trim().endsWith(".") ?? false;
    return (
      <div className="ws-banner" role="status">
        Offline — editing paused: {readOnlyReason}
        {sentences !== null && (reasonEndsSentence ? ` ${sentences}` : `. ${sentences}`)}
      </div>
    );
  }
  return (
    <div className="ws-banner" role="status">
      Offline — {pending === 0 ? "changes will sync on reconnect"
        : `${pending} change${pending === 1 ? "" : "s"} pending`}
      {sentences !== null && `. ${sentences}`}
    </div>
  );
}

export function OfflineIndicator() {
  const { status, pending, unsentInMemory, keptOnDevice, problem } = useSyncHealth();
  const unsent = { unsentInMemory, keptOnDevice };
  // The paused banner says when the kept ones go out, and it is not when the
  // server can be reached.
  const paused = problem?.kind === "replica-unusable" && problem.paused === true;
  const { canEdit, readOnlyReason } = useSyncEditability();
  const { retryProblem, dismissProblem, discardProblem,
          resetReplica } = useSyncActions();
  const { confirm, dialog } = useConfirm();

  // A reload destroys what of the fallback lane has no copy on the device.
  // Ask first, the way resetReplica does. useUnloadGuard now covers this button
  // too, but it does not replace this confirm: beforeunload is unreliable in an
  // iOS standalone PWA, and this wording says what is actually at stake.
  const reloadForOnlineOnly = async (): Promise<void> => {
    if (unsentInMemory > 0) {
      const ok = await confirm(
        `${unsentInMemory} unsent change${unsentInMemory === 1 ? "" : "s"} ` +
        "have not reached the server yet. Reloading now discards them.",
        { confirmLabel: "Discard and reload", danger: true });
      if (!ok) return;
    }
    globalThis.location.reload();
  };
  const [syncingAfterReconnect, setSyncingAfterReconnect] =
    useState(status !== "connected");

  useEffect(() => {
    if (status !== "connected") setSyncingAfterReconnect(true);
    else if (pending === 0) setSyncingAfterReconnect(false);
  }, [status, pending]);

  const actions: BannerActions = {
    retry: () => { void retryProblem(); },
    dismiss: dismissProblem,
    discard: () => { void discardProblem(); },
    reset: (discardPending) => { void resetReplica(discardPending); },
    reload: () => { void reloadForOnlineOnly(); },
  };

  return (
    <>
      {problem !== undefined && (
        <DeliveryProblemBanner problem={problem} status={status}
                               unsent={unsent} actions={actions} />
      )}
      <ConnectivityBanner status={status} canEdit={canEdit} pending={pending}
                          unsent={paused ? { ...unsent, keptOnDevice: 0 } : unsent}
                          readOnlyReason={readOnlyReason}
                          syncingAfterReconnect={syncingAfterReconnect} />
      {dialog}
    </>
  );
}
