// pattern: Imperative Shell
// Does the oracle have teeth? Each deliberately broken transport or server must
// make checkQuiescent fail with the invariant that exists to catch it; a clean
// run and a correctly handled bad batch must pass. If a broken scenario passes,
// the oracle is blind and the gate fails before the property runs.
import { afterEach, beforeAll, beforeEach, expect, test, vi } from "vitest";
import type { BatchId, SyncSeq } from "../../api/brands";
import type { BlockOp } from "../../api/ops";
import { sha256Hex } from "../../replica/sha256";
import { FIXTURE_PAGE } from "./arbitraries";
import { conflictNoise } from "./conflictNoise";
import { deleteWins } from "./deleteWins";
import { newDevice, startClient, type HarnessClient,
         type StartOptions } from "./harnessClient";
import { checkQuiescent, CursorWatch, OracleError, type Expectation,
         type Invariant } from "./oracle";
import { quiesce, QuiesceError } from "./quiesce";
import { START_MS } from "./model";
import { connectServer, type ServerControl } from "./serverControl";
import { suiteNow } from "./suiteClock";
import { entryKey } from "../../sync/unstoredCore";
import type { Broken } from "./transport";
import { captureFaultWarnings } from "../warningsCapture";
import { batchIdOf, clientIdOf, uidOf, orderIdxOf, rawTitleOf, seqOf } from "../../test-helpers";

captureFaultWarnings("sync teeth");

/** Armed, the next page load asks for nothing a dead one left, though nothing
 * failed. */
const skipped = vi.hoisted(() => ({ next: false }));

vi.mock("../../sync/putBackFlow", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../sync/putBackFlow")>();
  return {
    ...real,
    createPutBackFlow: (deps: Parameters<typeof real.createPutBackFlow>[0]) => {
      const flow = real.createPutBackFlow(deps);
      if (!skipped.next) return flow;
      skipped.next = false;
      return { ...flow, begin: () => null };
    },
  };
});

let server: ServerControl;
let clients: HarnessClient[] = [];

beforeAll(async () => {
  server = await connectServer();
});

beforeEach(async () => {
  await server.reset();
});

afterEach(async () => {
  await Promise.all(clients.map((c) => c.dispose()));
  clients = [];
});

async function start(name: string, broken?: Broken,
                     options?: StartOptions): Promise<HarnessClient> {
  const c = await startClient(name, server, broken, undefined, options);
  clients.push(c);
  return c;
}

const setText = (rawUid: string, text: string): BlockOp[] =>
  [{ op: "update_text", uid: uidOf(rawUid), text }];

/** The fixed command list every teeth scenario runs: A edits twice, B edits
 * once, both pull, then quiescence. Each client's delivery is awaited before
 * the next client acts, so a broken mode on A always meets A's two edits,
 * and A's first changes window always carries B's edit. */
async function scenario(broken?: Broken): Promise<{
  a: HarnessClient; b: HarnessClient; exp: Expectation;
}> {
  const a = await start("A", broken);
  const b = await start("B");
  const a1 = await a.edit(setText("pt_seed_1", "A one"));
  const a2 = await a.edit(setText("pt_seed_2", "A two"));
  await a.queue.drain();
  const b1 = await b.edit(setText("pt_seed_3", "B one"));
  await b.queue.drain();
  await a.pull();
  await b.pull();
  await quiesce([a, b], server);
  return {
    a, b,
    exp: { good: new Map([["A", [a1, a2]], ["B", [b1]]]), bad: new Set() },
  };
}

/** The invariants checkQuiescent reported, or [] when it passed. Logged, so
 * a run shows everything each scenario tripped, not just the one asserted. */
async function failures(
  label: string, run: Promise<void>,
): Promise<Invariant[]> {
  try {
    await run;
    console.log(`teeth ${label}: passed`);
    return [];
  } catch (error: unknown) {
    if (!(error instanceof OracleError)) throw error;
    console.log(`teeth ${label}: tripped ${error.failed.join(", ")}\n${error.message}`);
    return error.failed;
  }
}

test("clean run passes", async () => {
  const { a, b, exp } = await scenario();
  expect(await failures("clean", checkQuiescent([a, b], server, exp))).toEqual([]);
});

test("dropBatch trips accounting", async () => {
  const { a, b, exp } = await scenario("dropBatch");
  expect(await failures("dropBatch", checkQuiescent([a, b], server, exp)))
    .toContain("accounting");
});

test("reidBatch trips accounting", async () => {
  const { a, b, exp } = await scenario("reidBatch");
  expect(await failures("reidBatch", checkQuiescent([a, b], server, exp)))
    .toContain("accounting");
});

test("holdBatch trips per-client order", async () => {
  const { a, b, exp } = await scenario("holdBatch");
  expect(await failures("holdBatch", checkQuiescent([a, b], server, exp)))
    .toContain("per-client order");
});

test("skipWindow trips convergence", async () => {
  const { a, b, exp } = await scenario("skipWindow");
  expect(await failures("skipWindow", checkQuiescent([a, b], server, exp)))
    .toContain("convergence");
});

test("a tampered committed body trips accounting and serial replay", async () => {
  const { a, b, exp } = await scenario();
  const [a1] = exp.good.get("A") ?? [];
  const committed = new Map<BatchId, string>([
    ...a.transport.committed, ...b.transport.committed,
  ]);
  const body = committed.get(a1);
  expect(body).toContain("A one");
  committed.set(a1, (body ?? "").replace("A one", "tampered"));
  expect(await failures("tampered",
                        checkQuiescent([a, b], server, exp, { committed })))
    .toEqual(["accounting", "serial replay"]);
});

/** A edits and its batch lands; the generation rotates, so A's next pull
 * rebases through a snapshot download that a slow fault, or a starved
 * transport, stretches past the lease. */
async function slowRebaseScenario(broken?: Broken): Promise<{
  a: HarnessClient; b: HarnessClient; exp: Expectation;
}> {
  const a = await start("A", broken);
  const b = await start("B");
  if (broken === undefined) a.transport.arm("slowSnapshot");
  const a1 = await a.edit(setText("pt_seed_1", "before the rotation"));
  await a.queue.drain();
  await server.rotateGeneration();
  await a.pull();
  await quiesce([a, b], server);
  return { a, b, exp: { good: new Map([["A", [a1]], ["B", []]]), bad: new Set() } };
}

test("a rebase whose download outlasts the lease while it progresses passes", async () => {
  const { a, b, exp } = await slowRebaseScenario();
  expect(a.recoveries.some((r) => r.renewals > 0 && r.committedAt !== null)).toBe(true);
  expect(await failures("slow rebase", checkQuiescent([a, b], server, exp))).toEqual([]);
});

test("starveProgress trips lease held", async () => {
  const { a, b, exp } = await slowRebaseScenario("starveProgress");
  expect(a.recoveries.every((r) => r.renewals === 0)).toBe(true);
  expect(await failures("starveProgress", checkQuiescent([a, b], server, exp)))
    .toContain("lease held");
});

/** A renames Second to Third between two of its batches, pulls it, and the
 * second batch creates on Second, which the server then get_or_creates
 * afresh: where the rename falls among the batches decides which page the
 * create lands on, so a replay that puts it back in the wrong place, or not
 * at all, builds a different graph. */
async function renameScenario(): Promise<{
  a: HarnessClient; b: HarnessClient; exp: Expectation; committed: Map<BatchId, string>;
}> {
  const a = await start("A");
  const b = await start("B");
  const a1 = await a.edit(setText("pt_sec_1", "before the rename"));
  await a.queue.drain();
  await a.transport.fetchJson(`/api/page/${encodeURIComponent("Second")}/rename`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ new_title: "Third", allow_merge: false }),
  });
  await a.pull();
  const a2 = await a.edit([{
    op: "create", uid: uidOf("pt_A_1"), page_title: rawTitleOf("Second"),
    parent_uid: null, order_idx: orderIdxOf(0), text: "on a new Second",
  }]);
  await a.queue.drain();
  await quiesce([a, b], server);
  return {
    a, b,
    exp: { good: new Map([["A", [a1, a2]], ["B", []]]), bad: new Set() },
    committed: new Map([...a.transport.committed, ...b.transport.committed]),
  };
}

test("a run with a rename replays clean", async () => {
  const { a, b, exp } = await renameScenario();
  expect((await server.renames()).map((r) => r.new_title)).toEqual(["Third"]);
  expect(await failures("rename", checkQuiescent([a, b], server, exp))).toEqual([]);
});

test("an omitted rename trips serial replay", async () => {
  const { a, b, exp, committed } = await renameScenario();
  expect(await failures("omitted rename",
                        checkQuiescent([a, b], server, exp, { committed, renames: [] })))
    .toContain("serial replay");
});

test("a rename replayed after the wrong batch trips serial replay", async () => {
  const { a, b, exp, committed } = await renameScenario();
  const [rename] = await server.renames();
  const [, a2] = exp.good.get("A") ?? [];
  expect(rename.after_batch_id).not.toBe(a2);
  expect(await failures("misplaced rename", checkQuiescent(
    [a, b], server, exp, { committed, renames: [{ ...rename, after_batch_id: a2 }] })))
    .toContain("serial replay");
});

test("a replay that ignores the rename record's seqs trips serial replay", async () => {
  // Past every batch's seen_seq, so in the replay A's create has not seen the
  // rename, and follows it to Third.
  const { a, b, exp, committed } = await renameScenario();
  const renames = (await server.renames()).map((r) => ({ ...r, seq: seqOf(r.seq + 1000) }));
  expect(await failures("shifted rename seqs",
                        checkQuiescent([a, b], server, exp, { committed, renames })))
    .toContain("serial replay");
});

/** Batches posted as page loads would send them, for a history whose order no
 * timing may change. `findings` takes them as one device's. */
class Posted {
  readonly committed = new Map<BatchId, string>();

  async post(load: string, seen: SyncSeq, ...ops: BlockOp[]): Promise<void> {
    const id = batchIdOf(`batch_posted_${this.committed.size}`);
    const body = JSON.stringify({ client_id: load, batch_id: id, ops, seen_seq: seen });
    this.committed.set(id, body);
    const res = await server.postRaw(body);
    expect(res.status, await res.text()).toBe(200);
  }

  /** Edits of pt_seed_6, whose page nothing renames or deletes, in one
   * batch: each made on the text before it, the first on `base`. */
  edit(load: string, seen: SyncSeq, base: string, ...texts: string[]): Promise<void> {
    return this.post(load, seen, ...texts.map((text, i): BlockOp => ({
      op: "update_text", uid: uidOf("pt_seed_6"), text,
      base_text_hash: sha256Hex(texts[i - 1] ?? base) })));
  }

  /** What the checks that need no client say of it. */
  async findings(): Promise<string[]> {
    const run = {
      applied: await server.applied(), committed: this.committed,
      renames: await server.renames(), deletes: await server.deletes(),
    };
    const found = [
      ...deleteWins({ ...run, snapshot: await server.snapshot() }),
      ...conflictNoise({ ...run, copies: await server.copies(), lane: new Set(),
                         committedBy: new Map([["A", this.committed]]) }),
    ];
    const replayed = await failures("posted", checkQuiescent(
      [], server, { good: new Map(), bad: new Set() },
      { committed: this.committed, only: ["serial replay"] }));
    return [...found, ...replayed];
  }
}

const renamePage = async (from: string, to: string): Promise<SyncSeq> => {
  expect((await server.postRename(rawTitleOf(from), rawTitleOf(to))).status).toBe(200);
  return server.latestSeq();
};

const deletePage = async (named: string): Promise<void> => {
  expect((await server.postDelete(rawTitleOf(named))).status).toBe(200);
};

test("a stale batch may make a page whose title was only lent to one deleted", async () => {
  const seen = await server.latestSeq();
  await renamePage("Second", "Fourth");
  await deletePage("Fourth");
  const device = new Posted();
  await device.post("load-1", seen, {
    op: "create", uid: uidOf("pt_A_1"), page_title: rawTitleOf("Fourth"), parent_uid: null,
    order_idx: orderIdxOf(0), text: "on a page of its own" });
  expect(await pageTitles()).toContain("Fourth");
  expect(await device.findings()).toEqual([]);
});

/** A device links Second, syncs once the page is deleted, and types on in that
 * text after another page had the title and was deleted under it. By its sync
 * the title was only lent, and by the text it is a deleted page's. */
async function olderThanItsSync(): Promise<Posted> {
  const device = new Posted();
  await device.edit("load-1", await server.latestSeq(), "fixture 1", "[[Second]] a");
  await deletePage("Second");
  const seen = await server.latestSeq();
  await renamePage("Proptest", "Second");
  await deletePage("Second");
  await device.edit("load-1", seen, "[[Second]] a", "[[Second]] b");
  return device;
}

test("an edit of a text from before a delete leaves the page deleted", async () => {
  const device = await olderThanItsSync();
  expect(await pageTitles()).not.toContain("Second");
  expect(await device.findings()).toEqual([]);
});

test("one read as of its sync, the page back, trips delete wins", async () => {
  await server.setAgeTeeth(true);
  const device = await olderThanItsSync();
  expect(await pageTitles()).toContain("Second");
  expect((await device.findings())[0]).toMatch(/^Second was deleted .* and exists/);
});

test("nor does a ((ref)) typed in the block since hide that", async () => {
  await server.setAgeTeeth(true);
  const device = await olderThanItsSync();
  await device.edit("load-1", await server.latestSeq(), "[[Second]] b", "((pt_seed_6))");
  expect(await pageTitles()).toContain("Second");
  expect((await device.findings())[0]).toMatch(/^Second was deleted .* and exists/);
});

/** The copies a device's own edits leave by the contract (ownCopies.ts), drawn
 * too seldom to rely on. */
const OWN_COPIES: Record<string, (device: Posted, seen: SyncSeq) => Promise<string>> = {
  "a link taken out of a text an earlier page load sent": async (device, seen) => {
    await renamePage("Second", "Third");
    await device.edit("load-1", seen, "fixture 1", "[[Second]] one");
    await device.edit("load-2", seen, "[[Second]] one", "one");
    return "one";
  },
  "a link taken out beside a title taken between two syncs": async (device, seen) => {
    await renamePage("Second", "Third");
    const later = await renamePage("Proptest", "Fourth");
    await deletePage("Fourth");
    await device.edit("load-1", seen, "fixture 1", "[[Second]] [[Fourth]]");
    await device.edit("load-1", later, "[[Second]] [[Fourth]]", "[[Fourth]] x");
    return "Fourth x";
  },
  "a link read as of the sync, the edit before stored as sent": async (device, seen) => {
    const later = await renamePage("Second", "Fourth");
    await renamePage("Fourth", "Third");
    await device.edit("load-1", seen, "fixture 1", "[[Fourth]] one");
    await device.edit("load-1", later, "[[Fourth]] one", "[[Fourth]] two");
    return "[[Third]] two";
  },
  "a link taken out after a later sync, the edit before stored as sent": async (device, seen) => {
    const later = await renamePage("Second", "Fourth");
    await renamePage("Fourth", "Third");
    await device.edit("load-1", seen, "fixture 1", "[[Fourth]] one");
    await device.edit("load-1", later, "[[Fourth]] one", "one");
    return "one";
  },
};

test.each(Object.entries(OWN_COPIES))("%s leaves a copy that is no noise", async (_, history) => {
  const device = new Posted();
  const ends = await history(device, await server.latestSeq());
  const edited = (await server.snapshot()).blocks.find((blk) => blk.uid === "pt_seed_6");
  expect(edited?.text).toBe(ends);
  expect((await server.copies()).map((c) => c.batch_id)).toEqual(["batch_posted_1"]);
  expect(await device.findings()).toEqual([]);
});

/** A device alone takes its link out, its page renamed and back since. */
async function takesItsLinkOut(): Promise<Posted> {
  const device = new Posted();
  const seen = await server.latestSeq();
  await device.edit("load-1", seen, "fixture 1", "[[Second]] one");
  await renamePage("Second", "Third");
  await renamePage("Third", "Second");
  await device.edit("load-1", seen, "[[Second]] one", "one");
  return device;
}

test("a device's own link taken out after a rename undone leaves no copy", async () => {
  const device = await takesItsLinkOut();
  expect(await server.copies()).toEqual([]);
  expect(await device.findings()).toEqual([]);
});

test("a copy kept for any event of its title trips conflict noise", async () => {
  await server.setTypedTeeth(true);
  const device = await takesItsLinkOut();
  expect((await server.copies()).map((c) => c.batch_id)).toEqual(["batch_posted_1"]);
  expect((await device.findings())[0]).toMatch(/^op 0 of batch_posted_1 overwrote pt_seed_6 /);
});

/** A move that cannot be done gives the block a header, and then a device
 * types on across a rename it has not seen. */
async function typesOnUnderAHeader(): Promise<Posted> {
  const device = new Posted();
  const seen = await server.latestSeq();
  await device.post("load-1", seen, { op: "move", uid: uidOf("pt_seed_6"),
                                      parent_uid: uidOf("pt_gone_1"), order_idx: orderIdxOf(0) });
  await device.edit("load-1", seen, "fixture 1", "[[Second]] a");
  await renamePage("Second", "Third");
  await device.edit("load-1", seen, "[[Second]] a", "[[Second]] b");
  await device.edit("load-1", seen, "[[Second]] b", "[[Second]] c");
  return device;
}

test("typing on under a header the block has already leaves no copy", async () => {
  const device = await typesOnUnderAHeader();
  expect((await server.copies()).map((c) => c.why)).toEqual(["skipped"]);
  expect(await device.findings()).toEqual([]);
});

test("a needless copy under that header trips conflict noise", async () => {
  await server.setRewriteTeeth(true);
  const device = await typesOnUnderAHeader();
  expect((await server.copies()).map((c) => [c.why, c.new_header]))
    .toEqual([["skipped", true], ["overwritten", false]]);
  expect((await device.findings())[0]).toMatch(/^op 0 of batch_posted_3 overwrote pt_seed_6 /);
});

/** A later page load takes one of a text's two links out, which leaves a copy
 * by the contract, and types on in the same batch. */
async function typesOnAfterACopy(teeth: boolean): Promise<Posted> {
  const device = new Posted();
  const seen = await server.latestSeq();
  await device.edit("load-1", seen, "fixture 1", "[[Second]] one");
  await renamePage("Second", "Third");
  await device.edit("load-1", seen, "[[Second]] one", "[[Second]] [[Second]]");
  await server.setRewriteTeeth(teeth);
  await device.edit("load-2", seen, "[[Second]] [[Second]]", "[[Second]] x", "[[Second]] y");
  return device;
}

test("a copy the contract has a batch leave at its first edit of a block is no noise", async () => {
  const device = await typesOnAfterACopy(false);
  expect((await server.copies()).map((c) => [c.batch_id, c.op])).toEqual([["batch_posted_2", 0]]);
  expect(await device.findings()).toEqual([]);
});

test("but excuses no needless one at its second", async () => {
  const device = await typesOnAfterACopy(true);
  expect((await server.copies()).map((c) => [c.batch_id, c.op]))
    .toEqual([["batch_posted_2", 0], ["batch_posted_2", 1]]);
  expect((await device.findings())[0]).toMatch(/^op 1 of batch_posted_2 overwrote pt_seed_6 /);
});

test("a batch that had seen another device's write, but no later rename, replays clean", async () => {
  // The third load sends again the text the first's stale edit left, so the
  // first's own next edit is followed through both, and the server compares
  // the third's seen_seq with the place of that stale edit. The create had
  // seen the rename, so its Second is a new page.
  const devices = new Posted();
  await devices.edit("load-1", await server.latestSeq(), "fixture 1", "[[Second]] a");
  const beforeRename = await server.latestSeq();
  const renamed = await renamePage("Second", "Third");
  await devices.post("load-2", renamed, {
    op: "create", uid: uidOf("pt_B_1"), page_title: rawTitleOf("Second"), parent_uid: null,
    order_idx: orderIdxOf(0), text: "on a new Second" });
  await devices.edit("load-1", beforeRename, "[[Second]] a", "[[Second]] x");
  const seen = await server.latestSeq();
  await devices.edit("load-2", seen, "[[Third]] x", "over");
  await renamePage("Third", "Fourth");
  await devices.edit("load-3", seen, "over", "[[Third]] x");
  await devices.edit("load-1", beforeRename, "[[Second]] x", "[[Second]] y");
  const edited = (await server.snapshot()).blocks.find((blk) => blk.uid === "pt_seed_6");
  expect(edited?.text).toBe("[[Fourth]] y");
  expect(await server.copies()).toEqual([]);
  expect(await devices.findings()).toEqual([]);
});

/** B deletes Second while A, offline, has two batches made before it: a
 * split that copies a link to Second onto a new Proptest block, and a
 * top-level create on Second whose text links it. Both come back stale for
 * Second, so the server must unlink the links and park the create, and
 * Second stays deleted. */
async function staleDeleteScenario(): Promise<{
  a: HarnessClient; b: HarnessClient; exp: Expectation;
}> {
  const a = await start("A");
  const b = await start("B");
  a.offline();
  const a1 = await a.edit([
    { op: "update_text", uid: uidOf("pt_seed_1"), text: "left [[Second]]" },
    { op: "create", uid: uidOf("pt_A_1"), page_title: rawTitleOf("Proptest"), parent_uid: null,
      order_idx: orderIdxOf(5), text: "right [[Second]]" },
  ]);
  const a2 = await a.edit([{
    op: "create", uid: uidOf("pt_A_2"), page_title: rawTitleOf("Second"), parent_uid: null,
    order_idx: orderIdxOf(0), text: "parked [[Second]]",
  }]);
  await b.transport.fetchJson("/api/page/Second", { method: "DELETE" });
  await a.online();
  await a.queue.drain();
  await quiesce([a, b], server);
  expect((await server.deletes()).map((d) => d.title)).toEqual(["Second"]);
  return {
    a, b,
    exp: { good: new Map([["A", [a1, a2]], ["B", []]]), bad: new Set() },
  };
}

const pageTitles = async (): Promise<string[]> =>
  (await server.snapshot()).pages.map((p) => p.title);

test("a run where stale batches meet a page delete replays clean", async () => {
  const { a, b, exp } = await staleDeleteScenario();
  expect(await pageTitles()).not.toContain("Second");
  expect(await failures("stale delete", checkQuiescent([a, b], server, exp))).toEqual([]);
});

test("stale batches re-creating a deleted page trip delete wins", async () => {
  // The server as it was before stale batches: every batch is fresh.
  await server.setStaleTeeth(true);
  const { a, b, exp } = await staleDeleteScenario();
  expect(await pageTitles()).toContain("Second");
  expect(await failures("stale teeth", checkQuiescent([a, b], server, exp)))
    .toContain("delete wins");
});

/** A, offline, links Second from pt_sec_1, a block on Second, and B
 * deletes Second. The edit's block is gone, so the server parks its text on
 * the daily page, and the batch is stale for Second, so the parked text
 * links nothing: Second stays deleted. */
async function orphanEditScenario(): Promise<{
  a: HarnessClient; b: HarnessClient; exp: Expectation;
}> {
  const a = await start("A");
  const b = await start("B");
  a.offline();
  const a1 = await a.edit(setText("pt_sec_1", "parked [[Second]]"));
  await b.transport.fetchJson("/api/page/Second", { method: "DELETE" });
  await a.online();
  await a.queue.drain();
  await quiesce([a, b], server);
  expect((await server.deletes()).map((d) => d.title)).toEqual(["Second"]);
  expect((await server.snapshot()).blocks.some((blk) => blk.text.startsWith("parked ")))
    .toBe(true);
  return {
    a, b,
    exp: { good: new Map([["A", [a1]], ["B", []]]), bad: new Set() },
  };
}

test("a stale edit of a block on the deleted page parks its text unlinked", async () => {
  const { a, b, exp } = await orphanEditScenario();
  expect(await pageTitles()).not.toContain("Second");
  expect(await failures("stale orphan edit", checkQuiescent([a, b], server, exp))).toEqual([]);
});

test("a parked stale edit re-creating a deleted page trips delete wins", async () => {
  await server.setStaleTeeth(true);
  const { a, b, exp } = await orphanEditScenario();
  expect(await pageTitles()).toContain("Second");
  expect(await failures("stale orphan teeth", checkQuiescent([a, b], server, exp)))
    .toContain("delete wins");
});

/** B, the only client to write pt_seed_1, links Second there; offline, it
 * edits the block again, A renames Second to Third, and B edits once more
 * before it sees the rename. B's first offline edit is replayed through the
 * rename. The second is hashed against the text the first sent, so it lands
 * clean only if the server recorded what that replay wrote. */
async function chainedEditScenario(): Promise<{
  a: HarnessClient; b: HarnessClient; exp: Expectation;
}> {
  const a = await start("A");
  const b = await start("B");
  const b1 = await b.edit(setText("pt_seed_1", "[[Second]] one"));
  await b.queue.drain();
  b.offline();
  const b2 = await b.edit(setText("pt_seed_1", "[[Second]] two"));
  await a.transport.fetchJson(`/api/page/${encodeURIComponent("Second")}/rename`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ new_title: "Third", allow_merge: false }),
  });
  const b3 = await b.edit(setText("pt_seed_1", "[[Second]] three"));
  await b.online();
  await b.queue.drain();
  await quiesce([a, b], server);
  return {
    a, b,
    exp: { good: new Map([["A", []], ["B", [b1, b2, b3]]]), bad: new Set() },
  };
}

test("a device's edit chain across a rename lands clean", async () => {
  const { a, b, exp } = await chainedEditScenario();
  const text = (await server.snapshot()).blocks.find((blk) => blk.uid === "pt_seed_1")?.text;
  expect(text).toBe("[[Third]] three");
  expect(await server.copies()).toEqual([]);
  expect(await failures("chained edits", checkQuiescent([a, b], server, exp))).toEqual([]);
});

test("a chain that loses the replay's rewrite rows trips conflict noise", async () => {
  // The server as it was before replays recorded what they wrote.
  await server.setRewriteTeeth(true);
  const { a, b, exp } = await chainedEditScenario();
  expect((await server.copies()).map((c) => [c.why, c.block])).toEqual(
    [["overwritten", "pt_seed_1"]]);
  expect(await failures("rewrite teeth", checkQuiescent([a, b], server, exp)))
    .toContain("conflict noise");
});

test("an edit older than the server's rewrite history is not conflict noise", async () => {
  // B's offline edit is hashed against the text before A's delete unlinked
  // it. The clock then passes the retention, and A's second delete prunes
  // the record that would have replayed the edit.
  const a = await start("A");
  const b = await start("B");
  const a1 = await a.edit(setText("pt_seed_2", "[[Third]]"));
  await a.queue.drain();
  const b1 = await b.edit(setText("pt_seed_1", "[[Second]]"));
  await b.queue.drain();
  b.offline();
  const b2 = await b.edit(setText("pt_seed_1", "[[Second]] two"));
  await a.transport.fetchJson("/api/page/Second", { method: "DELETE" });
  await server.setClock(START_MS + 31 * 24 * 60 * 60 * 1000);
  await a.transport.fetchJson("/api/page/Third", { method: "DELETE" });
  await b.online();
  await b.queue.drain();
  await quiesce([a, b], server);
  expect((await server.copies()).map((c) => [c.why, c.block])).toEqual(
    [["overwritten", "pt_seed_1"]]);
  const exp: Expectation = { good: new Map([["A", [a1]], ["B", [b1, b2]]]), bad: new Set() };
  expect(await failures("expired rewrite", checkQuiescent([a, b], server, exp))).toEqual([]);
});

test("a client's own edit after its lane write is not conflict noise", async () => {
  // The failed local write goes out from the lane unhashed and never reaches
  // the replica, so the next edit is hashed against the text before it and
  // conflicts with A's own lane text: the one single-device conflict the
  // invariant allows.
  const a = await start("A");
  a.failNextWrite();
  const a1 = await a.edit(setText("pt_seed_4", "from the lane"));
  const a2 = await a.edit(setText("pt_seed_4", "durable"));
  await quiesce([a], server);
  expect(a.laneBatches).toEqual([a1]);
  expect((await server.copies()).map((c) => [c.why, c.block])).toEqual(
    [["overwritten", "pt_seed_4"]]);
  const exp: Expectation = { good: new Map([["A", [a1, a2]]]), bad: new Set() };
  expect(await failures("lane", checkQuiescent([a], server, exp))).toEqual([]);
});

/** A edits pt_seed_4 offline, then loses the reply of a second edit to it,
 * and its worker dies before either is delivered. Once the death latches,
 * the drain sends only the lane, so the lost reply's unhashed lane copy
 * lands first, and the next life's durable a1, hashed against the text
 * before both edits, lands as a conflict. */
async function overtakingLostReplyScenario(): Promise<{
  a: HarnessClient; a1: BatchId; a2: BatchId;
}> {
  const a = await start("A");
  a.offline();
  const a1 = await a.edit(setText("pt_seed_4", "durable"));
  a.loseNextReply();
  const a2 = await a.edit(setText("pt_seed_4", "lost reply"));
  // The worker stores the row after the reply has already failed.
  await vi.waitFor(() => {
    expect(a.db.select("SELECT COUNT(*) AS n FROM pending_ops", ["n"])[0].n).toBe(2);
  });
  a.killWorker();
  await a.online();
  await a.queue.drain();
  expect((await server.applied()).map((r) => r.batch_id)).toEqual([a2]);
  await a.reload();
  await quiesce([a], server);
  return { a, a1, a2 };
}

test("an earlier edit a death deferred behind a lost reply's lane copy is not conflict noise",
     async () => {
  const { a, a1, a2 } = await overtakingLostReplyScenario();
  expect(a.laneBatches).toEqual([]);
  expect((await server.applied()).map((r) => r.batch_id)).toEqual([a2, a1]);
  expect((await server.copies()).map((c) => [c.why, c.block])).toEqual(
    [["overwritten", "pt_seed_4"]]);
  const exp: Expectation = { good: new Map([["A", [a1, a2]]]), bad: new Set() };
  expect(await failures("overtaking lost reply", checkQuiescent([a], server, exp)))
    .toEqual([]);
});

/** B deletes Second; A pulls the delete and only then creates on Second,
 * which may re-create it. */
async function freshRecreateScenario(): Promise<{
  a: HarnessClient; b: HarnessClient; exp: Expectation;
}> {
  const a = await start("A");
  const b = await start("B");
  await b.transport.fetchJson("/api/page/Second", { method: "DELETE" });
  await a.pull();
  const a1 = await a.edit([{
    op: "create", uid: uidOf("pt_A_1"), page_title: rawTitleOf("Second"), parent_uid: null,
    order_idx: orderIdxOf(0), text: "after the delete",
  }]);
  await a.queue.drain();
  await quiesce([a, b], server);
  return {
    a, b,
    exp: { good: new Map([["A", [a1]], ["B", []]]), bad: new Set() },
  };
}

test("a page re-created by a batch that had seen its delete passes", async () => {
  const { a, b, exp } = await freshRecreateScenario();
  expect(await pageTitles()).toContain("Second");
  expect(await failures("fresh re-create", checkQuiescent([a, b], server, exp))).toEqual([]);
});

test("a replay that ignores the delete record's seqs trips serial replay", async () => {
  // Seqs past every batch's seen_seq: the replay maps A's seen_seq to before
  // the delete, so A's create is stale there and parks instead.
  const { a, b, exp } = await freshRecreateScenario();
  const deletes = (await server.deletes()).map((d) => ({ ...d, seq: seqOf(d.seq + 1000) }));
  expect(await failures("shifted delete seqs", checkQuiescent([a, b], server, exp, { deletes })))
    .toContain("serial replay");
});

test("quiesce reports liveness failure", async () => {
  const a = await start("A");
  a.offline();
  await a.edit(setText("pt_seed_1", "never delivered"));
  const started = suiteNow();
  const settling = quiesce([a], server, 1_500);
  // quiesce has put the client online; the network goes down again under it.
  a.transport.setOffline(true);
  const error = await settling.then(() => null, (e: unknown) => e);
  expect(error).toBeInstanceOf(QuiesceError);
  expect(String(error)).toMatch(/did not settle in 1500ms/);
  expect(String(error)).toMatch(/A: pending 1/);
  expect(suiteNow() - started).toBeLessThan(10_000);
});

/** A enqueues a good batch and then a create of pt_seed_6, which is live on
 * the server for the whole example, so the server rejects it with a 400. */
async function badBatchScenario(): Promise<{
  a: HarnessClient; b: HarnessClient; good: BatchId; bad: BatchId; b1: BatchId;
}> {
  const a = await start("A");
  const b = await start("B");
  const good = await a.edit(setText("pt_seed_1", "good before bad"));
  const bad = await a.edit([{
    op: "create", uid: uidOf("pt_seed_6"), page_title: FIXTURE_PAGE,
    parent_uid: null, order_idx: orderIdxOf(60), text: "a create of a live uid",
  }]);
  const b1 = await b.edit(setText("pt_seed_2", "B alongside"));
  await quiesce([a, b], server);
  return { a, b, good, bad, b1 };
}

test("quiesce bounds a hung network", async () => {
  // A network that takes requests and never answers: no step of quiesce may
  // wait on it past the limit.
  const a = await start("A");
  a.offline();
  await a.edit(setText("pt_seed_1", "stuck behind a hung network"));
  a.transport.stall("");
  const started = suiteNow();
  const error = await quiesce([a], server, 1_500).then(() => null, (e: unknown) => e);
  console.log(`teeth hung network: ${String(error)}`);
  expect(error).toBeInstanceOf(QuiesceError);
  expect(String(error)).toMatch(/did not settle in 1500ms \(.* hung\)/);
  expect(String(error)).toMatch(/A: pending 1, poisoned 0, lane 0/);
  expect(suiteNow() - started).toBeLessThan(1_500 + 2_000);
});

test("quiesce bounds a hung round", async () => {
  // Going online finishes; then a pull inside a round never returns.
  const a = await start("A");
  a.pull = () => new Promise<void>(() => undefined);
  const error = await quiesce([a], server, 1_500).then(() => null, (e: unknown) => e);
  console.log(`teeth hung round: ${String(error)}`);
  expect(error).toBeInstanceOf(QuiesceError);
  expect(String(error)).toMatch(/did not settle in 1500ms \(a drain, pull or read hung\)/);
});

test("bad batch is poisoned and repaired", async () => {
  const { a, b, good, bad, b1 } = await badBatchScenario();
  expect(a.poisoned).toContain(bad);
  expect((await server.applied()).map((r) => r.batch_id)).not.toContain(bad);
  const exp: Expectation = {
    good: new Map([["A", [good]], ["B", [b1]]]), bad: new Set([bad]),
  };
  expect(await failures("bad batch", checkQuiescent([a, b], server, exp)))
    .toEqual([]);
});

test("quiesce waits for a lone client's poison repair", async () => {
  // No other traffic: the rejection moves no seq, so only the poisoned row
  // shows that the repair has not finished. The repair's delete of that row,
  // which follows its rebase, is held for a while, so a quiesce that ignores
  // the row returns mid-repair.
  const a = await start("A");
  const replica = a.replica;
  const deleteBatch = replica.deleteBatch.bind(replica);
  replica.deleteBatch = async (...args) => {
    await new Promise((resolve) => setTimeout(resolve, 300));
    return deleteBatch(...args);
  };
  const bad = await a.edit([{
    op: "create", uid: uidOf("pt_seed_6"), page_title: FIXTURE_PAGE,
    parent_uid: null, order_idx: orderIdxOf(60), text: "a create of a live uid",
  }]);
  await quiesce([a], server);
  expect(await a.replica.poisonedBatches()).toEqual([]);
  expect(a.poisoned).toEqual([bad]);
  const exp: Expectation = { good: new Map([["A", []]]), bad: new Set([bad]) };
  expect(await failures("lone bad batch", checkQuiescent([a], server, exp)))
    .toEqual([]);
});

test("an unexpected poison trips desync/poison", async () => {
  const { a, b, good, b1 } = await badBatchScenario();
  const exp: Expectation = { good: new Map([["A", [good]], ["B", [b1]]]), bad: new Set() };
  expect(await failures("unexpected poison", checkQuiescent([a, b], server, exp)))
    .toContain("desync/poison");
});

test("conflict copies replay equal", async () => {
  // Both clients edit the same block from the same base: the second commit
  // lands the lost text under a conflict header whose uids the server mints
  // at random, so the replay mints different ones for the same blocks.
  const a = await start("A");
  const b = await start("B");
  a.offline();
  b.offline();
  const a1 = await a.edit(setText("pt_seed_1", "A's version"));
  const b1 = await b.edit(setText("pt_seed_1", "B's version"));
  await a.online();
  await a.queue.drain();
  await b.online();
  await b.queue.drain();
  await quiesce([a, b], server);
  const snap = await server.snapshot();
  expect(snap.blocks.some((blk) => blk.text.includes("[[conflict]]"))).toBe(true);
  const exp: Expectation = { good: new Map([["A", [a1]], ["B", [b1]]]), bad: new Set() };
  expect(await failures("conflict", checkQuiescent([a, b], server, exp))).toEqual([]);
});

test.each([
  ["told of", false, []],
  ["never told of", true, ["leftovers told"]],
] as const)("a batch left by a reload and %s", async (label, hideLeftovers,
                                                      caught) => {
  const a = await start("A", undefined, { hideLeftovers });
  a.offline();
  const left = await a.edit(setText("pt_seed_1", "left by a reload"));
  await a.reload();
  await quiesce([a], server);
  const exp: Expectation = { good: new Map([["A", [left]]]), bad: new Set() };
  expect(await failures(label, checkQuiescent([a], server, exp)))
    .toEqual(caught);
});

test.each([
  ["nothing", []],
  ["an entry", ["device"]],
  ["a lock", ["device"]],
] as const)("a lane that a reload put back, with %s of a dead page left", async (left, caught) => {
  const device = await newDevice();
  const a = await start("A", undefined, { device });
  a.offline();
  a.failNextWrite();
  const kept = await a.edit(setText("pt_seed_1", "only in the lane"));
  expect(a.unsentInMemory()).toBe(1);
  await a.reload();
  await quiesce([a], server);
  const gone = clientIdOf("gone");
  if (left === "an entry") {
    device.env.storage.setItem(entryKey(gone, batchIdOf("gone-1")), "{}");
  } else if (left === "a lock") {
    void device.env.tab(gone).locks.request(`pkm.unstored.${gone}`, {},
                                            () => new Promise(() => undefined));
  }
  const exp: Expectation = { good: new Map([["A", [kept]]]), bad: new Set() };
  expect(await failures(left, checkQuiescent([a], server, exp))).toEqual(caught);
  device.raw.close();
});

/** A makes two edits that only its device keeps, and a third in its next page
 * load, which puts neither back. The page load after that does. */
async function leftOutScenario(
  why: "its put-back fails" | "it does not ask",
): Promise<{ a: HarnessClient; exp: Expectation; ids: BatchId[] }> {
  const a = await start("A");
  a.offline();
  a.killWorker();
  const a1 = await a.edit(setText("pt_seed_1", "first"));
  const a2 = await a.edit(setText("pt_seed_2", "second"));
  if (why === "its put-back fails") a.failNextWrite();
  else skipped.next = true;
  await a.reload();
  expect(a.putBackFailures()).toBe(why === "its put-back fails" ? 1 : 0);
  const a3 = await a.edit(setText("pt_seed_3", "third"));
  await a.reload();
  await quiesce([a], server);
  const ids = [a1, a2, a3];
  return { a, ids, exp: { good: new Map([["A", ids]]), bad: new Set() } };
}

test("a batch whose put-back failed may land behind the edits made since", async () => {
  const { a, ids: [a1, a2, a3], exp } = await leftOutScenario("its put-back fails");
  expect((await server.applied()).map((r) => r.batch_id)).toEqual([a3, a1, a2]);
  expect(await failures("left out", checkQuiescent([a], server, exp))).toEqual([]);
});

test("one that no put-back failed to store trips per-client order there", async () => {
  const { a, ids: [a1, a2, a3], exp } = await leftOutScenario("it does not ask");
  expect((await server.applied()).map((r) => r.batch_id)).toEqual([a3, a1, a2]);
  expect(await failures("not asked for", checkQuiescent([a], server, exp)))
    .toEqual(["per-client order"]);
});

test("two that one put-back failed to store trip it out of their own order", async () => {
  const { a, ids: [a1, a2, a3], exp } = await leftOutScenario("its put-back fails");
  const applied = await server.applied();
  const at = (id: BatchId) => applied.find((r) => r.batch_id === id)!;
  expect(await failures("swapped", checkQuiescent([a], server, exp, {
    applied: [at(a3), at(a2), at(a1)], only: ["per-client order"] })))
    .toEqual(["per-client order"]);
});

/** A's first edit has a copy in the lane of its page load, and a row by the
 * next one: stored with its reply lost, or put back since its worker was dead.
 * Its second goes to the lane of a page load whose worker is dead: the next
 * one, or the same. */
async function laneThenDeadScenario(
  first: "its reply lost" | "its worker dead",
  dies: "in the next page load" | "in the same page load" | "never" | "before the reload",
): Promise<{ a: HarnessClient; exp: Expectation; ids: BatchId[] }> {
  const a = await start("A");
  a.offline();
  if (first === "its reply lost") a.loseNextReply();
  else a.killWorker();
  const a1 = await a.edit(setText("pt_seed_1", "first"));
  if (dies === "before the reload") a.killWorker();
  if (dies !== "in the same page load") await a.reload();
  if (dies === "in the next page load" || dies === "in the same page load") a.killWorker();
  const a2 = await a.edit(setText("pt_seed_2", "second"));
  await a.online();
  await a.queue.drain();
  await a.reload();
  await quiesce([a], server);
  const ids = [a1, a2];
  return { a, ids, exp: { good: new Map([["A", ids]]), bad: new Set() } };
}

const FIRSTS = ["its reply lost", "its worker dead"] as const;

test.each(FIRSTS)("a lane batch of an earlier page load, %s, may land after the lane "
  + "of a dead worker", async (first) => {
  const { a, ids: [a1, a2], exp } = await laneThenDeadScenario(first, "in the next page load");
  expect((await server.applied()).map((r) => r.batch_id)).toEqual([a2, a1]);
  expect(await failures("lost, then dead", checkQuiescent([a], server, exp))).toEqual([]);
});

test.each(FIRSTS.flatMap((first) =>
  (["never", "in the same page load", "before the reload"] as const)
    .map((dies) => [first, dies] as const)))(
  "the same order trips per-client order, %s, where the worker then dies %s",
  async (first, dies) => {
    const { a, ids: [a1, a2], exp } = await laneThenDeadScenario(first, dies);
    const applied = await server.applied();
    expect(applied.map((r) => r.batch_id)).toEqual([a1, a2]);
    expect(await failures("swapped", checkQuiescent([a], server, exp, {
      applied: [...applied].reverse(), only: ["per-client order"] })))
      .toEqual(["per-client order"]);
  });

/** A makes an edit that only its device keeps, then one that is stored behind
 * it, and its next page load sends the second without the first. */
async function sentWithoutScenario(
  why: "its put-back fails" | "it does not ask" | "the one before failed to, and it does not ask",
): Promise<{ a: HarnessClient; exp: Expectation; ids: BatchId[] }> {
  const a = await start("A");
  a.offline();
  a.failNextWrite();
  const a1 = await a.edit(setText("pt_seed_1", "first"));
  const a2 = await a.edit(setText("pt_seed_2", "second"));
  if (why === "the one before failed to, and it does not ask") {
    a.failNextWrite();
    await a.reload();
    expect(a.putBackFailures()).toBe(1);
  }
  if (why === "its put-back fails") a.failNextWrite();
  else skipped.next = true;
  await a.reload();
  await a.online();
  await a.queue.drain();
  expect((await server.applied()).map((r) => r.batch_id)).toEqual([a2]);
  await a.reload();
  await quiesce([a], server);
  const ids = [a1, a2];
  return { a, ids, exp: { good: new Map([["A", ids]]), bad: new Set() } };
}

test("a batch whose put-back failed may land behind one stored behind it", async () => {
  const { a, ids: [a1, a2], exp } = await sentWithoutScenario("its put-back fails");
  expect((await server.applied()).map((r) => r.batch_id)).toEqual([a2, a1]);
  expect(await failures("sent without", checkQuiescent([a], server, exp))).toEqual([]);
});

test("one that no put-back failed to store trips per-client order there too", async () => {
  const { a, ids: [a1, a2], exp } = await sentWithoutScenario("it does not ask");
  expect((await server.applied()).map((r) => r.batch_id)).toEqual([a2, a1]);
  expect(await failures("sent without asking", checkQuiescent([a], server, exp)))
    .toEqual(["per-client order"]);
});

test("nor does a failure of the page load before excuse it", async () => {
  const { a, ids: [a1, a2], exp } =
    await sentWithoutScenario("the one before failed to, and it does not ask");
  expect((await server.applied()).map((r) => r.batch_id)).toEqual([a2, a1]);
  expect(await failures("another's failure", checkQuiescent([a], server, exp)))
    .toEqual(["per-client order"]);
});

test("CursorWatch throws on a cursor that goes back", async () => {
  const a = await start("A");
  const watch = new CursorWatch();
  watch.observe([a]);
  await a.edit(setText("pt_seed_1", "moves the cursor"));
  await quiesce([a], server);
  watch.observe([a]);
  a.db.exec("UPDATE sync_client_meta SET value = '0' WHERE key = 'cursor'");
  expect(() => watch.observe([a])).toThrow(/cursor monotonic: A went from \d+ to 0/);
});
