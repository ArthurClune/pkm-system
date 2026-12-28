// pattern: Functional Core
// What the todo feed property draws: a sequence of steps one tab, another
// device and a server take. A batch's arrival and its ack, a remote batch and
// the news of it, and a load's start, its read and its answer are all
// separate steps, so anything can fall between them.
import * as fc from "fast-check";

export type OpDraw =
  | { readonly t: "text"; readonly pick: number; readonly mark: Mark;
      readonly titled: boolean }
  | { readonly t: "create"; readonly under: number | null;
      readonly mark: Mark; readonly page: number }
  /** Undo of a delete: a block this tab deleted is made again. */
  | { readonly t: "again"; readonly pick: number; readonly mark: Mark }
  | { readonly t: "delete" | "collapse"; readonly pick: number }
  | { readonly t: "move"; readonly pick: number; readonly page: number };

export type Mark = "TODO" | "DONE" | null;

export type Step =
  /** This tab edits; `titled` says whether its batch names a page. */
  | { readonly t: "local"; readonly ops: readonly OpDraw[];
      readonly titled: boolean }
  /** This tab hears of a batch an earlier page load made; none of its own
   * has reached the server by then. */
  | { readonly t: "left"; readonly ops: readonly OpDraw[] }
  /** Another device's batch reaches the server; this tab hears later. */
  | { readonly t: "remote"; readonly ops: readonly OpDraw[] }
  | { readonly t: "tell" }
  /** The oldest local batch the server has not had reaches it. */
  | { readonly t: "arrive" }
  /** A local batch that arrived is reported delivered: the oldest when
   * `pick` is 0, else a later one ahead of it. */
  | { readonly t: "ack"; readonly pick: number }
  /** The server refuses the oldest local batch it has not had. */
  | { readonly t: "refuse" }
  | { readonly t: "store"; readonly pick: number }
  | { readonly t: "want" }
  | { readonly t: "start" }
  /** An outstanding load reads the server now and answers later. */
  | { readonly t: "read"; readonly pick: number }
  | { readonly t: "answer"; readonly pick: number; readonly ok: boolean };

export interface Example { readonly steps: readonly Step[] }

const pick = fc.nat({ max: 9 });
const page = fc.nat({ max: 2 });
const markArb: fc.Arbitrary<Mark> = fc.oneof(
  { weight: 3, arbitrary: fc.constant(null) },
  { weight: 2, arbitrary: fc.constant("TODO" as const) },
  { weight: 1, arbitrary: fc.constant("DONE" as const) });

const opArb: fc.Arbitrary<OpDraw> = fc.oneof(
  { weight: 8, arbitrary: fc.record({
    t: fc.constant("text" as const), pick, mark: markArb,
    titled: fc.boolean() }) },
  { weight: 2, arbitrary: fc.record({
    t: fc.constant("create" as const), mark: markArb, page,
    under: fc.option(pick) }) },
  { weight: 3, arbitrary: fc.record({
    t: fc.constant("again" as const), pick, mark: markArb }) },
  { weight: 3, arbitrary: fc.record({
    t: fc.constantFrom("delete" as const, "collapse" as const), pick }) },
  { weight: 1, arbitrary: fc.record({
    t: fc.constant("move" as const), pick, page }) },
);
const opsArb = fc.array(opArb, { minLength: 1, maxLength: 2 });

const plain = <T extends Step["t"]>(t: T, weight: number) =>
  ({ weight, arbitrary: fc.constant({ t }) });

export const stepArb: fc.Arbitrary<Step> = fc.oneof(
  { weight: 6, arbitrary: fc.record({
    t: fc.constant("local" as const), ops: opsArb,
    titled: fc.oneof({ weight: 4, arbitrary: fc.constant(true) },
                     { weight: 1, arbitrary: fc.constant(false) }) }) },
  { weight: 2, arbitrary: fc.record({
    t: fc.constant("left" as const), ops: opsArb }) },
  { weight: 4, arbitrary: fc.record({
    t: fc.constant("remote" as const), ops: opsArb }) },
  plain("tell", 5),
  plain("arrive", 5),
  { weight: 5, arbitrary: fc.record({
    t: fc.constant("ack" as const),
    pick: fc.oneof({ weight: 3, arbitrary: fc.constant(0) },
                   { weight: 1, arbitrary: fc.nat({ max: 3 }) }) }) },
  plain("refuse", 1),
  plain("want", 1),
  plain("start", 5),
  { weight: 1, arbitrary: fc.record({
    t: fc.constant("store" as const), pick }) },
  { weight: 2, arbitrary: fc.record({
    t: fc.constant("read" as const), pick }) },
  { weight: 7, arbitrary: fc.record({
    t: fc.constant("answer" as const), pick,
    ok: fc.oneof({ weight: 5, arbitrary: fc.constant(true) },
                 { weight: 1, arbitrary: fc.constant(false) }) }) },
);

const stepsArb = (maxLength: number) =>
  fc.array(stepArb, { maxLength, size: "max" });

/** A block typed over, deleted and made again here, the last batch reported
 * first. Single steps almost never line up to give this. */
const lateReportArb: fc.Arbitrary<readonly Step[]> = fc.record({
  pick, typed: markArb, made: markArb, ack: fc.nat({ max: 3 }),
}).map(({ pick: at, typed, made, ack }): readonly Step[] => [
  { t: "local", titled: true,
    ops: [{ t: "text", pick: at, mark: typed, titled: true }] },
  { t: "local", titled: true, ops: [{ t: "delete", pick: at }] },
  { t: "local", titled: true, ops: [{ t: "again", pick: 0, mark: made }] },
  { t: "arrive" }, { t: "arrive" }, { t: "arrive" }, { t: "ack", pick: ack },
]);

export const exampleArb: fc.Arbitrary<Example> = fc.record({
  steps: fc.oneof(
    { weight: 19, arbitrary: stepsArb(40) },
    { weight: 1, arbitrary: fc.tuple(stepsArb(16), lateReportArb, stepsArb(16))
      .map((parts) => parts.flat()) }),
});
