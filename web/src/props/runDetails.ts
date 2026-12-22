// pattern: Imperative Shell
// fast-check's assert reports only by throwing. This gives the details of
// how a run ended, for a caller that judges the outcome itself.
import * as fc from "fast-check";

export interface RunOptions {
  numRuns?: number;
  seed?: number;
  path?: string;
  endOnFailure?: boolean;
  /** Interrupts the whole run, shrinking included. A run it cut off before
   * any failure has `interrupted` set and `failed` unset. */
  limitMs?: number;
}

export async function runDetails<Ts>(
  property: fc.Property<Ts>, { limitMs, ...params }: RunOptions = {},
): Promise<fc.RunDetails<Ts>> {
  const ended: fc.RunDetails<Ts>[] = [];
  const collect: fc.Plugin<Ts> =
    () => ({ onAllRunsComplete: (details) => { ended.push(details); } });
  try {
    await fc.assert(property, {
      ...params, noDefaultPlugins: true,
      plugins: [
        ...(limitMs === undefined ? [] : [fc.interruptAfterTimeLimit(limitMs)]),
        collect,
      ],
    });
  } catch (error: unknown) {
    // The limit's plugin throws when it cut off a run no example of which
    // had finished. The details say so too, so that is not an error here.
    if (!ended.some((details) => details.interrupted && !details.failed)) throw error;
  }
  if (ended.length === 0) throw new Error("fast-check ended a run without reporting its details");
  return ended[0];
}
