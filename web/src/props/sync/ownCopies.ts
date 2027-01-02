// pattern: Functional Core
// The conflict copies one device's own edits of a block may leave, with nobody
// else typing in it (contracts/write-path.md § A link typed back, § A link
// typed in place of another, and the accepted cases of § How old a text is).
// A device's next edit is hashed on the text it sent, not on the one the
// server made of it, and the server cannot always tell a link the device takes
// out from one typed since:
//   - the text was sent by an earlier page load, which is another client;
//   - a page took one of the edit's titles between two syncs of the device,
//     and has left it since;
//   - no page had one of the edit's titles at its sync, and one has taken it
//     since;
//   - the edit before sent a text again that the block once had, and one of
//     this one's titles was another page's by then;
//   - the edit before left the block with the text sent, so nothing says that
//     this one's is older than its sync, and a page has left one of its
//     titles since then, or the title of a link that it takes out.
// This follows one block's links through its edits and the events, and says
// at which edits the contract has the server keep a copy. Who sends the edits
// does not matter to it, so it says how old any edit's text is too
// (deleteWins.ts), but for a limit or a budget the server came to.
import type { BatchId, BlockUid, CanonicalTitle, ClientId, Sha256Hex } from "../../api/brands";
import { isRefTitle, scanGrammar } from "../../grammar/scan";
import { sha256Hex } from "../../replica/sha256";
import { canonicalTitleOf, clientIdOf, shaOf, uidOf } from "../../test-helpers";
import { asSynced, counting, eventsAfter, type Fate, firstAfter, follow, type PageEvent, readAgain,
         RECORD_RETENTION_MS, samePage, standingAt, type TextAge } from "./pageEvents";
import type { AppliedRecord } from "./serverControl";
import { record } from "./wire";

/** One text write of the block, as its batch sent it. */
export interface BlockWrite {
  batch: BatchId;
  /** Its place among the batch's ops. */
  op: number;
  /** The page load that sent it. */
  load: ClientId;
  seen?: number;
  text: string;
  base?: Sha256Hex;
}

/** The text writes that an ops body makes, each with its block. */
export function blockWrites(batch: BatchId, body: string): { uid: BlockUid; write: BlockWrite }[] {
  const parsed = record(JSON.parse(body), "committed body");
  const ops: unknown[] = Array.isArray(parsed.ops) ? parsed.ops : [];
  return ops.flatMap((raw, i) => {
    const op = record(raw, "committed op");
    if ((op.op !== "create" && op.op !== "update_text") || typeof op.uid !== "string" ||
        typeof op.text !== "string") return [];
    return [{ uid: uidOf(op.uid), write: {
      batch, op: i, load: clientIdOf(String(parsed.client_id)), text: op.text,
      ...(typeof parsed.seen_seq === "number" ? { seen: parsed.seen_seq } : {}),
      ...(typeof op.base_text_hash === "string" ? { base: shaOf(op.base_text_hash) } : {}) } }];
  });
}

/** What the server made of a write, by the contract. */
export interface Landing {
  write: BlockWrite;
  age: TextAge;
  /** The text the block was left with. */
  text: string;
  /** Why the text before it is kept in a copy: somebody typed in the block
   * since the edit's base, or a link the edit takes out may be one typed
   * since (§ A link typed back, § A link typed in place of another). */
  copy: "typed in" | "link" | null;
}

/** One rewrite of the block from a text to another (contracts/write-path.md
 * § The walk): the journal positions it covers, low < seq <= high, when it was
 * made, and the page load whose edit it was, null for a rename or delete.
 * `own`: the edit's took the `low` of an older one between the same texts, and
 * this is how old the edit's own text was. */
interface Step {
  from: string;
  to: string;
  low: number;
  high: number;
  at: number;
  by: ClientId | null;
  own?: number;
}

/** Whether the block itself had the text before at `low`. */
const heldFrom = (step: Step): boolean => step.by === null || step.own !== undefined;

const linkTokens = (text: string) => scanGrammar(text).tokens.flatMap((t) =>
  (t.kind === "attribute" || t.kind === "page-ref" || t.kind === "hashtag") &&
  isRefTitle(t.title) ? [t] : []);

/** `text` with each link as `fateOf` its title says. The suite's titles are
 * one word each, so a link keeps its form. */
function relinked(text: string,
                  fateOf: (title: CanonicalTitle) => Pick<Fate, "kind" | "title">): string {
  let out = "";
  let from = 0;
  for (const t of linkTokens(text)) {
    const { kind, title } = fateOf(canonicalTitleOf(t.title));
    const plain = t.kind === "attribute" ? `\`${title}\`::` : title;
    const live = t.kind === "attribute" ? `${title}::`
      : t.kind === "hashtag" ? `#${title}` : `[[${title}]]`;
    out += text.slice(from, t.start) + (kind === "gone" ? plain : live);
    from = t.end;
  }
  return out + text.slice(from);
}

const linksOf = (text: string): CanonicalTitle[] =>
  linkTokens(text).map((t) => canonicalTitleOf(t.title));

const countOf = (links: readonly CanonicalTitle[], title: CanonicalTitle): number =>
  links.filter((t) => t === title).length;

/** How old the edit's text is (contracts/write-path.md § How old a text is).
 * `route` is the newest step from the text it was made on that the block
 * held. */
function ageOf({ seen, load }: BlockWrite, steps: readonly Step[],
               route: Step | undefined): TextAge {
  const [first] = steps;
  if (first === undefined) return asSynced(seen);
  if (seen === undefined) return { since: first.low, until: steps.at(-1)?.high ?? 0 };
  const lows = first.by === load ? [first.low, first.own ?? first.low]
    : route !== undefined && first.low < route.high ? [route.low] : [];
  return { since: Math.min(seen, ...lows), until: Infinity, seen };
}

/** Whether a link to `title` that an edit takes out of the block can have been
 * typed since the edit's text (contracts/write-path.md § A link typed in place
 * of another). `since` are the events from that text on, and `walked` those
 * inside the walk. */
function typedInPlace(title: CanonicalTitle, since: readonly PageEvent[],
                      walked: readonly PageEvent[]): boolean {
  const names = [title, ...walked.map((e) => e.old)].filter((name) => {
    const there = follow(name, walked);
    return (there.kind === "same" || there.kind === "moved") && there.title === title;
  });
  return names.some((name) => {
    const now = follow(name, since);
    return now.kind === "gone" || (now.kind === "moved" && now.title !== title);
  });
}

/** One block, as the edits of it and the events leave it. */
class Block {
  /** Null before the first write seen: its text then is not known. */
  private text: string | null = null;
  /** One for each two texts, oldest first. */
  private steps: Step[] = [];

  event(e: PageEvent): void {
    this.steps = this.steps.filter((s) => s.at >= e.at - RECORD_RETENTION_MS);
    if (this.text === null) return;
    const from = this.text;
    this.text = relinked(from, (title) => follow(title, [e]));
    if (this.text !== from) {
      this.keep({ from, to: this.text, low: e.seq - 1, high: e.seq, at: e.at, by: null });
    }
  }

  private between(from: string, to: string): Step | undefined {
    return this.steps.find((s) => s.from === from && s.to === to);
  }

  private keep(step: Step): void {
    const older = this.between(step.from, step.to);
    this.steps = [...this.steps.filter((s) => s !== older), step];
  }

  /** The steps from the text with this hash, and whether they lead to the
   * block's. */
  private walk(base: Sha256Hex): { steps: Step[]; reached: boolean } {
    const texts = [this.text, ...this.steps.map((s) => s.from)];
    let at = texts.find((t) => t !== null && base === sha256Hex(t));
    const steps: Step[] = [];
    while (at !== undefined && at !== this.text) {
      const end = steps.at(-1)?.high ?? 0;
      const next = this.steps.filter((s) =>
        s.from === at && s.low >= end && !steps.includes(s)).at(-1);
      if (next === undefined) return { steps, reached: false };
      steps.push(next);
      at = next.to;
    }
    return { steps, reached: at !== undefined };
  }

  /** The write lands. `standing` are the events the server holds then. */
  write(write: BlockWrite, { head, applied_at }: AppliedRecord,
        standing: readonly PageEvent[]): Landing {
    const { steps, reached } = write.base === undefined || this.text === null
      ? { steps: [], reached: true }
      : this.walk(write.base);
    const [first] = steps;
    const route = this.steps.filter((s) => s.from === first?.from && heldFrom(s)).at(-1);
    const age = ageOf(write, steps, route);
    const eventsFor = (title: CanonicalTitle): PageEvent[] => counting(title, standing, age);
    const lands = relinked(write.text, (title) => follow(title, eventsFor(title)));

    const [had, has] = [linksOf(this.text ?? ""), linksOf(lands)];
    const walked = (e: PageEvent): boolean => steps.some((s) => s.low < e.seq && e.seq <= s.high);
    const moved = linksOf(write.text).filter((t) => follow(t, eventsFor(t)).seqs.length > 0);
    const typedBack = moved.some((title) => {
      const fate = follow(title, eventsFor(title));
      const left = follow(title, eventsFor(title).filter(walked));
      return (left.kind === "same" || left.kind === "moved") && had.includes(left.title) &&
        (fate.kind === "gone" || fate.title !== left.title);
    });
    const asOf = (title: CanonicalTitle, since: number): Fate =>
      follow(title, eventsAfter(standing, since).filter((e) => e.seq <= age.until));
    const twoPages = first?.own !== undefined && linksOf(write.text).some((t) =>
      !samePage(asOf(t, first.own ?? first.low), asOf(t, first.low)));
    const inDoubt = first !== undefined && (
      linksOf(write.text).some((t) => follow(t, eventsFor(t)).kind === "unnamed") ||
      steps.slice(1).some((s) => s.by !== null) ||
      (first.by !== null && (
        twoPages || first.by !== write.load ||
        moved.some((t) => readAgain(t, standing, age)))));
    const goes = had.filter((title) => countOf(has, title) < countOf(had, title));
    const since = eventsAfter(standing, age.since).filter((e) => e.seq <= age.until);
    const inPlace = goes.some((title) => typedInPlace(title, since, since.filter(walked)));
    const copy = write.base === undefined || lands === this.text ? null
      : !reached ? "typed in"
        : typedBack || (inDoubt && goes.length > 0) || inPlace ? "link" : null;

    if (lands !== write.text) {
      this.keep(this.inPlace({ from: write.text, to: lands, low: age.since,
                               high: Math.min(age.until, head), at: applied_at,
                               by: write.load }));
    }
    this.text = lands;
    return { write, age, text: lands, copy };
  }

  /** The step an edit leaves, which keeps the age of one between the same two
   * texts where the block had the first (contracts/write-path.md § The step
   * an op leaves). */
  private inPlace(step: Step): Step {
    const older = this.between(step.from, step.to);
    if (older === undefined || !heldFrom(older) || step.low >= older.high) return step;
    return { ...step, low: older.low, high: Math.max(step.high, older.high), own: step.low };
  }
}

/** What each of `writes` came to: every write of one block, in commit order. */
export function landings(writes: readonly BlockWrite[], events: readonly PageEvent[],
                         applied: readonly AppliedRecord[]): Landing[] {
  const at = new Map(applied.map((r, i) => [r.batch_id, i]));
  const place = firstAfter(applied);
  const block = new Block();
  let next = 0;
  return writes.flatMap((write) => {
    const row = at.get(write.batch);
    if (row === undefined) return [];
    for (; next < events.length && place(events[next]) <= row; next += 1) {
      block.event(events[next]);
    }
    return [block.write(write, applied[row], standingAt(events, applied, row))];
  });
}

/** Those of `writes` at which the contract has the server keep a copy of the
 * block's text: every write of it, all one device's, in commit order. */
export const ownCopies = (writes: readonly BlockWrite[], events: readonly PageEvent[],
                          applied: readonly AppliedRecord[]): Set<BlockWrite> =>
  new Set(landings(writes, events, applied)
    .flatMap(({ write, copy }) => copy === "link" ? [write] : []));
