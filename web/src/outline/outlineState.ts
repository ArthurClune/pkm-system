// pattern: Functional Core
// Causality for one title's shared outline. The shell supplies ticket ids,
// read tokens, and I/O; this module only decides whether a tree is safe to
// adopt and whether settlement requires a fresh authoritative read.
import type { BlockUid, OrderIdx, RawTitle } from "../api/brands";
import type { BlockNode } from "../api/payloads";
import type { BlockOp } from "../api/ops";
import type { TicketId } from "../sync/opQueue";
import { applyOps, applyOpsWithChange, blocksEqual, findNode,
         insertSubtree } from "./tree";
import { bumpedUids } from "./blockStamps";

// Distinct web-only brands for ReadToken's two same-typed counters. Both are
// plain numbers minted off OutlineState.nextRequestId/revision, so without
// the brands a call site that swapped requestId for revisionAtDispatch (or
// compared one against the other) would still typecheck as an ordinary
// number mix-up.
export type RequestId = number & { readonly __brand: "RequestId" };
export type Revision = number & { readonly __brand: "Revision" };

/** Where a page is read from: the server, or this device's own copy, which
 * holds every write it has stored on top of what the server sent. */
export type ReadSource = "server" | "replica";

export interface ReadToken {
  requestId: RequestId;
  revisionAtDispatch: Revision;
  /** The answer will hold every write that waited when it was asked for. */
  holdsWrites: boolean;
  changesAtDispatch: number;
}

export interface DeferredAuthoritative {
  token: ReadToken;
  blocks: BlockNode[];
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
  /** Counts what a read sent earlier may have wrong: each new or refused
   * write, and each batch heard. */
  changes: number;
  /** The tree shows a write the server refused. A batch that changes nothing
   * here, on a block that write deleted, may still change the page. */
  showsRefused: boolean;
  deferredAuthoritative: DeferredAuthoritative | null;
}

export type OutlineEvent =
  | { type: "local-ops"; ticketId: TicketId; ops: readonly BlockOp[];
      nowMs: number }
  | { type: "local-tree"; blocks: BlockNode[] }
  | { type: "remote-ops"; ops: readonly BlockOp[]; nowMs: number }
  // The replay is what a repair rebases this write onto a fresh server tree
  // with, so every announcement must state it — `[]` only when the write
  // genuinely has nothing to reapply here.
  | { type: "write-started"; ticketId: TicketId; scope: readonly string[];
      replay: readonly OutlineReplayAction[] }
  | { type: "write-replay"; ticketId: TicketId;
      replay: readonly OutlineReplayAction[] }
  | { type: "authoritative"; token: ReadToken; blocks: BlockNode[] }
  | { type: "authoritative-repair"; token: ReadToken; blocks: BlockNode[] }
  /** The replica holds the write. */
  | { type: "write-stored"; ticketId: TicketId }
  | { type: "write-settled"; ticketId: TicketId; refused: boolean }
  /** The page's last mounted outline went. */
  | { type: "outline-left" };

export type OutlineEffect = {
  type: "request-authoritative";
  reason: "write-settled" | "revision-advanced" | "unfit-read";
};

export interface OutlineTransition {
  state: OutlineState;
  effects: readonly OutlineEffect[];
}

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
    changes: 0,
    showsRefused: false,
    deferredAuthoritative: null,
  };
}

/** Where to read the page from now, or null while no source can be told to
 * hold the writes that wait. A current tree is newer than a read, and keeps
 * itself until they settle. For any other, the server has an unknown few of
 * them, so only the replica will do, once it holds them all. */
export function readSource(state: OutlineState): ReadSource | null {
  if (state.tree === "current" || state.relevantWrites.size === 0) {
    return "server";
  }
  return [...state.relevantWrites].every((id) => state.storedWrites.has(id))
    ? "replica" : null;
}

/** Whether a read may become the page of a tree that is not current: it holds
 * every write there was, and nothing has changed the page since. */
function isFit(state: OutlineState, token: ReadToken): boolean {
  return token.holdsWrites && token.changesAtDispatch === state.changes;
}

/** Whether the answer to `token` can still be shown. */
export function readIsUsable(state: OutlineState, token: ReadToken): boolean {
  return state.tree === "current" || isFit(state, token);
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
    revisionAtDispatch: state.revision,
    holdsWrites: state.relevantWrites.size === 0 ||
      (source === "replica" &&
       [...state.relevantWrites].every((id) => state.storedWrites.has(id))),
    changesAtDispatch: state.changes,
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
 * against `revisionAtDispatch` still see an unmoved outline. Callers own the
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

function adopt(state: OutlineState, blocks: BlockNode[]): OutlineState {
  return {
    ...withComparedBlocks(state, blocks),
    tree: "current",
    showsRefused: false,
    deferredAuthoritative: null,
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

function replayActions(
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

/** Every event is handled by its own `case` so that adding a variant is a
 * compile error here, not a silent fall-through into write settlement. */
export function transitionOutline(
  state: OutlineState,
  event: OutlineEvent,
): OutlineTransition {
  switch (event.type) {
    case "local-ops": {
      const relevantWrites = new Set(state.relevantWrites);
      relevantWrites.add(event.ticketId);
      const relevantWriteReplays = new Map(state.relevantWriteReplays);
      relevantWriteReplays.set(event.ticketId, [{
        type: "ops", ops: [...event.ops],
      }]);
      const applied = applyBatch(state, event.ops, event.nowMs);
      return {
        state: {
          ...withBlocks(state, applied.blocks, applied.changed),
          relevantWrites,
          relevantWriteReplays,
          changes: state.relevantWrites.has(event.ticketId)
            ? state.changes : state.changes + 1,
        },
        effects: [],
      };
    }
    case "local-tree":
      return {
        state: state.tree === "unread"
          ? state : withComparedBlocks(state, event.blocks),
        effects: [],
      };
    case "remote-ops": {
      const applied = applyBatch(state, event.ops, event.nowMs);
      const heard = withBlocks(state, applied.blocks, applied.changed);
      if (heard === state && state.tree === "current" && !state.showsRefused) {
        return { state, effects: [] };
      }
      return {
        state: {
          ...heard,
          changes: state.changes + 1,
          revision: state.showsRefused
            ? nextRevision(state) : heard.revision,
        },
        effects: [],
      };
    }
    case "write-started": {
      // A ticket already relevant here keeps the replay it was recorded with:
      // `local-ops` records the real ops the moment the edit applies, and the
      // delivery registry then announces the same ticket with whatever it
      // holds. Re-recording would lose the newer of the two.
      if (!scopeContainsTitle(event.scope, state.title) ||
          state.relevantWrites.has(event.ticketId)) {
        return { state, effects: [] };
      }
      const relevantWrites = new Set(state.relevantWrites);
      relevantWrites.add(event.ticketId);
      const relevantWriteReplays = new Map(state.relevantWriteReplays);
      relevantWriteReplays.set(event.ticketId, [...event.replay]);
      return {
        state: { ...state, relevantWrites, relevantWriteReplays,
                 changes: state.changes + 1 },
        effects: [],
      };
    }
    case "write-stored": {
      if (!state.relevantWrites.has(event.ticketId)) {
        return { state, effects: [] };
      }
      return {
        state: {
          ...state,
          storedWrites: new Set(state.storedWrites).add(event.ticketId),
        },
        effects: [],
      };
    }
    case "write-replay": {
      if (!state.relevantWrites.has(event.ticketId)) {
        return { state, effects: [] };
      }
      const relevantWriteReplays = new Map(state.relevantWriteReplays);
      relevantWriteReplays.set(event.ticketId, [...event.replay]);
      return { state: { ...state, relevantWriteReplays }, effects: [] };
    }
    case "authoritative":
    case "authoritative-repair": {
      if (event.token.requestId !== state.latestRequestId) {
        return { state, effects: [] };
      }
      if (event.type === "authoritative-repair") {
        if (state.revision !== event.token.revisionAtDispatch) {
          return { state, effects: [] };
        }
        let rebased = event.blocks;
        for (const ticketId of state.relevantWrites) {
          const replay = state.relevantWriteReplays.get(ticketId);
          if (replay && replay.length > 0) {
            rebased = replayActions(rebased, replay, state.title);
          }
        }
        return { state: adopt(state, rebased), effects: [] };
      }
      if (state.tree !== "current") {
        return isFit(state, event.token)
          ? { state: adopt(state, event.blocks), effects: [] }
          : { state, effects: [{
              type: "request-authoritative", reason: "unfit-read",
            }] };
      }
      if (state.revision === event.token.revisionAtDispatch &&
          state.relevantWrites.size === 0) {
        return { state: adopt(state, event.blocks), effects: [] };
      }
      const deferred = {
        state: {
          ...state,
          deferredAuthoritative: { token: event.token, blocks: event.blocks },
        },
        effects: [] as readonly OutlineEffect[],
      };
      if (state.relevantWrites.size > 0) return deferred;
      return {
        ...deferred,
        effects: [{
          type: "request-authoritative", reason: "revision-advanced",
        }],
      };
    }
    case "write-settled": {
      if (!state.relevantWrites.has(event.ticketId)) {
        return { state, effects: [] };
      }
      const relevantWrites = new Set(state.relevantWrites);
      relevantWrites.delete(event.ticketId);
      const relevantWriteReplays = new Map(state.relevantWriteReplays);
      relevantWriteReplays.delete(event.ticketId);
      const storedWrites = new Set(state.storedWrites);
      storedWrites.delete(event.ticketId);
      const settled = {
        ...state, relevantWrites, relevantWriteReplays, storedWrites,
        ...event.refused
          ? { changes: state.changes + 1, showsRefused: true } : {},
      };
      if (relevantWrites.size > 0) return { state: settled, effects: [] };
      return {
        state: { ...settled, deferredAuthoritative: null },
        effects: [{ type: "request-authoritative", reason: "write-settled" }],
      };
    }
    case "outline-left":
      return {
        state: state.tree === "current" ? { ...state, tree: "behind" } : state,
        effects: [],
      };
    default: {
      const exhaustive: never = event;
      throw new Error(`unhandled outline event: ${String(exhaustive)}`);
    }
  }
}
