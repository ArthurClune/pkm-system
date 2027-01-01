// @vitest-environment node
// The session's own guard: createPutBackFlow never rejects, so this gives the
// session one that does.
import { expect, test, vi } from "vitest";
import { clientIdOf } from "../test-helpers";
import { memReplica } from "./memReplica";
import { createSyncSession } from "./session";

vi.mock("./putBackFlow", () => ({
  createPutBackFlow: () => ({
    begin: () => () => Promise.reject(new Error("put-back failed")),
    dispose: () => undefined,
  }),
}));

test("a put-back that rejects holds up neither startup nor the first connect",
async () => {
  const nil = () => undefined;
  const resync = vi.fn();
  const pull = vi.fn(async () => { throw new Error("offline"); });
  const session = createSyncSession({
    replica: memReplica(), clientId: clientIdOf("here"), fetchJson: pull,
    queue: { poisonStore: { read: () => [], write: nil } },
    outlines: { track: nil, trackLeftover: nil, hear: nil, forgetLeftovers: nil,
                showRefused: nil, hearPages: nil, attachReplay: nil, retryPutOffReads: nil,
                repairSessions: async (onStable) => { onStable(); } },
    report: { status: nil, replicaState: nil, problem: nil, resync,
              pending: nil, unsentInMemory: nil },
  });
  await session.startup();
  const connected = session.onSocketStatus(true).then(() => "connected");
  const late = new Promise((done) => { setTimeout(done, 500, "waiting"); });
  await expect(Promise.race([connected, late])).resolves.toBe("connected");
  session.dispose();
});
