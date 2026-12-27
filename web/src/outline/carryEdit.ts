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

const WORDS = /\[\[[^[\]\n]*\]\]|\s+|[{}|]+|[^\s{}|[]+|\[/g;

const wordsOf = (text: string): string[] => text.match(WORDS) ?? [];

/** Past this the words between the first and last change count as one
 * change: comparing them takes the product of the two lengths. */
const MAX_COMPARED = 1_000_000;

/** What turns `a` into `b`. Where that can be told in two ways, as when one
 * of two equal words went, it is the later one. */
function changesOf(a: readonly string[], b: readonly string[]): Change[] {
  let head = 0;
  const shorter = Math.min(a.length, b.length);
  while (head < shorter && a[head] === b[head]) head++;
  let tail = 0;
  while (tail < shorter - head
         && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++;
  const [n, m] = [a.length - head - tail, b.length - head - tail];
  if (n === 0 && m === 0) return [];
  if (n * m > MAX_COMPARED) {
    return [{ start: head, end: head + n, toStart: head, toEnd: head + m }];
  }
  // common[i][j]: the most words that a from i and b from j share, in order.
  const row = m + 1;
  const common = new Uint32Array((n + 1) * row);
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      common[i * row + j] = a[head + i] === b[head + j]
        ? common[(i + 1) * row + j + 1] + 1
        : Math.max(common[(i + 1) * row + j], common[i * row + j + 1]);
    }
  }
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

/** What a change put in, in the text it leads to. */
const wordsIn = (to: readonly string[], change: Change): string =>
  to.slice(change.toStart, change.toEnd).join("");

const toSameWords = (x: Change, y: Change): boolean =>
  x.start < y.end && y.start < x.end;

/** Both put words in at one place, where nothing says which come first. */
const atSamePlace = (x: Change, y: Change): boolean =>
  x.start === x.end && y.start === y.end && x.start === y.start;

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
  // One that something else has made too is made once.
  const unlike = (mine: Change[], others: Change[]) => others.filter((y) =>
    !mine.some((x) => x.start === y.start && x.end === y.end
      && wordsIn(own, x) === wordsIn(now, y)));
  const mine = [changesOf(old, own), changesFromEnd(old, own)];
  const others = [changesOf(old, now), changesFromEnd(old, now)];
  if (mine.some((m, i) =>
    some(m, unlike(m, others[i]), atSamePlace))) return null;
  const apart = mine.flatMap((m) => others.flatMap((o) => {
    const rest = unlike(m, o);
    return some(m, rest, toSameWords) || some(m, rest, atSamePlace) ? []
      : [merged(old, own, now, m, rest)];
  }));
  // Told in two ways, it must come to one text, or this would be a guess.
  return apart.length > 0 && apart.every((c) => c.text === apart[0].text)
    ? apart[0] : null;
}

function merged(
  old: readonly string[], own: readonly string[], now: readonly string[],
  mine: readonly Change[], others: readonly Change[],
): CarriedEdit {
  let text = "";
  // Where each stretch that `own` has too begins, in it and in `text`.
  const stretches: { from: number; at: number; length: number }[] = [];
  let ownAt = 0;
  const add = (words: readonly string[], inOwn: boolean) => {
    const more = words.join("");
    if (inOwn) {
      stretches.push({ from: ownAt, at: text.length, length: more.length });
      ownAt += more.length;
    }
    text += more;
  };
  const all = [
    ...mine.map((change) => ({ change, isMine: true })),
    ...others.map((change) => ({ change, isMine: false })),
  // Words put in where a changed stretch starts come before it.
  ].sort((x, y) => x.change.start - y.change.start
    || x.change.end - y.change.end);
  let at = 0;
  for (const { change, isMine } of all) {
    add(old.slice(at, change.start), true);
    if (isMine) add(own.slice(change.toStart, change.toEnd), true);
    else {
      add(now.slice(change.toStart, change.toEnd), false);
      // `own` has the old words here.
      ownAt += old.slice(change.start, change.end).join("").length;
    }
    at = change.end;
  }
  add(old.slice(at), true);
  return {
    text,
    at: (offset) => {
      const s = stretches.find((x) => offset <= x.from + x.length);
      return s ? s.at + Math.max(0, offset - s.from) : text.length;
    },
  };
}
