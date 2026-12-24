// pattern: Functional Core
// The add line property: drawn edits, ×s, picks and Enters go through the
// draft beside a model of the line, and every step is checked against
// docs/architecture/contracts/frontend.md, "The add line". The model gives
// each character an identity, so it knows whether the words at the end are
// the ones that were kept; the draft sees only the text and the caret.
import * as fc from "fast-check";
import type { IsoDate } from "../../api/brands";
import { todoOf, withTodoState } from "../../grammar/todo";
import { isoDateOf } from "../../test-mint";
import { EMPTY_DRAFT, keepWords, readDraft, submitDraft,
         typeLine } from "../../todos/addDraft";
import { planAdd } from "../../todos/todoWrites";
import { typedDue } from "../../todos/typedDue";

export const TODAY = isoDateOf("2026-12-23");
const MONDAY = isoDateOf("2026-12-28");

export interface Machine {
  typeLine: typeof typeLine;
  keepWords: typeof keepWords;
  readDraft: typeof readDraft;
  submitDraft: typeof submitDraft;
}
export const REAL: Machine = { typeLine, keepWords, readDraft, submitDraft };

export type Step =
  /** Types or pastes over `over` characters from `at`. */
  | { readonly t: "type"; readonly at: number; readonly over: number;
      readonly text: string }
  | { readonly t: "append"; readonly text: string }
  | { readonly t: "backspace"; readonly count: number }
  /** `unword` deletes the last word and the space before it. */
  | { readonly t: "clear" | "keep" | "unword" }
  | { readonly t: "pick"; readonly due: IsoDate | null }
  /** `ok` is whether the todo is queued. */
  | { readonly t: "enter"; readonly ok: boolean };

const textArb = fc.constantFrom(
  "enjoy the", " sun", "sun", " sun", " fri", " by friday", " 3 jan", " 2028",
  " tomorrow", " on", " on", " today", "day", "n", "x", " ", "really ", "{{TODO}} ");
const DATED = [" sun", " fri", " by friday", " 3 jan", "enjoy the sun",
               "log on today"];

export const draftStepsArb: fc.Arbitrary<Step[]> = fc.array(fc.oneof(
  { weight: 6, arbitrary: fc.record(
    { t: fc.constant("append" as const),
      text: fc.oneof(textArb, fc.constantFrom(...DATED)) }) },
  { weight: 3, arbitrary: fc.record(
    { t: fc.constant("type" as const), at: fc.nat(30), over: fc.nat(6),
      text: fc.oneof(textArb, fc.constant("")) }) },
  { weight: 2, arbitrary: fc.record(
    { t: fc.constant("backspace" as const),
      count: fc.integer({ min: 1, max: 4 }) }) },
  { weight: 2, arbitrary: fc.constant<Step>({ t: "unword" }) },
  { weight: 5, arbitrary: fc.constant<Step>({ t: "keep" }) },
  { weight: 2, arbitrary: fc.constant<Step>({ t: "clear" }) },
  { weight: 1, arbitrary: fc.record(
    { t: fc.constant("pick" as const),
      due: fc.constantFrom(null, MONDAY) }) },
  { weight: 2, arbitrary: fc.record(
    { t: fc.constant("enter" as const), ok: fc.boolean() }) },
), { maxLength: 14 });

interface Char { c: string; id: number }

const tokens = (text: string): string[] => text.split(/\s+/).filter(Boolean);
/** Whether a word the date needs not went with it. */
const taken = (words: string): boolean => /^(by|on)$/i.test(tokens(words)[0]);
const ON_NEAR = /^on\s+(today|tomorrow)$/i;
const bare = (text: string): string => withTodoState(text.trim(), null);

export interface DraftRun { problems: string[]; reached: Set<string> }

export function runDraft(steps: readonly Step[],
                         machine: Machine = REAL): DraftRun {
  const problems: string[] = [];
  const reached = new Set<string>();
  let draft = EMPTY_DRAFT;
  let chars: Char[] = [];
  let nextId = 0;
  /** The kept words, each as its characters. */
  let kept: { ids: number[]; words: string }[] = [];
  let firstOfTwo: string | null = null;
  let emptiedWith: readonly string[] = [];
  let picked: IsoDate | null | undefined;
  const textOf = () => chars.map(({ c }) => c).join("");
  /** Where `ids` stand in the line as one run, or -1. */
  const placeOf = (ids: readonly number[]) => {
    const at = chars.findIndex(({ id }) => id === ids[0]);
    return ids.every((id, i) => chars[at + i]?.id === id) ? at : -1;
  };

  const edit = (from: number, over: number, typed: string) => {
    let at = Math.min(from, chars.length);
    let gone = Math.min(over, chars.length - at);
    let text = typed;
    // A character typed over itself is no change that anyone could see.
    while (gone > 0 && text !== "" && chars[at].c === text[0]) {
      at += 1;
      gone -= 1;
      text = text.slice(1);
    }
    if (gone === 0 && text === "") return;
    const places = kept.map((k) => placeOf(k.ids));
    chars.splice(at, gone, ...[...text].map((c) => ({ c, id: nextId++ })));
    if (chars.length === 0 && kept.length > 0) {
      emptiedWith = kept.map((k) => k.words);
    }
    kept.forEach((k, i) => {
      const now = placeOf(k.ids);
      if (now >= 0 && now !== places[i]) reached.add("kept words moved");
      if (now < 0) reached.add("kept words changed");
    });
    kept = kept.filter((k) => placeOf(k.ids) >= 0);
    draft = machine.typeLine(draft, textOf(), at + text.length);
  };

  /** The date words the line ends in, and whether they are kept ones. */
  const ending = () => {
    const line = textOf();
    const typed = typedDue(line, TODAY);
    if (typed === null) return null;
    const end = line.trimEnd().length;
    const ids = chars.slice(end - typed.words.length, end).map((x) => x.id);
    return { ...typed, ids,
             isKept: kept.some((k) => k.ids.join() === ids.join()) };
  };

  const judge = () => {
    const line = textOf();
    const { text, due, shown, words, chipWords } =
      machine.readDraft(draft, TODAY);
    const at = ending();
    const say = (what: string) => problems.push(
      `${what} (line ${JSON.stringify(line)}, read as ${
        JSON.stringify({ text, due, shown, words, chipWords })})`);
    const held = [...tokens(bare(text)), ...tokens(words ?? "")];
    if (held.join(" ") !== tokens(bare(line)).join(" ")) {
      say("lost: the text and the date words are not the words typed");
    }
    const unseen = words !== null && taken(words) ? words : null;
    if (chipWords !== unseen) say("unseen: the chip hides a word taken");
    if (ON_NEAR.test(words ?? "")) say("on: taken before today or tomorrow");
    if (unseen !== null) reached.add("by or on on the chip");
    if (words !== null && /\bon$/i.test(text)) {
      reached.add("on left in the text");
    }
    const added = todoOf(planAdd(text, due, TODAY))?.due ?? null;
    if (added !== shown || (due !== undefined && shown !== due)) {
      say(`shown: the todo would be due ${String(added)}`);
    }
    if (picked !== undefined) {
      if (due !== picked || words !== null) say("picked: a pick lost");
      if (at) reached.add("picked over date words");
    } else if (at === null || at.isKept) {
      if (words !== null) say("kept: words that are text are read as a date");
      if (due !== undefined) say("default: a date nobody gave");
      if (at) reached.add("kept words at the end");
      if (at && at.ids.join() === firstOfTwo) {
        reached.add("back to the first of two kept");
      }
    } else {
      if (words !== at.words || due !== at.due) {
        say(`offered: ${JSON.stringify(at.words)} is not read as a date`);
      }
      if (kept.some((k) => k.words === at.words)) {
        reached.add("same words typed again");
      }
      if (emptiedWith.includes(at.words)) reached.add("same words in a new line");
    }
    if (due !== undefined && todoOf(line.trim())) reached.add("marker dated");
  };

  for (const step of steps) {
    if (step.t === "type") edit(step.at, step.over, step.text);
    else if (step.t === "append") edit(chars.length, 0, step.text);
    else if (step.t === "clear") edit(0, chars.length, "");
    else if (step.t === "backspace") {
      const count = Math.min(step.count, chars.length);
      edit(chars.length - count, count, "");
    } else if (step.t === "unword") {
      const left = textOf().replace(/\s*\S*\s*$/, "").length;
      edit(left, chars.length - left, "");
    } else if (step.t === "pick") {
      picked = step.due;
      draft = { ...draft, picked };
    } else if (step.t === "enter") {
      const blank = textOf().trim() === "";
      const { text, due } = machine.readDraft(draft, TODAY);
      const sent: string[] = [];
      draft = machine.submitDraft(draft, TODAY, (...asked) => {
        sent.push(JSON.stringify(asked));
        return step.ok;
      });
      const want = blank ? [] : [JSON.stringify([text, due])];
      if (sent.join() !== want.join()) {
        problems.push(`sent: ${sent.join()}, not ${want.join()}`);
      }
      if (!blank && step.ok) {
        if (kept.length > 0) reached.add("added with words kept");
        if (picked !== undefined) reached.add("added with a pick");
        chars = [];
        kept = [];
        picked = undefined;
      } else if (!blank) {
        if (kept.length > 0) reached.add("refused with words kept");
        if (picked !== undefined) reached.add("refused with a pick");
      }
      if (draft.line !== textOf()) {
        problems.push(`line: ${JSON.stringify(draft.line)} after Enter, not ${
          JSON.stringify(textOf())}`);
      }
    } else {
      const at = ending();
      // Without words read as a date there is no × to press.
      if (at === null || at.isKept || picked !== undefined) continue;
      kept.push(at);
      if (kept.length > 1) firstOfTwo = kept[0].ids.join();
      draft = machine.keepWords(draft, TODAY);
    }
    judge();
    if (problems.length > 0) break;
  }
  return { problems, reached };
}
