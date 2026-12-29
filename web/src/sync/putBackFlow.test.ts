// @vitest-environment node
// When the views are refreshed for text put back, and what is heard when.
// session.putBack.test.ts has the same flow over the real queue and replica.
import { expect, test, vi } from "vitest";
import { batchIdOf, clientIdOf, defer, fakeUnstoredEnv, ticketIdOf, uidOf }
  from "../test-helpers";
import type { DeliveryOutcome, PutBackOutcome } from "./opQueue";
import { createPutBackFlow } from "./putBackFlow";
import { createUnstoredStore } from "./unstoredStore";

const turn = () => new Promise((done) => { setTimeout(done, 0); });

/** The flow beside a tab that keeps one batch, over a queue that answers as
 * `status` says, with one ticket. */
async function flow(status: "stored" | "lane", { dead }: { dead: boolean }) {
  const env = fakeUnstoredEnv();
  const tab = createUnstoredStore(env.tab(clientIdOf("tab")));
  const unstored = createUnstoredStore(env.tab(clientIdOf("next")));
  await turn();
  tab.putBatch(batchIdOf("b1"), [{ op: "delete", uid: uidOf("tuid-a") }], null);
  if (dead) env.kill(clientIdOf("tab"));
  const delivered = defer<DeliveryOutcome>();
  const outcome: PutBackOutcome = { status, refused: [], left: [], tickets: [{
    id: ticketIdOf("t1"), scope: [], delivered: delivered.promise,
    settled: Promise.resolve({ status: "persisted", pending: 1 }) }] };
  const refresh = vi.fn(async () => undefined);
  const putBackLate = vi.fn(async () => outcome);
  const made = createPutBackFlow({
    unstored, live: () => true, showRefused: () => undefined, refresh,
    queue: { putBackLate,
             putBack: async (claims) => { await claims; return outcome; } },
  });
  return { made, refresh, putBackLate, delivered,
           endTab: () => env.kill(clientIdOf("tab")) };
}

test("what startup stores needs no refresh: it is told as a leftover",
async () => {
  const { made, refresh, delivered } = await flow("stored", { dead: true });
  await made.begin()?.();
  delivered.resolve({ status: "delivered" });
  await turn();
  expect(refresh).not.toHaveBeenCalled();
});

test.each([
  { status: "delivered" }, { status: "failed", error: new Error("refused") },
] satisfies DeliveryOutcome[])(
  "what went to the lane is refreshed for once the server has answered: "
  + "$status", async (answer) => {
  const { made, refresh, delivered } = await flow("lane", { dead: true });
  await made.begin()?.();
  await turn();
  expect(refresh).not.toHaveBeenCalled();
  delivered.resolve(answer);
  await turn();
  expect(refresh).toHaveBeenCalledTimes(1);
});

test("so is a claim that comes later", async () => {
  const { made, refresh, delivered, endTab } =
    await flow("stored", { dead: false });
  await made.begin()?.();
  endTab();
  await turn();
  expect(refresh).not.toHaveBeenCalled();
  delivered.resolve({ status: "delivered" });
  await turn();
  expect(refresh).toHaveBeenCalledTimes(1);
});

test("a flow that has ended takes no later claim", async () => {
  const { made, putBackLate, endTab } = await flow("stored", { dead: false });
  await made.begin()?.();
  made.dispose();
  endTab();
  await turn();
  expect(putBackLate).not.toHaveBeenCalled();
});
