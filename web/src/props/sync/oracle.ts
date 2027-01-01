// pattern: Imperative Shell
// The sync oracle, run once the clients are quiescent. It gathers the
// server's and every replica's state, evaluates every invariant (it never
// stops at the first failure), and throws one OracleError naming each one
// that failed, with the evidence:
//   convergence       each replica's graph equals the server's snapshot
//   accounting        applied_batches holds exactly the expected batches,
//                     each with the ops its client was told to send but for
//                     what the replica fills in as it stores them (asTyped.ts),
//                     no rejected batch, every rejected batch was reported
//                     as poisoned, and no pending or poisoned rows remain
//   per-client order  each client's batches landed in its enqueue order,
//                     except that a durable batch still undelivered when its
//                     worker died may land after the lane batches enqueued
//                     behind it (contracts/sync-recovery.md § A local
//                     write fails)
//   desync/poison     no onDesync, and onPoison only for expected rejections
//   delete wins       no block a deleted page held is alive, and a deleted
//                     title exists only if a rename made it since, or a
//                     batch that could: one that names it, or a title that
//                     leads to it, by the events that count for what it
//                     sends (deleteWins.ts)
//   conflict noise    every "overwritten" conflict header is about a block
//                     at least two clients wrote, or is the one a client's
//                     lane write causes, or follows a rewrite the server
//                     has forgotten (conflictNoise.ts), or is one that the
//                     contract has one device's own edits leave
//                     (ownCopies.ts)
//   lease held        no recovery's renewal, commit or abort was refused as
//                     expired, unless its life had ended or its worker had
//                     died: progress renews the lease, however slow the
//                     download, and a stalled one is abandoned by the client,
//                     which gives the gate back itself before the worker
//                     would (contracts/sync-recovery.md § The recovery
//                     lease)
//   device            a client's device holds no text that an earlier page
//                     load left there, and no lock but this page load's own
//   serial replay     replaying the recorded bodies in commit order, each at
//                     its applied_at, with every page rename and delete put
//                     back after the batch it followed, at the clock it ran
//                     at, on a fresh server reproduces the graph. Each body's
//                     seen_seq is moved to the same place among the
//                     replay's renames, deletes and batches (replaySeenSeq)
// The serial replay resets the server, so the faulted run's snapshot,
// applied list, renames, deletes and conflict headers are read before it,
// and every other invariant runs first; afterwards the server holds the
// replay's state.
// CursorWatch is the eighth check, run after every command rather than here,
// ModeWatch the ninth, run after every command and after each pull or edit
// of a client whose worker died, and BannerWatch the tenth, run after every
// command and at settle, before a dead worker's reload and after quiesce.
import type { BatchId, SyncSeq } from "../../api/brands";
import { computeEditability, type SyncEvent } from "../../sync/syncState";
import { asTyped } from "./asTyped";
import { expectedBanner, viewOf } from "./bannerModel";
import { conflictLane, conflictNoise, overtookAtDeath } from "./conflictNoise";
import { deleteWins, replaySeenSeq, withSeenSeq } from "./deleteWins";
import type { HarnessClient } from "./harnessClient";
import { canonicaliseMintedUids, diffGraphs, fromReplica, fromSnapshot,
         type NormalGraph, opUids } from "./normalise";
import { journalMarks, pageEvents } from "./pageEvents";
import type { AppliedRecord, ConflictRecord, DeleteRecord, RenameRecord,
              ServerControl } from "./serverControl";
import { parseOpsAck } from "./wire";

export type Invariant =
  | "convergence" | "accounting" | "per-client order" | "desync/poison"
  | "delete wins" | "conflict noise" | "lease held"
  | "leftovers told" | "device" | "serial replay";

export class OracleError extends Error {
  override name = "OracleError";
  constructor(readonly failed: Invariant[], message: string) {
    super(message);
  }
}

export interface Expectation {
  /** Client name -> the batch ids it enqueued that must land, in order. */
  good: Map<string, BatchId[]>;
  /** Batch ids the server must reject (and the client repair). */
  bad: Set<BatchId>;
}

export interface CheckOptions {
  /** The recorded POST /api/ops bodies the serial replay posts; by default
   * the union of the clients' transports' records. */
  committed?: ReadonlyMap<BatchId, string>;
  /** The page renames the serial replay puts back; by default the
   * server's record of them. */
  renames?: readonly RenameRecord[];
  /** The page deletes the serial replay puts back; by default the server's
   * record of them. */
  deletes?: readonly DeleteRecord[];
  /** applied_batches in commit order; by default read from the server. */
  applied?: Applied;
  /** The conflict headers the run wrote; by default read from the server. */
  conflicts?: readonly ConflictRecord[];
  /** The invariants to judge; by default all. The unstored-text property has
   * its own accounting and order (unstoredHarness.ts). */
  only?: readonly Invariant[];
  /** Hears how many members `accounting` left out, since the replica may have
   * filled them in. */
  onFilled?: (members: number) => void;
}

type Applied = AppliedRecord[];

/** One invariant's findings: an empty list means it held. */
type Findings = string[];

const list = (ids: Iterable<string>): string => [...ids].join(", ");

function convergence(clients: HarnessClient[], server: NormalGraph): Findings {
  return clients.flatMap((c) => {
    const diff = diffGraphs(fromReplica(c.db), server, [`replica ${c.name}`, "server"]);
    return diff === null ? [] : [`client ${c.name} differs from the server:\n${diff}`];
  });
}

async function accounting(clients: HarnessClient[], applied: Applied, exp: Expectation,
                          committed: ReadonlyMap<BatchId, string>,
                          onFilled?: (members: number) => void): Promise<Findings> {
  const out: Findings = [];
  const landed = new Set(applied.map((r) => r.batch_id));
  const expected = new Set([...exp.good.values()].flat());
  const missing = [...expected].filter((id) => !landed.has(id));
  const extra = [...landed].filter((id) => !expected.has(id));
  if (missing.length > 0) out.push(`expected but not applied: ${list(missing)}`);
  if (extra.length > 0) out.push(`applied but not expected: ${list(extra)}`);
  const rejectedLanded = [...exp.bad].filter((id) => landed.has(id));
  if (rejectedLanded.length > 0) {
    out.push(`expected rejected but applied: ${list(rejectedLanded)}`);
  }
  let filled = 0;
  for (const c of clients) {
    for (const [id, ops] of c.typed) {
      const body = committed.get(id);
      if (body === undefined) continue;
      const sent = JSON.parse(body) as { ops: unknown[] };
      const read = asTyped(ops, sent.ops, c.mayFill(id));
      filled += read.filled;
      if (read.problem !== null) out.push(`${id} landed otherwise: ${read.problem}`);
    }
  }
  onFilled?.(filled);
  for (const id of exp.bad) {
    const owner = clients.find((c) => c.enqueued.includes(id));
    if (!owner) out.push(`expected rejection ${id} was never enqueued by any client`);
    else if (!owner.poisoned.includes(id)) {
      out.push(`expected rejection ${id} was never reported poisoned by ${owner.name}`);
    }
  }
  for (const c of clients) {
    const pending = await c.replica.pendingCount();
    if (pending > 0) out.push(`client ${c.name} still has pending rows: ${pending}`);
    const poisoned = await c.replica.poisonedBatches();
    if (poisoned.length > 0) {
      out.push(`client ${c.name} still has poisoned rows: ` +
               list(poisoned.map((p) => p.batch_id)));
    }
    if (c.unsentInMemory() > 0) {
      out.push(`client ${c.name} still has lane entries: ${c.unsentInMemory()}`);
    }
  }
  return out;
}

type OrderClient = Pick<HarnessClient,
  "name" | "laneBatches" | "lostReplyBatches" | "madeIn" | "workerDeaths" | "mayLandBefore">;

/** Each pair that landed out of its enqueue order because a put-back of the
 * earlier one had failed (docs/architecture/contracts/sync-recovery.md
 * § Putting it back): before the later one was first sent, when one page load
 * made both, else before the later one was made. */
export function landedBehindAPutBack(
  client: Pick<OrderClient, "mayLandBefore">, landed: readonly BatchId[],
): { earlier: BatchId; later: BatchId }[] {
  return landed.flatMap((later, i) => {
    const left = client.mayLandBefore(later);
    return landed.slice(i + 1).filter((id) => left.has(id))
      .map((earlier) => ({ earlier, later }));
  });
}

/** Only the relative order of the batches that did land: a missing batch is
 * accounting's finding. Once a worker dies the drain delivers only the lane,
 * and the durable rows it left wait for the next life, so a durable batch
 * undelivered at a death may land after a later lane batch. So may a batch
 * whose put-back failed, after one in landedBehindAPutBack. */
function perClientOrder(clients: readonly OrderClient[], applied: Applied,
                        exp: Expectation): Findings {
  const landed = applied.map((r) => r.batch_id);
  const landedSet = new Set(landed);
  return [...exp.good].flatMap(([name, ids]) => {
    const c = clients.find((x) => x.name === name);
    const mine = new Set(ids);
    const actual = landed.filter((id) => mine.has(id));
    const wanted = ids.filter((id) => landedSet.has(id));
    const rank = new Map(wanted.map((id, i) => [id, i]));
    const leftOut = c === undefined ? [] : landedBehindAPutBack(c, actual);
    const inverted = actual.some((later, j) => actual.slice(j + 1).some((earlier) =>
      (rank.get(earlier) ?? 0) < (rank.get(later) ?? 0) &&
      !(c !== undefined && overtookAtDeath(c, earlier, later)) &&
      !leftOut.some((p) => p.earlier === earlier && p.later === later)));
    return inverted
      ? [`client ${name} enqueued ${list(wanted)} but they landed as ${list(actual)}`]
      : [];
  });
}

function desyncPoison(clients: HarnessClient[], exp: Expectation): Findings {
  return clients.flatMap((c) => [
    ...c.desyncs.map((e) => `client ${c.name} reported a desync: ${String(e)}`),
    ...c.poisoned.filter((id) => !exp.bad.has(id))
      .map((id) => `client ${c.name} reported ${id} poisoned, which was not expected`),
  ]);
}

type LeaseClient = Pick<HarnessClient, "name" | "leaseRefusals">;

/** Only a page that stopped running may lose a lease: in the harness, a
 * life a reload ended or whose worker died. */
export function leaseHeld(clients: readonly LeaseClient[]): Findings {
  return clients.flatMap((c) => c.leaseRefusals
    .filter((r) => !r.ended && !r.workerDead)
    .map((r) => `client ${c.name} life ${r.life}: the worker refused the run's` +
                ` ${r.call} as expired while the page was running`));
}

type Faulted = Awaited<ReturnType<ServerControl["snapshot"]>>;

/** A rename or a delete: no batch, so each goes back between the two
 * batches it fell between in the faulted run, in the order they committed. */
type RouteEvent = { rename: RenameRecord } | { delete: DeleteRecord };

const eventOf = (e: RouteEvent): RenameRecord | DeleteRecord =>
  "rename" in e ? e.rename : e.delete;

const showEvent = (e: RouteEvent): string => "rename" in e
  ? `rename ${e.rename.old_title} -> ${e.rename.new_title}`
  : `delete ${e.delete.title}`;

async function serialReplay(server: ServerControl, applied: Applied, faulted: Faulted,
                            committed: ReadonlyMap<BatchId, string>,
                            renames: readonly RenameRecord[],
                            deletes: readonly DeleteRecord[]): Promise<Findings> {
  const unrecorded = applied.filter((r) => !committed.has(r.batch_id));
  if (unrecorded.length > 0) {
    return [`no recorded body for applied batches: ${list(unrecorded.map((r) => r.batch_id))}`];
  }
  const events: RouteEvent[] = [
    ...renames.map((r) => ({ rename: r })), ...deletes.map((d) => ({ delete: d })),
  ].sort((a, b) => eventOf(a).ord - eventOf(b).ord);
  const landed = new Set<BatchId | null>([null, ...applied.map((r) => r.batch_id)]);
  const stray = events.filter((e) => !landed.has(eventOf(e).after_batch_id));
  if (stray.length > 0) {
    return [`renames or deletes after a batch that never applied: ${
      list(stray.map((e) => `${showEvent(e)} after ${eventOf(e).after_batch_id}`))}`];
  }
  const out: Findings = [];
  await server.reset();
  // Uids the clients chose, and the template's; the server mints the rest at
  // random, differently on each run, so those are compared by position.
  const known = new Set<string>((await server.snapshot()).blocks.map((b) => b.uid));
  for (const row of applied) {
    for (const uid of opUids(committed.get(row.batch_id) ?? "{}")) known.add(uid);
  }
  const faultedMarks = journalMarks(applied, renames, deletes);
  const replayedMarks: SyncSeq[] = [];
  let head = await server.latestSeq();
  const eventsAfter = async (batch: BatchId | null): Promise<void> => {
    for (const e of events.filter((x) => eventOf(x).after_batch_id === batch)) {
      await server.setClock(eventOf(e).at);
      const res = "rename" in e
        ? await server.postRename(e.rename.old_title, e.rename.new_title)
        : await server.postDelete(e.delete.title);
      if (!res.ok) out.push(`replaying ${showEvent(e)} got ${res.status}: ${await res.text()}`);
      const made = pageEvents(await server.renames(), await server.deletes()).at(-1);
      replayedMarks.push(made?.seq ?? head);
      head = await server.latestSeq();
    }
  };
  await eventsAfter(null);
  for (const row of applied) {
    await server.setClock(row.applied_at);
    const recorded = committed.get(row.batch_id) ?? "";
    replayedMarks.push(head);
    const body = withSeenSeq(recorded, (seen) =>
      replaySeenSeq(seen, faultedMarks, replayedMarks, faulted.seq));
    if (body === null) {
      out.push(`replaying ${row.batch_id}: the replay lacks a rename, delete or batch` +
               " its seen_seq had passed");
    }
    const res = await server.postRaw(body ?? recorded);
    if (res.ok) head = parseOpsAck(await res.json()).seq ?? head;
    else out.push(`replaying ${row.batch_id} got ${res.status}: ${await res.text()}`);
    await eventsAfter(row.batch_id);
  }
  const replayed = await server.snapshot();
  const diff = diffGraphs(
    canonicaliseMintedUids(fromSnapshot(faulted, { timestamps: true }), known),
    canonicaliseMintedUids(fromSnapshot(replayed, { timestamps: true }), known),
    ["faulted run", "serial replay"]);
  if (diff !== null) out.push(`the replay's graph differs:\n${diff}`);
  return out;
}

/** Runs one invariant, turning a throw into a finding so the rest still run. */
async function guarded(run: () => Findings | Promise<Findings>): Promise<Findings> {
  try {
    return await run();
  } catch (error: unknown) {
    return [`the check itself threw: ${error instanceof Error ? error.stack ?? error.message : String(error)}`];
  }
}

export async function checkQuiescent(clients: HarnessClient[], server: ServerControl,
                                     exp: Expectation, opts: CheckOptions = {}): Promise<void> {
  const faulted = await server.snapshot();
  const applied = opts.applied ?? await server.applied();
  const renames = opts.renames ?? await server.renames();
  const deletes = opts.deletes ?? await server.deletes();
  const conflicts = opts.conflicts ?? await server.conflicts();
  const committed = opts.committed ?? new Map(
    clients.flatMap((c) => [...c.transport.committed]));
  const evaluate = async (name: Invariant,
                          run: () => Findings | Promise<Findings>): Promise<[Invariant, Findings]> =>
    [name, opts.only?.includes(name) === false ? [] : await guarded(run)];
  const results: [Invariant, Findings][] = [
    await evaluate("convergence", () => convergence(clients, fromSnapshot(faulted))),
    await evaluate("accounting", () =>
      accounting(clients, applied, exp, committed, opts.onFilled)),
    await evaluate("per-client order", () => perClientOrder(clients, applied, exp)),
    await evaluate("desync/poison", () => desyncPoison(clients, exp)),
    await evaluate("delete wins", () =>
      deleteWins({ applied, committed, renames, deletes, snapshot: faulted })),
    await evaluate("conflict noise", () => conflictNoise({
      applied, conflicts, renames, deletes,
      committedBy: new Map(clients.map((c) => [c.name, c.transport.committed])),
      lane: conflictLane(clients, applied, exp.good),
    })),
    await evaluate("lease held", () => leaseHeld(clients)),
    await evaluate("leftovers told", async () =>
      (await Promise.all(clients.map((c) => c.leftoverFindings()))).flat()),
    await evaluate("device", () => clients.flatMap((c) => c.deviceFindings())),
    await evaluate("serial replay", () =>
      serialReplay(server, applied, faulted, committed, renames, deletes)),
  ];
  const failed = results.filter(([, findings]) => findings.length > 0);
  if (failed.length === 0) return;
  throw new OracleError(
    failed.map(([name]) => name),
    `invariants failed: ${failed.map(([name]) => name).join(", ")}\n` +
    failed.map(([name, findings]) => `-- ${name} --\n${findings.join("\n")}`).join("\n"));
}

/** Cursor monotonic: after every command, no client's cursor may be below
 * the highest it has shown, across reloads and recoveries. */
export class CursorWatch {
  private readonly highest = new Map<string, SyncSeq>();

  observe(clients: readonly Pick<HarnessClient, "name" | "cursor">[]): void {
    for (const c of clients) {
      const now = c.cursor();
      const before = this.highest.get(c.name);
      if (before !== undefined && now < before) {
        throw new Error(`cursor monotonic: ${c.name} went from ${before} to ${now}`);
      }
      if (before === undefined || now > before) this.highest.set(c.name, now);
    }
  }
}

type ModeClient = Pick<HarnessClient,
  "name" | "mode" | "workerDead" | "appliedVersion" | "hasStarted">;

/** Replica mode (contracts/sync-recovery.md § Replica mode). A live
 * worker is never taken for dead, and once a started client's worker has
 * died, one forced pull makes the session online-only: mode no-replica, no
 * answer to "what moved" for a reconnect to trust, and no editing while
 * offline. A pull that joins one in flight gets a pass of its own, so it
 * calls the worker too. An edit does the same through the queue's call,
 * started or not. Run after every command (observe), and after each forced
 * pull (afterPull) or edit (afterEdit) of a client whose worker died. */
export class ModeWatch {
  observe(clients: readonly ModeClient[]): void {
    for (const c of clients) {
      if (!c.workerDead() && c.mode() === "no-replica") {
        throw new Error(`replica mode: ${c.name} reports no-replica with a live worker`);
      }
    }
  }

  afterPull(c: ModeClient): void {
    if (!c.workerDead() || !c.hasStarted()) return;
    ModeWatch.online(c, "a pull");
  }

  afterEdit(c: ModeClient): void {
    if (!c.workerDead()) return;
    ModeWatch.online(c, "an edit");
  }

  private static online(c: ModeClient, what: string): void {
    const problems = [
      ...(c.mode() === "no-replica" ? [] : [`mode is ${c.mode()}`]),
      ...(c.appliedVersion() === null ? [] : [`appliedVersion is ${c.appliedVersion()}`]),
      ...(computeEditability("reconnecting", c.mode()).canEdit
        ? ["it could still edit offline"] : []),
    ];
    if (problems.length > 0) {
      throw new Error(`replica mode: ${c.name}'s worker died and ${what} has run, ` +
                      `but ${problems.join(", ")}`);
    }
  }
}

const showSyncEvent = (e: SyncEvent): string =>
  e.type === "replica-state" ? `mode ${e.state.mode}`
    : e.type === "delivery-held" ? `held ${e.held}` : e.type;

type BannerClient = Pick<HarnessClient,
  "name" | "problem" | "lifeEvents" | "heldForPoison">;

/** The banner (bannerModel.ts): the problem each client's session shows is
 * the one the model reads from its life's events and the queue's claims.
 * Both are read in one synchronous step, so no event lands between them.
 * `seen` keeps each label the example reached, for the tally. */
export class BannerWatch {
  readonly seen = new Set<string>();

  observe(clients: readonly BannerClient[], where = "after a command"): void {
    for (const c of clients) this.check(c, where);
  }

  /** Checks one client; returns the view it shows. */
  check(c: BannerClient, where: string): string {
    const shown = viewOf(c.problem());
    const want = expectedBanner(c.lifeEvents(), c.heldForPoison());
    if (shown !== want.view) {
      throw new Error(`banner: ${c.name} ${where} shows ${shown}, the model says` +
        ` ${want.view} (events ${c.lifeEvents().map(showSyncEvent).join(", ")})`);
    }
    this.seen.add(`Banner ${where}: ${shown}`);
    for (const rule of want.rules) this.seen.add(`Banner rule: ${rule}`);
    return shown;
  }
}
