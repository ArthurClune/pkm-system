import { describe, expect, it, vi } from "vitest";
import { defer } from "../test-helpers";
import { catchUpReplica } from "./replicaCatchUp";

const never = () => new Promise<void>(() => undefined);
const clean = () => false;

describe("catchUpReplica", () => {
  it("says nothing of a replica that a pull caught up in time", async () => {
    const sync = { start: async () => true, pulled: vi.fn() };
    expect(await catchUpReplica(sync, clean, never)).toEqual({});
    expect(sync.pulled).not.toHaveBeenCalled();
  });

  it("is behind until a pull that ran out of time finishes", async () => {
    const pull = defer<boolean>();
    const sync = { start: () => pull.promise, pulled: vi.fn(never) };
    const answer = await catchUpReplica(sync, clean, async () => undefined);
    const caughtUp = vi.fn();
    void answer?.behindUntil?.then(caughtUp);
    await Promise.resolve();
    expect(caughtUp).not.toHaveBeenCalled();
    pull.resolve(true);
    await vi.waitFor(() => expect(caughtUp).toHaveBeenCalledTimes(1));
    expect(sync.pulled).not.toHaveBeenCalled();
  });

  it("is behind until a later pull works when this one fails", async () => {
    for (const start of [async () => false,
                         () => Promise.reject(new Error("down"))]) {
      const later = defer();
      const sync = { start, pulled: () => later.promise };
      const answer = await catchUpReplica(sync, clean, never);
      const caughtUp = vi.fn();
      void answer?.behindUntil?.then(caughtUp);
      await new Promise((resolve) => { setTimeout(resolve, 0); });
      expect(caughtUp).not.toHaveBeenCalled();
      later.resolve();
      await vi.waitFor(() => expect(caughtUp).toHaveBeenCalledTimes(1));
    }
  });

  it("has no answer while a refused batch may be on the replica's rows",
     async () => {
       for (const ends of [true, false]) {
         let refused = false;
         const start = async () => {
           await Promise.resolve();
           refused = true;
           return ends;
         };
         expect(await catchUpReplica({ start, pulled: never },
                                     () => refused, never)).toBeNull();
       }
     });
});
