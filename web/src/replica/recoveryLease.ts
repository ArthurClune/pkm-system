// pattern: Imperative Shell
// The worker's one queue of calls, and the recovery lease that can hold it.
// Ordinary database work runs in arrival order. A prepared recovery keeps its
// turn until its token is committed or aborted, or its deadline passes, so no
// later call touches a database being rebuilt.
//
//   idle --prepare--> held --commit--> committing --the work ends--> idle
//                     held --abort, or the deadline--> idle
//
// Only a held lease has a token to renew, commit or abort, a deadline and a
// timer, so nothing expires a commit once it has begun.

export const INVALID_TOKEN = "invalid or inactive recovery token";
/** A renewal, commit or abort for a lease that expired before it arrived. */
export const LEASE_EXPIRED = "the download paused too long to finish the repair";

interface Held<T> {
  state: "held";
  token: string;
  value: T;
  /** On `clockMs`; null never expires. */
  deadline: number | null;
  stopTimer: () => void;
  /** Gives up the turn, so the next call runs. */
  release: () => void;
}
type Lease<T> = { state: "idle" } | Held<T> | { state: "committing" };

export interface RecoveryLeaseDeps {
  clockMs: () => number;
  /** A timer on the same clock; the result stops it. */
  after: (ms: number, run: () => void) => () => void;
  newToken: () => string;
}

export interface RecoveryLease<T> {
  /** Ordinary work, in its turn. */
  run<R>(work: () => Promise<R> | R): Promise<R>;
  /** Take a turn and keep it. `capture` runs first, and its value goes to
   * the caller and to the commit. */
  prepare(deadline: number | null, capture: () => Promise<T> | T):
    Promise<{ token: string; value: T }>;
  /** The later deadline wins: a renewal delivered late never shortens it. */
  renew(token: string, deadline: number): void;
  commit(token: string, work: (value: T) => Promise<void> | void): Promise<void>;
  abort(token: string): void;
}

export function createRecoveryLease<T>(
  { clockMs, after, newToken }: RecoveryLeaseDeps,
): RecoveryLease<T> {
  let tail = Promise.resolve();
  let lease: Lease<T> = { state: "idle" };
  // Remembered so a late call can say why it is refused.
  let expiredToken: string | null = null;

  /** Wait for a turn; the caller owes a call to the release it gets. */
  const turn = async (): Promise<() => void> => {
    const before = tail;
    let release!: () => void;
    tail = new Promise<void>((done) => { release = done; });
    await before;
    return release;
  };
  const end = (held: Held<T>): void => {
    held.stopTimer();
    lease = { state: "idle" };
    held.release();
  };
  const expire = (held: Held<T>): void => {
    expiredToken = held.token;
    end(held);
  };
  const arm = (held: Held<T>): void => {
    held.stopTimer();
    if (held.deadline === null) return;
    held.stopTimer = after(Math.max(0, held.deadline - clockMs()), () => {
      // A timer can fire before the deadline the clock reads.
      if (held.deadline !== null && clockMs() < held.deadline) arm(held);
      else expire(held);
    });
  };
  /** The held lease `token` names, or a throw. One past its deadline expires
   * here first, so no call can revive it before its timer runs. */
  const take = (token: string): Held<T> => {
    if (lease.state === "held" && lease.deadline !== null
        && clockMs() >= lease.deadline) {
      expire(lease);
    }
    if (lease.state !== "held" || lease.token !== token) {
      throw new Error(token === expiredToken ? LEASE_EXPIRED : INVALID_TOKEN);
    }
    return lease;
  };

  return {
    async run(work) {
      const release = await turn();
      try { return await work(); } finally { release(); }
    },
    async prepare(deadline, capture) {
      const release = await turn();
      try {
        const value = await capture();
        if (deadline !== null && clockMs() >= deadline) {
          throw new Error("recovery preparation expired");
        }
        const held: Held<T> = {
          state: "held", token: newToken(), value, deadline,
          stopTimer: () => undefined, release,
        };
        lease = held;
        arm(held);
        return { token: held.token, value };
      } catch (error: unknown) {
        release();
        throw error;
      }
    },
    renew(token, deadline) {
      const held = take(token);
      if (held.deadline === null || deadline <= held.deadline) return;
      held.deadline = deadline;
      arm(held);
    },
    async commit(token, work) {
      const held = take(token);
      held.stopTimer();
      lease = { state: "committing" };
      try {
        await work(held.value);
      } finally {
        lease = { state: "idle" };
        held.release();
      }
    },
    abort(token) { end(take(token)); },
  };
}
