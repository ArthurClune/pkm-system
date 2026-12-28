// pattern: Functional Core
// The model of an undone or redone edit in a page that has changed since,
// written from contracts/frontend-editor.md § The undo history. A block's text
// is a list of words, and an edit swaps, adds or cuts one. No word but a
// repeated one is ever used twice, so a word says by itself what became of it.
//
// A word that is there still must be changed back, whatever became of those
// beside it. Only where the text may not tell what happened may the replay also
// do nothing. Where a word is there twice it is held only to losing no word and
// bringing back none that the edit did not take:
// outline/carryEdit.props.test.ts has the rest of that case.
//
// A replay changes what is left to do: the one that reverses it gives back the
// very texts and blocks that it found, and is judged on those (asReplayed).
//
// A step can also make a block under another, or delete one with all that is
// under it. A replay that deletes is held to one thing more: another device's
// word that it takes out is kept by the server, and this tab's own never is.

export type Kind = "undo" | "redo";

/** A block, in the order of the keys. Only those at the top are moved. */
export interface Row {
  readonly id: number;
  /** The block it is under; none for one at the top. */
  readonly under?: number;
  readonly key: number;
  readonly text: string;
  /** Another device moved it, with all under it, to another page. */
  readonly away?: boolean;
}
export type Page = readonly Row[];

export const wordsOf = (text: string): string[] =>
  text.split(/\s+/).filter(Boolean);

export const repeatsIn = (text: string): string[] =>
  wordsOf(text).filter((word, i, words) => words.indexOf(word) < i);

export const textOf = (page: Page, id: number): string =>
  page.find((row) => row.id === id)?.text ?? "";

export const withText = (page: Page, id: number, text: string): Page =>
  page.map((row) => (row.id === id ? { ...row, text } : row));

const atTop = (row: Row): boolean => row.under === undefined && !row.away;

export const orderOf = (page: Page): number[] =>
  page.filter(atTop).map((row) => row.id);

/** A block with all that is under it. */
export function subtreeOf(page: Page, id: number): Page {
  const row = page.find((r) => r.id === id);
  if (row === undefined) return [];
  return [row, ...page.filter((r) => r.under === id)
    .flatMap((r) => subtreeOf(page, r.id))];
}

export function withoutSubtree(page: Page, id: number): Page {
  const gone = new Set(subtreeOf(page, id));
  return page.filter((row) => !gone.has(row));
}

/** The rows of the page itself. */
export const here = (page: Page): Page =>
  page.filter((row) => row.away)
    .reduce((rest, row) => withoutSubtree(rest, row.id), page);

export const withAway = (page: Page, id: number): Page =>
  page.map((row) => (row.id === id ? { ...row, under: undefined, away: true }
    : row));

/** Nothing is made of a block that is there, or under one that is not. */
export const withBlock = (page: Page, row: Row): Page =>
  page.some((r) => r.id === row.id)
    || (row.under !== undefined && !page.some((r) => r.id === row.under))
    ? page : [...page, row];

/** The page once the server moves a block to `key`: every other at or past it
 * goes one further. */
export const withPlace = (page: Page, id: number, key: number): Page =>
  page.map((row) => (row.id === id ? { ...row, key }
    : atTop(row) && row.key >= key ? { ...row, key: row.key + 1 } : row))
    .sort((a, b) => a.key - b.key);

/** The key that puts a block in front of `before`, or last. */
export function keyFor(page: Page, id: number, before: number | null): number {
  const others = page.filter((row) => atTop(row) && row.id !== id);
  return others.find((row) => row.id === before)?.key
    ?? (others.at(-1)?.key ?? -1) + 1;
}

/** The order with a block in front of `before`, or last. */
export function orderWith(order: readonly number[], id: number,
                          before: number | null): number[] {
  const others = order.filter((other) => other !== id);
  const at = before === null ? others.length : others.indexOf(before);
  return [...others.slice(0, at), id, ...others.slice(at)];
}

/** What an edit did to one word, and the words on either side of it. */
export interface Part {
  readonly block: number;
  readonly how: "swap" | "add" | "cut";
  /** Null for a word that was added. */
  readonly from: string | null;
  /** Null for a word that was cut. Both are when a replay found nothing of the
   * part to do, and so left nothing to reverse. */
  readonly to: string | null;
  readonly left: readonly string[];
  readonly right: readonly string[];
}

export type How = Part["how"] | "repeat";

/** One word of a text edited: the words then, and what was done. */
export function editWords(words: readonly string[], block: number, how: How,
                          at: number, name: string): [string[], Part] {
  if (how === "add" || how === "repeat" || words.length === 0) {
    const i = at % (words.length + 1);
    const word = how === "repeat" && words.length > 0
      ? words[(at * 3 + 1) % words.length] : name;
    const [left, right] = [words.slice(0, i), words.slice(i)];
    return [[...left, word, ...right],
            { block, how: "add", from: null, to: word, left, right }];
  }
  const i = at % words.length;
  const [left, right] = [words.slice(0, i), words.slice(i + 1)];
  return how === "swap"
    ? [[...left, name, ...right],
       { block, how, from: words[i], to: name, left, right }]
    : [[...left, ...right],
       { block, how, from: words[i], to: null, left, right }];
}

export interface TextEdit {
  readonly parts: readonly Part[];
  /** The page before the edit and after it, or on either side of the last
   * replay. */
  readonly before: Page;
  readonly after: Page;
  /** The blocks for which that replay left it in doubt what its parts did. */
  readonly unclear?: ReadonlySet<number>;
}
export interface MoveEdit {
  readonly moved: number;
  /** The block it was in front of, and the one it was put in front of. */
  readonly wasBefore: number | null;
  readonly putBefore: number | null;
}

/** A step that made a block, with what an undo took out with it. */
export interface MakeEdit { readonly makes: Page }
/** A step that deleted a block, and all the rows that it took, itself first. */
export interface RemoveEdit { readonly removes: Page }
export type AnyEdit = TextEdit | MoveEdit | MakeEdit | RemoveEdit;

/** The rows that a replay of the edit deletes, or puts back, if any. */
export function takesOut(edit: AnyEdit, kind: Kind): number | null {
  if ("makes" in edit) return kind === "undo" ? edit.makes[0].id : null;
  if ("removes" in edit) return kind === "redo" ? edit.removes[0].id : null;
  return null;
}
export function putsBack(edit: AnyEdit, kind: Kind): Page | null {
  if ("makes" in edit) return kind === "redo" ? edit.makes : null;
  if ("removes" in edit) return kind === "undo" ? edit.removes : null;
  return null;
}

/** Whether the server must keep a copy of the rows that a replay takes out of
 * what it has. `theirs` is each word that another device wrote and that no
 * copy has yet. `touched` is each block that one changed since the step left
 * it: a word cut or written twice loses nothing, and there a copy may or may
 * not be kept. */
export function copyOf(edit: AnyEdit, rows: Page, theirs: ReadonlySet<string>,
                       touched: ReadonlySet<number>): "must" | "never" | "may" {
  const taken = "removes" in edit ? edit.removes : [];
  const known = new Set(taken.flatMap((row) => wordsOf(row.text)));
  if (rows.some((row) => wordsOf(row.text).some(
    (word) => theirs.has(word) && !known.has(word)))) return "must";
  return rows.some((row) => touched.has(row.id)) ? "may" : "never";
}

/** Whether the server must keep a copy of `live`, the text that a replay's
 * writes make into `left`. `madeOn` is the text they go by. */
export function copyOfText(live: string, left: string, madeOn: string,
                           theirs: ReadonlySet<string>):
    "must" | "never" | "may" {
  if (live === madeOn) return "never";
  const [kept, known] = [left, madeOn].map(wordsOf);
  return wordsOf(live).some((word) => theirs.has(word)
    && !kept.includes(word) && !known.includes(word)) ? "must" : "may";
}

/** What may become of a text, null where that is any that `lossOf` allows. */
interface Answers {
  readonly texts: readonly (readonly string[])[] | null;
  /** It may be told as changed again since. */
  readonly mayStop: boolean;
}

const clearly = (texts: readonly (readonly string[])[]): Answers =>
  ({ texts, mayStop: texts.length === 0 });

/** Whether words went on one side of a word that is still there and came on
 * the other: another word can then be where it was. The word is the one at
 * `at` in `had`. */
function shifted(words: readonly string[], had: readonly string[],
                 at: number): boolean {
  const i = at < 0 || at >= had.length ? -1 : words.indexOf(had[at]);
  if (i < 0) return false;
  const lacks = (some: readonly string[], all: readonly string[]) =>
    some.some((word) => !all.includes(word));
  const [left, right] = [had.slice(0, at), had.slice(at + 1)];
  const [before, after] = [words.slice(0, i), words.slice(i + 1)];
  return (lacks(left, before) && lacks(after, right))
    || (lacks(before, left) && lacks(right, after));
}

/** Whether nothing says where the part's word goes: which come first, it or
 * what is there now, or where the word beside it is. */
function gapInDoubt(words: readonly string[], { left, right }: Part): boolean {
  const near = left.map((word) => words.includes(word)).lastIndexOf(true);
  const next = right.findIndex((word) => words.includes(word));
  const [goneLeft, goneRight] =
    [left.length - 1 - near, next < 0 ? right.length : next];
  const from = near < 0 ? -1 : words.indexOf(left[near]);
  const until = next < 0 ? words.length : words.indexOf(right[next]);
  return until - from - 1 > goneLeft + goneRight
    || (goneLeft > 0 && goneRight > 0)
    || [left.length - 1, left.length].some((at) =>
      shifted(words, [...left, ...right], at));
}

/** One part made on `words`; no texts where its word was changed again. */
function partOn(words: readonly string[], part: Part, kind: Kind): Answers {
  const [takes, gives] = kind === "undo" ? [part.to, part.from]
    : [part.from, part.to];
  if (takes === null) {
    if (gives === null) return clearly([words]);
    const word = gives;
    // Nothing tells whether it is the one that the edit cut, as when that
    // write was refused, or one that would now be there twice.
    if (words.includes(word)) return { texts: null, mayStop: true };
    const gaps = Array.from({ length: words.length + 1 }, (_, i) => i);
    const between = gaps.filter((i) => words.every((w, j) =>
      (!part.left.includes(w) || j < i) && (!part.right.includes(w) || j >= i)));
    // Undone beside another change, the words around it can come back in
    // another order. It then goes beside one that it was beside.
    const beside = gaps.filter((i) =>
      (i > 0 && words[i - 1] === part.left.at(-1))
      || (i < words.length && words[i] === part.right[0]));
    const places = between.length > 0 ? between : beside;
    return {
      texts: places.map((i) => [...words.slice(0, i), word, ...words.slice(i)]),
      mayStop: between.length === 0 || gapInDoubt(words, part),
    };
  }
  const i = words.indexOf(takes);
  if (i >= 0 && gives !== null && words.includes(gives)) {
    return { texts: null, mayStop: true };
  }
  if (i < 0) {
    if (gives === null) return { texts: [words], mayStop: true };
    const j = words.indexOf(gives);
    // Told or not, the text is the same.
    return j < 0 ? clearly([]) : { texts: [words], mayStop:
      words[j - 1] !== part.left.at(-1) || words[j + 1] !== part.right[0] };
  }
  const had = [...part.left, takes, ...part.right];
  const at = part.left.length;
  return {
    texts: [[...words.slice(0, i), ...(gives === null ? [] : [gives]),
             ...words.slice(i + 1)]],
    // The one space that is left is both that it goes with and that the words
    // beside it went with.
    mayStop: (words.length === 1 && gives === null)
      || [at - 1, at, at + 1].some((n) => shifted(words, had, n)),
  };
}

/** The words that were ever in a text twice. One of the two may have gone, and
 * nothing tells which. */
export type Repeated = ReadonlySet<string>;

/** What a replay of the edit may make of `live`, the text of a block now. */
function answersFor(edit: TextEdit, kind: Kind, block: number, live: string,
                    repeated: Repeated): Answers {
  const [was, goal] = [edit.after, edit.before].map((p) => textOf(p, block));
  const [now, then] = kind === "undo" ? [was, goal] : [goal, was];
  const parts = edit.parts.filter((p) => p.block === block);
  if (live === now) return clearly([wordsOf(then)]);
  if (live === then) return clearly([wordsOf(then)]);
  if (edit.unclear?.has(block)) return { texts: null, mayStop: true };
  if ([live, now, then].some((t) => wordsOf(t).some((w) => repeated.has(w)))) {
    return { texts: null, mayStop: true };
  }
  if (kind === "undo") parts.reverse();
  let texts: readonly (readonly string[])[] = [wordsOf(live)];
  // Cuts on both sides of a space can leave two of them, or one at an end.
  // Where that went since, the space may count as one the edit's word had.
  let mayStop = [live, now, then].some((t) => t !== wordsOf(t).join(" "));
  for (const part of parts) {
    const each = texts.map((words) => partOn(words, part, kind));
    if (each.some((a) => a.texts === null)) return { texts: null, mayStop: true };
    texts = each.flatMap((a) => a.texts!);
    mayStop ||= each.some((a) => a.mayStop);
  }
  return { texts, mayStop: mayStop || texts.length === 0 };
}

const blocksIn = (edit: TextEdit): number[] =>
  [...new Set(edit.parts.map((p) => p.block))];

export const isOn = (page: Page, id: number): boolean =>
  page.some((row) => row.id === id);

/** Whether the replay must send, must tell that there is nothing to undo, or
 * may do either. */
export function verdictOn(edit: AnyEdit, kind: Kind, page: Page,
                          repeated: Repeated): "sends" | "stops" | "either" {
  if (!("parts" in edit)) return "sends";
  // The recorded text goes to a block that is gone, whatever it was, and has
  // no say in the others.
  const answers = blocksIn(edit).filter((b) => isOn(page, b)).map((b) =>
    answersFor(edit, kind, b, textOf(page, b), repeated));
  if (answers.some((a) => a.texts?.length === 0)) return "stops";
  return answers.some((a) => a.mayStop) ? "either" : "sends";
}

const countOf = (words: readonly string[], word: string): number =>
  words.filter((w) => w === word).length;

/** What a text lost, or has too much of, by a replay of `parts`. */
function lossOf(live: string, parts: readonly Part[], kind: Kind,
                result: string): string | null {
  const [on, got] = [live, result].map(wordsOf);
  const words = (side: "from" | "to") =>
    parts.map((p) => p[side]).filter((word) => word !== null);
  const [takes, gives] = kind === "undo" ? [words("to"), words("from")]
    : [words("from"), words("to")];
  for (const word of new Set([...on, ...got])) {
    const [was, is] = [countOf(on, word), countOf(got, word)];
    if (is < was - countOf(takes, word)) return `"${word}" is gone`;
    if (is > was + countOf(gives, word)) return `"${word}" is there again`;
  }
  return null;
}

/** What is wrong with the texts of `result` as the replay made on `page`. */
export function wrongText(edit: TextEdit, kind: Kind, page: Page,
                          repeated: Repeated, result: Page): string | null {
  for (const { id, text } of page) {
    const got = textOf(result, id);
    const said = (why: string) =>
      `${kind} made "${text}" into "${got}": ${why}`;
    const parts = edit.parts.filter((p) => p.block === id);
    if (parts.length === 0) {
      if (got !== text) return said("the edit was not to that block");
      continue;
    }
    const [now, then] = (kind === "undo" ? [edit.after, edit.before]
      : [edit.before, edit.after]).map((p) => textOf(p, id));
    if (text === now) {
      if (got !== then) return said(`it was just "${then}"`);
      continue;
    }
    const { texts } = answersFor(edit, kind, id, text, repeated);
    if (texts === null) {
      const loss = lossOf(text, parts, kind, got);
      if (loss) return said(loss);
    } else if (!texts.some((words) =>
      words.join(" ") === wordsOf(got).join(" "))) {
      return said(`not ${texts.map((w) => `"${w.join(" ")}"`).join(" or ")}`);
    }
  }
  return null;
}

/** What is left of a text's one part once a replay made `on` into `left`. Null
 * when that is in doubt. */
function partLeft(part: Part, kind: Kind, on: string,
                  left: string): Part | null {
  if (on === left) return { ...part, from: null, to: null };
  if ([on, left].some((text) => repeatsIn(text).length > 0)) return null;
  const [found, now] = [on, left].map(wordsOf);
  const [takes, gives] = kind === "undo" ? [part.to, part.from]
    : [part.from, part.to];
  const did = (word: string | null, without: string[], having: string[]) =>
    word !== null && having.includes(word) && !without.includes(word);
  const took = did(takes, now, found);
  const gave = did(gives, found, now);
  if (!took && !gave) return null;
  const words = took ? found : now;
  const i = words.indexOf(took ? takes! : gives!);
  const [from, to] = kind === "undo" ? [gave, took] : [took, gave];
  return { ...part, from: from ? part.from : null, to: to ? part.to : null,
           left: words.slice(0, i), right: words.slice(i + 1) };
}

/** The edit once a replay of it made `page` into `result`: what the one that
 * reverses it must give back. */
export function asReplayed(edit: AnyEdit, kind: Kind, page: Page,
                           result: Page): AnyEdit {
  const id = takesOut(edit, kind);
  if (id !== null) {
    const rows = subtreeOf(page, id);
    if (rows.length === 0) return edit;
    return "makes" in edit ? { makes: rows } : { removes: rows };
  }
  if (!("parts" in edit)) return edit;
  const [now, then] = kind === "undo" ? [edit.after, edit.before]
    : [edit.before, edit.after];
  const unclear = new Set(edit.unclear);
  const parts = edit.parts.map((part) => {
    if (!isOn(page, part.block)) return part;
    const [on, left] = [page, result].map((p) => textOf(p, part.block));
    if (on === textOf(now, part.block) && left === textOf(then, part.block)) {
      return part;
    }
    const alone = edit.parts.every((p) => p === part || p.block !== part.block);
    const next = alone && !unclear.has(part.block)
      ? partLeft(part, kind, on, left) : null;
    if (next === null) unclear.add(part.block);
    return next ?? part;
  });
  // A block that the page lacks is as it was before this replay.
  const withGone = (rows: Page, was: Page): Page =>
    [...rows, ...was.filter((row) => !isOn(page, row.id))];
  return kind === "undo"
    ? { parts, before: withGone(result, edit.before),
        after: withGone(page, edit.after), unclear }
    : { parts, before: withGone(page, edit.before),
        after: withGone(result, edit.after), unclear };
}
