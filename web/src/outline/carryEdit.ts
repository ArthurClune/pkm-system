// pattern: Functional Core
// An edit of a text, made again on what the text has become since: what an
// undo or redo does to a block that something else has changed.
//
// It goes by whole words. By letters, two changes to one word would give a
// word that nobody wrote ("cut" back to "cat" in a text that now has "but").
// A link counts as one word, or it could come to name a page that nobody
// named.

/** The edit made on the text as it is. */
export interface CarriedEdit {
  text: string;
  /** Where the caret goes that was at `offset` in the edit's own text. */
  at(offset: number): number;
}

/** Words [start, end) of the old text became words [toStart, toEnd). */
interface Change {
  start: number;
  end: number;
  toStart: number;
  toEnd: number;
}

/** A link is one word, with a link inside it too. */
const WORDS =
  /\[\[(?:[^[\]\n]|\[\[[^[\]\n]*\]\])*\]\]|\s+|[{}|]+|[^\s{}|[]+|\[/g;

const wordsOf = (text: string): string[] => text.match(WORDS) ?? [];

/** Past this the words between the first and last change count as one
 * change: comparing them takes the product of the two lengths. */
const MAX_COMPARED = 1_000_000;

/** What a word that both texts have counts for, where a space is 1. By the
 * spaces, "milk now" could be "oat milk" with both of its words changed. */
const WORD = 2_048;

/** At [i * (b.length + 1) + j], the most that `a` from i and `b` from j share,
 * in order, where a word counts for `wordCounts`. */
function sharedFrom(a: readonly string[], b: readonly string[],
                    wordCounts: number): Uint32Array {
  const row = b.length + 1;
  const shared = new Uint32Array((a.length + 1) * row);
  for (let i = a.length - 1; i >= 0; i--) {
    const counts = a[i].trim() === "" ? 1 : wordCounts;
    for (let j = b.length - 1; j >= 0; j--) {
      shared[i * row + j] = a[i] === b[j]
        ? shared[(i + 1) * row + j + 1] + counts
        : Math.max(shared[(i + 1) * row + j], shared[i * row + j + 1]);
    }
  }
  return shared;
}

/** What became in `b` of the word at `i` of `a`. It is in doubt when it may be
 * in two places, or in one or changed, with `b` as near to `a` either way. */
function fateIn(a: readonly string[], b: readonly string[],
): (i: number) => "kept" | "changed" | "in doubt" {
  const [n, m] = [a.length, b.length];
  // A space counts as much as a word here, which finds more to doubt.
  const after = sharedFrom(a, b, 1);
  const before = sharedFrom([...a].reverse(), [...b].reverse(), 1);
  // The most they share before `i` and `j`, and after `i` from `next` on.
  const shared = (i: number, j: number, next: number) =>
    before[(n - i) * (m + 1) + m - j] + after[(i + 1) * (m + 1) + next];
  return (i) => {
    let [places, mayBeChanged] = [0, false];
    for (let j = 0; j <= m; j++) {
      if (shared(i, j, j) === after[0]) mayBeChanged = true;
      if (a[i] === b[j] && shared(i, j, j + 1) + 1 === after[0]) places++;
    }
    if (places === 0) return "changed";
    return places === 1 && !mayBeChanged ? "kept" : "in doubt";
  };
}

/** What turns `a` into `b`. Where that can be told in two ways, as when one
 * of two equal words went, it is the later one. */
function changesOf(a: readonly string[], b: readonly string[]): Change[] {
  let head = 0;
  const shorter = Math.min(a.length, b.length);
  while (head < shorter && a[head] === b[head]) head++;
  // Only for size: it could take the earlier of two equal words from the end.
  const long = (a.length - head) * (b.length - head) > MAX_COMPARED;
  let tail = 0;
  while (long && tail < shorter - head
         && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++;
  const [n, m] = [a.length - head - tail, b.length - head - tail];
  if (n === 0 && m === 0) return [];
  if (n * m > MAX_COMPARED) {
    return [{ start: head, end: head + n, toStart: head, toEnd: head + m }];
  }
  const row = m + 1;
  const common = sharedFrom(a.slice(head, head + n), b.slice(head, head + m),
                            WORD);
  const changes: Change[] = [];
  let [i, j] = [0, 0];
  while (i < n || j < m) {
    const [start, toStart] = [i, j];
    while ((i < n || j < m)
           && !(i < n && j < m && a[head + i] === b[head + j])) {
      if (j === m || (i < n
          && common[(i + 1) * row + j] >= common[i * row + j + 1])) i++;
      else j++;
    }
    if (i > start || j > toStart) {
      changes.push({ start: head + start, end: head + i,
                     toStart: head + toStart, toEnd: head + j });
    }
    while (i < n && j < m && a[head + i] === b[head + j]) { i++; j++; }
  }
  return changes;
}

/** The same, telling it the other way: the earlier of two equal words. */
function changesFromEnd(a: readonly string[], b: readonly string[]): Change[] {
  return changesOf([...a].reverse(), [...b].reverse()).map((c) => ({
    start: a.length - c.end, end: a.length - c.start,
    toStart: b.length - c.toEnd, toEnd: b.length - c.toStart,
  })).reverse();
}

const isWord = (word: string | undefined): boolean =>
  word !== undefined && word.trim() !== "";

/** What a change put in, in the text it leads to. */
const wordsIn = (to: readonly string[], change: Change): string =>
  to.slice(change.toStart, change.toEnd).join("");

const toSameWords = (x: Change, y: Change): boolean =>
  x.start < y.end && y.start < x.end;

/** Both put words in at one place, where nothing says which come first. */
const atSamePlace = (x: Change, y: Change): boolean =>
  x.start === x.end && y.start === y.end && x.start === y.start;

/** The stretches of old words, by how many words are before their ends, for
 * which `changes` put in more words than they take. */
function growths(old: readonly string[], to: readonly string[],
                 changes: readonly Change[]): { from: number; until: number }[] {
  const words = (t: readonly string[]) => t.filter(isWord).length;
  const spans: { from: number; until: number; grows: number }[] = [];
  for (const c of changes) {
    const from = words(old.slice(0, c.start));
    const taken = words(old.slice(c.start, c.end));
    const grows = words(to.slice(c.toStart, c.toEnd)) - taken;
    const last = spans.at(-1);
    // Only a space between them is one change of the words.
    if (last?.until === from) {
      last.until += taken;
      last.grows += grows;
    } else spans.push({ from, until: from + taken, grows });
  }
  return spans.filter((span) => span.grows > 0);
}

const some = (mine: readonly Change[], others: readonly Change[],
              test: (x: Change, y: Change) => boolean): boolean =>
  mine.some((x) => others.some((y) => test(x, y)));

/** `live` with what turns `from` into `to` done to it, and everything else in
 * it left alone. Null when words of it that this would change are not as in
 * `from` any more. */
export function carryEdit(
  from: string, to: string, live: string,
): CarriedEdit | null {
  if (live === from || live === to) return { text: to, at: (o) => o };
  const [old, own, now] = [from, to, live].map(wordsOf);
  const alike = (x: Change, y: Change) => x.start === y.start
    && x.end === y.end && wordsIn(own, x) === wordsIn(now, y);
  const mine = [changesOf(old, own), changesFromEnd(old, own)];
  const others = [changesOf(old, now), changesFromEnd(old, now)];
  const readings = mine.flatMap((m) => others.map((o): Reading => {
    // One that both made is made once.
    const rest = o.filter((y) => !m.some((x) => alike(x, y)));
    return { m, rest, onlyMine: m.filter((x) => !o.some((y) => alike(x, y))) };
  }));
  const both = readings.flatMap(({ m, onlyMine }) =>
    m.filter((x) => !onlyMine.includes(x)));
  // A word that both took out, and that one of them put in elsewhere, moved.
  const putIn = new Set(readings.flatMap(({ onlyMine, rest }) => [
    ...onlyMine.flatMap((x) => own.slice(x.toStart, x.toEnd)),
    ...rest.flatMap((y) => now.slice(y.toStart, y.toEnd))]));
  const isMoved = both.some((x) => old.slice(x.start, x.end).some((word) =>
    isWord(word) && putIn.has(word)));
  // Where both put words in at one gap between two words, nothing says which
  // come first: the space there may be the one before them or after.
  const last = old.filter(isWord).length - 1;
  const sameGap = ({ onlyMine, rest }: Reading) =>
    growths(old, own, onlyMine).some((x) => growths(old, now, rest).some((y) =>
      Math.max(x.from, y.from, 1) <= Math.min(x.until, y.until, last)));
  if (isMoved
      || readings.some((r) => some(r.m, r.rest, atSamePlace) || sameGap(r))
      || disputed(old, now, readings.flatMap((r) => r.onlyMine), both)
      || disputed(old, own, readings.flatMap((r) => r.rest), both)) return null;
  const apart = readings.filter(({ m, rest }) => !some(m, rest, toSameWords))
    .map((reading) => merged(old, own, now, reading));
  // Told in two ways, it must come to one text, or this would be a guess.
  return apart.length > 0 && apart.every((c) => c?.text === apart[0]?.text)
    ? apart[0] : null;
}

/** Whether `b` does not clearly have the words that `changes` are to, or it is
 * in doubt where it has the words beside them, and so where they are. `both`
 * are to words that `b` changed too, if that is not in doubt. */
function disputed(a: readonly string[], b: readonly string[],
                  changes: readonly Change[],
                  both: readonly Change[]): boolean {
  if (a.length * b.length > MAX_COMPARED) return false;
  const fate = fateIn(a, b);
  const places = a.map((_, i) => i).filter((i) => isWord(a[i]));
  const inIt = (x: Change) => places.filter((i) => i >= x.start && i < x.end);
  return changes.some((x) => {
    const beside = [places.filter((i) => i < x.start).at(-1),
                    places.find((i) => i >= x.end)];
    return inIt(x).some((i) => fate(i) !== "kept")
      || beside.some((i) => i !== undefined && fate(i) === "in doubt");
  }) || both.some((x) => inIt(x).some((i) => fate(i) === "in doubt"));
}

/** One way to tell the two changes apart: `m` is what the edit did, and
 * `rest` what the other did that it did not do too. */
interface Reading {
  m: readonly Change[];
  rest: readonly Change[];
  onlyMine: readonly Change[];
}

/** A word of the merged text, with where `own` and `now` have it. */
interface Placed { word: string; inOwn: number | null; inNow: number | null }

/** With a letter or digit: what a mark beside it may be close to. */
const isName = (word: string | undefined): boolean =>
  word !== undefined && /[\p{L}\p{N}]/u.test(word);

/** Whether two words touch where neither text had one of them touch another:
 * the space between them went, and a word that needs it came. A comma that a
 * word touched is no reason for the next word to touch it. */
function runTogether(all: readonly Placed[], own: readonly string[],
                     now: readonly string[]): boolean {
  const touches = ({ inOwn, inNow }: Placed, side: 1 | -1,
                   other: Placed): boolean => {
    const like = isName(other.word) ? isName : isWord;
    return (inOwn !== null && like(own[inOwn + side]))
      || (inNow !== null && like(now[inNow + side]));
  };
  return all.some((right, i) => {
    const left = all[i - 1];
    return left && isWord(left.word) && isWord(right.word)
      && !touches(left, 1, right) && !touches(right, -1, left);
  });
}

/** Null when it would run two words together. */
function merged(old: readonly string[], own: readonly string[],
                now: readonly string[],
                { m, rest, onlyMine }: Reading): CarriedEdit | null {
  const all: Placed[] = [];
  let [at, ownAt, nowAt] = [0, 0, 0];
  const keep = (end: number) => {
    for (; at < end; at++) {
      all.push({ word: old[at], inOwn: ownAt++, inNow: nowAt++ });
    }
  };
  const changes = [
    ...m.map((change) => ({ change, from: own, isMine: true })),
    ...rest.map((change) => ({ change, from: now, isMine: false })),
  // Words put in where a changed stretch starts come before it.
  ].sort((x, y) => x.change.start - y.change.start
    || x.change.end - y.change.end);
  for (const { change, from, isMine } of changes) {
    keep(change.start);
    const inBoth = isMine && !onlyMine.includes(change);
    for (const word of from.slice(change.toStart, change.toEnd)) {
      all.push({ word, inOwn: isMine ? ownAt++ : null,
                 inNow: !isMine || inBoth ? nowAt++ : null });
    }
    at = change.end;
    // The other text has the old words here.
    if (!isMine) ownAt += change.end - change.start;
    else if (!inBoth) nowAt += change.end - change.start;
  }
  keep(old.length);
  if (runTogether(all, own, now)) return null;
  const text = all.map(({ word }) => word).join("");
  return { text, at: caretIn(all, own, text.length) };
}

/** Where in the merged text a caret goes that was at an offset in `own`: to
 * the same place in the same word, or else before the next one that is
 * there. */
function caretIn(all: readonly Placed[], own: readonly string[],
                 end: number): (offset: number) => number {
  const starts: number[] = [];
  let sum = 0;
  for (const word of own) {
    starts.push(sum);
    sum += word.length;
  }
  const kept: { from: number; at: number; length: number }[] = [];
  let at = 0;
  for (const { word, inOwn } of all) {
    if (inOwn !== null) kept.push({ from: starts[inOwn], at, length: word.length });
    at += word.length;
  }
  return (offset) => {
    const s = kept.find((x) => offset <= x.from + x.length);
    return s ? s.at + Math.max(0, offset - s.from) : end;
  };
}
