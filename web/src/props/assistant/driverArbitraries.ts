// pattern: Functional Core
// The chat driver property's alphabet: the user's actions, every way a
// request the driver sent can settle, and the clock, freely interleaved. A
// request's opening, each of its stream's events, its settling and the
// abort that may come before it are separate actions, so Stop, New chat and
// the timers land between any two of them.
//
// `settle` acts on one outstanding fake request (`pick` among them) with an
// outcome its state allows (driverRun.ts `settleStream` and siblings):
//   create   resolves, or fails
//   stream   before its response: opens, 404s, 409s (the server still holds
//            the last turn) or fails; once open: an event (text, a tool, a
//            confirm request, turn_done, an in-band error, turn_stopped),
//            ends, or fails; once aborted it mostly rejects with an
//            AbortError, but an opened one may still deliver an event or end
//   stop     resolves or fails; once aborted, rejects with an AbortError or
//            resolves (the answer was already on its way)
//   delete   resolves or fails
//   confirm  posts, fails, or 404s
// `tick` fires the driver's next timer, or moves the clock on by the stop
// fallback's whole bound.
import * as fc from "fast-check";

export type DriverAction =
  | { a: "send"; blank: boolean }
  | { a: "stop" }
  | { a: "newChat" }
  | { a: "answer"; allow: boolean }
  | { a: "settle"; pick: number; outcome: number }
  | { a: "tick"; to: "next" | "bound" };

/** `outcome` is a percentile; driverRun.ts maps it to a weighted outcome. */
export const OUTCOME_MAX = 99;

const rarely = fc.constantFrom(false, false, false, true);

export const driverActionArb: fc.Arbitrary<DriverAction> = fc.oneof(
  { weight: 4, arbitrary: fc.record({ a: fc.constant("send" as const), blank: rarely }) },
  { weight: 3, arbitrary: fc.constant({ a: "stop" as const }) },
  { weight: 2, arbitrary: fc.constant({ a: "newChat" as const }) },
  { weight: 3, arbitrary: fc.record({ a: fc.constant("answer" as const), allow: fc.boolean() }) },
  { weight: 14, arbitrary: fc.record({ a: fc.constant("settle" as const), pick: fc.nat({ max: 3 }),
                                       outcome: fc.nat({ max: OUTCOME_MAX }) }) },
  { weight: 3, arbitrary: fc.record({ a: fc.constant("tick" as const),
                                      to: fc.constantFrom("next" as const, "next" as const,
                                                          "bound" as const) }) },
);

const settle = (pick: number, min: number, max: number): fc.Arbitrary<DriverAction> =>
  fc.record({ a: fc.constant("settle" as const), pick: fc.constant(pick),
              outcome: fc.integer({ min, max }) });
const send = fc.constant<DriverAction>({ a: "send", blank: false });

/** An aborted stream's event arriving during the next turn: a stream opens,
 * New chat aborts it, another message goes out (and, sometimes, its own
 * stream opens), then the old stream delivers. Free draws line these up in
 * too few examples to rely on. The outcome ranges are driverRun.ts's. */
const lateEventScene: fc.Arbitrary<DriverAction[]> = fc.tuple(
  send, settle(0, 0, 79), settle(0, 0, 54),
  fc.constant<DriverAction>({ a: "newChat" }), send,
  fc.oneof(fc.constant<DriverAction[]>([]), fc.tuple(settle(1, 0, 79), settle(1, 0, 54))),
  settle(0, 50, 79),
).map(([a, b, c, d, e, opens, late]) => [a, b, c, d, e, ...opens, late]);

/** Free actions, one list in ten of them played after a scene. */
export const driverActionsArb: fc.Arbitrary<DriverAction[]> = fc.tuple(
  fc.oneof({ weight: 9, arbitrary: fc.constant<DriverAction[]>([]) },
           { weight: 1, arbitrary: lateEventScene }),
  fc.array(driverActionArb, { minLength: 1, maxLength: 40, size: "max" }),
).map(([scene, free]) => [...scene, ...free]);
