// pattern: Functional Core
// The deterministic sync policy: whether editing is allowed (and why not),
// whether a replica turning ready while the socket is down must force a
// resync, and the delivery-health "problem" lifecycle (rejected-batch repair
// phases, outline repair, poison discovery, replica stalls). The sync session
// (session.ts) owns the I/O — the queue, the replica, async single-flight and
// liveness — and folds events here, then reports the shown problem and
// executes the effects.
import type { PoisonEvent } from "./opQueue";
import type { BarrierOwner } from "./queueState";
import type { ReplicaState } from "./replicaSync";

export type SyncStatus = "connecting" | "connected" | "reconnecting";
export type ReplicaMode = ReplicaState["mode"];

export type SyncProblem =
  | { kind: "rejected-batch"; event: PoisonEvent;
      repair: "mark-failed" | "running" | "failed" | "repaired";
      error?: string }
  | { kind: "poison-discovery"; error: string }
  /** The replica could not be opened or its worker died, so this session
   * runs online-only: edits still reach the server, but there is no local
   * cache and no offline editing. Session-scoped by design (the worker
   * latches a failed open), so the only way out is a reload. Raised by every
   * no-replica mode report. `paused`: delivery is held for a poison repair
   * or discovery (SyncState.deliveryHeld), which cannot run without the
   * replica, so nothing is being saved until a reload. */
  | { kind: "replica-unusable"; error: string; paused?: true }
  | { kind: "outline-rejected"; repair: "running" | "failed" | "repaired";
      error: string; repairError?: string }
  | { kind: "replica-stalled"; error: string;
      reset: "idle" | "running" | "blocked" | "failed";
      pending?: number; resetError?: string };

type Of<K extends SyncProblem["kind"]> = Extract<SyncProblem, { kind: K }>;
type PoisonProblem = Of<"rejected-batch"> | Of<"poison-discovery">;
type OutlineProblem = Of<"outline-rejected">;
type StalledProblem = Of<"replica-stalled">;

/** One slot per source of trouble. Which one the user sees is
 * `shownProblem`'s to say, so a problem behind another needs no memory of its
 * own: it shows once what outranks it has gone. */
export interface SyncState {
  poison?: PoisonProblem;
  outline?: OutlineProblem;
  /** Latched: a no-replica report comes once, and only a reload ends it. */
  gone?: Of<"replica-unusable">;
  /** The stalled banner. Absent while the replica is stalled only once the
   * user has dismissed a reset's outcome. */
  stall?: StalledProblem;
  /** The latest stall report's error, while the replica is stalled. */
  stalled?: string;
  /** The queue's barrier has a holder in heldForPoison. */
  deliveryHeld?: true;
}

/** The ranking. An unrepaired poison problem is first because its Retry lifts
 * the barrier. An outline problem outranks `gone` because its Retry reads
 * through the server and works without the replica. */
export const shownProblem = (state: SyncState): SyncProblem | undefined =>
  state.poison ?? state.outline ?? state.gone ?? state.stall;

export type SyncEvent =
  /** Every replica mode report, with the mode it replaces and the socket
   * status at the moment of the report. */
  | { type: "replica-state"; prev: ReplicaMode; state: ReplicaState;
      status: SyncStatus }
  | { type: "poison-mark-failed"; event: PoisonEvent; error: string }
  | { type: "repair-started"; event: PoisonEvent }
  | { type: "repair-succeeded"; event: PoisonEvent }
  | { type: "repair-failed"; event: PoisonEvent; error: string }
  | { type: "poison-discovery-failed"; error: string }
  | { type: "poison-intents-discarded" }
  | { type: "poison-discovery-cleared" }
  | { type: "outline-repair-started"; error: string }
  | { type: "outline-repair-succeeded"; error: string }
  | { type: "outline-repair-failed"; error: string; repairError: string }
  | { type: "reset-started" }
  | { type: "reset-blocked"; pending: number }
  | { type: "reset-failed"; error: string }
  | { type: "reset-succeeded" }
  | { type: "dismiss" }
  /** The barrier's holders changed: whether heldForPoison now holds. */
  | { type: "delivery-held"; held: boolean }
  /** Either delivery path's ack named a skipped op: the active view may be
   * stale (a replica-backed tab's own feed tombstones the row, but nothing
   * else bumps resync for it) and must refetch, same as any other resync
   * bump. Never a "problem" -- the server committed the batch fine. */
  | { type: "ops-skipped" };

export type SyncEffect = { type: "bump-resync" };

export interface SyncTransition {
  state: SyncState;
  effects: readonly SyncEffect[];
}

/** Delivery waits on a claim that only a poison repair or startup's
 * discovery releases. Both run on the replica, so once it is gone only a
 * reload releases them; the other owners release without it. */
export const heldForPoison = (holds: (owner: BarrierOwner) => boolean): boolean =>
  holds("poison") || holds("startup");

/** Editing is always allowed when connected (server-authoritative). Offline it
 * is allowed only with a ready replica. */
export function computeEditability(
  status: SyncStatus,
  replicaMode: ReplicaMode,
): { canEdit: boolean; readOnlyReason?: string } {
  const canEdit = status === "connected" || replicaMode === "ready";
  if (canEdit) return { canEdit: true, readOnlyReason: undefined };
  const readOnlyReason = replicaMode === "recovery-failed"
    ? "local data recovery failed — reconnect to continue"
    : replicaMode === "stalled"
      ? "local data is stale — reset local data to recover"
      : "offline — this graph is not yet available locally";
  return { canEdit: false, readOnlyReason };
}

/** A notice: it asks for nothing, so it gives way to the other delivery
 * problem. */
const isRepaired = (p: PoisonProblem | OutlineProblem | undefined): boolean =>
  p !== undefined && p.kind !== "poison-discovery" && p.repair === "repaired";

/** A poison problem whose way out runs on the replica worker: the repair,
 * running or failed with its Retry, and discovery's Retry. A failed mark is
 * not one: its Discard needs no worker, and a replica that never opens
 * fails the same mark again after a reload. */
const needsWorker = (p: PoisonProblem | undefined): boolean =>
  p?.kind === "poison-discovery"
  || p?.repair === "running" || p?.repair === "failed";

const idleStall = (error: string): StalledProblem =>
  ({ kind: "replica-stalled", error, reset: "idle" });

/** The stall as it shows again after a delivery problem: whatever that hid
 * of a reset is forgotten, and so is a dismissal. */
const stallBehind = (state: SyncState): StalledProblem | undefined =>
  state.stalled === undefined ? undefined : idleStall(state.stalled);

function withPoison(state: SyncState, poison: PoisonProblem): SyncState {
  const { outline } = state;
  const noticeShown = state.poison === undefined && isRepaired(outline);
  const next: SyncState = {
    ...state, poison, outline: noticeShown ? undefined : outline,
    stall: stallBehind(state),
  };
  // With the replica gone nothing can end a problem that needs it.
  if (state.gone && needsWorker(poison)) return { ...next, poison: undefined };
  if (!isRepaired(poison)) return next;
  return outline && !isRepaired(outline)
    ? { ...next, poison: undefined } : { ...next, outline: undefined };
}

const withOutline = (state: SyncState, outline: OutlineProblem): SyncState => ({
  ...state, outline, stall: stallBehind(state),
  poison: isRepaired(state.poison) ? undefined : state.poison,
});

/** The online-only banner, keeping `prev` when it already says the same. */
const onlineOnly = (
  prev: SyncState["gone"], error: string, held: boolean,
): Of<"replica-unusable"> =>
  prev?.error === error && (prev.paused === true) === held
    ? prev : { kind: "replica-unusable", error, ...(held ? { paused: true } : {}) };

/** A wedged replica and a failed recovery while the socket is up both need
 * the stalled banner and its reset; a failed recovery offline keeps its
 * read-only reason instead (computeEditability). */
function onMode(state: SyncState, next: ReplicaState,
                status: SyncStatus): SyncState {
  if (next.mode === "no-replica") {
    return {
      ...state, stall: undefined, stalled: undefined,
      gone: onlineOnly(state.gone, next.error, state.deliveryHeld === true),
      poison: needsWorker(state.poison) ? undefined : state.poison,
    };
  }
  if (state.gone || next.mode === "starting"
      || (next.mode === "recovery-failed" && status !== "connected")) {
    return state;
  }
  if (next.mode === "ready") {
    return {
      ...state, stalled: undefined,
      stall: state.stall?.reset === "running" ? state.stall : undefined,
    };
  }
  // The engine reports the stall again on every retry, which must not stomp a
  // reset the user is watching.
  return {
    ...state, stalled: next.error,
    stall: state.stall ? { ...state.stall, error: next.error }
      : idleStall(next.error),
  };
}

/** A reset's phase. A problem that outranks the stall stays shown and the
 * phase is not kept. A reset event can come with no stall reported, e.g. in
 * tests that drive one directly. */
const onReset = (
  state: SyncState,
  phase: Pick<StalledProblem, "reset" | "pending" | "resetError">,
): SyncState => state.poison || state.outline || state.gone ? state : {
  ...state,
  stall: { kind: "replica-stalled", error: state.stall?.error ?? "", ...phase },
};

function onDismiss(state: SyncState): SyncState {
  const shown = shownProblem(state);
  switch (shown?.kind) {
    case "rejected-batch":
      return isRepaired(shown) ? { ...state, poison: undefined } : state;
    case "outline-rejected":
      return isRepaired(shown) ? { ...state, outline: undefined } : state;
    case "replica-stalled":
      // Idle and running are the only sign a user has that local data is
      // broken, so only a reset's outcome may be dismissed. The next stall
      // report raises the banner again, idle.
      return shown.reset === "blocked" || shown.reset === "failed"
        ? { ...state, stall: undefined } : state;
    default:
      return state;
  }
}

function nextState(state: SyncState, event: SyncEvent): SyncState {
  switch (event.type) {
    case "replica-state":
      return onMode(state, event.state, event.status);
    case "poison-mark-failed":
      return withPoison(state, {
        kind: "rejected-batch", event: event.event, repair: "mark-failed",
        error: event.error,
      });
    case "repair-started":
      return withPoison(state, {
        kind: "rejected-batch", event: event.event, repair: "running",
      });
    case "repair-succeeded":
      return withPoison(state, {
        kind: "rejected-batch", event: event.event, repair: "repaired",
      });
    case "repair-failed":
      return withPoison(state, {
        kind: "rejected-batch", event: event.event, repair: "failed",
        error: event.error,
      });
    case "poison-discovery-failed":
      return withPoison(state, { kind: "poison-discovery", error: event.error });
    case "poison-intents-discarded":
      // Only the phase that reports the discarded intents: a late click must
      // not end a repair.
      return state.poison?.kind === "rejected-batch"
          && state.poison.repair === "mark-failed"
        ? { ...state, poison: undefined } : state;
    case "poison-discovery-cleared":
      return state.poison?.kind === "poison-discovery"
        ? { ...state, poison: undefined } : state;
    case "outline-repair-started":
      return withOutline(state, {
        kind: "outline-rejected", repair: "running", error: event.error,
      });
    case "outline-repair-succeeded":
      return withOutline(state, {
        kind: "outline-rejected", repair: "repaired", error: event.error,
      });
    case "outline-repair-failed":
      return withOutline(state, {
        kind: "outline-rejected", repair: "failed", error: event.error,
        repairError: event.repairError,
      });
    case "reset-started":
      return onReset(state, { reset: "running" });
    case "reset-blocked":
      return onReset(state, { reset: "blocked", pending: event.pending });
    case "reset-failed":
      return onReset(state, { reset: "failed", resetError: event.error });
    case "reset-succeeded":
      return { ...state, stall: undefined, stalled: undefined };
    case "dismiss":
      return onDismiss(state);
    case "delivery-held":
      return {
        ...state, deliveryHeld: event.held ? true : undefined,
        gone: state.gone && onlineOnly(state.gone, state.gone.error, event.held),
      };
    case "ops-skipped":
      return state;
    default: {
      const exhaustive: never = event;
      throw new Error(`unhandled sync event: ${String(exhaustive)}`);
    }
  }
}

/** Whether views must refetch. Those that fetched while the replica was still
 * starting do so only on a bump, so one is forced when the replica turns ready
 * and the socket has not (re)connected. */
function bumpsResync(event: SyncEvent): boolean {
  switch (event.type) {
    case "replica-state":
      return event.prev !== "ready" && event.state.mode === "ready"
        && event.status !== "connected";
    case "repair-succeeded":
    case "outline-repair-succeeded":
    case "reset-succeeded":
    case "ops-skipped":
      return true;
    default:
      return false;
  }
}

export const transitionSync = (
  state: SyncState, event: SyncEvent,
): SyncTransition => ({
  state: nextState(state, event),
  effects: bumpsResync(event) ? [{ type: "bump-resync" }] : [],
});
