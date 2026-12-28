// pattern: Imperative Shell
// The loop every gate property file shares: run the property with the
// gate's seed, path and time budget and judge the result, and register one
// teeth test per mutant. Fixed scenarios, server setup and the per-file
// constants stay in the driver files.
import * as fc from "fast-check";
import { appendFileSync } from "node:fs";
import { test } from "vitest";
import { PATH, SEED } from "./env";
import { budgetReport, failureReport } from "./gateReport";
import { runDetails } from "./runDetails";
import { bump, type Reach, reachProblems, showTally, type Tally } from "./reach";

/** The label the gate counts once per example run. */
export const EXAMPLES = "examples";

type Arbs<Ts extends unknown[]> = { [K in keyof Ts]: fc.Arbitrary<Ts[K]> };

/** A property over `arbs` drawn as one tuple. fast-check passes a predicate
 * its execution context after the drawn values, and one argument keeps the
 * two apart. The draws and the replay paths are those of the arbitraries
 * passed singly. */
const propertyOf = <Ts extends [unknown, ...unknown[]]>(
  arbs: Arbs<Ts>, predicate: (drawn: Ts) => Promise<void>,
): fc.Property<[Ts]> => fc.property(fc.tuple<Ts>(...arbs), (drawn) => predicate(drawn));

interface GateRun<Ts extends [unknown, ...unknown[]]> {
  /** "journal property": leads every message. */
  suite: string;
  /** The `--file` value in the replay line. */
  file: string;
  /** In the order fast-check draws them: a place fixes what a seed and
   * path replay, so a new arbitrary goes last. */
  arbs: Arbs<Ts>;
  /** Throws on a finding. */
  predicate: (...args: Ts) => Promise<void>;
  numRuns: number;
  /** The whole property, shrinking included. Cut off while shrinking, it
   * fails with the smallest counterexample so far; cut off before any
   * failure, it fails as a budget problem, never as a finding. */
  limitMs: number;
  /** The report body for a counterexample. */
  show: (counterexample: Ts) => string;
  /** Runs after the property, before its result is judged. */
  settle?: () => Promise<void>;
}

/** `tally` is emptied before the run, so it holds only what the run's
 * examples write; the gate counts EXAMPLES into it and prints it
 * afterwards. `reach` floors are judged on it after a passing run. */
type Counted =
  | { tally?: undefined; reach?: undefined; showTally?: undefined }
  | { tally: Tally; reach?: Reach; showTally?: (tally: Tally) => string };

export type GateProperty<Ts extends [unknown, ...unknown[]]> = GateRun<Ts> & Counted;

export async function checkGateProperty<Ts extends [unknown, ...unknown[]]>(
  p: GateProperty<Ts>,
): Promise<fc.RunDetails<[Ts]>> {
  const tally = p.tally;
  tally?.clear();
  const details = await runDetails(propertyOf(p.arbs, async (drawn) => {
    if (tally) bump(tally, EXAMPLES);
    await p.predicate(...drawn);
  }), { numRuns: p.numRuns, seed: SEED, path: PATH, limitMs: p.limitMs });
  await p.settle?.();
  if (tally) console.log(p.showTally?.(tally) ?? showTally(p.suite, tally, EXAMPLES));
  const report = (): string => failureReport({
    suite: p.suite, file: p.file, numRuns: details.numRuns, numShrinks: details.numShrinks,
    shrinkCutOff: details.interrupted && details.counterexample !== null, seed: details.seed,
    path: details.counterexamplePath ?? null, error: details.errorInstance,
    body: details.counterexample === null ? "counterexample: none"
      : p.show(details.counterexample[0]),
  });
  // Failed first: fast-check sets interrupted as well when the time limit
  // cuts a failure's shrinking off (the counterexample is the smallest so
  // far) and when fc.pre skipped too many examples (there is none).
  // Interrupted alone is the time limit reached before any failure.
  if (details.failed) fail(report());
  if (details.interrupted) {
    fail(budgetReport({ suite: p.suite, numRuns: details.numRuns, wanted: p.numRuns,
                        seed: details.seed }));
  }
  if (p.reach) judgeReach(p.suite, p.tally, p.reach, details.seed);
  return details;
}

/** After a passing run: appends the tally to PROPTEST_REACH_LOG when that
 * is set, then fails on any floor the tally misses. A replayed path's tally
 * counts one counterexample, not a run, so it is neither logged nor
 * judged. */
export function judgeReach(suite: string, tally: ReadonlyMap<string, number>,
                           reach: Reach, seed: number | undefined = SEED): void {
  if (PATH !== undefined) return;
  const log = process.env.PROPTEST_REACH_LOG;
  if (log) {
    appendFileSync(log, `${JSON.stringify({
      suite, per: reach.per, tally: Object.fromEntries(tally) })}\n`);
  }
  const problems = reachProblems(tally, reach);
  if (problems.length > 0) {
    fail(`${suite} missed its reach floors (seed ${seed ?? "unseeded"}):\n` +
         problems.map((line) => `  ${line}`).join("\n"));
  }
}

function fail(text: string): never {
  console.error(text);
  throw new Error(text);
}

/** What a property throws for a finding: one problem per line. */
class PropertyReport extends Error {}

export interface MutantCase {
  /** A catch counts only when a problem line names one of these. */
  readonly catches: readonly string[];
  /** Puts the mutant in place before its run. */
  readonly arm?: () => void | Promise<void>;
  /** Takes it out again, however the run ended. */
  readonly disarm?: () => void | Promise<void>;
}

interface MutantRun<Ts extends [unknown, ...unknown[]], M extends MutantCase> {
  arbs: Arbs<Ts>;
  problems: (mutant: M, ...args: Ts) => Promise<readonly string[]>;
  numRuns: number;
  limitMs: number;
  /** By default a line names a catch by leading with "<catch>: ". */
  caughtBy?: (line: string, catches: string) => boolean;
}

/** Runs the property against one armed mutant and throws unless some
 * example fails with a problem line that `caughtBy` accepts for one of the
 * mutant's `catches`. A crash is not the property seeing the bug. Neither is
 * another invariant failing alone, but the run goes on past it: one bug can
 * show as different invariants in different examples, and which of them is
 * drawn first is the seed's choice. */
export async function assertMutantCaught<Ts extends [unknown, ...unknown[]],
                                         M extends MutantCase>(
  p: MutantRun<Ts, M>, name: string, mutant: M,
): Promise<void> {
  const caughtBy = p.caughtBy ?? ((line, c) => line.startsWith(`${c}: `));
  const named = (line: string): boolean => mutant.catches.some((c) => caughtBy(line, c));
  // the problems of the first example that only other invariants saw
  let unnamed: readonly string[] | undefined;
  await mutant.arm?.();
  let details: fc.RunDetails<[Ts]>;
  try {
    details = await runDetails(propertyOf(p.arbs, async (drawn) => {
      const problems = await p.problems(mutant, ...drawn);
      if (problems.some(named)) throw new PropertyReport(problems.join("\n"));
      if (problems.length > 0) unnamed ??= problems;
    }), { numRuns: p.numRuns, seed: SEED, endOnFailure: true, limitMs: p.limitMs });
  } finally {
    await mutant.disarm?.();
  }
  if (!details.failed) {
    const cutOff = details.interrupted
      ? ` (cut off by the ${p.limitMs / 1000}s time limit, not a full run)` : "";
    const survived = `survived ${details.numRuns} runs${cutOff} (seed ${details.seed}): ${name}`;
    throw new Error(unnamed === undefined ? `mutant ${survived}`
      : `mutant caught, but not by ${mutant.catches.join(" or ")}; it ${survived}:\n` +
        unnamed.join("\n"));
  }
  if (!(details.errorInstance instanceof PropertyReport)) {
    throw new Error(`mutant caught by a thrown error, not a property report` +
      ` (seed ${details.seed}): ${name}: ${String(details.errorInstance)}`);
  }
  console.log(`teeth: ${name}: caught after ${details.numRuns} runs` +
    ` (seed ${details.seed}, path ${details.counterexamplePath ?? "none"})`);
}

/** Registers one test per mutant: assertMutantCaught must pass for it. */
export function expectMutantsCaught<Ts extends [unknown, ...unknown[]], M extends MutantCase>(
  p: MutantRun<Ts, M> & {
    /** "journal property": a test is "the journal property catches: …". */
    suite: string;
    mutants: Readonly<Record<string, M>>;
  },
): void {
  for (const [name, mutant] of Object.entries(p.mutants)) {
    test(`the ${p.suite} catches: ${name}`,
         () => assertMutantCaught(p, name, mutant), p.limitMs + 30_000);
  }
}
