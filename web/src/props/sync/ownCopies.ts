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

/** One rewrite of the block from a text to another (contracts/write-path.md
 * § The walk): the journal positions it covers, low < seq <= high, and the
 * page load whose edit it was, null for a rename or delete. `own`: the edit's
 * took the `low` of an older one between the same texts, and this is how old
 * the edit's own text was. */
interface Step {
  from: string;
  to: string;
  low: number;
  high: number;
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

/** How old the edit's text is, and the last event that counts for it
 * (contracts/write-path.md § How old a text is). `route` is the newest step
 * from the text it was made on that the block held. */
function ageOf({ seen, load }: BlockWrite, steps: readonly Step[],
               route: Step | undefined): { since: number; until: number } {
  const [first] = steps;
  if (seen === undefined) {
    return { since: first?.low ?? 0, until: steps.at(-1)?.high ?? 0 };
  }
  const lows = first === undefined ? []
    : first.by === load ? [first.low, first.own ?? first.low]
      : route !== undefined && first.low < route.high ? [route.low] : [];
  return { since: Math.min(seen, ...lows), until: Infinity };
}

/** One block, as one device's edits and the events leave it. */
class Block {
  private text: string | null = null;
  /** One for each two texts, oldest first. */
  private steps: Step[] = [];

  event(e: PageEvent): void {
    if (this.text === null) return;
    const from = this.text;
    this.text = relinked(from, (title) => follow(title, [e]));
    if (this.text !== from) {
      this.keep({ from, to: this.text, low: e.seq - 1, high: e.seq, by: null });
    }
  }

  private between(from: string, to: string): Step | undefined {
    return this.steps.find((s) => s.from === from && s.to === to);
  }

  private keep(step: Step): void {
    const older = this.between(step.from, step.to);
    this.steps = [...this.steps.filter((s) => s !== older), step];
  }

  /** The steps from the text with this hash to the block's, or null where
   * none lead there. */
  private walk(base: Sha256Hex | undefined): Step[] | null {
    const texts = [this.text, ...this.steps.map((s) => s.from)];
    let at = texts.find((t) => t !== null && base === sha256Hex(t));
    if (at === undefined) return null;
    const taken: Step[] = [];
    while (at !== this.text) {
      const next = this.steps.filter((s) => s.from === at && !taken.includes(s)).at(-1);
      if (next === undefined) return null;
      taken.push(next);
      at = next.to;
    }
    return taken;
  }

  /** The edit lands; whether the server keeps the text it overwrites, though
   * the edit's walk ends there. `standing` are the events it holds then. */
  edit(write: BlockWrite, standing: readonly PageEvent[]): boolean {
    const walked = this.walk(write.base);
    const steps = walked ?? [];
    const [first] = steps;
    const route = this.steps.filter((s) => s.from === first?.from && heldFrom(s)).at(-1);
    const age = ageOf(write, steps, route);
    const counting = eventsAfter(standing, age.since).filter((e) => e.seq <= age.until);
    const again = (title: CanonicalTitle): boolean =>
      write.seen !== undefined && age.since < write.seen &&
      follow(title, counting).kind === "unnamed";
    const eventsFor = (title: CanonicalTitle): PageEvent[] =>
      again(title) ? eventsAfter(counting, write.seen ?? 0) : counting;
    const lands = relinked(write.text, (title) => follow(title, eventsFor(title)));

    const [had, has] = [linksOf(this.text ?? ""), linksOf(lands)];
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

    if (lands !== write.text) {
      const head = standing.at(-1)?.seq ?? 0;
      this.keep(this.inPlace({ from: write.text, to: lands, low: age.since,
                               high: Math.min(age.until, head), by: write.load }));
    }
    this.text = lands;
    return walked !== null && (typedBack || (inDoubt && takesOut));
  }

  /** The step an edit leaves, which keeps the age of one between the same two
   * texts where the block had the first (contracts/write-path.md § The step
   * an op leaves). */
  private inPlace(step: Step): Step {
    const older = this.between(step.from, step.to);
    if (older === undefined || !heldFrom(older) || step.low >= older.high) return step;
    return { ...step, low: older.low, own: step.low };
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
