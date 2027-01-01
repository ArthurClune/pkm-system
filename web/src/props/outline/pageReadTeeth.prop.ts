// @vitest-environment jsdom
// pattern: Imperative Shell
// The page-read property's teeth, one mutant for each part of the rule: where
// a page is read from while a write waits, when an answer is too old to show,
// what a page nobody has read is, what an outline's leaving means, what
// becomes of a batch or a pull that comes late, and when a template may be
// written.
import { vi } from "vitest";
import type * as OutlineStates from "../../outline/outlineState";
import type { RawTitle } from "../../api/brands";
import type { BlockOp } from "../../api/ops";
import type { TicketId } from "../../sync/opQueue";
import { orderIdxOf, uidOf } from "../../test-helpers";
import { captureActiveOutlineReads, forgetLeftoverWrites,
         isOutlineSessionActive } from "../../outline/outlineSessions";
import { expectMutantsCaught, type MutantCase } from "../gate";
import { captureFaultWarnings } from "../warningsCapture";
import { pageReadArb } from "./pageRead";
import { REAL_SEAM, runPageRead, type PageReadSeam } from "./pageReadHarness";

type States = typeof OutlineStates;
type Swapped = Partial<Pick<States,
  "createOutlineState" | "readSource" | "reserveAuthoritativeRead" |
  "beginAuthoritativeRead" | "transitionOutline" | "judgeAnswer" |
  "mayBeEmptied" | "mayTakeTemplate" | "concerns" | "deletedBy">>;
const mock = vi.hoisted((): { real: States | null; swapped: Swapped } =>
  ({ real: null, swapped: {} }));

vi.mock("../../outline/outlineState", async (importOriginal) => {
  const real = mock.real = await importOriginal<States>();
  return {
    ...real,
    createOutlineState: (...args: Parameters<States["createOutlineState"]>) =>
      (mock.swapped.createOutlineState ?? real.createOutlineState)(...args),
    readSource: (...args: Parameters<States["readSource"]>) =>
      (mock.swapped.readSource ?? real.readSource)(...args),
    reserveAuthoritativeRead:
      (...args: Parameters<States["reserveAuthoritativeRead"]>) =>
        (mock.swapped.reserveAuthoritativeRead ??
          real.reserveAuthoritativeRead)(...args),
    beginAuthoritativeRead:
      (...args: Parameters<States["beginAuthoritativeRead"]>) =>
        (mock.swapped.beginAuthoritativeRead ??
          real.beginAuthoritativeRead)(...args),
    concerns: (...args: Parameters<States["concerns"]>) =>
      (mock.swapped.concerns ?? real.concerns)(...args),
    deletedBy: (...args: Parameters<States["deletedBy"]>) =>
      (mock.swapped.deletedBy ?? real.deletedBy)(...args),
    judgeAnswer: (...args: Parameters<States["judgeAnswer"]>) =>
      (mock.swapped.judgeAnswer ?? real.judgeAnswer)(...args),
    mayBeEmptied: (...args: Parameters<States["mayBeEmptied"]>) =>
      (mock.swapped.mayBeEmptied ?? real.mayBeEmptied)(...args),
    mayTakeTemplate: (...args: Parameters<States["mayTakeTemplate"]>) =>
      (mock.swapped.mayTakeTemplate ?? real.mayTakeTemplate)(...args),
    transitionOutline: (...args: Parameters<States["transitionOutline"]>) =>
      (mock.swapped.transitionOutline ?? real.transitionOutline)(...args),
  };
});

captureFaultWarnings("outline page read teeth");

const NUM_RUNS = 12_000;
const TIME_LIMIT_MS = 30_000;

const never = () => new Promise<void>(() => undefined);

const namesPage = (title: RawTitle): BlockOp[] => [{
  op: "create", uid: uidOf("tuid-any"), page_title: title, parent_uid: null,
  order_idx: orderIdxOf(0), text: "" }];

interface Mutant extends MutantCase { seam?: PageReadSeam }

const swap = (catches: readonly string[],
              wrong: (real: States) => Swapped): Mutant => ({
  catches,
  arm: () => { mock.swapped = wrong(mock.real!); },
  disarm: () => { mock.swapped = {}; },
});

/** The answer's page takes the place of the one on screen, if it has any. */
const takenOver = (
  real: States, state: OutlineStates.OutlineState,
  event: Parameters<States["transitionOutline"]>[1],
): ReturnType<States["transitionOutline"]> => {
  const taken = real.transitionOutline({ ...state, tree: "behind" }, event);
  return taken.state.tree === "behind"
    ? real.transitionOutline(state, event) : taken;
};

type Waits = OutlineStates.OutlineState["waiting"];

/** `waiting`, each write stored if `holds` says so. */
const storedAs = (waiting: Waits, holds: (id: TicketId) => boolean): Waits =>
  new Map([...waiting].map(([id, write]) =>
    [id, { ...write, stored: holds(id) }] as const));

/** The event, met by a session that knows only the writes `holds` names as
 * stored. */
const holding = (
  real: States, state: OutlineStates.OutlineState,
  holds: (id: TicketId) => boolean,
  event: Parameters<States["transitionOutline"]>[1],
): ReturnType<States["transitionOutline"]> => {
  const met = { ...state, waiting: storedAs(state.waiting, holds) };
  const { state: next, effects } = real.transitionOutline(met, event);
  return { state: next === met ? state : { ...next, waiting: storedAs(
    next.waiting, (id) => state.waiting.get(id)?.stored === true) }, effects };
};

/** Whether a write that an earlier page load left waits. */
const hasLeft = ({ waiting }: OutlineStates.OutlineState): boolean =>
  [...waiting.values()].some(({ left }) => left !== null);

/** Every read is taken to hold the writes that waited when it was sent. */
const trusting = (real: States): Swapped => {
  const trust = <R extends { token: OutlineStates.ReadToken }>(read: R): R =>
    ({ ...read, token: { ...read.token, holdsWrites: true } });
  return {
    reserveAuthoritativeRead: (...args) =>
      trust(real.reserveAuthoritativeRead(...args)),
    beginAuthoritativeRead: (...args) =>
      trust(real.beginAuthoritativeRead(...args)),
  };
};

/** A day that a request brought is shown though the replica that gave it was
 * lost meanwhile. */
const takesLostDays = (): PageReadSeam => {
  let lost = false;
  return {
    ...REAL_SEAM,
    forget: () => { lost = true; forgetLeftoverWrites(); },
    captures: () => {
      lost = false;
      const reads = captureActiveOutlineReads();
      return { ...reads, receive: (title, blocks, open, load, behind) => {
        if (!lost || isOutlineSessionActive(title)) {
          reads.receive(title, blocks, open, load, behind);
          return;
        }
        const day = open();
        day.receiveAuthoritative(day.beginAuthoritativeRead(), blocks, behind);
      } };
    },
  };
};

const MUTANTS: Record<string, Mutant> = {
  "a view gives the session the page it is drawn with": {
    catches: ["heard"],
    seam: { ...REAL_SEAM, drawn: (session, page) => {
      if (session.getSnapshot().blocks === page) return;
      session.receiveAuthoritative(session.beginAuthoritativeRead(), page);
    } },
  },
  // Nothing brings a write that was left, if the page is never the replica's.
  "a server read is shown while a write waits": swap([
    "shown", "read", "complete"], (real) => ({
    ...trusting(real), readSource: () => "server",
  })),
  // A day of the journal is trusted too, and may have no blocks.
  "a replica read sent before a write was stored is shown":
    swap(["shown", "empty"], (real) => ({
      ...trusting(real),
      readSource: (state) =>
        state.waiting.size > 0 ? "replica" : "server",
    })),
  "a read sent before a change is shown": swap(["shown"], (real) => ({
    transitionOutline: (state, event) => real.transitionOutline(
      state, event.type === "authoritative"
        ? { ...event, token: { ...event.token, sent: {
            ...event.token.sent, changes: state.changes } } }
        : event),
  })),
  "a page nobody has read is taken for an empty one":
    swap(["shown", "empty"], (real) => ({
      createOutlineState: (title, blocks) =>
        real.createOutlineState(title, blocks ?? []),
    })),
  "a page its outline left is taken to be up to date":
    swap(["shown", "empty"], (real) => ({
      transitionOutline: (state, event) => event.type === "outline-left"
        ? { state, effects: [] } : real.transitionOutline(state, event),
    })),
  "a batch heard before the page is read is forgotten":
    swap(["settled", "complete", "empty"], (real) => ({
      transitionOutline: (state, event) =>
        event.type === "remote-ops" && state.tree !== "current"
          ? { state, effects: [] } : real.transitionOutline(state, event),
    })),
  "nothing is read when a late pull finishes": swap([
    "complete", "read"], (real) => ({
    transitionOutline: (state, event) => event.type === "caught-up"
      ? { state, effects: [] } : real.transitionOutline(state, event),
  })),
  "a page from a replica that is behind is taken to be up to date":
    swap(["complete", "empty", "kept"], (real) => ({
      transitionOutline: (state, event) => real.transitionOutline(
        state, event.type === "authoritative" && event.behind === "late" &&
          event.blocks.length > 0 ? { ...event, behind: false } : event),
    })),
  "a late answer goes over an edit made since": swap(["shown"], (real) => ({
    transitionOutline: (state, event) => real.transitionOutline(
      state, event.type === "authoritative" && state.mayLack
        ? { ...event, token: { ...event.token, sent: {
            ...event.token.sent, changes: state.changes,
            revision: state.revision } } }
        : event),
  })),
  // Taken for a page read in full, it goes over one on screen too.
  "an empty page from a replica that is behind is shown":
    swap(["empty", "kept"], (real) => ({
      judgeAnswer: (state, token, blocks) =>
        real.judgeAnswer(state, token, blocks, false),
      transitionOutline: (state, event) => real.transitionOutline(
        state, event.type === "authoritative" && event.blocks.length === 0
          ? { ...event, behind: false } : event),
    })),
  "the replica lacks the newest write it says it holds": {
    catches: ["shown", "complete"],
    seam: { ...REAL_SEAM, replicaHolds: (writes) => writes.slice(0, -1) },
  },
  "a page waits for a write that went with the replica": {
    catches: ["settled", "shown", "closed"],
    seam: { ...REAL_SEAM, forget: () => undefined },
  },
  // `repair`: the reads it held up can all be answered during one.
  "a pull that hangs is waited for": {
    catches: ["read", "repair"],
    seam: { ...REAL_SEAM, catchUp: (sync, unmarked) =>
      REAL_SEAM.catchUp(sync, unmarked, never) },
  },
  "the replica answers with a refused write on its rows": {
    catches: ["shown", "read"],
    seam: { ...REAL_SEAM, turnsAway: () => false },
  },
  "the replica does not answer until the repair of a refused write ends": {
    catches: ["read"],
    seam: { ...REAL_SEAM, turnsAway: (refused) => refused.length > 0 },
  },
  "a read turned away is not sent again once the refused write is marked": {
    catches: ["read", "complete", "settled"],
    seam: { ...REAL_SEAM, retry: () => undefined },
  },
  "a read put off is not sent again when the network goes": {
    catches: ["read"],
    seam: { ...REAL_SEAM, statusTold: () => undefined },
  },
  "an empty page is shown offline though this tab knows of a block":
    swap(["empty"], (real) => {
      const forget = (state: OutlineStates.OutlineState) =>
        ({ ...state, blocks: real.NO_TREE, lacksKnown: false });
      return {
        judgeAnswer: (state, token, blocks, behind) => real.judgeAnswer(
          behind === "offline" ? forget(state) : state, token, blocks, behind),
        transitionOutline: (state, event) => real.transitionOutline(
          event.type === "authoritative" && event.behind === "offline" &&
            state.tree !== "current" ? forget(state) : state, event),
      };
    }),
  "an empty page is shown though a write that was left may have emptied it":
    swap(["empty"], () => ({ mayBeEmptied: () => false })),
  "an empty page is shown though a batch comes before its outline mounts":
    swap(["empty"], (real) => ({
      transitionOutline: (state, event) => {
        const { state: next, effects } = real.transitionOutline(state, event);
        return { state: event.type === "remote-ops" &&
          state.tree === "current" && next.tree === "unread"
          ? { ...next, tree: "current" } : next, effects };
      },
    })),
  "a page that may lack something is not read again": {
    catches: ["complete", "settled"],
    seam: { ...REAL_SEAM, pass: () => undefined },
  },
  "the replica's page for a server out of reach is taken to be the server's":
    swap(["complete", "template", "kept", "settled"], (real) => ({
      transitionOutline: (state, event) => real.transitionOutline(
        state, event.type === "authoritative" && event.behind === "offline"
          ? { ...event, behind: false } : event),
    })),
  "a page on screen takes the replica's for a server out of reach":
    swap(["kept"], (real) => ({
      transitionOutline: (state, event) =>
        event.type === "authoritative" && event.behind === "offline" &&
          state.tree === "current"
          ? takenOver(real, state, event)
          : real.transitionOutline(state, event),
    })),
  "a page on screen takes a late replica's while a write made here waits":
    swap(["kept"], (real) => ({
      transitionOutline: (state, event) =>
        event.type === "authoritative" && event.behind === "late" &&
          state.tree === "current" && !hasLeft(state)
          ? takenOver(real, state, event)
          : real.transitionOutline(state, event),
    })),
  "a page on screen loses a line for a write that was left":
    swap(["kept"], (real) => ({
      transitionOutline: (state, event) =>
        event.type === "authoritative" && event.behind !== false &&
          state.tree === "current" && hasLeft(state)
          ? takenOver(real, state, event)
          : real.transitionOutline(state, event),
    })),
  "a line whose delete was left stays when it is the page's last":
    swap(["read"], (real) => ({
      transitionOutline: (state, event) =>
        event.type === "authoritative" && event.behind === "offline" &&
          state.tree === "current" && event.blocks.length === 0
          ? { state, effects: [] } : real.transitionOutline(state, event),
    })),
  "a template goes on a page that may lack blocks": swap(["template"], () => ({
    mayTakeTemplate: (state) => state.tree === "current",
  })),
  "a template goes on any page this device made": swap(["template"], () => ({
    mayTakeTemplate: (state) =>
      state.tree === "current" && (!state.mayLack || state.madeHere),
  })),
  "no template goes on a page made here offline": swap(["template"], () => ({
    mayTakeTemplate: (state) => state.tree === "current" && !state.mayLack,
  })),
  "an offline repair applies the writes its answer holds again":
    swap(["shown"], (real) => ({
      transitionOutline: (state, event) =>
        event.type !== "authoritative-repair"
          ? real.transitionOutline(state, event)
          : holding(real, state, () => false, { ...event, token: {
            ...event.token, sent: { ...event.token.sent, waiting: storedAs(
              event.token.sent.waiting, () => false) } } }),
    })),
  "an offline repair takes an answer that may have a write stored since":
    swap(["shown"], (real) => ({
      transitionOutline: (state, event) =>
        event.type !== "authoritative-repair"
          ? real.transitionOutline(state, event)
          : holding(real, state, (id) =>
            event.token.sent.waiting.get(id)?.stored === true, event),
    })),
  "a day keeps a write that went with the replica": {
    catches: ["shown"], seam: takesLostDays(),
  },
  "the page from before a late pull is the last word offline": {
    catches: ["read", "settled", "empty", "shown", "complete"],
    seam: { ...REAL_SEAM, asksAgain: false },
  },
  "a batch that comes before the outline mounts is put on the read":
    swap(["shown"], (real) => ({
      transitionOutline: (state, event) => real.transitionOutline(
        state, event.type === "remote-ops"
          ? { ...event, unmounted: false } : event),
    })),
  "every batch counts as a change to the page": swap(["aside"], (real) => ({
    transitionOutline: (state, event) => real.transitionOutline(
      event.type === "authoritative"
        ? { ...state, heard: state.heard.map(() => namesPage(state.title)) }
        : state, event),
  })),
  "a repair that finds nothing of the page stops its edits":
    swap(["editable"], (real) => ({
      transitionOutline: (state, event) => {
        const { state: next, effects } = real.transitionOutline(state, event);
        return { state: event.type === "authoritative-repair" &&
          next !== state && next.blocks === state.blocks
          ? { ...next, tree: "behind" } : next, effects };
      },
    })),
  "a repair waits until no batch comes": swap(["repair"], (real) => ({
    transitionOutline: (state, event) => real.transitionOutline(
      state, event.type === "authoritative-repair"
        ? { ...event, overtaken: false } : event),
  })),
  "a write an earlier page load left is looked for by its title alone":
    swap(["shown", "complete", "settled"], (real) => ({
      concerns: (ops, title) => real.concerns(ops, title, []),
    })),
  "a write that was left is not known by a line deleted since":
    swap(["read", "shown", "complete"], () => ({ deletedBy: () => [] })),
  "a page on screen is not read again for a write that was left":
    swap(["complete", "read"], (real) => ({
      transitionOutline: (state, event) => {
        const { state: next, effects } = real.transitionOutline(state, event);
        return event.type === "write-left"
          ? { state: { ...next, mayLack: state.mayLack }, effects: [] }
          : { state: next, effects };
      },
    })),
  "a repair puts a write that was left over the later ones":
    swap(["shown"], (real) => ({
      transitionOutline: (state, event) => {
        const { state: next, effects } = real.transitionOutline(state, event);
        if (event.type !== "write-left") return { state: next, effects };
        const waiting = new Map(next.waiting);
        const write = waiting.get(event.ticketId)!;
        waiting.delete(event.ticketId);
        waiting.set(event.ticketId, write);
        return { state: { ...next, waiting }, effects };
      },
    })),
  "what a refused write left on the page is forgotten":
    swap(["settled", "complete"], (real) => ({
      transitionOutline: (state, event) => {
        const { state: next, effects } = real.transitionOutline(state, event);
        return { state: next.showsRefused
          ? { ...next, showsRefused: false } : next, effects };
      },
    })),
  // A late one with no blocks is waited on instead of asked for again.
  "a read sent before a write was refused is shown":
    swap(["shown", "read"], (real) => ({
      transitionOutline: (state, event) => {
        const { state: next, effects } = real.transitionOutline(state, event);
        return { state: event.type === "write-settled" && next !== state
          ? { ...next, changes: state.changes } : next, effects };
      },
    })),
};

expectMutantsCaught({
  suite: "outline page read property", mutants: MUTANTS, arbs: [pageReadArb],
  // Most of these also break the template's rule, which would hide whether
  // their own still tells.
  problems: async (mutant, example) => (await runPageRead(example, {
    ...mutant.seam ?? REAL_SEAM,
    judgesTemplate: mutant.catches.includes("template"),
  })).problems,
  numRuns: NUM_RUNS, limitMs: TIME_LIMIT_MS,
});
