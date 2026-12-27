// pattern: Imperative Shell
// The time the sync suite judges by. It stands still while the test server
// owes an answer, and moves one TICK_MS for each turn this process gets, so
// neither a slow server nor a held-up machine can run a limit out. What is
// left for a limit to catch is a client that had its turns and did nothing.
//
// The recovery lease, its renewals, the replica's backoff retry, the paced
// answers and every "not within" rule read this clock. The queue's own
// backoff stays on real time. The clock never runs faster than that, so a
// retry due within a limit has fired.
//
// A server that never answers stops the clock for good. Then fetch's own
// timeout ends the request, or the property's budget, which is real time,
// ends the run.

import type { Clock } from "../../clock";

const TICK_MS = 5;

let now = 0;
let owed = 0;
const waiting = new Set<{ due: number; run: () => void }>();

setInterval(() => {
  if (owed > 0) return;
  now += TICK_MS;
  for (const w of [...waiting].filter(({ due }) => due <= now)) {
    if (waiting.delete(w)) w.run();
  }
}, TICK_MS).unref();

export const suiteNow = (): number => now;

/** Runs `run` once `ms` have passed on this clock; the result cancels it. */
export function after(ms: number, run: () => void): () => void {
  const w = { due: now + ms, run };
  waiting.add(w);
  return () => { waiting.delete(w); };
}

export const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => { after(ms, resolve); });

export const suiteClock: Clock = { now: suiteNow, after };

/** fetch to the test server, its body read, with the clock stopped. */
export async function serverFetch(url: string, init?: RequestInit): Promise<Response> {
  owed += 1;
  try {
    const res = await fetch(url, init);
    await res.clone().arrayBuffer();
    return res;
  } finally {
    owed -= 1;
  }
}
