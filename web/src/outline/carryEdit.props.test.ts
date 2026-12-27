import * as fc from "fast-check";
import { expect, it } from "vitest";
import { carryEdit } from "./carryEdit";

const text = fc.array(
  fc.constantFrom("a", "b", "c", "[[x y]]", "{{TODO}}", "", "\u{1F600}"),
  { maxLength: 7 }).map((words) => words.join(" "));

it("two changes to a text come to one text, whichever is carried", async () => {
  await fc.assert(fc.property(text, text, text, (from, mine, other) => {
    const [a, b] = [carryEdit(from, mine, other), carryEdit(from, other, mine)];
    if (mine === from || other === from || mine === other) return;
    expect(a?.text).toBe(b?.text);
  }), { numRuns: 5_000 });
});

it("an edit of a text that nothing else changed is made exactly", async () => {
  await fc.assert(fc.property(text, text, (from, to) => {
    expect(carryEdit(from, to, from)?.text).toBe(to);
  }));
});

it("a caret stays in the text, and in order with the others", async () => {
  await fc.assert(fc.property(text, text, text, (from, to, live) => {
    const carried = carryEdit(from, to, live);
    if (!carried) return;
    const at = Array.from({ length: to.length + 1 }, (_, i) => carried.at(i));
    expect(at).toEqual([...at].sort((x, y) => x - y));
    expect(at.every((o) => o >= 0 && o <= carried.text.length)).toBe(true);
  }), { numRuns: 5_000 });
});

/** Words [start, end) of a text gave way to `put`. */
interface Hunk { start: number; end: number; put: string }

const isSpace = (word: string) => word.trim() === "";

/** Every way to tell `b` as `a` changed that keeps as many words as can be
 * kept, and then as many spaces. */
function tellings(a: string[], b: string[]): Hunk[][] {
  const most = (i: number, j: number): number =>
    i === a.length || j === b.length ? 0
      : Math.max(most(i + 1, j), most(i, j + 1),
                 a[i] === b[j] ? counts(i) + most(i + 1, j + 1) : 0);
  const counts = (i: number) => isSpace(a[i]) ? 1 : 100;
  const found = new Map<string, Hunk[]>();
  const tell = (i: number, j: number, kept: [number, number][]) => {
    if (most(i, j) === 0) {
      let [start, from] = [0, 0];
      const hunks: Hunk[] = [];
      for (const [end, to] of [...kept, [a.length, b.length]]) {
        if (end > start || to > from) {
          hunks.push({ start, end, put: b.slice(from, to).join("") });
        }
        [start, from] = [end + 1, to + 1];
      }
      found.set(JSON.stringify(hunks), hunks);
      return;
    }
    if (a[i] === b[j] && counts(i) + most(i + 1, j + 1) === most(i, j)) {
      tell(i + 1, j + 1, [...kept, [i, j]]);
    }
    if (most(i + 1, j) === most(i, j)) tell(i + 1, j, kept);
    if (most(i, j + 1) === most(i, j)) tell(i, j + 1, kept);
  };
  tell(0, 0, []);
  return [...found.values()];
}

/** Both made, or null where they are to the same words or the same place. */
function both(old: string[], mine: Hunk[], other: Hunk[]): string | null {
  const rest = other.filter((y) => !mine.some((x) =>
    x.start === y.start && x.end === y.end && x.put === y.put));
  if (mine.some((x) => rest.some((y) => (x.start < y.end && y.start < x.end)
      || (x.start === x.end && y.start === y.end && x.start === y.start)))) {
    return null;
  }
  let [text, at] = ["", 0];
  for (const h of [...mine, ...rest]
    .sort((x, y) => x.start - y.start || x.end - y.end)) {
    text += old.slice(at, h.start).join("") + h.put;
    at = h.end;
  }
  return text + old.slice(at).join("");
}

const fewWords = fc.array(fc.constantFrom("a", "b", "c", "d"),
                          { minLength: 1, maxLength: 4 })
  .map((words) => words.join(" "));

it("with a word there twice, it is made only where it can be told", async () => {
  await fc.assert(fc.property(fewWords, fewWords, fewWords, (from, to, live) => {
    if (from === to || from === live || to === live) return;
    const [old, own, now] = [from, to, live].map((t) => t.match(/\s+|\S+/g)!);
    const texts = new Set(tellings(old, own).flatMap((mine) =>
      tellings(old, now).map((other) => both(old, mine, other))));
    texts.delete(null);
    const carried = carryEdit(from, to, live);
    if (carried) expect([...texts]).toEqual([carried.text]);
  }), { numRuns: 5_000 });
});

// A capital starts each word, so where one ends shows with no space after it.
const NAMES = ["Ab", "Cd", "Ef", "Gh", "[[Ij]]", "[[Kl [[Mn]]]]"] as const;
/** A text as its words, each with what comes after it. */
type Pieces = readonly (readonly [string, string])[];

const after = fc.constantFrom("", " ", " ", " ", "  ", ", ", "\n");
const pieces: fc.Arbitrary<Pieces> = fc.shuffledSubarray([...NAMES],
  { minLength: 1, maxLength: 5 }).chain((words) =>
  fc.tuple(...words.map((word) => fc.tuple(fc.constant(word), after))));

/** One change of a text, `made` telling its new words from the other's. */
const editArb = (made: string) => fc.record({
  at: fc.nat({ max: 5 }), put: after,
  how: fc.constantFrom("swap", "add", "remove", "space"),
}).map(({ at, put, how }) => (text: Pieces): Pieces => {
  if (at >= text.length) return [...text, [made, put]];
  const [word, then] = text[at];
  const here: Pieces = how === "swap" ? [[made, then]]
    : how === "add" ? [[word, then], [made, put]]
      : how === "space" ? [[word, put]] : [];
  return [...text.slice(0, at), ...here, ...text.slice(at + 1)];
});
const editsArb = (names: readonly [string, string]) =>
  fc.tuple(editArb(names[0]), fc.option(editArb(names[1])))
    .map(([one, two]) => (text: Pieces) => two ? two(one(text)) : one(text));

/** The pairs of words that touch in a text. */
const touching = (text: string): [string, string][] => {
  const runs = text.split(/[\s,]+/).map((run) =>
    run.match(/\[\[Kl \[\[Mn\]\]\]\]|\[\[[A-Z][a-z]\]\]|[A-Z][a-z]/g) ?? []);
  return runs.flatMap((run) =>
    run.slice(1).map((right, i): [string, string] => [run[i], right]));
};

it("no two words run together that both texts had apart", async () => {
  await fc.assert(fc.property(pieces, editsArb(["Op", "Qr"]),
    editsArb(["St", "Uv"]), (base, mine, other) => {
      const [from, to, live] = [base, mine(base), other(base)]
        .map((text) => text.map((piece) => piece.join("")).join(""));
      const carried = carryEdit(from, to, live);
      if (!carried || live === from || live === to) return;
      const had = [...touching(to), ...touching(live)];
      const joined = touching(carried.text).filter(([left, right]) =>
        !had.some(([l]) => l === left) && !had.some(([, r]) => r === right));
      expect(joined).toEqual([]);
    }), { numRuns: 5_000 });
});
