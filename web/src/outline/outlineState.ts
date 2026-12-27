// pattern: Functional Core
// Causality for one title's shared outline. The shell supplies ticket ids,
// read tokens, and I/O; this module only decides whether a tree is safe to
// adopt and whether settlement requires a fresh authoritative read.
import type { BlockUid, OrderIdx, RawTitle } from "../api/brands";
import type { BlockNode } from "../api/payloads";
import type { BlockOp } from "../api/ops";
import type { TicketId } from "../sync/opQueue";
import { applyOps, applyOpsWithChange, blocksEqual, findNode,
         insertSubtree, needsAuthoritativeReload } from "./tree";
import { bumpedUids } from "./blockStamps";

// Distinct web-only brands for two same-typed counters. Both are plain
// numbers minted off OutlineState.nextRequestId/revision, so without the
// brands a call site that compared one against the other would still
// typecheck as an ordinary number mix-up.
export type RequestId = number & { readonly __brand: "RequestId" };
export type Revision = number & { readonly __brand: "Revision" };

/** Where a page is read from: the server, or this device's own copy, which
 * holds every write it has stored on top of what the server sent. */
export type ReadSource = "server" | "replica";

export interface ReadToken {
  requestId: RequestId;
  /** The outline when the read was asked for. */
  sent: OutlineState;
  /** The answer will hold every write that waited then. */
  holdsWrites: boolean;
}

export type OutlineReplayAction =
  | { type: "ops"; ops: readonly BlockOp[] }
  | { type: "insert-subtree"; node: BlockNode;
      parentUid: BlockUid | null; orderIdx: OrderIdx };

/** What `blocks` is to the page:
 *  * `unread`: nothing, and it is NO_TREE;
 *  * `behind`: the page as its last outline left it, which hears no other
 *    device's edits;
 *  * `current`: an outline keeps it up to date, or is about to. */
export type TreeStanding = "unread" | "behind" | "current";

/** An unread page's blocks. One array, so a view handed it can be told from
 * one handed an empty page. */
export const NO_TREE: BlockNode[] = [];

export interface OutlineState {
  title: RawTitle;
  tree: TreeStanding;
  blocks: BlockNode[];
  revision: Revision;
  nextRequestId: RequestId;
  latestRequestId: RequestId;
  relevantWrites: ReadonlySet<TicketId>;
  relevantWriteReplays: ReadonlyMap<TicketId, readonly OutlineReplayAction[]>;
  /** The relevant writes the replica holds. */
  storedWrites: ReadonlySet<TicketId>;
  /** The relevant writes an earlier page load made, with their place in the
   * queue. They come first in `relevantWrites`, as the server takes them. */
  leftWrites: ReadonlyMap<TicketId, number>;
  /** Counts the writes made and refused: a read sent before one may have it
   * wrong. */
  changes: number;
  /** Counts the writes delivered and refused. */
  settled: number;
  /** The batches heard while the tree was not sure to show them in full. A
   * read that was out may lack them. It only grows: a token tells by its
   * length which ones came after it. */
  heard: readonly (readonly BlockOp[])[];
  /** How many of the revision's moves another device's batch made. */
  remoteMoves: number;
  /** The tree may lack something: it came from a replica that had not caught
   * up or was offline, or lacks a batch heard since it was asked for, or a
   * write that an earlier page load left. */
  mayLack: boolean;
  /** This tab has seen or heard of a block that neither the tree nor the
   * replica may have. */
  lacksKnown: boolean;
  /** The replica gave the tree for the server, as that of a page this device
   * made and the server has not told it of. Not once the replica has a block
   * that the tree lacks. */
  madeHere: boolean;
  /** The tree shows a write the server refused. A batch that changes nothing
   * here, on a block that write deleted, may still change the page. */
  showsRefused: boolean;
}

export type OutlineEvent =
  | { type: "local-ops"; ticketId: TicketId; ops: readonly BlockOp[];
      nowMs: number }
  | { type: "local-tree"; blocks: BlockNode[] }
  /** `unmounted`: no outline shows the tree yet, so it is as the read gave
   * it. */
  | { type: "remote-ops"; ops: readonly BlockOp[]; nowMs: number;
      unmounted?: boolean }
  // The replay is what a repair rebases this write onto a fresh server tree
  // with, so every announcement must state it — `[]` only when the write
  // genuinely has nothing to reapply here.
  | { type: "write-started"; ticketId: TicketId; scope: readonly string[];
      replay: readonly OutlineReplayAction[] }
  | { type: "write-replay"; ticketId: TicketId;
      replay: readonly OutlineReplayAction[] }
  | { type: "authoritative"; token: ReadToken; blocks: BlockNode[];
      behind: Behind; madeHere?: boolean }
  /** `overtaken`: this repair has already been refused an answer. */
  | { type: "authoritative-repair"; token: ReadToken; blocks: BlockNode[];
      overtaken: boolean; behind: Behind }
  /** The replica holds the write. */
  | { type: "write-stored"; ticketId: TicketId }
  /** A write to this page that an earlier page load stored and left
   * undelivered. `order`: its place among them. */
  | { type: "write-left"; ticketId: TicketId; ops: readonly BlockOp[];
      order: number }
  | { type: "write-settled"; ticketId: TicketId; refused: boolean }
  /** The replica that gave an answer while behind has caught up. */
  | { type: "caught-up" }
  /** The page's last mounted outline went. */
  | { type: "outline-left" };

export type OutlineEffect = {
  type: "request-authoritative";
  reason: "write-settled" | "revision-advanced" | "unfit-read" | "may-lack";
};

const readAgain = (reason: OutlineEffect["reason"]): OutlineEffect[] =>
  [{ type: "request-authoritative", reason }];

export interface OutlineTransition {
  state: OutlineState;
  effects: readonly OutlineEffect[];
}

const only = (state: OutlineState): OutlineTransition =>
  ({ state, effects: [] });

/** `blocks` is the page's tree, or null while nothing has read it. */
export function createOutlineState(
  title: RawTitle,
  blocks: BlockNode[] | null,
): OutlineState {
  return {
    title,
    tree: blocks === null ? "unread" : "current",
    blocks: blocks ?? NO_TREE,
    revision: 0 as Revision,
    nextRequestId: 1 as RequestId,
    latestRequestId: 0 as RequestId,
    relevantWrites: new Set(),
    relevantWriteReplays: new Map(),
    storedWrites: new Set(),
    leftWrites: new Map(),
    changes: 0,
    settled: 0,
    heard: [],
    remoteMoves: 0,
    mayLack: false,
    lacksKnown: false,
    madeHere: false,
    showsRefused: false,
  };
}

/** Whether an empty page may be given its template. One that may lack blocks
 * may not, or they would end up under it. But nobody else can have put any on
 * a page that this device made and has not heard of from the server. */
export const mayTakeTemplate = (state: OutlineState): boolean =>
  state.tree === "current" &&
  (!state.mayLack || (state.madeHere && !state.lacksKnown));

/** The tree keeps itself until the writes settle: no read is newer. */
const keepsItself = (state: OutlineState): boolean =>
  state.tree === "current" && !state.mayLack;

const allStored = (state: OutlineState): boolean =>
  [...state.relevantWrites].every((id) => state.storedWrites.has(id));

/** Where to read the page from now, or null while no source can be told to
 * hold the writes that wait. For a tree that does not keep itself, the server
 * has an unknown few of them, so only the replica will do, once it holds them
 * all. */
export function readSource(state: OutlineState): ReadSource | null {
  if (keepsItself(state) || state.relevantWrites.size === 0) return "server";
  return allStored(state) ? "replica" : null;
}

/** Whether a read holds every write there is. */
function isFit(state: OutlineState, token: ReadToken): boolean {
  return token.holdsWrites && token.sent.changes === state.changes;
}

/** Why an answer may lack what the server has: the replica had not caught up
 * in time (`late`), or gave it because no server could be reached
 * (`offline`). */
export type Behind = false | "late" | "offline";

/** A replica that is late may not have heard of the page's blocks yet, so an
 * empty page from it says nothing. Offline it has the last word, unless this
 * tab knows of a block and a write waits, whose settling reads again. */
export const saysNothing = (
  state: OutlineState, blocks: BlockNode[], behind: Behind,
): boolean => blocks.length === 0 && (behind === "late" ||
  (behind === "offline" && state.relevantWrites.size > 0 &&
   (state.lacksKnown || state.blocks.length > 0)));

/** What to do with the newest read's answer for a view that has no page yet:
 * show it, read again at once, or read again once the replica has caught up
 * or the writes have settled. */
export function judgeAnswer(
  state: OutlineState, token: ReadToken, blocks: BlockNode[], behind: Behind,
): "show" | "again" | "wait" {
  if (state.tree === "current") return "show";
  if (!isFit(state, token)) return "again";
  return saysNothing(state, blocks, behind) ? "wait" : "show";
}

export function beginAuthoritativeRead(
  state: OutlineState, source: ReadSource = "server",
): {
  state: OutlineState;
  token: ReadToken;
} {
  const reserved = reserveAuthoritativeRead(state, source);
  return {
    token: reserved.token,
    state: activateAuthoritativeRead(reserved.state, reserved.token)!,
  };
}

/** Reserve dispatch-time causality without superseding a request until the
 * caller learns that its multi-title response actually contains this title. */
export function reserveAuthoritativeRead(
  state: OutlineState, source: ReadSource = "server",
): {
  state: OutlineState;
  token: ReadToken;
} {
  const token = {
    requestId: state.nextRequestId,
    sent: state,
    holdsWrites: state.relevantWrites.size === 0 ||
      (source === "replica" && allStored(state)),
  };
  return {
    token,
    state: {
      ...state,
      nextRequestId: (state.nextRequestId + 1) as RequestId,
    },
  };
}

/** Promote a reserved read only if no later request has already won. */
export function activateAuthoritativeRead(
  state: OutlineState,
  token: ReadToken,
): OutlineState | null {
  if (token.requestId <= state.latestRequestId) return null;
  return { ...state, latestRequestId: token.requestId };
}

/** Shared with outlineSessions.ts's write tracking — both need the same
 * "does this delivery ticket's scope cover this title" test. */
export function scopeContainsTitle(scope: readonly string[],
                                   title: RawTitle): boolean {
  return scope[0] === "page" && scope.slice(1).includes(title);
}

const nextRevision = (state: OutlineState): Revision =>
  (state.revision + 1) as Revision;

/** A tree that changed advances the revision; one that didn't leaves the
 * state object identical, so React skips the render and the causality checks
 * against the token still see an unmoved outline. Callers own the
 * `changed` verdict because they know where the tree came from. */
function withBlocks(state: OutlineState, blocks: BlockNode[],
                    changed: boolean): OutlineState {
  if (!changed) return state;
  return { ...state, blocks, revision: nextRevision(state) };
}

/** For a tree that arrived whole — a drag/drop result, a server read — with
 * no op set to say what it altered. A structural compare is the only signal
 * available; the op paths have a cheaper one and must not come through here. */
function withComparedBlocks(state: OutlineState,
                            blocks: BlockNode[]): OutlineState {
  return withBlocks(state, blocks, !blocksEqual(state.blocks, blocks));
}

const lacksAny = (blocks: BlockNode[], known: BlockNode[]): boolean =>
  known.some(({ uid, children }) =>
    findNode(blocks, uid) === null || lacksAny(blocks, children));

function adopt(state: OutlineState, blocks: BlockNode[], behind: Behind,
               missed: boolean, madeHere = false): OutlineState {
  return {
    ...withComparedBlocks(state, blocks),
    tree: "current",
    mayLack: missed || behind !== false,
    lacksKnown: missed || (behind !== false &&
      (state.lacksKnown || lacksAny(blocks, state.blocks))),
    madeHere: madeHere && behind === "offline",
    showsRefused: false,
  };
}

const uidsIn = (nodes: readonly BlockNode[]): BlockUid[] =>
  nodes.flatMap((n) => [n.uid, ...uidsIn(n.children)]);

/** The blocks of a page that the deletes among `ops` take off it. */
export const deletedBy = (blocks: BlockNode[], ops: readonly BlockOp[]) =>
  ops.flatMap((op) => {
    const gone = op.op === "delete" ? findNode(blocks, op.uid) : null;
    return gone === null ? [] : uidsIn([gone]);
  });

/** The blocks of a page that a drop on another page takes off it. */
export function draggedOff(before: readonly BlockNode[],
                           after: readonly BlockNode[]): BlockUid[] {
  const stay = new Set(uidsIn(after));
  return uidsIn(before).filter((uid) => !stay.has(uid));
}

/** Whether a batch can concern the page: it names the title, or a block of
 * the page as `blocks` has it. Asked of an answer that may lack the batch, so
 * a block that only a refused write took off the tree counts too. Asked too of
 * a write an earlier page load left, which keeps no record of its pages. */
export function concerns(ops: readonly BlockOp[], title: RawTitle,
                         blocks: BlockNode[]): boolean {
  return ops.some((op) =>
    ("page_title" in op && op.page_title === title) ||
    ("uid" in op && findNode(blocks, op.uid) !== null));
}

/** Whether the answer to `token` may lack a batch heard since it was sent. */
const lacksBatch = (state: OutlineState, token: ReadToken,
                    blocks: BlockNode[]): boolean =>
  state.heard.slice(token.sent.heard.length)
    .some((ops) => concerns(ops, state.title, blocks));

/** Whether the tree stays when a replica that is behind answers. It has every
 * batch its outline heard, and the replica may not. But only the replica has a
 * write that an earlier page load left, so its answer is taken for one of
 * those, unless it lacks a block that none of them took off the page. */
function outlasts(state: OutlineState, blocks: BlockNode[]): boolean {
  if (state.tree !== "current") return false;
  if (state.leftWrites.size === 0) return true;
  const left = [...state.leftWrites.keys()].flatMap(
    (id) => state.relevantWriteReplays.get(id) ?? []);
  const stay = replayActions(state.blocks, left, state.title);
  const loses = (known: BlockNode[]): boolean =>
    known.some(({ uid, children }) => loses(children) ||
      (findNode(blocks, uid) === null && findNode(stay, uid) !== null));
  return loses(state.blocks);
}

/** Shows a read, and asks for the next one if that would bring what this one
 * lacks. While a write waits and the replica is behind, it would not. */
function adoptRead(
  state: OutlineState,
  { token, blocks, behind, madeHere }:
    Extract<OutlineEvent, { type: "authoritative" }>,
): OutlineTransition {
  const next = behind === "late" && state.relevantWrites.size === 0
    ? readAgain("may-lack") : [];
  if (behind !== false && outlasts(state, blocks)) {
    return {
      state: { ...state, mayLack: true,
               madeHere: state.madeHere && !lacksAny(state.blocks, blocks) },
      effects: next,
    };
  }
  if (state.tree !== "current" && saysNothing(state, blocks, behind)) {
    return only(state);
  }
  const missed = lacksBatch(state, token, blocks);
  return {
    state: adopt(state, blocks, behind, missed, madeHere),
    effects: missed ? readAgain("may-lack") : next,
  };
}

/** The tree an op batch leaves behind, plus whether anything moved. Two
 * sources of change: the ops themselves, and the timestamp stamping puts on the
 * blocks they touched — a batch whose ops all resolve to what was already
 * there can still bump updated_at, exactly as the server does. */
function applyBatch(state: OutlineState, ops: readonly BlockOp[],
                    nowMs: number): { blocks: BlockNode[]; changed: boolean } {
  if (state.tree === "unread") return { blocks: state.blocks, changed: false };
  const applied = applyOpsWithChange(state.blocks, [...ops], state.title);
  const stamped = stampBumped(applied.blocks, ops, nowMs);
  return {
    blocks: stamped,
    changed: applied.changed || stamped !== applied.blocks,
  };
}

export function replayActions(
  blocks: BlockNode[],
  actions: readonly OutlineReplayAction[],
  title: RawTitle,
): BlockNode[] {
  let replayed = blocks;
  for (const action of actions) {
    if (action.type === "ops") {
      replayed = applyOps(replayed, [...action.ops], title);
    } else if (findNode(replayed, action.node.uid)) {
      replayed = applyOps(replayed, [{
        op: "move", uid: action.node.uid, parent_uid: action.parentUid,
        order_idx: action.orderIdx, page_title: title,
      }], title);
    } else {
      replayed = insertSubtree(
        replayed, action.node, action.parentUid, action.orderIdx,
      );
    }
  }
  return replayed;
}

/** Stamp updated_at on the blocks a batch changed. Runs on
 * the tree AFTER applyOps, so a uid the batch deleted, or an op aimed at
 * another page, is skipped simply by not being here. The clock arrives with
 * the event: this module stays pure, and a remote edit stamps exactly like a
 * local one because both flow through here.
 *
 * Structure-shares: a subtree with nothing to stamp is returned by reference,
 * so `result === blocks` is an exact "nothing was stamped" signal — which is
 * how applyBatch tells a stamp-only change from no change at all. */
function stampBumped(blocks: BlockNode[], ops: readonly BlockOp[],
                     nowMs: number): BlockNode[] {
  const bumped = new Set(bumpedUids(ops));
  if (bumped.size === 0) return blocks;
  const walk = (nodes: BlockNode[]): BlockNode[] => {
    let dirty = false;
    const stamped = nodes.map((n) => {
      const children = walk(n.children);
      const stamp = bumped.has(n.uid) && n.updated_at !== nowMs;
      if (!stamp && children === n.children) return n;
      dirty = true;
      return { ...n, updated_at: stamp ? nowMs : n.updated_at, children };
    });
    return dirty ? stamped : nodes;
  };
  return walk(blocks);
}

/** The relevant writes, with `replay` as what `ticketId` reapplies. */
const withReplay = (state: OutlineState, ticketId: TicketId,
                    replay: readonly OutlineReplayAction[]) => ({
  relevantWrites: new Set(state.relevantWrites).add(ticketId),
  relevantWriteReplays:
    new Map(state.relevantWriteReplays).set(ticketId, [...replay]),
});

/** Every event is handled by its own `case` so that adding a variant is a
 * compile error here, not a silent fall-through into write settlement. */
export function transitionOutline(
  state: OutlineState,
  event: OutlineEvent,
): OutlineTransition {
  switch (event.type) {
    case "local-ops": {
      const applied = applyBatch(state, event.ops, event.nowMs);
      return only({
        ...withBlocks(state, applied.blocks, applied.changed),
        ...withReplay(state, event.ticketId, [{
          type: "ops", ops: [...event.ops],
        }]),
        changes: state.relevantWrites.has(event.ticketId)
          ? state.changes : state.changes + 1,
      });
    }
    case "local-tree":
      return {
        state: state.tree === "unread"
          ? state : withComparedBlocks(state, event.blocks),
        effects: [],
      };
    case "remote-ops": {
      // It may have been sent before the read just adopted, which then has it
      // and what came after it: applied again, it would undo that.
      if (event.unmounted && state.tree === "current" &&
          concerns(event.ops, state.title, state.blocks)) {
        return {
          state: { ...state, heard: [...state.heard, event.ops],
                   mayLack: true, lacksKnown: true },
          effects: readAgain("may-lack"),
        };
      }
      const applied = applyBatch(state, event.ops, event.nowMs);
      const next = applied.changed
        ? { ...withBlocks(state, applied.blocks, true),
            remoteMoves: state.remoteMoves + 1 }
        : state;
      // A block moved here from another page comes without its content.
      const unknown = state.tree === "current" &&
        needsAuthoritativeReload(state.blocks, event.ops, state.title);
      if (keepsItself(state) && !unknown && !state.showsRefused) {
        return only(next);
      }
      return {
        state: {
          ...next,
          heard: [...state.heard, event.ops],
          mayLack: state.mayLack || unknown,
          lacksKnown: state.lacksKnown || unknown ||
            (state.tree !== "current" &&
             concerns(event.ops, state.title, state.blocks)),
        },
        effects: unknown ? readAgain("may-lack") : [],
      };
    }
    case "write-started": {
      // A ticket already relevant here keeps the replay it was recorded with:
      // `local-ops` records the real ops the moment the edit applies, and the
      // delivery registry then announces the same ticket with whatever it
      // holds. Re-recording would lose the newer of the two.
      if (!scopeContainsTitle(event.scope, state.title) ||
          state.relevantWrites.has(event.ticketId)) {
        return only(state);
      }
      return only({
        ...state,
        ...withReplay(state, event.ticketId, event.replay),
        changes: state.changes + 1,
      });
    }
    case "write-stored": {
      if (!state.relevantWrites.has(event.ticketId)) {
        return only(state);
      }
      return {
        state: {
          ...state,
          storedWrites: new Set(state.storedWrites).add(event.ticketId),
        },
        effects: [],
      };
    }
    case "write-left": {
      if (state.relevantWrites.has(event.ticketId)) return only(state);
      const left = new Map([...state.leftWrites,
                            [event.ticketId, event.order] as const]
        .sort(([, a], [, b]) => a - b));
      const shown = state.tree === "current";
      return {
        state: {
          ...state,
          ...withReplay(state, event.ticketId,
                        [{ type: "ops", ops: [...event.ops] }]),
          relevantWrites: new Set([...left.keys(), ...state.relevantWrites]),
          leftWrites: left,
          storedWrites: new Set(state.storedWrites).add(event.ticketId),
          changes: state.changes + 1,
          mayLack: state.mayLack || shown,
        },
        effects: shown ? readAgain("may-lack") : [],
      };
    }
    case "write-replay": {
      if (!state.relevantWrites.has(event.ticketId)) {
        return only(state);
      }
      return only({
        ...state, ...withReplay(state, event.ticketId, event.replay),
      });
    }
    case "authoritative":
    case "authoritative-repair": {
      if (event.token.requestId !== state.latestRequestId) {
        return only(state);
      }
      if (event.type === "authoritative-repair") {
        // The answer may lack a write that was delivered since, which has no
        // replay any more. Only a server's refusal holds up delivery.
        if (state.settled !== event.token.sent.settled) return only(state);
        const remote = state.remoteMoves - event.token.sent.remoteMoves;
        const mayLack =
          remote > 0 || lacksBatch(state, event.token, event.blocks);
        // Another device may write to this page faster than it is read, and
        // delivery waits for the repair. So its batches send the repair round
        // once, and what the next answer lacks is read when it is over.
        if (state.revision - event.token.sent.revision !== remote ||
            (mayLack && !event.overtaken)) return only(state);
        // The replica may be asked long after the read is sent, as when the
        // server's request has to give up first, and its answer does not say
        // whether it has a write stored in between.
        if (event.behind !== false && [...state.relevantWrites].some((id) =>
          !state.leftWrites.has(id) && state.storedWrites.has(id) &&
          !event.token.sent.storedWrites.has(id))) return only(state);
        let rebased = event.blocks;
        // A leftover that moves a block here from another page has no content
        // to replay: only the replica does, and it is read afterwards.
        let unknown = false;
        let held = event.behind !== false;
        for (const ticketId of state.relevantWrites) {
          // The replica gave the stored ones with its answer, and so every
          // leftover: applied again, one could bring back a block that a later
          // one took with its parent. One after a write it lacks may not have
          // applied there.
          held &&= event.token.sent.storedWrites.has(ticketId) ||
            state.leftWrites.has(ticketId);
          if (held) continue;
          const replay = state.relevantWriteReplays.get(ticketId);
          unknown ||= state.leftWrites.has(ticketId) && !!replay?.some((r) =>
            r.type === "ops" &&
            needsAuthoritativeReload(rebased, r.ops, state.title));
          if (replay && replay.length > 0) {
            rebased = replayActions(rebased, replay, state.title);
          }
        }
        // It ends the repair. A page on screen stays, with the refused write
        // on it, until it is read in full.
        if (saysNothing(state, rebased, event.behind)) {
          return only({ ...state, mayLack: state.mayLack ||
            state.tree === "current" });
        }
        return only(
          adopt(state, rebased, event.behind, mayLack || unknown));
      }
      const unmoved = state.tree !== "current" ||
        state.revision === event.token.sent.revision;
      if (!keepsItself(state)) {
        return unmoved && isFit(state, event.token)
          ? adoptRead(state, event)
          : { state, effects: readAgain("unfit-read") };
      }
      // The last write to settle asks for the next read.
      if (state.relevantWrites.size > 0) return only(state);
      return unmoved ? adoptRead(state, event)
        : { state, effects: readAgain("revision-advanced") };
    }
    case "write-settled": {
      if (!state.relevantWrites.has(event.ticketId)) {
        return only(state);
      }
      const relevantWrites = new Set(state.relevantWrites);
      relevantWrites.delete(event.ticketId);
      const relevantWriteReplays = new Map(state.relevantWriteReplays);
      relevantWriteReplays.delete(event.ticketId);
      const storedWrites = new Set(state.storedWrites);
      storedWrites.delete(event.ticketId);
      const leftWrites = new Map(state.leftWrites);
      leftWrites.delete(event.ticketId);
      const settled = {
        ...state, relevantWrites, relevantWriteReplays, storedWrites,
        leftWrites, settled: state.settled + 1,
        ...event.refused
          ? { changes: state.changes + 1, showsRefused: true } : {},
      };
      return {
        state: settled,
        effects: relevantWrites.size > 0 ? [] : readAgain("write-settled"),
      };
    }
    case "caught-up":
      return state.tree === "current" && !state.mayLack ? only(state)
        : { state, effects: readAgain("may-lack") };
    case "outline-left":
      return {
        state: state.tree === "current"
          ? { ...state, tree: "behind" } : state,
        effects: [],
      };
    default: {
      const exhaustive: never = event;
      throw new Error(`unhandled outline event: ${String(exhaustive)}`);
    }
  }
}
