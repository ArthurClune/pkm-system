// pattern: Functional Core
// What the feed store property draws: a sequence of what one tab, its queue,
// its socket, another device and a server do around the store. A request's
// read of the server and its answer are separate steps, as are a batch's
// arrival and its report, so anything can fall between them.
import * as fc from "fast-check";
import type { Mark } from "./arbitraries";

export type StoreOpDraw =
  | { readonly t: "text"; readonly pick: number; readonly mark: Mark }
  | { readonly t: "create"; readonly page: number; readonly mark: Mark }
  | { readonly t: "delete" | "collapse"; readonly pick: number }
  | { readonly t: "move"; readonly pick: number; readonly page: number };

export type StoreStep =
  /** This tab writes a batch; `onePage` says whether its scope names one. */
  | { readonly t: "local"; readonly ops: readonly StoreOpDraw[];
      readonly onePage: boolean }
  /** Another device's batch reaches the server; this tab hears later. */
  | { readonly t: "remote"; readonly ops: readonly StoreOpDraw[] }
  | { readonly t: "tell" }
  /** The replica takes a batch, or cannot. */
  | { readonly t: "settle"; readonly pick: number; readonly ok: boolean }
  /** The oldest batch the server has not had reaches it. */
  | { readonly t: "arrive" }
  /** The oldest batch that arrived is reported delivered. */
  | { readonly t: "ack" }
  /** The oldest batch that has not arrived is refused, or its queue is
   * disposed. */
  | { readonly t: "refuse" | "dispose" }
  /** A write that is no batch changes the server and is told at once. */
  | { readonly t: "other"; readonly pick: number }
  | { readonly t: "resync" }
  | { readonly t: "retry" }
  | { readonly t: "mount"; readonly done: boolean }
  | { readonly t: "unmount"; readonly pick: number }
  /** Stops the store when it runs, else starts it. */
  | { readonly t: "toggle" }
  /** The socket goes. With `lag` the replica has yet to take in the last
   * batch from another device. */
  | { readonly t: "drop"; readonly lag: boolean }
  | { readonly t: "reconnect" }
  /** An unanswered request reads the server now and answers later. */
  | { readonly t: "read"; readonly pick: number }
  /** A request is answered or fails; with `whole`, so are the others of its
   * load. */
  | { readonly t: "answer"; readonly pick: number; readonly ok: boolean;
      readonly whole: boolean }
  | { readonly t: "wait"; readonly ms: number };

export interface StoreExample {
  /** False: the first steps are told to a store that has not started. */
  readonly started: boolean;
  /** False: the socket is down from the first step. */
  readonly connected: boolean;
  readonly steps: readonly StoreStep[];
  /** Whether the server answers once the steps are over. */
  readonly healthy: boolean;
}

const pick = fc.nat({ max: 9 });
const page = fc.nat({ max: 2 });
const markArb = fc.constantFrom<Mark>("TODO", "DONE", null);

const opArb: fc.Arbitrary<StoreOpDraw> = fc.oneof(
  { weight: 6, arbitrary: fc.record({
    t: fc.constant("text" as const), pick, mark: markArb }) },
  { weight: 1, arbitrary: fc.record({
    t: fc.constant("create" as const), page, mark: markArb }) },
  { weight: 2, arbitrary: fc.record({
    t: fc.constantFrom("delete" as const, "collapse" as const), pick }) },
  { weight: 1, arbitrary: fc.record({
    t: fc.constant("move" as const), pick, page }) },
);
const opsArb = fc.array(opArb, { minLength: 1, maxLength: 2 });

const mostly = fc.oneof({ weight: 4, arbitrary: fc.constant(true) },
                        { weight: 1, arbitrary: fc.constant(false) });

const plain = <T extends StoreStep["t"]>(t: T, weight: number) =>
  ({ weight, arbitrary: fc.record({ t: fc.constant(t) }) });

/** `ok`: whether a request that is answered succeeds. */
const stepsArb = (ok: fc.Arbitrary<boolean>) => fc.array(fc.oneof(
  { weight: 5, arbitrary: fc.record({
    t: fc.constant("local" as const), ops: opsArb, onePage: mostly }) },
  { weight: 4, arbitrary: fc.record({
    t: fc.constant("remote" as const), ops: opsArb }) },
  plain("tell", 5),
  { weight: 4, arbitrary: fc.record({
    t: fc.constant("settle" as const), pick, ok: mostly }) },
  plain("arrive", 4),
  plain("ack", 4),
  plain("refuse", 1),
  plain("dispose", 1),
  { weight: 2, arbitrary: fc.record({
    t: fc.constant("other" as const), pick }) },
  plain("resync", 2),
  plain("retry", 1),
  { weight: 3, arbitrary: fc.record({
    t: fc.constant("mount" as const), done: fc.boolean() }) },
  { weight: 2, arbitrary: fc.record({
    t: fc.constant("unmount" as const), pick }) },
  plain("toggle", 1),
  { weight: 1, arbitrary: fc.record({
    t: fc.constant("drop" as const), lag: fc.boolean() }) },
  plain("reconnect", 1),
  { weight: 3, arbitrary: fc.record({
    t: fc.constant("read" as const), pick }) },
  { weight: 9, arbitrary: fc.record({
    t: fc.constant("answer" as const), pick, ok, whole: mostly }) },
  { weight: 7, arbitrary: fc.record({
    t: fc.constant("wait" as const),
    ms: fc.constantFrom(1, 150, 299, 300, 3_600_000) }) },
), { maxLength: 30, size: "max" });

export const storeExampleArb: fc.Arbitrary<StoreExample> = fc.oneof(
  { weight: 3, arbitrary: fc.record({
    started: mostly, connected: mostly, steps: stepsArb(mostly),
    healthy: fc.boolean() }) },
  // A bad link: offline from the start, and half the reads fail.
  { weight: 1, arbitrary: fc.record({
    started: fc.constant(true), connected: fc.constant(false),
    steps: stepsArb(fc.boolean()), healthy: fc.boolean() }) },
);
