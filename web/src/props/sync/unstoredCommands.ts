// pattern: Functional Core
// The commands of the unstored-text property (unstoredHarness.ts runs them):
// two tabs of one browser, 0 and 1, and a second device that edits, renames
// and deletes what they edit. A tab dies where a drawn number of turns puts
// it, so a death can fall between any two awaits of an enqueue or a put-back.
import * as fc from "fast-check";
import { editDrafts, type OpDraft, PAGE_TITLES, showDraft, text } from "./arbitraries";

/** How far work runs before its page dies: turns of the event loop, which a
 * call to the worker or the network takes, then microtasks. */
export interface Turns { macro: number; micro: number }

/** What the tab with the replica is in the middle of as the other one dies. */
export type Busy = "nothing" | "post" | "recovery" | "poison" | "pull";

export type TabFault = "writeFails" | "lostReply" | "losePutBack" | "dropAck" | "lostPull";

/** What the page that lost its lock does last: nothing, sends its line, dies
 * with it unsent, or makes one more edit and dies with that unsent too. */
export type LockLostEnd = "goes on" | "flushes" | "dies" | "edits and dies";

/** What goes wrong with the next put-back. */
export type PutBackFault = "losePutBack" | "writeFails" | null;

export type UnstoredCmd =
  | { t: "edit"; tab: number; drafts: OpDraft[]; full: boolean }
  | { t: "editThenDie"; tab: number; drafts: OpDraft[]; full: boolean; turns: Turns; hard: boolean }
  /** Types into one line; a tab has one draft open at a time. */
  | { t: "type"; tab: number; target: number; text: string; full: boolean }
  /** Sends the draft, typing `text` first when none is open; with `turns`,
   * and the tab then dies; "at once", it dies before the draft's own copy has
   * gone. */
  | { t: "flush"; tab: number; target: number; text: string; full: boolean;
      turns: Turns | "at once" | null; hard: boolean }
  | { t: "close"; tab: number; hard: boolean }
  /** `slow`: the locks do not answer from now on. */
  | { t: "open"; tab: number; connectAt: number | undefined; fault: PutBackFault; slow: boolean }
  /** "asking": as it asks for its first put-back, before the worker hears. */
  | { t: "openThenDie"; tab: number; turns: Turns | "asking"; hard: boolean }
  | { t: "fault"; tab: number; kind: TabFault }
  | { t: "offline"; tab: number }
  | { t: "online"; tab: number }
  | { t: "pull"; tab: number }
  | { t: "bad"; tab: number }
  | { t: "slowLocks" }
  | { t: "answerLocks" }
  /** The browser takes the tab's own lock back. */
  | { t: "loseLock"; tab: number }
  /** The tab's page is shown again. */
  | { t: "show"; tab: number }
  /** The tab with no replica, opened if need be, types into a line and makes an
   * edit, neither sent. It loses its lock, and the other tab takes both. Its
   * page is shown again and types on. Then as `end` says. `full`: the line has
   * no copy as the lock goes. `landsFirst`, for scripted runs alone: the edit
   * taken is on the server before this tab may send. */
  | { t: "lockLost"; target: number; text: string; later: string; drafts: OpDraft[];
      full: boolean; end: LockLostEnd; landsFirst?: true }
  /** The tab with no replica, opened if need be, edits and dies while the
   * other is busy. */
  | { t: "lateClaim"; busy: Busy; own: OpDraft[]; drafts: OpDraft[]; fault: PutBackFault }
  /** The tab with the replica dies with one edit that was not stored and a
   * later one that was, both unsent; `full`, and the later has no copy. */
  | { t: "storedBehind"; first: OpDraft[]; second: OpDraft[]; full: boolean; hard: boolean }
  /** As storedBehind with three edits: the second is stored with its reply
   * lost, the third has no copy. The next page load sends the second and goes
   * offline, and only then do the locks answer. */
  | { t: "ackedAhead"; first: OpDraft[]; second: OpDraft[]; third: OpDraft[] }
  /** The tab with the replica dies with an edit that was not stored, and its
   * next page load puts it back but can send nothing. The other tab dies with
   * a later edit that the server took, which goes back behind it. The first
   * then catches up by windows of one change. For scripted runs alone are
   * `own`, an edit that the next page load makes and has answered before it
   * puts the first back, and `then`: the other tab does so once more, `midway`
   * through the catch-up or before it, and the windows have that many
   * changes. */
  | { t: "shortWindows"; other: OpDraft[]; first: OpDraft[]; second: OpDraft[];
      own?: OpDraft[]; then?: { third: OpDraft[]; changes: number; midway?: true } }
  /** The tab with the replica dies with an edit that was not stored, and its
   * next page load fails to put it back. The other tab starts anew, claims
   * what was left, and has no replica for it. */
  | { t: "leftToBare"; drafts: OpDraft[] }
  | { t: "otherEdit"; drafts: OpDraft[] }
  | { t: "otherRename"; from: number; to: number }
  | { t: "otherDelete"; at: number };

const turnsOf = ({ macro, micro }: Turns): string => `${macro}+${micro} turns`;
const ops = (drafts: readonly OpDraft[]): string => `[${drafts.map(showDraft).join("; ")}]`;
const flag = (on: boolean, word: string): string => on ? `, ${word}` : "";

export function showUnstored(c: UnstoredCmd): string {
  switch (c.t) {
    case "edit": return `edit(${c.tab}, ${ops(c.drafts)}${flag(c.full, "storage full")})`;
    case "editThenDie":
      return `editThenDie(${c.tab}, ${ops(c.drafts)}, after ${turnsOf(c.turns)}` +
        `${flag(c.full, "storage full")}${flag(c.hard, "hard")})`;
    case "type":
      return `type(${c.tab}, #${c.target} ${JSON.stringify(c.text)}${flag(c.full, "storage full")})`;
    case "flush":
      return `flush(${c.tab}, else #${c.target} ${JSON.stringify(c.text)}` +
        `${flag(c.full, "storage full")}` +
        `${c.turns === null ? "" : c.turns === "at once" ? ", dies at once"
          : `, dies after ${turnsOf(c.turns)}${flag(c.hard, "hard")}`})`;
    case "close": return `close(${c.tab}${flag(c.hard, "hard")})`;
    case "open":
      return `open(${c.tab}${c.connectAt === undefined ? "" : `, connect at tick ${c.connectAt}`}` +
        `${c.fault === null ? "" : `, ${c.fault}`}${flag(c.slow, "slow locks")})`;
    case "openThenDie":
      return `openThenDie(${c.tab}, ${c.turns === "asking" ? "asking"
        : `after ${turnsOf(c.turns)}${flag(c.hard, "hard")}`})`;
    case "fault": return `fault(${c.tab}, ${c.kind})`;
    case "lateClaim":
      return `lateClaim(${c.busy}, own ${ops(c.own)}, ${ops(c.drafts)}` +
        `${c.fault === null ? "" : `, ${c.fault}`})`;
    case "lockLost":
      return `lockLost(#${c.target} ${JSON.stringify(c.text)}, ${ops(c.drafts)}, ` +
        `then ${JSON.stringify(c.later)}, ${c.end}${flag(c.full, "storage full at first")})`;
    case "storedBehind":
      return `storedBehind(${ops(c.first)}, ${ops(c.second)}` +
        `${flag(c.full, "storage full")}${flag(c.hard, "hard")})`;
    case "ackedAhead":
      return `ackedAhead(${ops(c.first)}, ${ops(c.second)}, ${ops(c.third)})`;
    case "shortWindows":
      return `shortWindows(other ${ops(c.other)}, ${ops(c.first)}, ${ops(c.second)})`;
    case "leftToBare": return `leftToBare(${ops(c.drafts)})`;
    case "otherEdit": return `otherEdit(${ops(c.drafts)})`;
    case "otherRename":
      return `otherRename(${PAGE_TITLES[c.from]} -> ${PAGE_TITLES[c.to]})`;
    case "otherDelete": return `otherDelete(${PAGE_TITLES[c.at]})`;
    case "slowLocks": case "answerLocks": return c.t;
    default: return `${c.t}(${c.tab})`;
  }
}

/** One draw in six; shrinks to false. */
const seldom = fc.nat({ max: 5 }).map((n) => n === 5);
const tab = fc.nat({ max: 1 });
const turns: fc.Arbitrary<Turns> = fc.record({
  macro: fc.nat({ max: 5 }), micro: fc.nat({ max: 8 }),
});
/** One draft in eight links to a title no page may have. */
const typed: fc.Arbitrary<string> = fc.oneof(
  { weight: 7, arbitrary: text }, { weight: 1, arbitrary: fc.constant("a [[bad#title]]") });
const putBackFault: fc.Arbitrary<PutBackFault> = fc.oneof(
  { weight: 4, arbitrary: fc.constant<PutBackFault>(null) },
  { weight: 2, arbitrary: fc.constant<PutBackFault>("losePutBack") },
  { weight: 1, arbitrary: fc.constant<PutBackFault>("writeFails") },
);
const title = fc.nat({ max: PAGE_TITLES.length - 1 });

const command: fc.Arbitrary<UnstoredCmd> = fc.oneof(
  { weight: 8, arbitrary: fc.record({
      t: fc.constant("edit" as const), tab, drafts: editDrafts, full: seldom }) },
  { weight: 5, arbitrary: fc.record({
      t: fc.constant("editThenDie" as const), tab, drafts: editDrafts, full: seldom, turns,
      hard: fc.boolean() }) },
  { weight: 4, arbitrary: fc.record({
      t: fc.constant("type" as const), tab, target: fc.nat({ max: 63 }), text: typed,
      full: seldom }) },
  { weight: 5, arbitrary: fc.record({
      t: fc.constant("flush" as const), tab, target: fc.nat({ max: 63 }), text: typed,
      full: fc.nat({ max: 3 }).map((n) => n === 3),
      turns: fc.oneof(fc.constant(null), fc.constant("at once" as const), turns),
      hard: fc.boolean() }) },
  { weight: 2, arbitrary: fc.record({
      t: fc.constant("close" as const), tab, hard: fc.boolean() }) },
  { weight: 7, arbitrary: fc.record({
      t: fc.constant("open" as const), tab,
      connectAt: fc.option(fc.integer({ min: 1, max: 7 }), { nil: undefined, freq: 1 }),
      fault: putBackFault, slow: seldom }) },
  { weight: 4, arbitrary: fc.record({
      t: fc.constant("openThenDie" as const), tab,
      turns: fc.oneof(turns, fc.constant("asking" as const)), hard: fc.boolean() }) },
  { weight: 4, arbitrary: fc.record({
      t: fc.constant("fault" as const), tab, kind: fc.constantFrom<TabFault>(
        "writeFails", "writeFails", "lostReply", "losePutBack", "dropAck", "lostPull") }) },
  { weight: 2, arbitrary: fc.record({ t: fc.constant("offline" as const), tab }) },
  { weight: 2, arbitrary: fc.record({ t: fc.constant("online" as const), tab }) },
  { weight: 2, arbitrary: fc.record({ t: fc.constant("pull" as const), tab }) },
  { weight: 1, arbitrary: fc.record({ t: fc.constant("bad" as const), tab }) },
  { weight: 1, arbitrary: fc.constant<UnstoredCmd>({ t: "slowLocks" }) },
  { weight: 4, arbitrary: fc.constant<UnstoredCmd>({ t: "answerLocks" }) },
  { weight: 2, arbitrary: fc.record({ t: fc.constant("loseLock" as const), tab }) },
  { weight: 2, arbitrary: fc.record({ t: fc.constant("show" as const), tab }) },
  { weight: 3, arbitrary: fc.record({
      t: fc.constant("lockLost" as const), target: fc.nat({ max: 63 }), text: typed,
      later: typed, drafts: editDrafts, full: fc.nat({ max: 3 }).map((n) => n === 3),
      end: fc.constantFrom<LockLostEnd>(
        "goes on", "flushes", "dies", "edits and dies") }) },
  { weight: 3, arbitrary: fc.record({
      t: fc.constant("lateClaim" as const),
      busy: fc.constantFrom<Busy>("nothing", "post", "recovery", "recovery", "poison", "pull"),
      own: editDrafts, drafts: editDrafts, fault: putBackFault }) },
  { weight: 3, arbitrary: fc.record({
      t: fc.constant("storedBehind" as const), first: editDrafts, second: editDrafts,
      full: fc.boolean(), hard: fc.boolean() }) },
  { weight: 2, arbitrary: fc.record({
      t: fc.constant("ackedAhead" as const), first: editDrafts, second: editDrafts,
      third: editDrafts }) },
  { weight: 2, arbitrary: fc.record({
      t: fc.constant("shortWindows" as const), other: editDrafts, first: editDrafts,
      second: editDrafts }) },
  { weight: 2, arbitrary: fc.record({
      t: fc.constant("leftToBare" as const), drafts: editDrafts }) },
  { weight: 3, arbitrary: fc.record({
      t: fc.constant("otherEdit" as const), drafts: editDrafts }) },
  { weight: 1, arbitrary: fc.tuple(title, fc.integer({ min: 1, max: PAGE_TITLES.length - 1 }))
      .map(([from, step]): UnstoredCmd =>
        ({ t: "otherRename", from, to: (from + step) % PAGE_TITLES.length })) },
  { weight: 1, arbitrary: title.map((at): UnstoredCmd => ({ t: "otherDelete", at })) },
);

export const unstoredCommands: fc.Arbitrary<UnstoredCmd[]> =
  fc.array(command, { minLength: 1, maxLength: 16, size: "max" });
