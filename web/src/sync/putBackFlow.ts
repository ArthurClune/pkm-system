// pattern: Imperative Shell
// What the sync session (session.ts) does with the text dead page loads kept
// (unstoredStore.ts): claims it at startup and as other tabs end, has the
// queue put it back, and gives back each claim that is not finished. A claim's
// lock is held until its last entry goes, so a path that forgot one would
// keep its text from every other page load for as long as this page lives.
import type { OpQueue, PutBackOutcome, WriteTicket } from "./opQueue";
import type { DraftEntry } from "./unstoredCore";
import type { Claim, UnstoredStore } from "./unstoredStore";

/** How long startup waits for the answers about dead page loads' locks. The
 * locks are asked for with `ifAvailable`, whose answer takes milliseconds. This
 * is reached when the browser's lock service has stopped, or when the page was
 * frozen or its main thread blocked for as long. */
export const CLAIM_LIMIT_MS = 2_000;

export interface PutBackFlow {
  /** Once, at the session's startup. Null when no other page load has left
   * anything; else how startup puts it back: what this returns is called when
   * stored rows may be given new ids, and resolves, never rejecting, once the
   * text is back or left as it was. The queue keeps the place for it from
   * now. Claims that come later are put back as they come. */
  begin(): (() => Promise<void>) | null;
  /** Gives back every claim still held, its entries left as they are. */
  dispose(): void;
}

export function createPutBackFlow(deps: {
  unstored: UnstoredStore | undefined;
  queue: Pick<OpQueue, "putBack" | "putBackLate">;
  /** False once the session ends or its owner has unmounted. */
  live: () => boolean;
  showRefused: (draft: DraftEntry, forget: () => void) => void;
  /** Have the views show what startup's own reads do not cover, once the
   * server has it. */
  refresh: () => Promise<void>;
  /** Have the views read again as things stand. Left out only where there
   * are no views. */
  reread?: () => void;
}): PutBackFlow {
  const { unstored, queue, live } = deps;
  const held = new Set<Claim>();
  let stopHearing = (): void => undefined;
  let stopWaiting = (): void => undefined;

  const giveBack = (claim: Claim): void => {
    held.delete(claim);
    claim.release();
  };

  const refreshOnceDelivered = async (
    tickets: readonly WriteTicket[],
  ): Promise<void> => {
    if (tickets.length === 0) return;
    await Promise.all(tickets.map((t) => t.delivered));
    if (live()) await deps.refresh();
  };

  /** A draft that cannot be shown is left for a later page load; the rest of
   * its claim may be in the lane or in another notice. */
  const show = (claims: readonly Claim[], draft: DraftEntry): void => {
    try {
      deps.showRefused(draft, () => unstored?.remove(draft.id));
    } catch (error: unknown) {
      console.error("a draft that is refused could not be shown", error);
      claims.find((c) => c.entries.includes(draft))?.leave(draft.id);
    }
  };

  /** Sees `claims` through `putBack`. Only what startup stores is told as
   * leftovers (OpQueue.adoptLeftovers); the rest shows by a refresh. */
  const run = async (
    claims: Promise<readonly Claim[]>, late: boolean,
    putBack: () => Promise<PutBackOutcome>,
  ): Promise<void> => {
    try {
      const outcome = await putBack();
      const taken = await claims;
      if (outcome.status === "left" && outcome.error !== undefined) {
        console.error("unstored text was not put back", outcome.error);
      }
      if (!live() || outcome.status === "left") {
        taken.forEach(giveBack);
        return;
      }
      outcome.left.forEach(giveBack);
      outcome.refused.forEach((draft) => { show(taken, draft); });
      if (late || outcome.status === "lane") {
        refreshOnceDelivered(outcome.tickets).catch((error: unknown) => {
          console.error("refresh after a put-back failed", error);
        });
      }
      // Offline a read is answered by the replica, which has the text now.
      if (late && outcome.status === "stored" && outcome.tickets.length > 0) {
        deps.reread?.();
      }
    } catch (error: unknown) {
      console.error("putting back unstored text failed", error);
      (await claims).forEach(giveBack);
    }
  };

  const takeLate = (claim: Claim): void => {
    if (!live()) {
      claim.release();
      return;
    }
    held.add(claim);
    void run(Promise.resolve([claim]), true, () => queue.putBackLate(claim));
  };

  /** The claims granted by the limit, or by the session's end. Every edit of
   * this page load waits for them, so one that comes after is put back as a
   * claim granted in mid-session is. */
  const claimInTime = (store: UnstoredStore): Promise<readonly Claim[]> =>
    new Promise((resolve) => {
      const inTime: Claim[] = [];
      let waiting = true;
      const close = (): void => {
        waiting = false;
        clearTimeout(limit);
        resolve(inTime);
      };
      const limit = setTimeout(() => {
        console.warn(
          "unstored text from an earlier page load is still waiting");
        close();
      }, CLAIM_LIMIT_MS);
      stopWaiting = close;
      store.claimEarlier((claim) => {
        if (!waiting) {
          takeLate(claim);
          return;
        }
        held.add(claim);
        inTime.push(claim);
      }).then(close, (error: unknown) => {
        console.error("asking for unstored text failed", error);
        close();
      });
    });

  return {
    begin() {
      if (unstored === undefined) return null;
      // Asked for first: hearing of later claims asks for every lock that is
      // left, and would wait for these behind startup.
      const claims = unstored.hasEarlier() ? claimInTime(unstored) : null;
      stopHearing = unstored.onLaterClaim(takeLate);
      if (claims === null) return null;
      let mayMove!: () => void;
      const moved = new Promise<void>((resolve) => { mayMove = resolve; });
      const done = run(claims, false,
                       () => queue.putBack(moved.then(() => claims)));
      return () => {
        mayMove();
        return done;
      };
    },
    dispose() {
      stopHearing();
      stopWaiting();
      [...held].forEach(giveBack);
    },
  };
}
