// pattern: Imperative Shell
// The queue property's earlier page loads: what they left on the device and in
// the replica, the tabs beside this page load, and the real put-back flow
// (sync/putBackFlow.ts) over the real store. queueHarness.ts runs one per
// example, and queueModel.ts judges.
//   loads   dead at the start, one after another, each with the batches and
//           drafts it kept, and rows of the replica when it had one. The
//           server may have its first few already, their acks lost
//   tabs    two that live beside this page load and may die: tab 0 has no
//           replica, tab 1 has one, as in the app when this one has none
//   locks   the lock service answers at once, or not until a command; what
//           startup waits for past its limit comes late
import type { BatchId, ClientId } from "../../api/brands";
import type { BlockOp } from "../../api/ops";
import type { PendingBatch, PutBackBatch, SeenAt } from "../../replica/client";
import { sha256Hex } from "../../replica/sha256";
import type { OpQueue, PutBackOutcome, WriteTicket } from "../../sync/opQueue";
import { createPutBackFlow, type PutBackFlow } from "../../sync/putBackFlow";
import { entryKey } from "../../sync/unstoredCore";
import { type Claim, createUnstoredStore, type UnstoredStore } from "../../sync/unstoredStore";
import { batchIdOf, canonicalTitleOf, clientIdOf, type FakeUnstoredEnv, seqOf, uidOf }
  from "../../test-helpers";
import { asTyped, samePosition, showPosition } from "./asTyped";
import { type BatchInfo, type Fate, holders, inPlace, type PastInfo, type PastKind,
         type PastLoad, needsReplica, type QueueModel, toSend } from "./queueModel";

/** "flushed": a batch, with the entry of the draft it took in still there. */
export type EditKind = "batch" | "flushed" | "draft" | "refused" | "nothing";

export interface PastEdit {
  kind: EditKind;
  /** Its row reached the replica, for a batch of a load that had one. */
  stored: boolean;
  /** The page heard so, and dropped its entry unless an earlier batch was
   * still only in the page. */
  heard: boolean;
  bad: boolean;
}

export interface PastLoadDraw {
  replica: boolean;
  /** How many of its first batches the server has, their acks lost. */
  sent: number;
  /** How the call that puts its entries back goes. */
  fate: Fate;
  edits: PastEdit[];
}

/** Below every edit of the page load under test. */
const PAST_BASE = -100_000;
const LOCK = "pkm.unstored.";

/** Claims that one call is to put back. */
interface Due { mine: Load[]; late: boolean }

interface Load extends PastLoad { owner: ClientId; store: UnstoredStore }

export interface PastDeps {
  env: FakeUnstoredEnv;
  owner: ClientId;
  store: UnstoredStore;
  model: QueueModel;
  rows: PendingBatch[];
  nextRowId: () => PendingBatch["id"];
  /** The batches whose POST is out. */
  posting: () => readonly BatchId[];
  count: (key: string) => void;
  /** A ticket for a batch some other page load made. */
  onTicket: (id: BatchId, ticket: WriteTicket) => void;
  live: () => boolean;
  /** This page load has had the answer that it has no usable replica. */
  toldNoReplica: () => boolean;
}

/** One replica call that puts batches back. */
export interface PutBackCall {
  fate: Fate;
  /** The worker stored what was missing. */
  stored: () => void;
  /** It failed, and stored nothing. */
  failed: () => void;
  /** There is no usable replica. */
  unusable: () => void;
}

export interface Past {
  flowFor: (queue: Pick<OpQueue, "putBack" | "putBackLate">,
            refresh: () => Promise<void>) => PutBackFlow;
  /** This page load's edits must wait for startup's claims now. */
  startupWaits: () => boolean;
  /** Startup's limit on that wait has passed. */
  limitPassed: () => void;
  /** Null for a call that no claim explains. */
  calling: (batches: readonly PutBackBatch[]) => PutBackCall | null;
  tabEdit: (tab: number, kind: EditKind, bad: boolean) => boolean;
  tabDies: (tab: number, fate: Fate) => boolean;
  slowLocks: () => boolean;
  answerLocks: () => boolean;
  dismiss: () => boolean;
  /** The entries of other page loads that are on the device. */
  copies: () => Set<BatchId>;
  /** The other page loads whose lock this one holds. */
  held: () => Set<PastLoad>;
  /** The other page loads whose lock this one holds or waits for though it
   * could only leave what they kept. */
  askedInVain: () => PastLoad[];
  /** The dead loads whose claim is not put back, nor left, though this page
   * load may take it. */
  unclaimed: () => PastLoad[];
  /** How many loads' copies were left, and those of them that a page load with
   * a replica, started now, is not given. */
  notTakenNext: () => Promise<{ left: number; missed: PastLoad[] }>;
}

const DRAFT_TEXT = { draft: "typed", refused: "a [[bad#title]]", nothing: "old" };

const turn = (): Promise<void> => new Promise((resolve) => { setImmediate(resolve); });

export async function createPast(
  deps: PastDeps, draws: readonly PastLoadDraw[], unusable: boolean,
): Promise<Past> {
  const { env, model, rows, count } = deps;
  const loads: Load[] = [];
  /** What each edit was made as, and where the device's replica was then. */
  const madeAs = new Map<BatchId, { ops: readonly BlockOp[]; seen: SeenAt | null }>();
  let position: SeenAt | null = null;
  let made = 0;

  const startLoad = (replica: boolean, fate: Fate): Load => {
    const owner = clientIdOf(`load-${loads.length}`);
    const store = createUnstoredStore(env.tab(owner));
    if (!replica) store.noReplica();
    const load: Load = { at: loads.length, replica, fate, dead: false, inTime: false,
                         state: "waiting", owner, store };
    loads.push(load);
    return load;
  };

  /** `ops` as they were made, which the store has not been given. */
  const note = (load: Load, id: BatchId, kind: PastKind, ops: readonly BlockOp[],
                bad = false, over: Partial<PastInfo> = {}): void => {
    made += 1;
    madeAs.set(id, { ops, seen: position });
    model.batches.set(id, {
      idx: PAST_BASE + made, persist: "ok", refusal: "none", bad, mark: "ok", full: false,
      past: { load, kind, copied: true, row: false, applied: false, queuedAt: null,
              behindEarlier: false, dismissed: false, ...over },
    });
  };

  /** Makes one edit of `load`'s; `over` says what is known of a batch. Null
   * when the device did not take it: the load has no lock yet. */
  const edit = (load: Load, kind: EditKind, bad: boolean,
                over: Partial<PastInfo> = {}): BatchId | null => {
    const id = batchIdOf(`p${load.at}-${made + 1}`);
    const uid = uidOf(`tuid-p${made + 1}`);
    const line = { uid, base: "old", pageTitle: canonicalTitleOf("P") };
    // The device's first edit is made before any position is known.
    if (made > 0) {
      position = { cursor: seqOf(made), generation: "past" };
      load.store.notePosition(position);
    }
    if (kind === "batch" || kind === "flushed") {
      const draft = batchIdOf(`${id}-draft`);
      const ops: BlockOp[] = [
        { op: "set_collapsed", uid, collapsed: true }, { op: "delete", uid }];
      if (over.copied !== false) {
        const takesIn = kind === "flushed" ? draft : null;
        if (takesIn !== null) load.store.putDraft(draft, { ...line, text: "typed" });
        if (!load.store.putBatch(id, structuredClone(ops), takesIn)) return null;
        if (takesIn !== null) note(load, draft, "taken", []);
      }
      note(load, id, "batch", ops, bad, over);
      return id;
    }
    if (!load.store.putDraft(id, { ...line, text: DRAFT_TEXT[kind] })) return null;
    note(load, id, kind, [{
      op: "update_text", uid, text: DRAFT_TEXT[kind], base_text_hash: sha256Hex(line.base),
      page_title: line.pageTitle }], kind === "draft" && bad);
    return id;
  };

  for (const draw of draws) {
    const load = startLoad(draw.replica, draw.fate);
    await turn();
    let onlyInPage = false;
    let { sent } = draw;
    for (const { kind, stored, heard, bad } of draw.edits) {
      const isBatch = kind === "batch" || kind === "flushed";
      const row = isBatch && draw.replica && stored;
      if (isBatch && bad) sent = 0;
      const applied = isBatch && sent > 0;
      if (isBatch) sent -= 1;
      const id = edit(load, kind, bad, {
        row, applied, copied: !row || !heard || onlyInPage,
        queuedAt: row && !unusable ? 0 : null });
      if (id === null) throw new Error("a page load at the start had no lock");
      if (isBatch && !row) onlyInPage = true;
      if (applied) model.applied.push(id);
      if (row) {
        rows.push({ id: deps.nextRowId(), batch_id: id, ops: [...madeAs.get(id)!.ops],
                    poisoned: false });
      }
    }
    load.dead = true;
    env.kill(load.owner);
  }
  const tabs = [startLoad(false, "ok"), startLoad(true, "ok")];
  await turn();

  const infosOf = (load: PastLoad): [BatchId, BatchInfo][] =>
    [...model.batches].filter(([, info]) => info.past?.load === load);
  const claimable = (load: PastLoad): boolean =>
    infosOf(load).some(([, info]) => info.past?.copied);
  /** What `mine` has to put back, in the order one call holds it. */
  const toPutBack = (mine: readonly PastLoad[]): [BatchId, BatchInfo][] => {
    const all = mine.flatMap(infosOf)
      .filter(([, info]) => info.past?.copied && toSend(info));
    const idOf = new Map(all.map(([id, info]) => [info, id]));
    return inPlace(all.map(([, info]) => info)).map((info) => [idOf.get(info)!, info]);
  };
  const idsOf = (mine: readonly PastLoad[]): string =>
    toPutBack(mine).map(([id]) => id).join(", ") || "nothing";

  let begun = false;
  let limited = false;
  const answeredInTime = (): void => {
    if (!begun || limited) return;
    for (const l of loads.slice(0, draws.length)) if (claimable(l)) l.inTime = true;
  };

  /** Whether this page load, having no replica, can only leave `load`. */
  const onlyLeft = (load: PastLoad): boolean => unusable && needsReplica(load);

  /** The claims the queue was handed whose call has not come. */
  const toCall: Due[] = [];
  /** Those the queue last read the entries of: whose call comes next, since
   * it plans each call as it makes it. What a call holds cannot tell, as two
   * with nothing to store look alike. */
  let lastRead: Due | null = null;
  const noteReads = (claim: Claim, due: Due): void => {
    const { entries } = claim;
    Object.defineProperty(claim, "entries", {
      get: () => {
        lastRead = due;
        return entries;
      } });
  };
  const loadOf = (claim: Claim): Load => {
    const [first] = claim.entries;
    return loads.find((l) => infosOf(l).some(([id]) => id === first.id))!;
  };
  const hearTickets = (mine: readonly Load[], outcome: PutBackOutcome): void => {
    if (outcome.status === "left") return;
    const put = toPutBack(outcome.status === "lane" ? mine.filter((l) => !l.replica) : mine);
    if (put.length !== outcome.tickets.length) {
      model.violations.push(
        `put back: ${outcome.tickets.length} tickets for ${idsOf(mine)}`);
    } else outcome.tickets.forEach((ticket, i) => { deps.onTicket(put[i][0], ticket); });
  };

  const shown: { id: BatchId; forget: () => void }[] = [];

  return {
    flowFor: (queue, refresh) => {
      const flow = createPutBackFlow({
        unstored: deps.store, live: deps.live, refresh, reread: () => undefined,
        showRefused: (draft, forget) => {
          count("put back: a refused draft is shown");
          shown.push({ id: draft.id, forget });
        },
        queue: {
          putBack: (claims) => {
            let mine: Load[] = [];
            void claims.then((taken) => {
              mine = taken.map(loadOf);
              if (mine.length === 0) return;
              const due = { mine, late: false };
              toCall.push(due);
              for (const claim of taken) noteReads(claim, due);
            });
            const done = queue.putBack(claims);
            void done.then((outcome) => { hearTickets(mine, outcome); });
            return done;
          },
          putBackLate: (claim) => {
            const load = loadOf(claim);
            count(`late claim: of a ${load.at < draws.length ? "slow lock" : "closed tab"}`);
            for (const o of holders(model)) count(`late claim: while ${o} is held`);
            if (deps.posting().length > 0) count("late claim: while a POST is out");
            const due = { mine: [load], late: true };
            toCall.push(due);
            noteReads(claim, due);
            const done = queue.putBackLate(claim);
            void done.then((outcome) => {
              const at = toCall.indexOf(due);
              if (at !== -1 && deps.live()) {
                toCall.splice(at, 1);
                if (!onlyLeft(load) || !deps.toldNoReplica() || outcome.status !== "lane"
                    || !outcome.left.includes(claim)) {
                  model.violations.push(`put back: load ${load.at} is ${outcome.status}, uncalled`);
                }
                load.state = "left";
                count("put back: left uncalled for want of a replica");
              }
              hearTickets([load], outcome);
            });
            return done;
          },
        },
      });
      return {
        ...flow,
        begin: () => {
          begun = true;
          if (!env.slow) answeredInTime();
          return flow.begin();
        },
      };
    },
    startupWaits: () => begun && !limited &&
      loads.slice(0, draws.length).some((l) => claimable(l) && !l.inTime),
    limitPassed: () => { limited = true; },
    calling: (batches) => {
      const sent = batches.map((b) => b.batchId).join(", ") || "nothing";
      const at = toCall.findIndex((due) =>
        due === lastRead && idsOf(due.mine) === sent);
      if (at === -1) {
        model.violations.push(`put back: sent ${sent}, and the claims hold ${
          toCall.map(({ mine }) => idsOf(mine)).join(" | ")}`);
        return null;
      }
      const [{ mine, late }] = toCall.splice(at, 1);
      for (const l of mine) {
        if (!l.dead) model.violations.push(`put back: load ${l.at} is alive`);
      }
      for (const { batchId, ops, seen } of batches) {
        const as = madeAs.get(batchId)!;
        const { problem } = asTyped(as.ops, ops, false);
        if (problem !== null) model.violations.push(`put back: ${batchId} ${problem}`);
        if (!samePosition(as.seen, seen)) {
          model.violations.push(`put back: ${batchId} was made at ${
            showPosition(as.seen)}, and goes back at ${showPosition(seen)}`);
        }
      }
      const held = holders(model).filter((o) => o !== "lane");
      if (late && held.length > 0) {
        model.violations.push(`hold: a late put-back sent while ${held.join(", ")} held`);
      }
      const put = toPutBack(mine);
      model.sends += 1;
      for (const [, info] of put) info.sent = model.sends;
      const setState = (state: PastLoad["state"]): void => {
        for (const l of mine) l.state = state;
      };
      const fate = mine.find((l) => l.fate !== "ok")?.fate ?? "ok";
      // A caller whose reply is lost leaves the claims before the worker runs.
      if (fate === "lostReply" && !model.dead) setState("left");
      const queued = (info: BatchInfo): void => {
        model.clock += 1;
        info.past!.queuedAt ??= model.clock;
      };
      return {
        fate,
        stored: () => {
          const stored = new Set(rows.map((r) => r.batch_id));
          const kinds = put.map(([id, info]) => stored.has(id) ? "row" as const
            : info.past!.applied ? "server" as const : "missing" as const);
          if (kinds.includes("row")) count("put back: a batch whose row is there");
          if (kinds.includes("server")) count("put back: a batch the server has, its row gone");
          if (kinds.some((k, i) => k !== "row" && kinds.includes("row", i))) {
            count("put back: a batch goes ahead of a stored row");
          }
          if (put.some(([, info]) => info.past!.kind === "draft")) count("put back: a draft");
          if (fate === "lostReply") count("put back: stored after a timeout");
          if (late && deps.posting().length > 0) count("put back: late, while a POST is out");
          if (late && model.inLane.size > 0) count("put back: late, beside a waiting lane");
          if (mine.length > 1) count("put back: two loads in one call");
          put.forEach(([id, info], i) => {
            info.past!.behindEarlier = late && !kinds.includes("row", i) &&
              !model.applied.includes(id);
            queued(info);
          });
          if (fate !== "lostReply") setState("stored");
        },
        failed: () => {
          count(`put back: fails, ${put.length === 0 ? "with nothing to store" : "all left"}`);
          setState("left");
        },
        unusable: () => {
          for (const l of mine) {
            l.state = l.replica ? "left" : "lane";
            count(l.replica ? "put back: left for want of a replica" : "put back: into the lane");
          }
          for (const [, info] of put) {
            if (info.past!.load.state !== "lane") continue;
            queued(info);
            model.tabOnly.add(info.idx);
            model.inLane.add(info.idx);
          }
        },
      };
    },
    tabEdit: (tab, kind, bad) => edit(tabs[tab], kind, bad) !== null,
    tabDies: (tab, fate) => {
      const load = tabs[tab];
      if (!claimable(load)) return false;
      load.fate = fate;
      load.dead = true;
      tabs[tab] = startLoad(load.replica, "ok");
      env.kill(load.owner);
      return true;
    },
    slowLocks: () => {
      if (env.slow) return false;
      env.slow = true;
      return true;
    },
    answerLocks: () => {
      if (!env.slow) return false;
      answeredInTime();
      env.slow = false;
      env.answer();
      return true;
    },
    dismiss: () => {
      const notice = shown.shift();
      if (notice === undefined) return false;
      model.batches.get(notice.id)!.past!.dismissed = true;
      notice.forget();
      return true;
    },
    copies: () => new Set(loads.flatMap((l) => infosOf(l).map(([id]) => id)
      .filter((id) => env.storage.getItem(entryKey(l.owner, id)) !== null))),
    held: () => {
      const holding = env.held();
      return new Set(loads.filter((l) => holding[LOCK + l.owner] === deps.owner));
    },
    askedInVain: () => {
      if (!deps.toldNoReplica()) return [];
      const names = new Set(env.asked(deps.owner));
      return loads.filter((l) => onlyLeft(l) && claimable(l) && names.has(LOCK + l.owner));
    },
    unclaimed: () => loads.filter((l) => l.dead && l.state === "waiting" && claimable(l)
      && !onlyLeft(l)),
    notTakenNext: async () => {
      const due = loads.filter((l) => l.dead && claimable(l) &&
        (l.state === "left" || (l.state === "waiting" && onlyLeft(l) && deps.toldNoReplica())));
      const owner = clientIdOf("next");
      const next = createUnstoredStore(env.tab(owner));
      await turn();
      const taken = new Set((await next.claimEarlier()).map(loadOf));
      env.kill(owner);
      return { left: due.length, missed: due.filter((l) => !taken.has(l)) };
    },
  };
}
