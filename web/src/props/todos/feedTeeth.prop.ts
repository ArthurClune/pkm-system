// pattern: Imperative Shell
// The todo feed property's teeth: wrong versions of the feed, each of which
// the property must catch, by a report naming the invariant the mutant
// breaks. A mutant that survives means the property cannot see that bug.
import { feedEntries, type FeedState } from "../../todos/feed";
import { expectMutantsCaught } from "../gate";
import { captureFaultWarnings } from "../warningsCapture";
import { exampleArb, type Example } from "./arbitraries";
import { isTodoText } from "./model";
import { REAL, runExample, type Reducer } from "./run";

captureFaultWarnings("todos teeth");

const NUM_RUNS = 100_000;
const TIME_LIMIT_MS = 15_000;

interface Mutant {
  reduce: Reducer;
  catches: readonly string[];
}

/** `state` with `pending` in this order and the list that gives, which is
 * `shown` itself when they hold the same. */
function withPending(
  state: FeedState, pending: FeedState["pending"],
  shown: FeedState["entries"],
): FeedState {
  const none = { id: "none", edits: [], reshapes: false, nowMs: 0,
                 leftover: false, settled: false, coveredBy: null };
  const next = REAL({ ...state, entries: shown, pending: [...pending, none] },
                    { type: "dropped", id: "none" });
  return { ...next, wanted: state.wanted };
}

/** By batch of the running example: the blocks it creates, and the batches
 * then waiting that the server takes before it. A batch is always told of
 * before its delivery, so a new example never reads an old one's. */
const told = new Map<string, {
  creates: ReadonlySet<string>; before: ReadonlySet<string | null>;
}>();

// A mutant that forgets a batch may be seen first at its delivery, which then
// wants no load ("section-load").
const MUTANTS: Record<string, Mutant> = {
  "an answer lands with nothing replayed over it": {
    catches: ["local-text", "section-load", "settled"],
    reduce: (state, event) =>
      event.type === "loaded" && event.load === state.load
        ? REAL({ ...state, pending: [] }, event) : REAL(state, event),
  },
  "a load covers undelivered batches": {
    catches: ["local-text", "section-load", "settled"],
    reduce: (state, event) => {
      const next = REAL(state, event);
      return event.type !== "load-started" ? next : {
        ...next,
        pending: next.pending.map((b) => ({ ...b, coveredBy: event.load })),
      };
    },
  },
  // The refused edit stays pending, so it covers the server's list, and any
  // earlier edit of this tab's, for good. On a section line it also covers
  // another device's news.
  "a dropped batch is ignored": {
    catches: ["local-text", "news-text", "settled", "converge"],
    reduce: (state, event) =>
      event.type === "dropped" ? state : REAL(state, event),
  },
  "a superseded load's answer lands": {
    catches: ["stale"],
    reduce: (state, event) =>
      (event.type === "loaded" || event.type === "load-failed")
        && state.load !== null
        ? REAL(state, { ...event, load: state.load }) : REAL(state, event),
  },
  // Another device then makes the block a todo, and the list shows theirs.
  "a plain edit of an unlisted block is forgotten": {
    catches: ["local-text", "settled", "section-load"],
    reduce: (state, event) => {
      const forgotten = event.type === "local" && state.load === null
        && event.ops.every((op) => op.op === "update_text"
          && !isTodoText(op.text)
          && !feedEntries(state)?.some((t) => t.uid === op.uid));
      return forgotten ? state : REAL(state, event);
    },
  },
  // A later delivery replays in the right order and so changes the list,
  // which "typing" sees when that delivery was plain text.
  "a remote batch replays over undelivered edits": {
    catches: ["local-text", "typing"],
    reduce: (state, event) => {
      const next = REAL(state, event);
      if (event.type !== "remote" || next === state) return next;
      const news = next.pending.filter((b) => b.settled).at(-1);
      return news === undefined ? next : withPending(
        next, [...next.pending.filter((b) => b !== news), news],
        state.entries);
    },
  },
  // Its delivery then strips the newer edit, which is taken for an older one.
  "a leftover replays over newer edits": {
    catches: ["local-text"],
    reduce: (state, event) => REAL(state, event.type === "local"
      ? { ...event, leftover: false } : event),
  },
  "a delivered batch replays under older settled ones": {
    catches: ["local-text"],
    reduce: (state, event) => {
      const next = REAL(state, event);
      if (event.type !== "delivered" || next === state) return next;
      const batch = next.pending.find((b) => b.id === event.id);
      return batch === undefined ? next : withPending(
        next, [batch, ...next.pending.filter((b) => b !== batch)],
        state.entries);
    },
  },
  // On a section line, once a load covers the newer edit, the older one covers
  // another device's news.
  "a late delivery's block shows the older edit": {
    catches: ["local-text", "news-text"],
    reduce: (state, event) => {
      const next = REAL(state, event);
      if (event.type !== "delivered" || next === state) return next;
      return withPending(next, next.pending.map((b) => b.settled ? b
        : state.pending.find((old) => old.id === b.id) ?? b), state.entries);
    },
  },
  // Another device's news of the block then shows over them, and a stripped
  // edit of a section line wants no load at its own delivery.
  "a report on a batch never kept takes off older edits": {
    catches: ["local-text", "section-load"],
    reduce: (state, event) => {
      const next = REAL(state, event);
      if (event.type === "local") {
        told.set(event.id, {
          creates: new Set(event.ops.flatMap((op) =>
            op.op === "create" ? [op.uid] : [])),
          before: new Set(state.pending.filter((b) =>
            !b.settled && (b.leftover || !event.leftover)).map((b) => b.id)),
        });
      }
      const batch = event.type === "delivered" && next === state
        ? told.get(event.id) : undefined;
      const stripped = state.pending.map((b) =>
        b.settled || !batch?.before.has(b.id) ? b
          : { ...b, edits: b.edits.filter((e) => !batch.creates.has(e.uid)) });
      return stripped.every((b, i) =>
        b.edits.length === state.pending[i].edits.length)
        ? next : withPending(next, stripped, state.entries);
    },
  },
  "a create of a listed block does nothing": {
    catches: ["local-text"],
    reduce: (state, event) => {
      if (event.type !== "local") return REAL(state, event);
      const gone = new Set(event.ops.flatMap((op) =>
        op.op === "delete" ? [op.uid] : []));
      const ops = event.ops.filter((op) => op.op !== "create"
        || gone.has(op.uid)
        || !feedEntries(state)?.some((t) => t.uid === op.uid));
      return REAL(state, { ...event, ops });
    },
  },
  // A todo listed and edited in one batch has no page the model knows, so only
  // "typing" sees it go, when a delivery of plain text brings it back.
  "an untitled edit takes a listed todo off": {
    catches: ["local-text", "typing"],
    reduce: (state, event) => {
      const next = REAL(state, event);
      if (event.type !== "local" || event.title !== null || next === state) {
        return next;
      }
      const untitled = new Set(event.ops.flatMap((op) =>
        op.op === "update_text" && op.page_title == null ? [op.uid] : []));
      const entries = next.entries?.filter((t) => !untitled.has(t.uid)) ?? null;
      const same = JSON.stringify(entries) === JSON.stringify(state.entries);
      return { ...next, entries: same ? state.entries : entries };
    },
  },
  "an edit of a section line is not replayed": {
    catches: ["local-text", "news-text"],
    reduce: (state, event) => {
      const next = REAL(state, event);
      if (next === state) return next;
      const lines = new Map(next.base?.map((t) => [t.uid, t.section]));
      const entries = next.entries?.map((t) =>
        ({ ...t, section: lines.get(t.uid) })) ?? null;
      const same = JSON.stringify(entries) === JSON.stringify(state.entries);
      return { ...next, entries: same ? state.entries : entries };
    },
  },
  "an edit of a section line is quiet": {
    catches: ["section-load"],
    reduce: (state, event) => {
      const next = REAL(state, event);
      if (next === state) return next;
      const typing = event.type === "remote" && event.ops.every((op) =>
        op.op === "update_text" && !isTodoText(op.text)
        && !state.base?.some((t) => t.uid === op.uid));
      return typing ? { ...next, wanted: state.wanted } : next;
    },
  },
  // Spares an edit of a section line, which "section-load" would see long
  // before "settled" sees anything.
  "a delivery wants no load": {
    catches: ["settled"],
    reduce: (state, event) => {
      const next = REAL(state, event);
      if (event.type !== "delivered") return next;
      const lines = new Set(feedEntries(state)?.map((t) => t.section?.uid));
      const spared = state.pending.some((b) =>
        b.id === event.id && b.edits.some((e) => lines.has(e.uid)));
      return spared ? next : { ...next, wanted: state.wanted };
    },
  },
  "a failed load is not wanted again": {
    catches: ["wanted", "settled"],
    reduce: (state, event) => {
      const next = REAL(state, event);
      return event.type === "load-failed" && next !== state
        ? { ...next, wanted: state.wanted } : next;
    },
  },
  "every delivery wants a load": {
    catches: ["typing"],
    reduce: (state, event) => {
      const next = REAL(state, event);
      return event.type === "delivered" ? { ...next, wanted: true } : next;
    },
  },
  "every batch makes a new state": {
    catches: ["unrelated"],
    reduce: (state, event) =>
      event.type === "local" || event.type === "remote"
        ? { ...REAL(state, event) } : REAL(state, event),
  },
  "every event gives a new array": {
    catches: ["array", "typing"],
    reduce: (state, event) => {
      const next = REAL(state, event);
      return next === state || next.entries === null ? next
        : { ...next, entries: [...next.entries] };
    },
  },
};

expectMutantsCaught({
  suite: "todos property", mutants: MUTANTS, arbs: [exampleArb],
  problems: async (mutant, example: Example) =>
    runExample(example, mutant.reduce).problems,
  numRuns: NUM_RUNS, limitMs: TIME_LIMIT_MS,
});
