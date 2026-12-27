// pattern: Functional Core
// The model of an undone or redone edit in a page that has changed since,
// written from contracts/frontend-editor.md § The undo history. A block's text
// is a list of words, and an edit swaps, adds or cuts one. No word but a
// repeated one is ever used twice, so a word says by itself what became of it.
//
// Where nothing beside the edit's word changed, there is one right answer.
// Where something did, the text may not tell what happened, and the replay may
// also do nothing. Where a word is there twice it is held only to losing no
// word and bringing back none that the edit did not take:
// outline/carryEdit.props.test.ts has the rest of that case.

export type Kind = "undo" | "redo";

/** A block, in the order of the keys. */
export interface Row {
  readonly id: number;
  readonly key: number;
  readonly text: string;
}
export type Page = readonly Row[];

export const wordsOf = (text: string): string[] =>
  text.split(/\s+/).filter(Boolean);

export const repeatsIn = (text: string): string[] =>
  wordsOf(text).filter((word, i, words) => words.indexOf(word) < i);

export const textOf = (page: Page, id: number): string =>
  page.find((row) => row.id === id)!.text;

export const withText = (page: Page, id: number, text: string): Page =>
  page.map((row) => (row.id === id ? { ...row, text } : row));

export const orderOf = (page: Page): number[] => page.map((row) => row.id);

/** The page once the server moves a block to `key`: every other at or past it
 * goes one further. */
export const withPlace = (page: Page, id: number, key: number): Page =>
  page.map((row) => (row.id === id ? { ...row, key }
    : row.key >= key ? { ...row, key: row.key + 1 } : row))
    .sort((a, b) => a.key - b.key);

/** The key that puts a block in front of `before`, or last. */
export function keyFor(page: Page, id: number, before: number | null): number {
  const others = page.filter((row) => row.id !== id);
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
  /** Null for a word that was cut. */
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
  /** The page before the edit and after it. */
  readonly before: Page;
  readonly after: Page;
}
export interface MoveEdit {
  readonly moved: number;
  /** The block it was in front of, and the one it was put in front of. */
  readonly wasBefore: number | null;
  readonly putBefore: number | null;
}

/** What may become of a text, null where that is any that `lossOf` allows. */
interface Answers {
  readonly texts: readonly (readonly string[])[] | null;
  /** It may be told as changed again since. */
  readonly mayStop: boolean;
}

const clearly = (texts: readonly (readonly string[])[]): Answers =>
  ({ texts, mayStop: texts.length === 0 });

/** One part made on `words`; no texts where its word was changed again. */
function partOn(words: readonly string[], part: Part, kind: Kind): Answers {
  const [takes, gives] = kind === "undo" ? [part.to, part.from]
    : [part.from, part.to];
  const [near, next] = [part.left.at(-1), part.right[0]];
  const beside = (left: number, right: number) =>
    words[left] === near && words[right] === next;
  if (takes === null) {
    const word = gives!;
    // Nothing tells whether it is the one that the edit cut, as when that
    // write was refused, or one that would now be there twice.
    if (words.includes(word)) return { texts: null, mayStop: true };
    const places = Array.from({ length: words.length + 1 }, (_, i) => i)
      .filter((i) => words.every((w, j) =>
        (!part.left.includes(w) || j < i) && (!part.right.includes(w) || j >= i)));
    return {
      texts: places.map((i) => [...words.slice(0, i), word, ...words.slice(i)]),
      mayStop: !places.some((i) => beside(i - 1, i)),
    };
  }
  const i = words.indexOf(takes);
  if (i >= 0 && gives !== null && words.includes(gives)) {
    return { texts: null, mayStop: true };
  }
  if (i < 0) {
    if (gives === null) return { texts: [words], mayStop: true };
    const j = words.indexOf(gives);
    return j < 0 ? clearly([])
      : { texts: [words], mayStop: !beside(j - 1, j + 1) };
  }
  return {
    texts: [[...words.slice(0, i), ...(gives === null ? [] : [gives]),
             ...words.slice(i + 1)]],
    mayStop: !beside(i - 1, i + 1),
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
  // Each part is judged on the text that it left, which may never have been.
  if (live === then) return { texts: [wordsOf(then)], mayStop: parts.length > 1 };
  if ([live, now, then].some((t) => wordsOf(t).some((w) => repeated.has(w)))) {
    return { texts: null, mayStop: true };
  }
  if (kind === "undo") parts.reverse();
  let texts: readonly (readonly string[])[] = [wordsOf(live)];
  let mayStop = false;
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

/** Whether the replay must send, must tell that there is nothing to undo, or
 * may do either. */
export function verdictOn(edit: TextEdit | MoveEdit, kind: Kind, page: Page,
                          repeated: Repeated): "sends" | "stops" | "either" {
  if ("moved" in edit) return "sends";
  const answers = blocksIn(edit).map((b) =>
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
