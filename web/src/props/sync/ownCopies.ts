// pattern: Functional Core
// The conflict copies one device's own edits of a block may leave, with nobody
// else typing in it (contracts/write-path.md § A link typed back, and the
// accepted cases of § How old a text is). A device's next edit is hashed on
// the text it sent, not on the one the server made of it, and the server
// cannot always tell a link the device takes out from one typed since:
//   - the text was sent by an earlier page load, which is another client;
//   - a page took one of the edit's titles between two syncs of the device,
//     and has left it since;
//   - the edit before left the block with the text sent, so nothing says that
//     this one's is older than its sync, and a page has left one of its
//     titles since then.
// This follows one block's links through its edits and the events, and says
// at which edits the contract has the server keep a copy.
import type { BatchId, CanonicalTitle, ClientId, Sha256Hex } from "../../api/brands";
import { isRefTitle, scanGrammar } from "../../grammar/scan";
import { sha256Hex } from "../../replica/sha256";
import { canonicalTitleOf } from "../../test-helpers";
import { eventsAfter, type Fate, firstAfter, follow, type PageEvent, standingAt } from "./pageEvents";

/** One text write of the block, as its batch sent it. */
export interface BlockWrite {
  batch: BatchId;
  /** The page load that sent it. */
  load: ClientId;
  seen?: number;
  text: string;
  base?: Sha256Hex;
}

/** One rewrite of the block (contracts/write-path.md § The walk): the
 * journal positions it covers, low < seq <= high, and the page load whose edit
 * it was, null for a rename or delete. `held`: the block itself had the text
 * before at `low`, as before every rename or delete. */
interface Step { low: number; high: number; by: ClientId | null; held: boolean }

/** What the block went through since a device sent it a text: that text, then
 * what each step left. */
interface Trail { texts: string[]; steps: Step[] }

/** A step between two texts that the block itself held the first of. */
interface Held { from: string; to: string; step: Step }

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

/** `trail` one rewrite on. A block back at a text it had has not been
 * through what lies between: a walk ends where it meets the block's text. */
function rewritten({ texts, steps }: Trail, step: Step, text: string): Trail {
  const back = texts.indexOf(text);
  return back >= 0 ? { texts: texts.slice(0, back + 1), steps: steps.slice(0, back) }
    : { texts: [...texts, text], steps: [...steps, step] };
}

/** How old the edit's text is, and the last event that counts for it
 * (contracts/write-path.md § How old a text is). */
function ageOf({ seen, load }: BlockWrite,
               steps: readonly Step[]): { since: number; until: number } {
  const [first] = steps;
  if (seen === undefined) {
    return { since: first?.low ?? 0, until: steps.at(-1)?.high ?? 0 };
  }
  const older = first !== undefined && (first.held || first.by === load);
  return { since: older ? Math.min(seen, first.low) : seen, until: Infinity };
}

/** One block, as one device's edits and the events leave it. */
class Block {
  private trail: Trail | null = null;
  private readonly held: Held[] = [];

  event(e: PageEvent): void {
    if (this.trail === null) return;
    const from = this.trail.texts[this.trail.texts.length - 1];
    const to = relinked(from, (title) => follow(title, [e]));
    if (to === from) return;
    const step: Step = { low: e.seq - 1, high: e.seq, by: null, held: true };
    this.held.push({ from, to, step });
    this.trail = rewritten(this.trail, step, to);
  }

  /** The edit lands; whether the server keeps the text it overwrites, though
   * the edit's walk ends there. `standing` are the events it holds then. */
  edit(write: BlockWrite, standing: readonly PageEvent[]): boolean {
    const { texts, steps: all } = this.trail ?? { texts: [], steps: [] };
    const start = texts.findIndex((t) => write.base === sha256Hex(t));
    const steps = start < 0 ? [] : all.slice(start);
    const [first] = steps;
    const age = ageOf(write, steps);
    const counting = eventsAfter(standing, age.since).filter((e) => e.seq <= age.until);
    const again = (title: CanonicalTitle): boolean =>
      write.seen !== undefined && age.since < write.seen &&
      follow(title, counting).kind === "unnamed";
    const eventsFor = (title: CanonicalTitle): PageEvent[] =>
      again(title) ? eventsAfter(counting, write.seen ?? 0) : counting;
    const lands = relinked(write.text, (title) => follow(title, eventsFor(title)));

    const [had, has] = [linksOf(texts.at(-1) ?? ""), linksOf(lands)];
    const moved = linksOf(write.text).filter((t) => follow(t, eventsFor(t)).seqs.length > 0);
    const typedBack = moved.some((title) => {
      const fate = follow(title, eventsFor(title));
      const left = follow(title, eventsFor(title).filter((e) =>
        steps.some((s) => s.low < e.seq && e.seq <= s.high)));
      return (left.kind === "same" || left.kind === "moved") && had.includes(left.title) &&
        (fate.kind === "gone" || fate.title !== left.title);
    });
    const inDoubt = steps.slice(1).some((s) => s.by !== null) ||
      (first !== undefined && first.by !== null &&
       (first.by !== write.load || moved.some(again)));
    const takesOut = had.some((title) => countOf(has, title) < countOf(had, title));

    this.trail = { texts: [write.text], steps: [] };
    if (lands !== write.text) {
      const head = standing.at(-1)?.seq ?? 0;
      const step = this.inPlace(write.text, lands, {
        low: age.since, high: Math.min(age.until, head), by: write.load, held: false });
      this.trail = rewritten(this.trail, step, lands);
    }
    return start >= 0 && (typedBack || (inDoubt && takesOut));
  }

  /** The step an edit leaves, which keeps the age of one between the same two
   * texts where the block had the first (contracts/write-path.md § The step
   * an op leaves). */
  private inPlace(from: string, to: string, step: Step): Step {
    const older = this.held.filter((h) => h.from === from && h.to === to).at(-1)?.step;
    if (older === undefined || step.low >= older.high) return step;
    const kept = { ...step, low: older.low, high: Math.max(step.high, older.high), held: true };
    this.held.push({ from, to, step: kept });
    return kept;
  }
}

/** The batches at which the contract has the server keep a copy of a block's
 * text, by `writes`, every write of it, all one device's, in commit order. */
export function ownCopies(writes: readonly BlockWrite[], events: readonly PageEvent[],
                          applied: readonly { batch_id: BatchId }[]): Set<BatchId> {
  const at = new Map(applied.map((r, i) => [r.batch_id, i]));
  const place = firstAfter(applied);
  const block = new Block();
  let next = 0;
  return new Set(writes.flatMap((write) => {
    const row = at.get(write.batch) ?? applied.length;
    for (; next < events.length && place(events[next]) <= row; next += 1) {
      block.event(events[next]);
    }
    return block.edit(write, standingAt(events, applied, row)) ? [write.batch] : [];
  }));
}
