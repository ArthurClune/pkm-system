// pattern: Imperative Shell
// The unstored-text property's runner: two tabs of one browser, one of which
// has the replica, and a second device B, all on the real sync stack and the
// real server (harnessClient.ts). It knows what each page load made and what
// the device could keep of it, never how the put-back works, and at rest it
// says what is wrong as lines of "<rule>: <what>". The rules are those of
// contracts/sync-recovery.md § The copy on the device, § Putting it back and
// § What the copy does not cover, and of contracts/frontend-editor.md
// § Drafts and commit points:
//   landed    each batch and draft that the device held a copy of, or the
//             replica a row, is applied once, unless the server or the title
//             rule refuses it. One with neither may be lost with its page
//   once      nothing else is applied: no rejected batch, no draft whose
//             batch had a copy, no batch nobody made
//   as typed  what is put back, and what lands, holds the ops the page typed,
//             and is put back with the position the replica was at then. A
//             hash that the replica fills in as it stores an edit without one
//             is left out, and counted
//   copy      an edit has a copy from the call that makes it, unless the
//             storage is full or the page has not its own lock. A draft that
//             had a copy when the page lost its lock gets no other
//   asked     the queue has something at risk from the call that makes an edit
//             with no copy until that edit is stored or answered, or its page
//             goes. It says so for all edits together, so another one at risk
//             hides a fault for as long
//   as kept   a batch put back keeps its ops and its position
//             (harnessClient.ts)
//   order     the batches of one page load land in the order it made them. An
//             earlier one may land after a later one if a put-back of the
//             earlier had failed before the later went to the server. A claim
//             that came late may find a later one gone out before it is
//             stored. So may one put back
//             after a page load that started with the locks silent, and sent
//             the later one, had no answer about it before it died. A draft
//             put back lands after them all. The rule leaves out one thing,
//             and counts it: a draft standing in for its batch is judged by
//             the table in § What the copy does not cover, not by this. So
//             do two orders of a page that lost its lock and lives on: a
//             draft that the other tab took, after the page's own batch of
//             that line, and a batch with no copy, after a later one taken
//   stands in a draft whose copy stood in for its batch lands beside it, or
//             for it, only if the page died before it had heard that the
//             batch was safe: stored with nothing waiting in the lane, or
//             answered. One or the other does land
//   lane      what a page load made with its replica open is sent by none that
//             has no replica
//   hold      no late put-back goes while startup, a recovery or a poison
//             repair holds the queue, judged as each call is made
//   hidden    a window that names a batch the server has takes no text off
//             the replica that the server has. A block may go if the window,
//             or a batch it names, moved it, or one that a pending move puts
//             it under, below one that a pending edit deletes. A text that a
//             row or a batch it names brought may be under a pending edit.
//             And a line with no row in the window may go with a block that a
//             batch it names deletes, where the server's rows so far have it
//             and no batch of this browser's that it has heard the server has
//             moved it out.
//             All three are counted (harnessClient.ts)
//   taken     no tab removes an entry of a page that is alive, unless that
//             page has lost its lock and this tab has it (harnessClient.ts)
//   left      once the locks have answered, what a dead page load kept is put
//             back by a live tab, unless none has the replica, a put-back of
//             its page load failed, or the user must see to a refused draft
//   shown     each refused draft is shown by the page load that claims it, and
//             its entry goes when it is dismissed
//   device    after one more page load the device holds no entry, and no lock
//             of a dead page
//   liveness  it all comes to rest
// and the sync oracle's own: the replica equals the server, a deleted page
// stays deleted, and the serial replay gives the same graph.
import { ApiError } from "../../api/client";
import type { BatchId, BlockUid, ClientId } from "../../api/brands";
import type { BlockOp } from "../../api/ops";
import type { SeenAt } from "../../replica/client";
import { sha256Hex } from "../../replica/sha256";
import { linkedTitleRefusal } from "../../replica/titles";
import { CLAIM_LIMIT_MS } from "../../sync/putBackFlow";
import { batchIdOf, canonicalTitleOf, orderIdxOf, uidOf } from "../../test-helpers";
import { cancellable } from "./cancel";
import { BAD_UID, FIXTURE_PAGE, type OpDraft, pageTitle, resolveOps, showOp, targetPool }
  from "./arbitraries";
import { asTyped, samePosition, showPosition } from "./asTyped";
import { type HarnessClient, lockOf, newDevice, type PutBackRecord, startClient } from "./harnessClient";
import { initialModel } from "./model";
import { checkQuiescent, OracleError } from "./oracle";
import { quiesce, QuiesceError, TIMED_OUT, within } from "./quiesce";
import type { ServerControl } from "./serverControl";
import { waitUntil } from "./steps";
import { showUnstored, type Turns, type UnstoredCmd } from "./unstoredCommands";

/** What stands in for CLAIM_LIMIT_MS, so that a silent lock service does not
 * hold an example for the two seconds it holds a page load. */
const CLAIM_LIMIT_HERE_MS = 40;
const REST_WAIT_MS = 2_000;
const QUIESCE_LIMIT_MS = 30_000;

/** Shortens startup's limit on the lock service; the result undoes it. */
export function shortenClaimLimit(): () => void {
  const real = globalThis.setTimeout;
  const short = (fn: (...args: unknown[]) => void, ms?: number,
                 ...args: unknown[]): ReturnType<typeof setTimeout> =>
    real(fn, ms === CLAIM_LIMIT_MS ? CLAIM_LIMIT_HERE_MS : ms, ...args);
  globalThis.setTimeout = Object.assign(short, real);
  return () => { globalThis.setTimeout = real; };
}

/** One batch or draft that a page load made. */
interface Made {
  id: BatchId;
  load: ClientId;
  what: "batch" | "bad" | "draft";
  /** The device took a copy. */
  kept: boolean;
  /** Its page load had the replica when it made it. */
  withReplica: boolean;
  /** It must land; else it may, unless `never`. */
  must: boolean;
  never: boolean;
  /** What the page typed, and where the replica was then: a draft's, as the
   * device last took it. */
  ops: readonly BlockOp[];
  seen: SeenAt | null;
  /** What the page has heard of it, a turn ago or more. */
  heard: "nothing" | "stored" | "answered";
  /** Nothing waited in the lane when it heard so first. */
  laneEmpty: boolean;
}

interface OpenDraft {
  id: BatchId;
  uid: BlockUid;
  base: string;
  text: string;
  /** What the device last took of it. */
  keptText: string | null;
  /** It had a copy when the page lost its lock, or it was open and had none. */
  closed: boolean;
  bareAtLoss: boolean;
}

/** The edit a flush of the draft makes, with `text` in it
 * (contracts/frontend-editor.md § Drafts and commit points). */
const typedOp = ({ uid, base }: OpenDraft, text: string): BlockOp => ({
  op: "update_text", uid, text, base_text_hash: sha256Hex(base),
  page_title: canonicalTitleOf("Proptest") });

const spin = async ({ macro, micro }: Turns): Promise<void> => {
  for (let i = 0; i < macro; i += 1) {
    await new Promise<void>((resolve) => { setImmediate(resolve); });
  }
  for (let i = 0; i < micro; i += 1) await Promise.resolve();
};

interface UnstoredRun {
  server: ServerControl;
  signal?: AbortSignal;
  count: (key: string) => void;
  transcript: string[];
  /** Each client, as it starts: the caller disposes them. */
  started: (dispose: () => Promise<void>) => void;
}

async function runUnstored(
  cmds: readonly UnstoredCmd[], { server, signal, count, transcript, started }: UnstoredRun,
): Promise<string[]> {
  await server.reset();
  const device = await newDevice();
  const { env } = device;
  const start = async (name: string, own: boolean): Promise<HarnessClient> => {
    const c = await startClient(name, server, undefined, { signal }, own ? { device } : {});
    started(() => c.dispose());
    return c;
  };
  const tabs = [await start("A", true), await start("N", true)];
  const other = await start("B", false);
  started(() => { device.raw.close(); return Promise.resolve(); });

  const model = initialModel(["A", "N", "B"]);
  const findings: string[] = [];
  const made = new Map<BatchId, Made>();
  /** Each draft whose copy stands in for its batch's, while its page lives. */
  const standsFor = new Map<BatchId, BatchId>();
  /** Those whose page died too early to know the batch safe, and of these the
   * batches that only the draft's copy can bring back. */
  const standIns = new Map<BatchId, BatchId>();
  const either: [BatchId, BatchId][] = [];
  const drafts: (OpenDraft | null)[] = [null, null];
  const online = [true, true];
  /** The page loads that started while the locks did not answer. */
  const unanswered = new Set<ClientId>();
  /** The page loads that made their edits without a replica. */
  const bare = new Set<ClientId>();
  /** The batch that sent each draft. */
  const laterThan = new Map<BatchId, BatchId>();
  let draftsMade = 0;

  const committed = (id: BatchId): boolean =>
    device.committed.has(id) || other.transport.committed.has(id);
  const rows = (): Set<unknown> => new Set(device.raw.db.select(
    "SELECT 1 AS n FROM sqlite_master WHERE type = 'table' AND name = 'pending_ops'", ["n"])
    .length === 0 ? [] : device.raw.db.select("SELECT batch_id FROM pending_ops", ["batch_id"])
    .map((r) => r.batch_id));
  const granted = (c: HarnessClient): boolean =>
    env.held()[lockOf(c.loadId())] === c.loadId();
  const textOf = async (uid: BlockUid): Promise<string | null> =>
    (await server.snapshot()).blocks.find((b) => b.uid === uid)?.text ?? null;

  const resolve = (name: string, drawn: readonly OpDraft[]): BlockOp[] => {
    const { ops, used } = resolveOps(drawn, targetPool(model), model.freshUids[name] ?? []);
    model.freshUids[name] = (model.freshUids[name] ?? []).slice(used.length);
    model.createdUids.push(...used);
    return ops;
  };
  /** As the outline stamps them, with the text the server has now for the one
   * the tab shows: a tab with no replica has nobody else to do it. */
  const stamped = async (ops: BlockOp[]): Promise<BlockOp[]> => {
    const texts = new Map((await server.snapshot()).blocks.map((b) => [b.uid as string, b.text]));
    return ops.map((op) => {
      if (op.op === "create") texts.delete(op.uid);
      if (op.op !== "update_text") return op;
      const shown = texts.get(op.uid);
      texts.set(op.uid, op.text);
      return shown === undefined ? op : { ...op, base_text_hash: sha256Hex(shown) };
    });
  };

  /** The page loads whose queue is listened to for `asked`. */
  const watched = new Set<ClientId>();
  /** Batch `id` has no copy: the queue must have it at risk from now. */
  const watchRisk = (c: HarnessClient, id: BatchId): void => {
    const load = c.loadId();
    const { queue } = c;
    if (!queue.atRisk()) findings.push(`asked: ${id} has no copy, and nothing is at risk`);
    if (watched.has(load)) return;
    watched.add(load);
    queue.onAtRisk(() => {
      if (queue.atRisk() || !device.alive.has(load)) return;
      const stored = rows();
      for (const m of made.values()) {
        if (m.load !== load || m.what !== "batch" || m.kept) continue;
        if (stored.has(m.id) || committed(m.id)) continue;
        findings.push(`asked: ${m.id} has no copy or row, and nothing is at risk any more`);
      }
    });
  };

  /** Enqueues `ops` and notes what the device could keep of them. */
  const enqueue = (c: HarnessClient, ops: BlockOp[], full: boolean, what: "batch" | "bad" = "batch",
                   takesIn?: BatchId): { id: BatchId; settled: Promise<unknown> } => {
    const room = granted(c) && !full;
    const asDrawn = structuredClone(ops);
    env.full = full;
    const sent = c.startEdit(ops, takesIn);
    env.full = false;
    if (!c.hasReplica()) bare.add(c.loadId());
    const kept = c.hasCopy(sent.id);
    if (kept !== room) {
      findings.push(`copy: ${sent.id} has ${kept ? "a" : "no"} copy, with ` +
        `${room ? "" : "no "}room and lock for one`);
    }
    if (!room) count(full ? "edit with the storage full" : "edit before the page's own lock");
    const note: Made = { id: sent.id, load: c.loadId(), what, kept, must: what === "batch",
                         withReplica: c.hasReplica(),
                         never: what === "bad", ops: asDrawn,
                         seen: device.position, heard: "nothing", laneEmpty: false };
    made.set(sent.id, note);
    if (!kept && what === "batch") watchRisk(c, sent.id);
    void sent.settled.then(async ({ status }) => {
      note.laneEmpty = c.unsentInMemory() === 0;
      await spin({ macro: 1, micro: 0 });
      if (status === "persisted" && note.heard === "nothing") note.heard = "stored";
    });
    void sent.delivered.then(async () => {
      await spin({ macro: 1, micro: 0 });
      note.heard = "answered";
    });
    return sent;
  };

  /** Sends the tab's draft, as the editor's flush does. */
  const sendDraft = (
    tab: number, full: boolean,
  ): { id: BatchId; settled: Promise<unknown> } | null => {
    const draft = drafts[tab];
    if (draft === null) return null;
    drafts[tab] = null;
    const c = tabs[tab];
    const note = made.get(draft.id)!;
    const hadCopy = c.hasCopy(draft.id);
    // The editor would show the refusal, and keep the draft open.
    if (draft.text === draft.base || linkedTitleRefusal(draft.text) !== null) {
      drafts[tab] = draft;
      return null;
    }
    const sent = enqueue(c, [typedOp(draft, draft.text)], full, "batch", draft.id);
    const standsIn = !made.get(sent.id)!.kept && hadCopy && draft.keptText === draft.text;
    laterThan.set(draft.id, sent.id);
    note.must = false;
    note.never = true;
    if (standsIn) {
      standsFor.set(draft.id, sent.id);
      count("a draft's copy stands in for its batch");
    }
    return sent;
  };

  /** What the tab's page load leaves, once it has gone. */
  const bury = (
    tab: number, load: ClientId, safe: ReadonlySet<BatchId>, asks: boolean,
  ): void => {
    const stored = rows();
    for (const m of made.values()) {
      if (m.load !== load || m.what !== "batch" || m.kept) continue;
      if (stored.has(m.id) || committed(m.id)) continue;
      m.must = false;
      count("a batch with no copy dies with its page");
      if (!asks) findings.push(`asked: ${m.id} is lost with ${load}, which had nothing at risk`);
    }
    for (const [draftId, batchId] of standsFor) {
      if (made.get(draftId)!.load !== load) continue;
      standsFor.delete(draftId);
      if (safe.has(batchId)) continue;
      made.get(draftId)!.never = false;
      standIns.set(draftId, batchId);
      if (!made.get(batchId)!.must) either.push([batchId, draftId]);
    }
    const draft = drafts[tab];
    drafts[tab] = null;
    if (draft === null) return;
    const note = made.get(draft.id)!;
    const text = draft.keptText;
    note.must = text !== null && text !== draft.base && linkedTitleRefusal(text) === null;
    note.never = !note.must;
    if (text !== null && linkedTitleRefusal(text) !== null) refused.add(draft.id);
  };
  /** Whether `id` was taken from a live page with a text that is refused. */
  const takenRefused = (id: BatchId): boolean => device.takenAlive.has(id) &&
    (made.get(id)?.ops ?? []).some((op) =>
      op.op === "update_text" && linkedTitleRefusal(op.text) !== null);
  const refused = new Set<BatchId>();
  const noticed = new Set<BatchId>();

  const die = async (tab: number, hard: boolean): Promise<void> => {
    const load = tabs[tab].loadId();
    // One stored behind the lane is safe once the lane has emptied.
    const emptied = tabs[tab].unsentInMemory() === 0;
    const safe = new Set([...made.values()].filter(({ heard, laneEmpty }) =>
      heard === "answered" || (heard === "stored" && (laneEmpty || emptied))).map((m) => m.id));
    const asks = tabs[tab].queue.atRisk();
    await tabs[tab].close(hard);
    bury(tab, load, safe, asks);
    count(hard ? "tab dies, its worker at once" : "tab dies");
  };
  const loaded = (c: HarnessClient): void => {
    if (env.slow) unanswered.add(c.loadId());
  };
  const loading = (): void => {
    if (tabs.some((c) => c.leftOnDevice() > 0)) count("page load with something to put back");
  };
  /** Dismisses what `c` shows of refused drafts. */
  const dismiss = (c: HarnessClient): void => {
    for (const { id, forget } of c.refusedShown().slice()) {
      if (!refused.has(id) && !takenRefused(id)) {
        findings.push(`shown: ${id} is shown as refused`);
      }
      if (!noticed.has(id)) count("a refused draft is shown");
      noticed.add(id);
      forget();
    }
  };

  const lateClaim = async (c: Extract<UnstoredCmd, { t: "lateClaim" }>): Promise<string | null> => {
    const at = tabs.findIndex((t) => t.hasReplica());
    if (at === -1) return null;
    const [holder, dying] = [tabs[at], tabs[1 - at]];
    if (!online[0] || !online[1] || env.slow) return null;
    if (dying.closed()) await dying.open();
    if (!holder.canEdit() || !dying.canEdit() || holder.queue.holds("poison")) return null;
    const releases = [dying.transport.stall("/api/ops")];
    let pulling: Promise<void> | null = null;
    let reached = true;
    const calls = holder.putBacks.length;
    try {
      if (c.busy === "post") {
        releases.push(holder.transport.stall("/api/ops"));
        await enqueue(holder, resolve(holder.name, c.own), false).settled;
        reached = await waitUntil(
          () => holder.transport.waiting().some((w) => w.includes("/api/ops")), 200) !== TIMED_OUT;
      } else if (c.busy === "recovery" || c.busy === "poison") {
        releases.push(holder.transport.stall("/api/sync/snapshot"));
        if (c.busy === "poison") await enqueue(holder, badBatch(), false, "bad").settled;
        else {
          await server.rotateGeneration();
          holder.nudge(await server.latestSeq(), true);
        }
        const owner = c.busy;
        reached = await waitUntil(() => holder.queue.holds(owner), 200) !== TIMED_OUT;
      } else if (c.busy === "pull") {
        // The dying tab's batch lands with its answer lost, so that the pull
        // names a batch whose copy is being put back.
        releases.splice(0).forEach((release) => { release(); });
        dying.transport.arm("dropAck");
        releases.push(holder.transport.stall("/api/sync/changes"));
        pulling = holder.pull();
      }
      if (c.fault !== null && c.busy !== "post") armPutBack(holder, c.fault);
      const sent = enqueue(dying, await stamped(resolve(dying.name, c.drafts)), false);
      if (c.busy === "pull") {
        reached = await waitUntil(() => dying.transport.committed.has(sent.id), 200) !== TIMED_OUT;
      }
      await die(1 - at, true);
      await spin({ macro: 6, micro: 0 });
      // A repair can end while the other tab dies, and its put-back then goes.
      const waits = holder.putBacks.length === calls;
      const during = c.busy === "recovery" || c.busy === "poison"
        ? waits && holder.queue.holds(c.busy) && holder.leftOnDevice() > 0 : reached;
      if (during) count(`late claim during: ${c.busy}`);
    } finally {
      releases.forEach((release) => { release(); });
    }
    await pulling;
    await waitUntil(() => holder.putBacks.length > calls, 200);
    return reached ? "reached" : "not reached";
  };
  const badBatch = (): BlockOp[] => [{
    op: "create", uid: uidOf(BAD_UID), page_title: FIXTURE_PAGE, parent_uid: null,
    order_idx: orderIdxOf(60), text: "a create of a live uid" }];

  const armPutBack = (c: HarnessClient, fault: "losePutBack" | "writeFails"): void => {
    if (fault === "losePutBack") c.loseNextPutBack();
    else c.failNextWrite();
  };

  const storedBehind = async (
    c: Extract<UnstoredCmd, { t: "storedBehind" }>,
  ): Promise<string | null> => {
    const at = tabs.findIndex((t) => t.hasReplica());
    if (at === -1 || !tabs[at].canEdit() || tabs[at].writeFailArmed()) return null;
    const release = tabs[at].transport.stall("/api/ops");
    try {
      tabs[at].failNextWrite();
      const first = enqueue(tabs[at], resolve(tabs[at].name, c.first), false);
      await first.settled;
      const second = enqueue(tabs[at], resolve(tabs[at].name, c.second), c.full);
      await second.settled;
      await die(at, c.hard);
      return `${first.id} not stored, then ${second.id}`;
    } finally {
      release();
    }
  };

  /** The tab with the replica, when both can edit, send and claim. */
  const holderAtEase = (): number => {
    const at = tabs.findIndex((t) => t.hasReplica());
    if (at === -1 || !online[0] || !online[1] || env.slow) return -1;
    const it = tabs[at];
    return it.canEdit() && !it.writeFailArmed() && !it.lostReplyArmed() ? at : -1;
  };

  const ackedAhead = async (
    c: Extract<UnstoredCmd, { t: "ackedAhead" }>,
  ): Promise<string | null> => {
    const at = holderAtEase();
    if (at === -1) return null;
    const it = tabs[at];
    const release = it.transport.stall("/api/ops");
    const edit = async (drawn: OpDraft[], full: boolean): Promise<BatchId> => {
      const { id, settled } = enqueue(it, resolve(it.name, drawn), full);
      await settled;
      return id;
    };
    try {
      it.failNextWrite();
      const first = await edit(c.first, false);
      it.loseNextReply();
      const second = await edit(c.second, false);
      const third = await edit(c.third, true);
      await die(at, true);
      release();
      env.slow = true;
      it.goOfflineAfterPost(true);
      loading();
      await it.open();
      loaded(it);
      const calls = it.putBacks.length;
      await waitUntil(() => !rows().has(second), 200);
      it.goOfflineAfterPost(false);
      online[at] = false;
      it.offline();
      await step({ t: "answerLocks" });
      await waitUntil(() => it.putBacks.length > calls &&
        it.putBacks.at(-1)?.outcome !== "waiting", 200);
      await it.online();
      online[at] = true;
      return `${first} not stored, ${second} stored and sent, then ${third}`;
    } finally {
      release();
    }
  };

  const shortWindows = async (
    c: Extract<UnstoredCmd, { t: "shortWindows" }>,
  ): Promise<string | null> => {
    const at = holderAtEase();
    if (at === -1) return null;
    const [holder, dying] = [tabs[at], tabs[1 - at]];
    if (dying.closed()) await dying.open();
    if (!dying.canEdit()) return null;
    const releases = [holder.transport.stall("/api/ops")];
    const putBack = (id: BatchId): Promise<unknown> => waitUntil(() =>
      holder.putBacks.some((call) => call.storedAt !== null && call.ids.includes(id)), 200);
    try {
      holder.failNextWrite();
      const first = enqueue(holder, resolve(holder.name, c.first), false);
      await first.settled;
      await die(at, true);
      releases.splice(0).forEach((release) => { release(); });
      env.slow = true;
      loading();
      await holder.open();
      loaded(holder);
      if (c.own !== undefined) {
        const own = enqueue(holder, resolve(holder.name, c.own), false);
        await waitUntil(() => committed(own.id) && !rows().has(own.id), 200);
      }
      releases.push(holder.transport.stall("/api/ops"));
      await step({ t: "answerLocks" });
      await putBack(first.id);
      const before = await step({ t: "otherEdit", drafts: c.other });
      await waitUntil(() => [...made.values()].every((m) =>
        m.load !== other.loadId() || committed(m.id)), 200);
      const sent: BatchId[] = [];
      const catchUp = (): Promise<void> => {
        holder.transport.limitWindows(c.then?.changes ?? 1);
        return holder.pull();
      };
      let catching: Promise<void> | null = null;
      for (const drafts of c.then ? [c.second, c.then.third] : [c.second]) {
        if (c.then?.midway && sent.length === 1) {
          const [CHANGES, was] = ["/api/sync/changes", holder.cursor()];
          const held = (): boolean => holder.transport.waiting().some((w) =>
            w.startsWith("held") && w.includes(CHANGES));
          const start = holder.transport.stall(CHANGES);
          catching = catchUp();
          await waitUntil(held, 200);
          releases.push(holder.transport.stall(CHANGES));
          start();
          await waitUntil(() => holder.cursor() > was && held(), 200);
        }
        if (dying.closed()) await dying.open();
        dying.transport.arm("dropAck");
        const { id } = enqueue(dying, await stamped(resolve(dying.name, drafts)), false);
        await waitUntil(() => dying.transport.committed.has(id), 200);
        await die(1 - at, true);
        await putBack(id);
        sent.push(id);
      }
      if (catching !== null) releases.splice(-1).forEach((release) => { release(); });
      await (catching ?? catchUp());
      return `${before}; ${first.id} not stored, ${sent.join(", ")} sent`;
    } finally {
      holder.transport.limitWindows(undefined);
      releases.forEach((release) => { release(); });
    }
  };

  const leftToBare = async (
    c: Extract<UnstoredCmd, { t: "leftToBare" }>,
  ): Promise<string | null> => {
    const at = holderAtEase();
    if (at === -1) return null;
    const [holder, bareTab] = [tabs[at], tabs[1 - at]];
    if (!bareTab.closed()) await die(1 - at, false);
    holder.failNextWrite();
    const { id, settled } = enqueue(holder, resolve(holder.name, c.drafts), false);
    await settled;
    await die(at, true);
    loading();
    armPutBack(holder, "writeFails");
    await holder.open();
    loaded(holder);
    loading();
    await bareTab.open();
    loaded(bareTab);
    return id;
  };

  const lockLost = async (
    c: Extract<UnstoredCmd, { t: "lockLost" }>,
  ): Promise<string | null> => {
    const at = holderAtEase();
    if (at === -1) return null;
    const [holder, losing] = [tabs[at], tabs[1 - at]];
    const tab = 1 - at;
    if (losing.closed()) await losing.open();
    if (!losing.canEdit() || !granted(losing)) return null;
    const release = losing.transport.stall("/api/ops");
    const claimed = (id: BatchId): Promise<unknown> => waitUntil(() =>
      device.takenAlive.has(id) && !losing.hasCopy(id), 200);
    try {
      const wrote = await step({ t: "type", tab, target: c.target, text: c.text, full: c.full });
      const edit = enqueue(losing, await stamped(resolve(losing.name, c.drafts)), false);
      await edit.settled;
      await step({ t: "loseLock", tab });
      const taken = await claimed(edit.id) !== TIMED_OUT;
      if (taken) count("a live page's text is put back by the other tab");
      dismiss(holder);
      await waitUntil(() => env.held()[lockOf(losing.loadId())] === undefined, 200);
      await step({ t: "show", tab });
      const { target, later: text } = c;
      if (wrote !== null) await step({ t: "type", tab, target, text, full: false });
      if (c.end === "flushes") {
        await step({ t: "flush", tab, target, text, full: false, turns: null, hard: false });
      }
      if (c.end === "edits and dies") {
        const last = enqueue(losing, await stamped(resolve(losing.name, c.drafts)), false);
        await last.settled;
      }
      if (c.end === "dies" || c.end === "edits and dies") await die(tab, true);
      if (c.landsFirst) await waitUntil(() => committed(edit.id), REST_WAIT_MS);
      return `${losing.loadId()}: ${edit.id} ${taken ? "" : "not "}taken`;
    } finally {
      release();
    }
  };

  /** Runs one command: what it did, or null when it could not run. */
  const step = async (c: UnstoredCmd): Promise<string | null> => {
    switch (c.t) {
      case "slowLocks":
        if (env.slow) return null;
        env.slow = true;
        return "";
      case "answerLocks":
        if (!env.slow) return null;
        env.slow = false;
        env.answer();
        await spin({ macro: 1, micro: 0 });
        return "";
      case "lockLost": return lockLost(c);
      case "leftToBare": return leftToBare(c);
      case "lateClaim": return lateClaim(c);
      case "storedBehind": return storedBehind(c);
      case "ackedAhead": return ackedAhead(c);
      case "shortWindows": return shortWindows(c);
      case "otherEdit": {
        const ops = resolve("B", c.drafts);
        const asDrawn = structuredClone(ops);
        const id = await other.edit(ops);
        made.set(id, { id, load: other.loadId(), what: "batch", kept: true, must: true,
                       withReplica: true,
                       never: false, ops: asDrawn, seen: null, heard: "answered",
                       laneEmpty: true });
        return `${id}: ${ops.map(showOp).join("; ")}`;
      }
      case "otherRename": case "otherDelete": {
        const at = c.t === "otherRename" ? c.from : c.at;
        const path = `/api/page/${encodeURIComponent(pageTitle(at))}`;
        try {
          await (c.t === "otherDelete" ? other.transport.fetchJson(path, { method: "DELETE" })
            : other.transport.fetchJson(`${path}/rename`, {
              method: "POST", headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ new_title: pageTitle(c.to), allow_merge: false }) }));
        } catch (error: unknown) {
          if (!(error instanceof ApiError && [400, 404, 409].includes(error.status))) throw error;
          return `refused ${error.status}`;
        }
        count(c.t);
        return "done";
      }
      default:
    }
    // The draft open in either tab, for a flush.
    const tab = c.t === "flush" && drafts[c.tab] === null ? 1 - c.tab : c.tab;
    const it = tabs[tab];
    if (c.t === "open") {
      if (!it.closed()) return null;
      loading();
      if (c.fault !== null) armPutBack(it, c.fault);
      if (c.slow) env.slow = true;
      if (env.slow && it.leftOnDevice() > 0) count("startup stops waiting for the locks");
      await it.open(c.connectAt);
      loaded(it);
      return it.hasReplica() ? "with the replica" : "without the replica";
    }
    if (c.t === "openThenDie") {
      if (!it.closed()) return null;
      loading();
      const { turns } = c;
      if (turns === "asking") await it.openThenDieAsking();
      else await it.openThenDie(() => spin(turns), c.hard);
      loaded(it);
      return it.putBacks.at(-1)?.cutOff ? "cut a put-back off" : "";
    }
    if (it.closed()) return null;
    switch (c.t) {
      case "edit": case "editThenDie": {
        if (!it.canEdit()) return null;
        const drawn = resolve(it.name, c.drafts);
        const ops = it.hasReplica() ? drawn : await stamped(drawn);
        const { id, settled } = enqueue(it, ops, c.full);
        const what = `${id}: ${ops.map(showOp).join("; ")}`;
        if (c.t === "edit") {
          await settled;
          return what;
        }
        await spin(c.turns);
        await die(tab, c.hard);
        return what;
      }
      case "type": {
        if (!it.canEdit()) return null;
        let draft = drafts[tab];
        if (draft === null) {
          const pool = targetPool(model);
          const uid = uidOf(pool[c.target % pool.length]);
          const base = await textOf(uid);
          if (base === null) return null;
          draftsMade += 1;
          const id = batchIdOf(`draft-${it.name}-${draftsMade}`);
          draft = { id, uid, base, text: base, keptText: null, closed: false, bareAtLoss: false };
          drafts[tab] = draft;
          made.set(id, { id, load: it.loadId(), what: "draft", kept: false, must: false,
                         withReplica: it.hasReplica(),
                         never: true, ops: [], seen: null, heard: "nothing",
                         laneEmpty: false });
        }
        draft.text = c.text;
        if (c.text === draft.base) {
          // As the editor does with a draft that has nothing to send.
          it.forgetDraft(draft.id);
          draft.keptText = null;
          return `${draft.id} of ${draft.uid}, back to its base`;
        }
        // Nor does it write a copy again that has the text already.
        if (c.text === draft.keptText && it.hasCopy(draft.id)) return `${draft.id} of ${draft.uid}, as kept`;
        env.full = c.full;
        const kept = it.keepDraft(draft.id, { uid: draft.uid, text: c.text, base: draft.base,
                                              pageTitle: canonicalTitleOf("Proptest") });
        env.full = false;
        if (!it.hasReplica()) bare.add(it.loadId());
        if (kept) {
          draft.keptText = c.text;
          Object.assign(made.get(draft.id)!, { ops: [typedOp(draft, c.text)],
                                               seen: device.position });
        }
        const { closed } = draft;
        if (kept && draft.bareAtLoss) count("a draft with no copy as the lock was lost, kept later");
        if (closed && granted(it)) count("a draft from before the lock was lost, typed into");
        if (kept !== (granted(it) && !c.full && !closed)) {
          findings.push(`copy: ${draft.id}${closed ? ", closed," : ""} kept: ${kept}`);
        }
        return `${draft.id} of ${draft.uid}`;
      }
      case "flush": {
        if (!it.canEdit()) return null;
        if (drafts[tab] === null) {
          const wrote = await step({ t: "type", tab, target: c.target, text: c.text, full: false });
          if (wrote === null) return null;
        }
        if (c.turns === "at once") {
          it.dieAtNextRemoval();
          const draft = drafts[tab];
          const last = sendDraft(tab, c.full);
          // Nothing was sent or kept of the batch, and the draft's copy is
          // still there: the page dies as if it had not been flushed.
          if (last !== null && !made.get(last.id)!.kept) drafts[tab] = draft;
          await die(tab, true);
          if (last === null) return "nothing to send";
          count("dies between a batch's copy and its draft's going");
          return "";
        }
        const sent = sendDraft(tab, c.full);
        if (sent === null) {
          if (c.turns !== null) await die(tab, c.hard);
          return "nothing to send";
        }
        if (c.turns === null) {
          await sent.settled;
          return "";
        }
        await spin(c.turns);
        await die(tab, c.hard);
        return "";
      }
      case "close":
        await die(tab, c.hard);
        return "";
      case "loseLock": {
        if (!granted(it)) return null;
        const draft = drafts[tab];
        if (draft !== null) {
          if (it.hasCopy(draft.id)) draft.closed = true;
          else draft.bareAtLoss = !draft.closed;
        }
        env.takeBack(lockOf(it.loadId()));
        await spin({ macro: 1, micro: 0 });
        return it.loadId();
      }
      case "show":
        if (!granted(it) && !env.asked(it.loadId()).includes(lockOf(it.loadId()))) {
          count("shown again without its lock");
        }
        env.show(it.loadId());
        await spin({ macro: 1, micro: 0 });
        return "";
      case "fault":
        if (c.kind === "writeFails") it.failNextWrite();
        else if (c.kind === "lostReply") it.loseNextReply();
        else if (c.kind === "losePutBack") it.loseNextPutBack();
        else it.transport.arm(c.kind);
        return "";
      case "offline":
        if (!online[tab]) return null;
        it.offline();
        online[tab] = false;
        return "";
      case "online":
        if (online[tab]) return null;
        await it.online();
        online[tab] = true;
        return "";
      case "pull":
        if (!online[tab] || !it.hasReplica()) return null;
        await it.pull();
        return "";
      case "bad":
        if (!it.hasReplica() || !it.canEdit() || it.writeFailArmed() || it.lostReplyArmed() ||
            it.unsentInMemory() > 0) return null;
        await enqueue(it, badBatch(), false, "bad").settled;
        return "";
    }
  };

  /** The dead page loads' entries that a live tab still owes a put-back. */
  const owed = (): boolean => {
    const holder = tabs.find((c) => c.hasReplica());
    if (holder === undefined) return false;
    const given = holder.putBacks.filter((call) => call.life === holder.loadId() &&
      call.outcome !== "stored" && call.outcome !== "waiting");
    const left = holder.leftBy();
    const spared = new Set(given.flatMap((call) => call.ids.map((id) => made.get(id)?.load)));
    // A failed call leaves every claim it took, that of a page load that has
    // only refused drafts and the like included, which no call names. Startup's
    // took all that were held then; a late one with no batches took one such.
    const unnamed = left.filter((load) => !spared.has(load) && [...made.values()]
      .filter((m) => m.load === load && holder.hasCopy(m.id, load))
      .every((m) => m.what === "draft" && m.never));
    const atStartup = new Set(given.flatMap((call) => call.late ? [] : call.claimed));
    const lateOnes = given.filter((call) => call.late && call.ids.length === 0);
    for (const load of unnamed.filter((l) => atStartup.has(l))) spared.add(load);
    for (const load of unnamed.filter((l) => !atStartup.has(l))) {
      const its = lateOnes.findIndex((call) => call.claimed.includes(load));
      if (its !== -1) spared.add(load);
      if (its !== -1) lateOnes.splice(its, 1);
    }
    const owing = left.filter((load) => !spared.has(load));
    if (owing.length < left.length) leftUnjudged = true;
    return owing.length > 0;
  };
  /** A put-back that failed left its entries for the next page load. */
  let leftUnjudged = false;

  const rest = async (): Promise<void> => {
    for (const c of [...tabs, other]) {
      c.transport.clearFaults();
      c.clearWriteFail();
      c.clearPutBackFault();
    }
    await step({ t: "answerLocks" });
    for (const [tab, c] of tabs.entries()) {
      if (c.closed()) continue;
      // A reconnect even where it is online, as in quiesce.ts: a repair that
      // failed waits for one, and a late claim waits for the repair.
      await c.online();
      online[tab] = true;
      await c.queue.drain();
      dismiss(c);
    }
    const settled = await waitUntil(() => {
      tabs.forEach((c) => { if (!c.closed()) dismiss(c); });
      return !owed();
    }, REST_WAIT_MS);
    if (settled === TIMED_OUT) {
      findings.push(`left: ${tabs.find((c) => c.hasReplica())!.leftOnDevice()} entries of ` +
        "dead page loads are not put back");
    }
    for (const tab of [0, 1]) if (!tabs[tab].closed()) await die(tab, false);
    // As a user would: the page is opened once more.
    loading();
    await tabs[0].open();
    if (!online[0]) await tabs[0].online();
    dismiss(tabs[0]);
    await quiesce([tabs[0], other], server, QUIESCE_LIMIT_MS);
  };

  for (const c of cmds) {
    const did = await step(c);
    count(did === null ? `${c.t} skipped` : c.t);
    if (did !== null) transcript.push(`${showUnstored(c)}${did === "" ? "" : `: ${did}`}`);
    tabs.forEach((t) => { if (!t.closed()) dismiss(t); });
  }
  transcript.push("rest");
  await rest();

  const calls = tabs.flatMap((c) => c.putBacks);
  for (const call of calls) {
    if (call.late && call.held.length > 0) {
      findings.push(`hold: a late put-back sent while ${call.held.join(", ")} held`);
    }
    transcript.push(`put back by ${call.life}${call.late ? ", late" : ""}: ` +
      `${call.ids.join(", ") || "nothing"}: ${call.outcome}${call.cutOff ? ", cut off" : ""}` +
      (call.error === null ? "" : ` (${call.error})`));
  }
  const fromLive = (m: Made): boolean => m.what === "draft" && device.takenAlive.has(m.id);
  const applied = await server.applied();
  const order = applied.map((row) => row.batch_id);
  const landed = new Set(order);
  for (const m of made.values()) {
    if (m.must && !landed.has(m.id)) {
      findings.push(`landed: ${m.id} (${m.what} of ${m.load}) never landed`);
    }
    if (m.never && landed.has(m.id) && !fromLive(m)) {
      findings.push(`once: ${m.id} (${m.what}) landed`);
    }
    if (m.what === "draft" && m.must && landed.has(m.id)) count("a draft is put back");
    const by = device.went.get(m.id)?.by;
    if (m.withReplica && by !== undefined && !device.opened.has(by)) {
      findings.push(`lane: ${m.id}, made with a replica, was sent by ${by}, which had none`);
    }
  }
  for (const [batch, draft] of either) {
    if (!landed.has(batch) && !landed.has(draft)) {
      findings.push(`landed: neither ${batch} nor the draft ${draft} landed`);
    }
  }
  for (const [draft, batch] of standIns) {
    if (landed.has(batch) && landed.has(draft)) count("a draft and the batch it stood in for land");
  }
  for (const id of order) if (!made.has(id)) findings.push(`once: ${id} landed, and nobody made it`);
  let filled = 0;
  for (const m of made.values()) {
    const body = device.committed.get(m.id) ?? other.transport.committed.get(m.id);
    if (body === undefined) continue;
    const { ops } = JSON.parse(body) as { ops: unknown[] };
    const read = asTyped(m.ops, ops, !device.asMade.has(m.id));
    filled += read.filled;
    if (read.problem !== null) findings.push(`as typed: ${m.id} landed otherwise: ${read.problem}`);
  }
  if (filled > 0) count("as typed: but for what the replica filled in");
  for (const { life, batches } of calls) {
    for (const { batchId, ops, seen } of batches) {
      const m = made.get(batchId);
      if (m === undefined) continue;
      const { problem } = asTyped(m.ops, ops, false);
      if (problem !== null) findings.push(`as typed: ${life} puts ${batchId} back: ${problem}`);
      if (ops.length > 1) count("put back: a batch of several ops");
      if (seen !== null) count("put back: a batch with its position");
      if (!samePosition(m.seen, seen)) {
        findings.push(`as typed: ${life} puts ${batchId} back as made at ${showPosition(seen)}` +
          `, and it was at ${showPosition(m.seen)}`);
      }
    }
  }
  for (const id of refused) {
    if (!noticed.has(id)) findings.push(`shown: the refused draft ${id} was never shown`);
  }

  /** Whether `y` may have gone out before `x` was put back. */
  const overtaken = (x: BatchId, y: BatchId): boolean => {
    const at = calls.findIndex((call) => call.stored.includes(x));
    if (at === -1) return false;
    const { late, storedAt } = calls[at];
    const sent = device.went.get(y);
    const failed = sent?.leftOut.has(x) ?? false;
    if (sent === undefined || sent.at > (storedAt ?? 0)) return false;
    return late || failed || unanswered.has(sent.by);
  };
  /** `x` had no copy to take when the other tab took the later `y` from their
   * page, which had lost its lock (§ What the copy does not cover). `y` had a
   * copy, so the page had its lock then, and `x` is from before that loss. */
  const leftWithItsPage = (x: Made, y: Made): boolean =>
    !x.kept && device.takenAlive.has(y.id);
  const landing = [...made.values()].filter((m) =>
    landed.has(m.id) && !standIns.has(m.id) && !fromLive(m));
  const inOrder = [...landing.filter((m) => m.what === "batch"),
                   ...landing.filter((m) => m.what === "draft")];
  inOrder.forEach((x, i) => inOrder.slice(i + 1).forEach((y) => {
    if (x.load !== y.load || order.indexOf(x.id) < order.indexOf(y.id)) return;
    if (overtaken(x.id, y.id)) count("a batch is overtaken by a later one");
    else if (leftWithItsPage(x, y)) {
      count("left out of the order rule: a batch with no copy after one taken from its page");
    }
    else findings.push(`order: ${y.id} landed before ${x.id}`);
  }));
  for (const [draft, batch] of standIns) {
    const later = inOrder.slice(inOrder.findIndex((m) => m.id === batch) + 1);
    const of = made.get(batch)!;
    const all = [...made.values()];
    if (landed.has(draft) && later.some((m) => m.load === of.load && m.what === "batch" &&
        all.indexOf(m) > all.indexOf(of) && order.indexOf(m.id) < order.indexOf(draft))) {
      count("left out of the order rule: a stand-in draft after a later batch");
    }
  }
  for (const m of made.values()) {
    if (!fromLive(m) || !landed.has(m.id)) continue;
    count("a live page's draft is put back");
    const sent = laterThan.get(m.id);
    if (sent === undefined || !landed.has(sent)) continue;
    count("a live page's draft and the batch that sent it land");
    if (order.indexOf(sent) < order.indexOf(m.id)) {
      count("left out of the order rule: a live page's draft after its batch");
    }
  }
  /** Whether `call` stored `x` with a row there of a later batch with no copy,
   * and no row of a later one that it names. */
  const aheadOfNoCopy = (call: PutBackRecord, x: BatchId): boolean => {
    const from = made.get(x);
    const all = [...made.values()];
    return from?.what === "batch"
      && !call.ids.slice(call.ids.indexOf(x)).some((id) => call.hadRow.includes(id))
      && all.slice(all.indexOf(from) + 1).some((y) =>
        y.load === from.load && y.what === "batch" && !y.kept && call.rows.includes(y.id));
  };

  for (const call of calls) {
    if (call.late) count("put back: late");
    if (call.aheadOfRow) count("put back: ahead of a stored row");
    if (call.stored.some((id) => aheadOfNoCopy(call, id))) {
      count("put back: only the replica knows of a later one");
      if (call.acked.length > 0) count("put back: beside one the server has acked");
    }
    // Without a replica a call can only fail or go to the lane.
    if (call.fileTaken) {
      count("put back: no replica");
      if (call.outcome === "unusable" && call.ids.some((id) => made.get(id)?.withReplica)) {
        count("put back: left for a page load with a replica");
      }
      if (call.ids.some((id) => bare.has(made.get(id)!.load))) count("put back: into the lane");
      continue;
    }
    if (call.hadRow.length > 0) count("put back: its row is there");
    if (call.onServer.length > 0) count("put back: the server has it, its row gone");
    if (call.cutOff) {
      count(`put back: its page load dies first, ${call.stored.length > 0 ? "" : "not "}stored`);
    }
    if (call.outcome === "lost" && call.stored.length > 0) count("put back: stored after a timeout");
    if (call.outcome === "failed") count("put back: fails");
  }
  for (const c of tabs) if (c.putBackNamed() > 0) count("put back: named by a sync payload");
  if (device.movedAway) count("hidden, passed over: moved under a pending delete");
  if (device.editedAway) count("hidden, passed over: a pending edit goes on top");
  if (device.deletedAway) count(DELETED_BY_NAMED);
  if (device.keptByOwn) count(KEPT_BY_OWN);
  if (leftUnjudged) count("left, passed over: a put-back failed");
  if (device.namedBeforeRows) count("a window names a batch behind a pending one, its rows to come");
  findings.push(...device.findings, ...tabs[0].deviceFindings().map((f) => `device: ${f}`));
  try {
    await checkQuiescent([tabs[0], other], server, { good: new Map(), bad: new Set() }, {
      applied, only: ["convergence", "delete wins", "lease held", "serial replay"],
      committed: new Map([...device.committed, ...other.transport.committed]),
    });
  } catch (error: unknown) {
    if (!(error instanceof OracleError)) throw error;
    findings.push(...error.failed.map((name) => `${name}: ${error.message}`));
  }
  return findings;
}

const EXAMPLE_LIMIT_MS = 45_000;
/** The label of the third way that noteHidden passes over. */
export const DELETED_BY_NAMED = "hidden, passed over: deleted by a batch the window names";
/** That of a line which would be, had this browser not moved it out. */
export const KEPT_BY_OWN = "hidden, asked for: moved out by a batch whose rows are to come";

export interface UnstoredExamples {
  /** What is wrong after `cmds`, and what each of them did. Throws only for a
   * fault of the harness or the server. */
  run(cmds: readonly UnstoredCmd[], count?: (key: string) => void):
    Promise<{ findings: string[]; transcript: string[] }>;
  /** Ends the example that a time limit cut into. */
  stop(): Promise<void>;
}

export function unstoredExamples(server: ServerControl): UnstoredExamples {
  let stop = (): Promise<void> => Promise.resolve();
  return {
    async run(cmds, count = () => undefined) {
      const guard = cancellable(server);
      const transcript: string[] = [];
      const ends: (() => Promise<void>)[] = [];
      stop = async () => {
        guard.cancel();
        for (const end of ends.splice(0)) await end().catch(() => undefined);
      };
      try {
        const run = runUnstored(cmds, { server: guard.server, signal: guard.signal, count,
                                        transcript, started: (end) => { ends.push(end); } });
        run.catch(() => undefined);
        const found = await within(run, EXAMPLE_LIMIT_MS);
        return { transcript, findings: found !== TIMED_OUT ? found
          : [`liveness: the example did not finish in ${EXAMPLE_LIMIT_MS}ms`] };
      } catch (error: unknown) {
        if (error instanceof QuiesceError) {
          return { transcript, findings: [`liveness: ${error.message}`] };
        }
        throw new Error(`${String(error)}\n${shownTranscript(transcript)}`, { cause: error });
      } finally {
        await stop();
      }
    },
    stop: () => stop(),
  };
}

export const shownTranscript = (transcript: readonly string[]): string =>
  `-- what each command did --\n${transcript.join("\n")}`;
