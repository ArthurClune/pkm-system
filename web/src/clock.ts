// pattern: Imperative Shell
// The time a deadline or a backoff is judged by. The sync property suite
// passes its own, which a slow machine cannot run out.

export interface Clock {
  now(): number;
  /** Runs `run` once `ms` have passed, unless the result is called first. */
  after(ms: number, run: () => void): () => void;
}

export const wallClock: Clock = {
  now: () => Date.now(),
  after: (ms, run) => {
    const timer = setTimeout(run, ms);
    return () => { clearTimeout(timer); };
  },
};
