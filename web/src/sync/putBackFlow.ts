// pattern: Imperative Shell
// What the sync session (session.ts) does with the text dead page loads kept
// (unstoredStore.ts): claims it at startup and as other tabs end, has the
// queue put it back, and gives back each claim that is not finished. A claim's
// lock is held until its last entry goes, so a path that forgot one would
// keep its text from every other page load for as long as this page lives.
import type { OpQueue, PutBackOutcome, WriteTicket } from "./opQueue";
import type { DraftEntry } from "./unstoredCore";
import type { Claim, UnstoredStore } from "./unstoredStore";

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
  /** Have the views show what startup's own reads do not cover. */
  refresh: () => Promise<void>;
}): PutBackFlow {
  const { unstored, queue, live } = deps;
  const held = new Set<Claim>();
  let stopHearing = (): void => undefined;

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

  const hold = (claims: readonly Claim[]): readonly Claim[] => {
    claims.forEach((claim) => held.add(claim));
    return claims;
  };

  /** Sees `claims` through `putBack`. Only what startup stores is told as
   * leftovers (OpQueue.adoptLeftovers); the rest shows by a refresh. */
  const run = async (
    claims: Promise<readonly Claim[]>, late: boolean,
    putBack: () => Promise<PutBackOutcome>,
  ): Promise<void> => {
    try {
      const outcome = await putBack();
      if (!live() || outcome.status === "left") {
        (await claims).forEach(giveBack);
        return;
      }
      outcome.left.forEach(giveBack);
      for (const draft of outcome.refused) {
        deps.showRefused(draft, () => unstored?.remove(draft.id));
      }
      if (late || outcome.status === "lane") {
        refreshOnceDelivered(outcome.tickets).catch((error: unknown) => {
          console.error("refresh after a put-back failed", error);
        });
      }
    } catch (error: unknown) {
      console.error("putting back unstored text failed", error);
      (await claims).forEach(giveBack);
    }
  };

  return {
    begin() {
      if (unstored === undefined) return null;
      // Asked for first: hearing of later claims asks for every lock that is
      // left, and would wait for these behind startup.
      const claims = unstored.hasEarlier()
        ? unstored.claimEarlier().then(hold) : null;
      stopHearing = unstored.onLaterClaim((claim) => {
        void run(Promise.resolve(hold([claim])), true,
                 () => queue.putBackLate(claim));
      });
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
      [...held].forEach(giveBack);
    },
  };
}
