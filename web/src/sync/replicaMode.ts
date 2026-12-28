// pattern: Functional Core
// The replica's mode and the backoff retry that a failed pull or start arms:
// when a mode is reported, when a run of failures stalls the replica, and
// when a retry is armed or cancelled. replicaSync.ts owns the timer and the
// passes, judges each error, and dispatches here; this module only decides.
// Cases: docs/architecture/contracts/sync-recovery.md § Replica mode.

export type ReplicaState =
  | { mode: "starting" }
  /** No database this session can use: a failed open, a worker that died,
   * or no replica in this environment. Terminal: no other mode follows. */
  | { mode: "no-replica"; error: string }
  | { mode: "ready" }
  | { mode: "recovery-failed"; error: string }
  | { mode: "stalled"; error: string };

export const STALL_AFTER_FAILURES = 3;
export const RETRY_BASE_MS = 1000;
export const RETRY_MAX_MS = 60000;

export interface ReplicaModeState {
  /** The last mode reported. */
  mode: ReplicaState;
  /** The database has had a usable snapshot this session. Kept beside the
   * mode, since a replica may stall before or after its start. */
  started: boolean;
  /** Counted failures since the last success. */
  failures: number;
  /** The first retry's delay, and the next one's. */
  retryBase: number;
  retryDelay: number;
  /** A retry timer is armed. */
  retryArmed: boolean;
  /** The owner is torn down: no retry is armed again. */
  stopped: boolean;
}

export function createReplicaMode(retryBase = RETRY_BASE_MS): ReplicaModeState {
  return {
    mode: { mode: "starting" }, started: false, failures: 0,
    retryBase, retryDelay: retryBase, retryArmed: false, stopped: false,
  };
}

export type ReplicaModeEvent =
  /** A start succeeded, or Reset local data did. */
  | { type: "started" }
  | { type: "pass-succeeded" }
  /** A pull or a start failed. `counts`: towards the stall. */
  | { type: "failed"; error: string; counts: boolean; offline: boolean }
  /** A recovery that reports its own failure failed. */
  | { type: "recovery-failed"; error: string }
  /** The database is gone for the session. */
  | { type: "gone"; error: string }
  | { type: "retry-fired" }
  | { type: "stop" };

export type ReplicaModeEffect =
  | { type: "clear-timer" }
  | { type: "start-timer"; delayMs: number }
  | { type: "report"; state: ReplicaState };

/** A report comes last, since its listener may dispatch again: a timer
 * effect run after it could undo what that listener asked for. */
export interface ReplicaModeTransition {
  state: ReplicaModeState;
  effects: readonly ReplicaModeEffect[];
}

export const isGone = (s: ReplicaModeState): boolean =>
  s.mode.mode === "no-replica";

function succeeded(state: ReplicaModeState, report: boolean): ReplicaModeTransition {
  const mode: ReplicaState = report ? { mode: "ready" } : state.mode;
  return {
    state: { ...state, mode, failures: 0, retryDelay: state.retryBase,
             retryArmed: false },
    effects: report ? [{ type: "clear-timer" }, { type: "report", state: mode }]
      : [{ type: "clear-timer" }],
  };
}

function failed(
  state: ReplicaModeState, event: ReplicaModeEvent & { type: "failed" },
): ReplicaModeTransition {
  const effects: ReplicaModeEffect[] = [];
  const next = { ...state };
  // No retry offline: it could only fail the same way, and the reconnect
  // starts the replica itself.
  if (!state.stopped && !event.offline && !state.retryArmed) {
    effects.push({ type: "start-timer", delayMs: state.retryDelay });
    next.retryArmed = true;
    next.retryDelay = Math.min(state.retryDelay * 2, RETRY_MAX_MS);
  }
  if (event.counts) {
    next.failures += 1;
    if (next.failures >= STALL_AFTER_FAILURES) {
      next.mode = { mode: "stalled", error: event.error };
      effects.push({ type: "report", state: next.mode });
    }
  }
  return { state: next, effects };
}

export function transitionReplicaMode(
  state: ReplicaModeState, event: ReplicaModeEvent,
): ReplicaModeTransition {
  if (isGone(state)) {
    // A stalled or recovery-failed banner would offer a Reset that cannot
    // work, so nothing is reported again. A start that was out when the
    // database went still counts as one.
    return { state: event.type === "started" ? { ...state, started: true } : state,
             effects: [] };
  }
  switch (event.type) {
    case "started":
      // Said even when ready already, as after a reset.
      return succeeded({ ...state, started: true }, true);
    case "pass-succeeded":
      return succeeded(state, state.mode.mode === "stalled" ||
                              state.mode.mode === "recovery-failed");
    case "failed":
      return failed(state, event);
    case "recovery-failed": {
      const mode: ReplicaState = { mode: "recovery-failed", error: event.error };
      return { state: { ...state, mode }, effects: [{ type: "report", state: mode }] };
    }
    case "gone": {
      const mode: ReplicaState = { mode: "no-replica", error: event.error };
      return {
        state: { ...state, mode, retryArmed: false },
        effects: [{ type: "clear-timer" }, { type: "report", state: mode }],
      };
    }
    case "retry-fired":
      return { state: { ...state, retryArmed: false }, effects: [] };
    case "stop":
      return { state: { ...state, stopped: true, retryArmed: false },
               effects: [{ type: "clear-timer" }] };
    default: {
      const exhaustive: never = event;
      throw new Error(`unhandled replica mode event: ${String(exhaustive)}`);
    }
  }
}
