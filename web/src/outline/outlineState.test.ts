import { describe, expect, it, vi } from "vitest";
import type { BlockOp } from "../api/ops";
import type { BlockNode } from "../api/payloads";
import type { TicketId } from "../sync/opQueue";
import {
  block, orderIdxOf, uidOf, requestIdOf, ticketIdOf, typeProbe, rawTitleOf,
} from "../test-helpers";
import {
  beginAuthoritativeRead,
  createOutlineState,
  judgeAnswer,
  mayTakeTemplate,
  NO_TREE,
  readSource,
  transitionOutline,
  type Behind,
  type OutlineEvent,
  type OutlineState,
  type ReadSource,
  type TreeStanding,
} from "./outlineState";
import { applyOps, findNode } from "./tree";

const update = (text: string): BlockOp => ({
  op: "update_text", uid: uidOf("tuid-u1"), text,
});

// A request id cannot be taken for a revision.
typeProbe(() => {
  // @ts-expect-error a RequestId is not a Revision
  const bad: Revision = requestIdOf(1);
  void bad;
});

describe("outline causality", () => {
  it("increments revision only for state-changing local and remote ops", () => {
    const initial = createOutlineState(rawTitleOf("Page"), [block("tuid-u1", "old")]);
    const local = transitionOutline(initial, {
      type: "local-ops", ticketId: ticketIdOf("write-1"), nowMs: 0, ops: [update("local")],
    }).state;
    const unrelated = transitionOutline(local, {
      type: "remote-ops", nowMs: 0, ops: [{ op: "delete", uid: uidOf("another-page") }],
    }).state;
    const remote = transitionOutline(unrelated, {
      type: "remote-ops", nowMs: 0, ops: [update("remote")],
    }).state;

    expect(local.revision).toBe(1);
    expect(unrelated.revision).toBe(1);
    expect(remote.revision).toBe(2);
  });

  it("adopts the newest response when its dispatch revision is unchanged", () => {
    const started = beginAuthoritativeRead(
      createOutlineState(rawTitleOf("Page"), [block("tuid-u1", "old")]),
    );

    const result = transitionOutline(started.state, {
      type: "authoritative", behind: false,
      token: started.token,
      blocks: [block("tuid-u1", "server")],
    });

    expect(result.state.blocks[0].text).toBe("server");
    expect(result.effects).toEqual([]);
  });

  it("defers a response dispatched before a local edit", () => {
    const started = beginAuthoritativeRead(
      createOutlineState(rawTitleOf("Page"), [block("tuid-u1", "old")]),
    );
    const edited = transitionOutline(started.state, {
      type: "local-ops", ticketId: ticketIdOf("write-1"), nowMs: 0, ops: [update("local")],
    }).state;

    const result = transitionOutline(edited, {
      type: "authoritative", behind: false,
      token: started.token,
      blocks: [block("tuid-u1", "stale")],
    });

    expect(result.state.blocks[0].text).toBe("local");
    expect(result.effects).toEqual([]);
  });

  it("requests a replacement when a remote revision advanced after dispatch", () => {
    const started = beginAuthoritativeRead(
      createOutlineState(rawTitleOf("Page"), [block("tuid-u1", "old")]),
    );
    const remote = transitionOutline(started.state, {
      type: "remote-ops", nowMs: 0, ops: [update("remote")],
    }).state;

    const result = transitionOutline(remote, {
      type: "authoritative", behind: false, token: started.token,
      blocks: [block("tuid-u1", "stale")],
    });

    expect(result.state.blocks[0].text).toBe("remote");
    expect(result.effects).toEqual([{
      type: "request-authoritative", reason: "revision-advanced",
    }]);
  });

  it("keeps its tree through every read answered while a write waits", () => {
    const first = beginAuthoritativeRead(
      createOutlineState(rawTitleOf("Page"), [block("tuid-u1", "old")]),
    );
    const second = beginAuthoritativeRead(first.state);
    const pending = transitionOutline(second.state, {
      type: "write-started", ticketId: ticketIdOf("write-1"), scope: ["page", "Page"],
      replay: [],
    }).state;
    const afterFirst = transitionOutline(pending, {
      type: "authoritative", behind: false, token: first.token,
      blocks: [block("tuid-u1", "first")],
    }).state;
    const afterSecond = transitionOutline(afterFirst, {
      type: "authoritative", behind: false, token: second.token,
      blocks: [block("tuid-u1", "second")],
    }).state;

    expect(afterSecond.blocks[0].text).toBe("old");
  });

  it("replaces a candidate that arrived while a relevant ticket was blocked", () => {
    const started = beginAuthoritativeRead(
      createOutlineState(rawTitleOf("Page"), [block("tuid-u1", "old")]),
    );
    const pending = transitionOutline(started.state, {
      type: "write-started", ticketId: ticketIdOf("write-1"), scope: ["page", "Page"],
      replay: [],
    }).state;
    const deferred = transitionOutline(pending, {
      type: "authoritative", behind: false, token: started.token,
      blocks: [block("tuid-u1", "server")],
    }).state;

    const result = transitionOutline(deferred, {
      type: "write-settled", ticketId: ticketIdOf("write-1"), refused: false,
    });

    expect(result.state.blocks[0].text).toBe("old");
    expect(result.effects).toEqual([{
      type: "request-authoritative", reason: "write-settled",
    }]);
  });

  it("never adopts a pre-delivery response dispatched after the local edit", () => {
    const edited = transitionOutline(
      createOutlineState(rawTitleOf("Page"), [block("tuid-u1", "old")]),
      { type: "local-ops", ticketId: ticketIdOf("write-1"), nowMs: 0,
        ops: [update("local")] },
    ).state;
    const started = beginAuthoritativeRead(edited);
    const deferred = transitionOutline(started.state, {
      type: "authoritative", behind: false, token: started.token,
      blocks: [block("tuid-u1", "pre-delivery")],
    }).state;

    const result = transitionOutline(deferred, {
      type: "write-settled", ticketId: ticketIdOf("write-1"), refused: false,
    });

    expect(result.state.blocks[0].text).toBe("local");
    expect(result.effects).toEqual([{
      type: "request-authoritative", reason: "write-settled",
    }]);
  });

  it("does not let an unrelated-title ticket block safe adoption", () => {
    const started = beginAuthoritativeRead(
      createOutlineState(rawTitleOf("Page A"), [block("tuid-u1", "old")]),
    );
    const unrelated = transitionOutline(started.state, {
      type: "write-started", ticketId: ticketIdOf("write-b"),
      scope: ["page", "Page B"], replay: [],
    }).state;

    const result = transitionOutline(unrelated, {
      type: "authoritative", behind: false, token: started.token,
      blocks: [block("tuid-u1", "server")],
    });

    expect(result.state.blocks[0].text).toBe("server");
    expect(result.state.waiting.size).toBe(0);
  });

  it("ignores a stale transport token once a newer request exists", () => {
    const first = beginAuthoritativeRead(
      createOutlineState(rawTitleOf("Page"), [block("tuid-u1", "old")]),
    );
    const second = beginAuthoritativeRead(first.state);

    const result = transitionOutline(second.state, {
      type: "authoritative", behind: false, token: first.token,
      blocks: [block("tuid-u1", "stale")],
    });

    expect(result.state.blocks[0].text).toBe("old");
  });

  it("requests one fresh read instead of adopting a pre-edit candidate", () => {
    const started = beginAuthoritativeRead(
      createOutlineState(rawTitleOf("Page"), [block("tuid-u1", "old")]),
    );
    const edited = transitionOutline(started.state, {
      type: "local-ops", ticketId: ticketIdOf("write-1"), nowMs: 0, ops: [update("local")],
    }).state;
    const deferred = transitionOutline(edited, {
      type: "authoritative", behind: false, token: started.token,
      blocks: [block("tuid-u1", "stale")],
    }).state;

    const once = transitionOutline(deferred, {
      type: "write-settled", ticketId: ticketIdOf("write-1"), refused: false,
    });
    const twice = transitionOutline(once.state, {
      type: "write-settled", ticketId: ticketIdOf("write-1"), refused: false,
    });

    expect(once.state.blocks[0].text).toBe("local");
    expect(once.effects).toEqual([{
      type: "request-authoritative", reason: "write-settled",
    }]);
    expect(twice.effects).toEqual([]);
  });

  it("authoritative repair adopts server state and reapplies only unresolved ops", () => {
    const initial = createOutlineState(rawTitleOf("Page"), [
      block("tuid-u1", "old"), block("tuid-u2", "old other", { order_idx: orderIdxOf(1) }),
    ]);
    const rejected = transitionOutline(initial, {
      type: "local-ops", ticketId: ticketIdOf("rejected"), nowMs: 0,
      ops: [{ op: "update_text", uid: uidOf("tuid-u2"), text: "rejected local" }],
    }).state;
    const later = transitionOutline(rejected, {
      type: "local-ops", ticketId: ticketIdOf("later"), nowMs: 0,
      ops: [{ op: "update_text", uid: uidOf("tuid-u1"), text: "later local" }],
    }).state;
    const rejectedSettled = transitionOutline(later, {
      type: "write-settled", ticketId: ticketIdOf("rejected"), refused: true,
    }).state;
    const started = beginAuthoritativeRead(rejectedSettled);

    const repaired = transitionOutline(started.state, {
      type: "authoritative-repair", behind: false, overtaken: false, token: started.token,
      blocks: [
        block("tuid-u1", "server before later"),
        block("tuid-u2", "server repaired", { order_idx: orderIdxOf(1) }),
      ],
    });

    expect(repaired.state.blocks.map((node) => node.text)).toEqual([
      "later local", "server repaired",
    ]);
    expect([...repaired.state.waiting.keys()]).toEqual(["later"]);
  });

  it("rejects a repair response when the revision advanced after dispatch", () => {
    const started = beginAuthoritativeRead(
      createOutlineState(rawTitleOf("Page"), [block("tuid-u1", "old")]),
    );
    const advanced = transitionOutline(started.state, {
      type: "remote-ops", nowMs: 0, ops: [update("remote advance")],
    }).state;

    const stale = transitionOutline(advanced, {
      type: "authoritative-repair", behind: false, overtaken: false, token: started.token,
      blocks: [block("tuid-u1", "stale repair")],
    });

    expect(stale.state.blocks[0].text).toBe("remote advance");
    expect(stale.state.revision).toBe(advanced.revision);
  });

  it("replays an explicit target subtree before later ticket operations", () => {
    const targetParent = block("target", "target", { children: [] });
    const moved = block("tuid-moved", "moved", {
      children: [block("tuid-child", "child")],
    });
    const initial = createOutlineState(rawTitleOf("Target"), [targetParent]);
    const moveTracked = transitionOutline(initial, {
      type: "write-started", ticketId: ticketIdOf("move"),
      scope: ["page", "Source", "Target"],
      replay: [{
        type: "insert-subtree", node: moved,
        parentUid: uidOf("target"), orderIdx: orderIdxOf(0),
      }],
    }).state;
    const childEdit = transitionOutline(moveTracked, {
      type: "local-ops", ticketId: ticketIdOf("edit"), nowMs: 0,
      ops: [{ op: "update_text", uid: uidOf("tuid-child"), text: "later child edit" }],
    }).state;
    const started = beginAuthoritativeRead(childEdit);

    const repaired = transitionOutline(started.state, {
      type: "authoritative-repair", behind: false, overtaken: false, token: started.token,
      blocks: [targetParent],
    });

    expect(repaired.state.blocks[0].children[0]).toMatchObject({
      uid: "tuid-moved",
      children: [expect.objectContaining({
        uid: "tuid-child", text: "later child edit",
      })],
    });
  });

  it("relocates an already-present target subtree without duplicating it", () => {
    const moved = block("tuid-moved", "server moved");
    const target = block("target", "target", { children: [] });
    const tracked = transitionOutline(
      createOutlineState(rawTitleOf("Target"), [target]),
      {
        type: "write-started", ticketId: ticketIdOf("move"),
        scope: ["page", "Source", "Target"],
        replay: [{
          type: "insert-subtree", node: moved,
          parentUid: uidOf("target"), orderIdx: orderIdxOf(0),
        }],
      },
    ).state;
    const started = beginAuthoritativeRead(tracked);

    const repaired = transitionOutline(started.state, {
      type: "authoritative-repair", behind: false, overtaken: false, token: started.token,
      blocks: [moved, target],
    });

    expect(repaired.state.blocks.map((node) => node.uid)).toEqual(["target"]);
    expect(repaired.state.blocks[0].children.map((node) => node.uid))
      .toEqual(["tuid-moved"]);
  });

  // `local-ops` records a ticket's replay, and the delivery
  // registry then announces the same ticket with whatever replay it holds.
  // The already-relevant guard in `write-started` is the only thing standing
  // between that announcement and the recorded replay, so a rebase would
  // silently lose the local edit if the guard ever went away.
  it("keeps a recorded replay when the same ticket is announced again", () => {
    const recorded = transitionOutline(
      createOutlineState(rawTitleOf("Page"), [block("tuid-u1", "old")]),
      { type: "local-ops", ticketId: ticketIdOf("write-1"), nowMs: 0,
        ops: [update("local edit")] },
    ).state;
    const announced = transitionOutline(recorded, {
      type: "write-started", ticketId: ticketIdOf("write-1"), scope: ["page", "Page"],
      replay: [],
    }).state;
    const started = beginAuthoritativeRead(announced);

    const repaired = transitionOutline(started.state, {
      type: "authoritative-repair", behind: false, overtaken: false, token: started.token,
      blocks: [block("tuid-u1", "server")],
    });

    expect(repaired.state.blocks[0].text).toBe("local edit");
  });

  it("keeps captured replay metadata when the ticket is announced again", () => {
    const target = block("target", "target", { children: [] });
    const tracked = transitionOutline(
      createOutlineState(rawTitleOf("Target"), [target]),
      {
        type: "write-started", ticketId: ticketIdOf("move"),
        scope: ["page", "Source", "Target"],
        replay: [{
          type: "insert-subtree", node: block("tuid-moved", "moved"),
          parentUid: uidOf("target"), orderIdx: orderIdxOf(0),
        }],
      },
    ).state;
    const reannounced = transitionOutline(tracked, {
      type: "write-started", ticketId: ticketIdOf("move"),
      scope: ["page", "Source", "Target"], replay: [],
    }).state;
    const started = beginAuthoritativeRead(reannounced);

    const repaired = transitionOutline(started.state, {
      type: "authoritative-repair", behind: false, overtaken: false, token: started.token,
      blocks: [target],
    });

    expect(findNode(repaired.state.blocks, uidOf("tuid-moved"))).not.toBeNull();
  });

  it("does not replay explicit subtree metadata after its ticket settles", () => {
    const target = block("target", "target", { children: [] });
    const tracked = transitionOutline(
      createOutlineState(rawTitleOf("Target"), [target]),
      {
        type: "write-started", ticketId: ticketIdOf("terminal-move"),
        scope: ["page", "Source", "Target"],
        replay: [{
          type: "insert-subtree", node: block("tuid-moved", "rejected"),
          parentUid: uidOf("target"), orderIdx: orderIdxOf(0),
        }],
      },
    ).state;
    const settled = transitionOutline(tracked, {
      type: "write-settled", ticketId: ticketIdOf("terminal-move"), refused: true,
    }).state;
    const started = beginAuthoritativeRead(settled);

    const repaired = transitionOutline(started.state, {
      type: "authoritative-repair", behind: false, overtaken: false, token: started.token,
      blocks: [target],
    });

    expect(findNode(repaired.state.blocks, uidOf("tuid-moved"))).toBeNull();
  });
});

it("reads again when another device changes a block whose delete was refused "
   + "while the page is being read", () => {
  const deleted = transitionOutline(
    createOutlineState(rawTitleOf("Page"), [block("tuid-u1", "old")]), {
      type: "local-ops", ticketId: ticketIdOf("write-1"), nowMs: 0,
      ops: [{ op: "delete", uid: uidOf("tuid-u1") }],
    }).state;
  const theirs = {
    type: "remote-ops" as const, nowMs: 0, ops: [update("theirs")] };
  // A block deleted for good is gone from the server's page as well.
  expect(transitionOutline(deleted, theirs).state).toBe(deleted);

  const refused = transitionOutline(deleted, {
    type: "write-settled", ticketId: ticketIdOf("write-1"), refused: true,
  }).state;
  const { state, token } = beginAuthoritativeRead(refused);
  const heard = transitionOutline(state, theirs).state;
  const result = transitionOutline(heard, {
    type: "authoritative", behind: false, token, blocks: [block("tuid-u1", "old")],
  });
  expect(result.state).toMatchObject({ blocks: [{ text: "old" }],
                                       mayLack: true });
  expect(result.effects).toEqual([{
    type: "request-authoritative", reason: "may-lack",
  }]);
});

it("refuses a repair's answer once a write that waited then is delivered", () => {
  const page = rawTitleOf("Page");
  const id = ticketIdOf("write-1");
  const waiting = transitionOutline(
    createOutlineState(page, [block("tuid-u1", "old")]),
    { type: "local-ops", ticketId: id, ops: [update("typed")], nowMs: 0 },
  ).state;
  const { state, token } = beginAuthoritativeRead(waiting);
  const delivered = transitionOutline(state, {
    type: "write-settled", ticketId: id, refused: false,
  }).state;
  expect(transitionOutline(delivered, {
    type: "authoritative-repair", behind: false, token, overtaken: true,
    blocks: [block("tuid-u1", "old")],
  }).state).toBe(delivered);
});

describe("a tree that no outline keeps up to date", () => {
  const page = rawTitleOf("Page");
  const FIRST = ticketIdOf("write-1");
  const SECOND = ticketIdOf("write-2");
  const send = (state: OutlineState, ...events: OutlineEvent[]) =>
    events.reduce((s, event) => transitionOutline(s, event).state, state);
  const started = (ticketId: TicketId): OutlineEvent => ({
    type: "write-started", ticketId, scope: ["page", "Page"],
    replay: [{ type: "ops", ops: [update("ticked")] }],
  });
  const stored = (ticketId: TicketId): OutlineEvent =>
    ({ type: "write-stored", ticketId });
  const settled = (ticketId: TicketId): OutlineEvent =>
    ({ type: "write-settled", ticketId, refused: false });
  const remote: OutlineEvent = {
    type: "remote-ops", nowMs: 0, ops: [{
      op: "create", uid: uidOf("tuid-new"), page_title: page,
      parent_uid: null, order_idx: orderIdxOf(1), text: "new",
    }],
  };
  const unread = () => createOutlineState(page, null);
  const behind = () => send(createOutlineState(page, [block("tuid-u1", "old")]),
                            { type: "outline-left" });
  const ANSWER = [block("tuid-u1", "read")];
  const UNFIT = [{ type: "request-authoritative", reason: "unfit-read" }];
  const LACKS = [{ type: "request-authoritative", reason: "may-lack" }];
  const answer = (before: OutlineState, source: ReadSource,
                  ...meanwhile: OutlineEvent[]) => {
    const { state, token } = beginAuthoritativeRead(before, source);
    return transitionOutline(send(state, ...meanwhile), {
      type: "authoritative", behind: false, token, blocks: ANSWER,
    });
  };

  it("is read from the replica once that holds every waiting write", () => {
    for (const start of [unread(), behind()]) {
      expect(readSource(start)).toBe("server");
      const one = send(start, started(FIRST));
      expect(readSource(one)).toBeNull();
      expect(readSource(send(one, stored(FIRST)))).toBe("replica");
      const two = send(one, stored(FIRST), started(SECOND));
      expect(readSource(two)).toBeNull();
      expect(readSource(send(two, settled(SECOND)))).toBe("replica");
      expect(readSource(send(two, settled(FIRST), settled(SECOND))))
        .toBe("server");
    }
    expect(readSource(send(createOutlineState(page, []), started(FIRST))))
      .toBe("server");
  });

  it("takes a fit read as it came", () => {
    for (const start of [unread(), behind()]) {
      const waiting = send(start, started(FIRST), stored(FIRST));
      for (const result of [answer(start, "server"),
                            answer(waiting, "replica"),
                            answer(waiting, "replica", settled(FIRST))]) {
        expect(result.state).toMatchObject({ tree: "current" });
        expect(result.state.blocks).toBe(ANSWER);
        expect(result.effects).toEqual([]);
      }
    }
  });

  it("refuses a read that may lack a write, and asks for another",
     () => {
       for (const start of [unread(), behind()]) {
         const waiting = send(start, started(FIRST));
         const held = send(waiting, stored(FIRST));
         const cases: [OutlineState, ReadSource, ...OutlineEvent[]][] = [
           [waiting, "server"], [held, "server"], [waiting, "replica"],
           [waiting, "replica", stored(FIRST)],
           [held, "replica", started(SECOND)],
           [send(held, started(SECOND), stored(SECOND)), "replica",
            { type: "write-settled", ticketId: FIRST, refused: true }],
           [start, "server", started(FIRST)],
           [start, "server", started(FIRST), stored(FIRST)],
         ];
         for (const [before, source, ...meanwhile] of cases) {
           const { state, effects } = answer(before, source, ...meanwhile);
           expect(state.tree).toBe(start.tree);
           expect(effects).toEqual(UNFIT);
         }
       }
     });

  const left = (ticketId: TicketId, order: number): OutlineEvent => ({
    type: "write-left", ticketId, order, ops: [update(`left ${order}`)],
  });

  it("is read from the replica for a write an earlier page load left", () => {
    for (const start of [unread(), behind()]) {
      const { state, effects } = transitionOutline(start, left(FIRST, 0));
      expect(readSource(state)).toBe("replica");
      expect(effects).toEqual([]);
      expect(answer(start, "server", left(FIRST, 0)).effects).toEqual(UNFIT);
      expect(readSource(send(state, settled(FIRST)))).toBe("server");
    }
  });

  it("is read again on screen for a write that was left, which goes under "
    + "the ones made since", () => {
    const LAST = ticketIdOf("write-3");
    const shown = send(createOutlineState(page, [block("tuid-u1", "old")]),
                       started(LAST), stored(LAST));
    const { state, effects } = transitionOutline(shown, left(SECOND, 1));
    expect(effects).toEqual(LACKS);
    expect(readSource(state)).toBe("replica");
    expect([...send(state, left(FIRST, 0)).waiting.keys()])
      .toEqual([FIRST, SECOND, LAST]);
    expect(transitionOutline(state, left(SECOND, 1)).state).toBe(state);
  });

  /** Shown from a replica that is behind, with FIRST waiting. */
  const shownBehind = () => {
    const token = beginAuthoritativeRead(
      send(unread(), started(FIRST), stored(FIRST)), "replica");
    return transitionOutline(token.state, {
      type: "authoritative", behind: "late", token: token.token, blocks: ANSWER,
    });
  };

  it("shows a read that lacks a batch, and asks for the next at once", () => {
    for (const start of [unread(), behind()]) {
      const { state, effects } = answer(start, "server", remote);
      expect(state).toMatchObject(
        { tree: "current", blocks: ANSWER, mayLack: true });
      expect(effects).toEqual(LACKS);
      const next = answer(state, "server");
      expect(next.state.mayLack).toBe(false);
      expect(next.effects).toEqual([]);
    }
  });

  it("asks for no other read when the batch cannot concern this page", () => {
    const elsewhere = rawTitleOf("Elsewhere");
    const [mine] = ANSWER;
    const batches: Record<string, [BlockOp, boolean]> = {
      "a line on another page": [{
        op: "create", uid: uidOf("tuid-new"), page_title: elsewhere,
        parent_uid: null, order_idx: orderIdxOf(1), text: "new" }, false],
      "a delete on another page": [
        { op: "delete", uid: uidOf("tuid-other") }, false],
      "a block of this page moved away": [{
        op: "move", uid: mine.uid, page_title: elsewhere,
        parent_uid: null, order_idx: orderIdxOf(1) }, true],
      "a block of this page deleted": [{ op: "delete", uid: mine.uid }, true],
      "a block moved here": [{
        op: "move", uid: uidOf("tuid-other"), page_title: page,
        parent_uid: null, order_idx: orderIdxOf(1) }, true],
    };
    for (const [name, [op, concerns]] of Object.entries(batches)) {
      const heard: OutlineEvent = { type: "remote-ops", nowMs: 0, ops: [op] };
      const { state, effects } = answer(unread(), "server", heard);
      expect(state.tree, name).toBe("current");
      expect(state.mayLack, name).toBe(concerns);
      expect(effects, name).toEqual(concerns ? LACKS : []);
      // One heard before the read was sent is in its answer.
      expect(answer(send(unread(), heard), "server").effects, name)
        .toEqual([]);
    }
  });

  it("refuses a repair's first answer that lacks a batch, and takes the second",
     () => {
       const { state, token } = beginAuthoritativeRead(
         createOutlineState(page, [block("tuid-u1", "refused")]));
       const theirs: OutlineEvent = {
         type: "remote-ops", nowMs: 0, ops: [update("theirs")] };
       const mine: OutlineEvent = {
         type: "local-tree", blocks: [block("tuid-u1", "mine")] };
       const repair = (overtaken: boolean, ...meanwhile: OutlineEvent[]) =>
         transitionOutline(send(state, ...meanwhile), {
           type: "authoritative-repair", behind: false, token, overtaken,
           blocks: [block("tuid-u1", "server")],
         }).state;
       expect(repair(false)).toMatchObject(
         { blocks: [{ text: "server" }], mayLack: false });
       expect(repair(false, theirs).blocks[0].text).toBe("theirs");
       expect(repair(true, theirs)).toMatchObject(
         { blocks: [{ text: "server" }], mayLack: true });
       expect(repair(true, theirs, mine).blocks[0].text).toBe("mine");
     });

  it("applies no write to a repair's answer that the replica gave with it",
     () => {
       const parent = block("tuid-parent", "parent");
       const child = uidOf("tuid-child");
       const batches: BlockOp[] = [
         { op: "create", uid: child, page_title: page, parent_uid: null,
           order_idx: orderIdxOf(1), text: "child" },
         { op: "move", uid: child, parent_uid: parent.uid,
           order_idx: orderIdxOf(0), page_title: page },
         { op: "delete", uid: parent.uid },
       ];
       const ids = batches.map((_, i) => ticketIdOf(`mine-${i}`));
       const { state, token } = beginAuthoritativeRead(send(
         createOutlineState(page, [parent]),
         ...batches.flatMap((op, i): OutlineEvent[] => [
           { type: "local-ops", ticketId: ids[i], nowMs: 0, ops: [op] },
           stored(ids[i]),
         ])));
       expect(transitionOutline(state, {
         type: "authoritative-repair", behind: "offline", token,
         overtaken: false, blocks: [],
       }).state.blocks).toEqual([]);
     });

  it("refuses a repair's answer that may or may not have a write stored since",
     () => {
       const [one, two] = [block("tuid-one", "one"), block("tuid-two", "two")];
       const mine = ticketIdOf("mine");
       const up: BlockOp = { op: "move", uid: two.uid, parent_uid: null,
                             order_idx: orderIdxOf(0), page_title: page };
       const { state, token } = beginAuthoritativeRead(
         createOutlineState(page, null));
       const answer = (at: typeof state, to: typeof token) =>
         transitionOutline(at, {
           type: "authoritative-repair", behind: "offline", token: to,
           overtaken: false, blocks: applyOps([one, two], [up], page) }).state;
       const written = send(state,
         { type: "local-ops", ticketId: mine, nowMs: 0, ops: [up] },
         stored(mine));
       expect(answer(written, token)).toBe(written);

       const next = beginAuthoritativeRead(written);
       expect(answer(next.state, next.token).blocks)
         .toEqual(applyOps([one, two], [up], page));
     });

  it("applies no leftover that the replica's answer to a repair shows to be on "
     + "the page", () => {
    const [a, b] = ["tuid-a", "tuid-b"].map((raw, i) =>
      block(raw, raw, { order_idx: orderIdxOf(i) }));
    const { state, token } = beginAuthoritativeRead(
      createOutlineState(page, [a, b]));
    const told = send(state, { type: "write-left", ticketId: FIRST, order: 0,
      ops: [{ op: "move", uid: a.uid, parent_uid: null,
              order_idx: orderIdxOf(2) }] });
    // A later write has put it back in front.
    const { blocks } = transitionOutline(told, {
      type: "authoritative-repair", behind: "offline", token,
      overtaken: false, blocks: [a, b],
    }).state;
    expect(blocks.map(({ uid }) => uid)).toEqual([a.uid, b.uid]);
  });

  it("shows a replica's page that is behind, and reads again when it is not",
     () => {
       const { state, effects } = shownBehind();
       expect(state).toMatchObject({ tree: "current", mayLack: true });
       expect(effects).toEqual([]);
       expect(transitionOutline(state, { type: "caught-up" }).effects)
         .toEqual(LACKS);
       expect(readSource(state)).toBe("replica");
       const next = answer(state, "replica");
       expect(next.state).toMatchObject({ mayLack: false, blocks: ANSWER });
       expect(transitionOutline(state, settled(FIRST)).effects).toHaveLength(1);
     });

  it("reads again at once when no write is left to wait for", () => {
    const begun = beginAuthoritativeRead(
      send(unread(), started(FIRST), stored(FIRST)), "replica");
    const late = transitionOutline(send(begun.state, settled(FIRST)), {
      type: "authoritative", behind: "late", token: begun.token, blocks: ANSWER,
    });
    expect(late.state.tree).toBe("current");
    expect(late.effects).toEqual(LACKS);
  });

  it("never puts a later answer over an edit made since it was asked for",
     () => {
       const { state } = shownBehind();
       const typed: OutlineEvent = {
         type: "local-ops", ticketId: SECOND, nowMs: 0,
         ops: [{ op: "update_text", uid: ANSWER[0].uid, text: "typed" }],
       };
       const moved: OutlineEvent = { type: "local-tree", blocks: [] };
       for (const since of [typed, moved]) {
         const { state: kept, effects } = answer(state, "replica", since);
         expect(kept.blocks).toEqual(send(state, since).blocks);
         expect(effects).toEqual(UNFIT);
       }
     });

  it("does not take an empty page from a replica that is behind", () => {
    const begun = beginAuthoritativeRead(
      send(unread(), started(FIRST), stored(FIRST)), "replica");
    expect(judgeAnswer(begun.state, begun.token, [], "late")).toBe("wait");
    expect(judgeAnswer(begun.state, begun.token, [], false)).toBe("show");
    expect(judgeAnswer(begun.state, begun.token, ANSWER, "late")).toBe("show");
    expect(judgeAnswer(send(begun.state, started(SECOND)), begun.token, [],
                       "late")).toBe("again");
    expect(transitionOutline(begun.state, {
      type: "authoritative", behind: "late", token: begun.token, blocks: [],
    })).toEqual({ state: begun.state, effects: [] });
  });

  describe("offline, an empty page is", () => {
    const theirs = (text: string) => ({
      type: "remote-ops" as const, nowMs: 0, ops: [{
        op: "create" as const, uid: uidOf("tuid-theirs"), page_title: page,
        parent_uid: null, order_idx: orderIdxOf(0), text,
      }],
    });
    const waits = send(unread(), started(FIRST), stored(FIRST));
    it.each([
      ["shown", waits, "show"],
      ["put off if another device put a line on it",
       send(waits, theirs("a")), "wait"],
      ["put off if it was left with a line on it",
       send(behind(), started(SECOND), stored(SECOND)), "wait"],
      ["shown if no write waits, whose settling would read it again",
       send(unread(), theirs("a")), "show"],
    ] as const)("%s", (_name, state, verdict) => {
      const begun = beginAuthoritativeRead(state, "replica");
      expect(judgeAnswer(begun.state, begun.token, [], "offline"))
        .toBe(verdict);
      const { state: next } = transitionOutline(begun.state, {
        type: "authoritative", behind: "offline", token: begun.token,
        blocks: [],
      });
      expect(next.tree).toBe(verdict === "show" ? "current" : state.tree);
      expect(next.mayLack).toBe(verdict === "show");
    });
  });

  describe("a page on screen, when the replica answers behind the server,", () => {
    const [here, theirs] = ["tuid-u1", "tuid-theirs"].map((raw, i) =>
      block(raw, raw, { order_idx: orderIdxOf(i) }));
    const shown = createOutlineState(page, [here]);
    const lineComes: OutlineEvent = { type: "remote-ops", nowMs: 0, ops: [{
      op: "create", uid: theirs.uid, page_title: page, parent_uid: null,
      order_idx: orderIdxOf(1), text: theirs.text }] };
    const left = (...ops: BlockOp[]): OutlineEvent =>
      ({ type: "write-left", ticketId: FIRST, order: 0, ops });
    const answered = (from: OutlineState, behind: Behind, blocks: BlockNode[],
                      ...since: OutlineEvent[]) => {
      const begun = beginAuthoritativeRead(from, readSource(from) ?? "server");
      return transitionOutline(send(begun.state, ...since), {
        type: "authoritative", behind, token: begun.token, blocks });
    };
    const uids = ({ state }: { state: OutlineState }) =>
      state.blocks.map(({ uid }) => uid);
    const mayLack: OutlineState = { ...shown, mayLack: true };

    it("offline, stays, and may lack something", () => {
      const { state, effects } = answered(shown, "offline", ANSWER);
      expect(state).toEqual({ ...state, blocks: shown.blocks, mayLack: true });
      expect(effects).toEqual([]);
    });

    it.each(["late", "offline"] as const)(
      "%s, keeps a line it has heard of, while a write here waits", (behind) => {
        const waits = send(mayLack, lineComes, started(SECOND), stored(SECOND));
        const result = answered(waits, behind, [here]);
        expect(uids(result)).toEqual([here.uid, theirs.uid]);
        expect(result.state.mayLack).toBe(true);
        expect(result.effects).toEqual([]);
      });

    it("late, stays and is read again if no write waits any more", () => {
      const waits = send(mayLack, lineComes, started(SECOND), stored(SECOND));
      const result = answered(waits, "late", [here], settled(SECOND));
      expect(uids(result)).toEqual([here.uid, theirs.uid]);
      expect(result.effects).toEqual(LACKS);
    });

    it("takes no template when the answer has a line that it lacks", () => {
      const waits = send({ ...mayLack, blocks: [], madeHere: true },
                         started(SECOND), stored(SECOND));
      expect(mayTakeTemplate(waits)).toBe(true);
      const { state } = answered(waits, "late", [theirs]);
      expect(mayTakeTemplate(state)).toBe(false);
      // The replica may only be old, so the line may be gone.
      expect(state.lacksKnown).toBe(false);
    });

    describe.each(["late", "offline"] as const)(
      "%s, with a write on it that an earlier page load left,", (behind) => {
        it("takes that write", () => {
          expect(answered(send(shown, left(update("left"))), behind, ANSWER)
            .state).toMatchObject(
            { tree: "current", blocks: ANSWER, mayLack: true });
        });

        it("keeps a line it has heard of", () => {
          const told = send(shown, left(update("left")), lineComes);
          const result = answered(told, behind, ANSWER);
          expect(uids(result)).toEqual([here.uid, theirs.uid]);
          expect(result.state.mayLack).toBe(true);
        });

        it.each<[string, BlockOp]>([
          ["deleted", { op: "delete", uid: here.uid }],
          ["moved to another page", { op: "move", uid: here.uid,
            page_title: rawTitleOf("Other"), parent_uid: null,
            order_idx: orderIdxOf(0) }],
        ])("is empty when that write %s its only line", (_, op) => {
          const parent = { ...here, children: [block("tuid-child", "child")] };
          const told = send(createOutlineState(page, [parent]), left(op));
          const { state } = answered(told, behind, []);
          expect(state).toMatchObject(
            { tree: "current", blocks: [], mayLack: true });
          expect(mayTakeTemplate(state)).toBe(false);
        });

        it("keeps a line another device put under one that write moved out of "
           + "a line it deleted", () => {
          const moved = block("tuid-moved", "moved", { children: [theirs] });
          const told = send(
            createOutlineState(page, [{ ...here, children: [moved] }]),
            left({ op: "move", uid: moved.uid, parent_uid: null,
                   order_idx: orderIdxOf(1) },
                 { op: "delete", uid: here.uid }));
          const lacking = [{ ...moved, children: [] }];
          expect(answered(told, behind, lacking).state.blocks)
            .toBe(told.blocks);
          expect(uids(answered(told, behind, [moved]))).toEqual([moved.uid]);
        });

        it("keeps a line that write only moved about the page", () => {
          const told = send(shown, left({ op: "move", uid: here.uid,
            page_title: page, parent_uid: null, order_idx: orderIdxOf(3) }));
          expect(uids(answered(told, behind, []))).toEqual([here.uid]);
        });
      });
  });

  describe("an empty page may take its template", () => {
    const read = (behind: Behind, madeHere: boolean, batch?: BlockOp) => {
      const { state, token } =
        beginAuthoritativeRead(createOutlineState(page, null));
      const heard = batch ? send(state, {
        type: "remote-ops", nowMs: 0, ops: [batch], unmounted: true,
      }) : state;
      return transitionOutline(heard, {
        type: "authoritative", behind, token, blocks: [], madeHere,
      }).state;
    };
    const line: BlockOp = {
      op: "create", uid: uidOf("tuid-u2"), page_title: page, parent_uid: null,
      order_idx: orderIdxOf(0), text: "from elsewhere",
    };

    it.each<[string, OutlineState, boolean]>([
      ["not before a read", createOutlineState(page, null), false],
      ["once the server gave it", read(false, false), true],
      ["not when the replica gave it offline", read("offline", false), false],
      ["when this device made it, offline", read("offline", true), true],
      ["not when another device is known to have written on it",
       read("offline", true, line), false],
      ["not once its outline has gone",
       send(read(false, false), { type: "outline-left" }), false],
    ])("%s", (_, state, may) => {
      expect(mayTakeTemplate(state)).toBe(may);
    });
  });

  it.each<[string, Behind, BlockNode[], TreeStanding]>([
    ["is not shown if the replica gave it offline", "offline", [], "unread"],
    ["is shown if the server gave it", false, [], "current"],
    ["is shown if it has other blocks", "offline",
     [block("tuid-u1", "here")], "current"],
  ])("a page another device writes on before its outline mounts %s",
     (_, behind, blocks, tree) => {
       const { state, token } = beginAuthoritativeRead(createOutlineState(
         rawTitleOf("Heard early"), null));
       const read = transitionOutline(state, {
         type: "authoritative", behind, token, blocks }).state;
       const heard = transitionOutline(read, {
         type: "remote-ops", nowMs: 0, unmounted: true, ops: [{
           op: "create", uid: uidOf("tuid-u2"),
           page_title: rawTitleOf("Heard early"), parent_uid: null,
           order_idx: orderIdxOf(1), text: "theirs" }],
       });
       expect(heard.state.tree).toBe(tree);
       expect(heard.effects).toHaveLength(1);
     });

  it("reads nothing when a late pull finishes under a page read in full since",
     () => {
       const shown = createOutlineState(page, ANSWER);
       expect(transitionOutline(shown, { type: "caught-up" }))
         .toEqual({ state: shown, effects: [] });
     });

  it("offline, is not empty after a read that lacked a line it had", () => {
    const read = (from: OutlineState, blocks: BlockNode[]) => {
      const begun = beginAuthoritativeRead(from, "replica");
      return transitionOutline(begun.state, {
        type: "authoritative", behind: "offline", token: begun.token, blocks,
      }).state;
    };
    const waits = send(behind(), started(SECOND), stored(SECOND));
    const lacking = read(waits, [block("tuid-other", "another line")]);
    expect(lacking.tree).toBe("current");
    const left = send(lacking, { type: "outline-left" });
    expect(read({ ...left, blocks: [] }, []).tree).toBe("behind");
  });

  it("stays unread through writes and batches, and has no blocks", () => {
    const state = send(unread(), {
      type: "local-ops", ticketId: FIRST, nowMs: 0, ops: [{
        op: "create", uid: uidOf("tuid-mine"), page_title: page,
        parent_uid: null, order_idx: orderIdxOf(0), text: "mine",
      }],
    }, remote, { type: "local-tree", blocks: ANSWER }, { type: "outline-left" });
    expect(state.tree).toBe("unread");
    expect(state.blocks).toBe(NO_TREE);
  });

  it("puts off a read once it is current, while the write still waits", () => {
    const shown = answer(send(unread(), started(FIRST), stored(FIRST)),
                         "replica").state;
    const again = beginAuthoritativeRead(shown);
    const { state } = transitionOutline(again.state, {
      type: "authoritative", behind: false, token: again.token,
      blocks: [block("tuid-u1", "older")],
    });
    expect(state.blocks).toBe(ANSWER);
    expect(transitionOutline(state, settled(FIRST)).effects).toEqual([{
      type: "request-authoritative", reason: "write-settled",
    }]);
  });
});

describe("block stamps", () => {
  const tree = () => [
    block("tuid-u1", "one", { order_idx: orderIdxOf(0), created_at: 100, updated_at: 200 }),
    block("tuid-u2", "two", { order_idx: orderIdxOf(1), created_at: 100, updated_at: 200,
      children: [block("tuid-u2c", "child", { created_at: 100, updated_at: 200 })] }),
  ];
  const NOW = 9_000_000;

  it("stamps the blocks a local batch changed and leaves the rest alone", () => {
    const state = transitionOutline(createOutlineState(rawTitleOf("Page"), tree()), {
      type: "local-ops", ticketId: ticketIdOf("w1"), nowMs: NOW,
      ops: [{ op: "update_text", uid: uidOf("tuid-u2c"), text: "edited" }],
    }).state;

    expect(findNode(state.blocks, uidOf("tuid-u2c"))?.updated_at).toBe(NOW);
    expect(findNode(state.blocks, uidOf("tuid-u1"))?.updated_at).toBe(200);
    expect(findNode(state.blocks, uidOf("tuid-u2"))?.updated_at).toBe(200);
  });

  it("stamps a block the batch created, so a new row shows today", () => {
    const state = transitionOutline(createOutlineState(rawTitleOf("Page"), tree()), {
      type: "local-ops", ticketId: ticketIdOf("w1"), nowMs: NOW,
      ops: [{ op: "create", uid: uidOf("tuid-u3"), page_title: rawTitleOf("Page"), parent_uid: null,
              order_idx: orderIdxOf(2), text: "fresh" }],
    }).state;

    expect(findNode(state.blocks, uidOf("tuid-u3"))?.updated_at).toBe(NOW);
  });

  it("does not stamp for a collapse-only batch", () => {
    const state = transitionOutline(createOutlineState(rawTitleOf("Page"), tree()), {
      type: "local-ops", ticketId: ticketIdOf("w1"), nowMs: NOW,
      ops: [{ op: "set_collapsed", uid: uidOf("tuid-u2"), collapsed: true }],
    }).state;

    expect(findNode(state.blocks, uidOf("tuid-u2"))?.updated_at).toBe(200);
    expect(findNode(state.blocks, uidOf("tuid-u2"))?.collapsed).toBe(true);
  });

  it("stamps remote batches exactly as local ones", () => {
    const state = transitionOutline(createOutlineState(rawTitleOf("Page"), tree()), {
      type: "remote-ops", nowMs: NOW,
      ops: [{ op: "set_heading", uid: uidOf("tuid-u1"), heading: 2 }],
    }).state;

    expect(findNode(state.blocks, uidOf("tuid-u1"))?.updated_at).toBe(NOW);
  });

  it("ignores ops for blocks that are not on this page or were deleted", () => {
    const state = transitionOutline(createOutlineState(rawTitleOf("Page"), tree()), {
      type: "remote-ops", nowMs: NOW,
      ops: [
        { op: "update_text", uid: uidOf("elsewhere"), text: "other page" },
        { op: "delete", uid: uidOf("tuid-u1") },
      ],
    }).state;

    expect(findNode(state.blocks, uidOf("tuid-u1"))).toBeNull();
    expect(state.blocks.map((b) => b.uid)).toEqual(["tuid-u2"]);
  });
});

describe("outline change detection", () => {
  const nested = () => [
    block("tuid-u1", "one", { order_idx: orderIdxOf(0), children: [block("tuid-u1c", "child")] }),
    block("tuid-u2", "two", { order_idx: orderIdxOf(1) }),
  ];

  it("returns the identical state for a remote op that changes nothing", () => {
    const state = createOutlineState(rawTitleOf("Page"), nested());

    const result = transitionOutline(state, {
      type: "remote-ops", nowMs: 9000,
      ops: [{ op: "set_collapsed", uid: uidOf("tuid-u1"), collapsed: false }],
    });

    expect(result.state).toBe(state); // React re-renders on identity
    expect(result.state.revision).toBe(0);
  });

  it("returns the identical state for a tree rebuilt with the same content", () => {
    const state = createOutlineState(rawTitleOf("Page"), nested());

    const result = transitionOutline(state, {
      type: "local-tree", blocks: nested(), // equal content, fresh objects
    });

    expect(result.state).toBe(state);
  });

  it("adopts a tree whose content differs, keeping the given array", () => {
    const state = createOutlineState(rawTitleOf("Page"), nested());
    const moved = [nested()[1], nested()[0]];

    const result = transitionOutline(state, {
      type: "local-tree", blocks: moved,
    });

    expect(result.state.blocks).toBe(moved);
    expect(result.state.revision).toBe(1);
  });

  it("registers a local write whose ops changed nothing, without a revision", () => {
    const state = createOutlineState(rawTitleOf("Page"), nested());

    const result = transitionOutline(state, {
      type: "local-ops", ticketId: ticketIdOf("w1"), nowMs: 9000,
      ops: [{ op: "set_collapsed", uid: uidOf("tuid-u1"), collapsed: false }],
    });

    expect(result.state.waiting.has(ticketIdOf("w1"))).toBe(true);
    expect(result.state.revision).toBe(0);
    expect(result.state.blocks).toBe(state.blocks);
  });

  it("counts the stamp as a change when a no-op text edit bumps updated_at", () => {
    // The server bumps updated_at for every update_text without comparing the
    // text (ops_apply.py's UpdateText), so the mirror here must too: the tree
    // really did change even though the op was a no-op.
    const state = createOutlineState(rawTitleOf("Page"), [
      block("tuid-u1", "same", { updated_at: 2000 })]);

    const result = transitionOutline(state, {
      type: "remote-ops", nowMs: 9000,
      ops: [{ op: "update_text", uid: uidOf("tuid-u1"), text: "same" }],
    });

    expect(result.state.blocks[0].updated_at).toBe(9000);
    expect(result.state.revision).toBe(1);
  });

  it("returns the identical state when even the stamp lands on the same ms", () => {
    const state = createOutlineState(rawTitleOf("Page"), [
      block("tuid-u1", "same", { updated_at: 9000 })]);

    const result = transitionOutline(state, {
      type: "remote-ops", nowMs: 9000,
      ops: [{ op: "update_text", uid: uidOf("tuid-u1"), text: "same" }],
    });

    expect(result.state).toBe(state);
  });

  it("keeps the existing blocks when an authoritative read matches them", () => {
    const started = beginAuthoritativeRead(createOutlineState(rawTitleOf("Page"), nested()));

    const result = transitionOutline(started.state, {
      type: "authoritative", behind: false, token: started.token, blocks: nested(),
    });

    expect(result.state.blocks).toBe(started.state.blocks);
    expect(result.state.revision).toBe(0);
  });

  it("never serializes the tree to decide whether it changed", () => {
    const state = createOutlineState(rawTitleOf("Page"), nested());
    const spy = vi.spyOn(JSON, "stringify");

    let next = transitionOutline(state, {
      type: "local-ops", ticketId: ticketIdOf("w1"), nowMs: 9000,
      ops: [{ op: "update_text", uid: uidOf("tuid-u1c"), text: "typed" }],
    }).state;
    next = transitionOutline(next, {
      type: "remote-ops", nowMs: 9000,
      ops: [{ op: "update_text", uid: uidOf("elsewhere"), text: "other page" }],
    }).state;
    next = transitionOutline(next, { type: "local-tree", blocks: nested() })
      .state;
    const serializations = spy.mock.calls.length;
    spy.mockRestore();

    expect(serializations).toBe(0);
  });

  it("passes over the previous tree at most once per op transition", () => {
    // A keystroke batch names what it changed, so applying it is the only
    // pass the previous tree needs. Counting reads of a field every walk
    // touches catches a second full-tree pass (a compare, a serialization)
    // creeping back in: the JSON.stringify compare this replaced made two.
    let reads = 0;
    const watched = watchFieldReads(nested(), () => { reads += 1; });
    const nodes = 3;
    const state = createOutlineState(rawTitleOf("Page"), watched);

    transitionOutline(state, {
      type: "local-ops", ticketId: ticketIdOf("w1"), nowMs: 9000,
      ops: [{ op: "update_text", uid: uidOf("tuid-u1c"), text: "typed" }],
    });

    expect(reads).toBeLessThanOrEqual(nodes);
  });
});

/** The same tree with every node's `text` behind a counting getter. Only the
 * outermost objects are instrumented: applyOps clones by spreading, so the
 * clones are plain and the count is exactly the passes over THIS tree. */
function watchFieldReads(nodes: BlockNode[], onRead: () => void): BlockNode[] {
  return nodes.map((node) => {
    const text = node.text;
    const watched: BlockNode = { ...node,
                                 children: watchFieldReads(node.children, onRead) };
    Object.defineProperty(watched, "text", {
      enumerable: true, configurable: true,
      get: () => { onRead(); return text; },
    });
    return watched;
  });
}
