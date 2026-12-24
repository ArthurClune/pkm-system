// pattern: Functional Core
// Which topic each todo has: the web twin of server/src/pkm/todo_topics.py,
// which states the rules, held to it by shared/fixtures/todo_topics.json.
// It loads with the Todos page and stays out of the entry chunk.

import type { BlockUid, CanonicalTitle } from "../api/brands";
import { strip } from "../grammar/macroOptions";
import { topicOf, topicValue, withoutBlockRefs } from "../grammar/todoTopic";
import { dateForTitle, titleForDate } from "../replica/daily";
import type { TodoEntry } from "./sections";
import { TODO_PAGE } from "./todoWrites";

// A markdown link's label and destination, with the brackets and parens that
// a wiki link in the one and a file name in the other can hold.
const LINK = "\\[(?!\\[)"
  + "([^[\\]]*(?:(?:\\[\\[[^[\\]]*\\]\\]|\\[[^[\\]]*\\])[^[\\]]*)*)\\]"
  + "\\([^()]*(?:\\([^()]*(?:\\([^()]*\\)[^()]*)*\\)[^()]*)*\\)";
const IMAGE_RE = new RegExp(`!${LINK}`, "g");
const LINK_RE = new RegExp(LINK, "g");
const MARKS_RE = /\[\[|\]\]|\*\*|__|~~|\^\^/g;
const NO_TEXT_RE = /^(?:\{\{|```|!\[)/;

/** The topic a line of an outline names: its first line of text without its
 * links' brackets, tag marks, emphasis and block references, or null when it
 * has no text of its own. */
export function lineTopic(text: string): string | null {
  const line = strip(strip(text).split("\n", 1)[0].replace(/^> /, ""));
  if (NO_TEXT_RE.test(line)) return null;
  const unlinked = line.replace(IMAGE_RE, "").replace(LINK_RE, "$1");
  // Before the marks: a uid can hold the `__` of emphasis.
  const plain = withoutBlockRefs(unlinked).replace(MARKS_RE, "");
  const name = topicValue(plain) ?? "";
  // Not `/:+$/`, which takes the square of a long run that ends too soon.
  let end = name.length;
  while (name[end - 1] === ":") end -= 1;
  return strip(name.slice(0, end)) || null;
}

/** `name` for comparing without case. Letter by letter: in a whole word
 * Python and JavaScript can disagree on which sigma is the last letter. */
export function topicKey(name: string): string {
  return Array.from(name, (ch) => ch.toUpperCase().toLowerCase()).join("");
}

function ownTopic(text: string): string | null {
  const topic = topicOf(text);
  return topic === null ? null : topicValue(topic);
}

/** A page names the topic that a line linking to it does. */
function pageTopic(title: CanonicalTitle): string | null {
  // dateForTitle takes days that no month has, and "December 04th".
  const day = dateForTitle(title);
  if (title === TODO_PAGE || (day && titleForDate(day) === title)) return null;
  return lineTopic(`[[${title}]]`);
}

/** By code point, as the server sorts titles; `<` goes by UTF-16 unit. */
function byTitle(a: TodoEntry, b: TodoEntry): number {
  const [x, y] = [a.page_title, b.page_title];
  let at = 0;
  while (at < x.length && x[at] === y[at]) at += 1;
  return (x.codePointAt(at) ?? -1) - (y.codePointAt(at) ?? -1);
}

/** Each todo's topic. Names that differ only in case are one topic, spelled
 * as the first todo that has it spells it, by page title and then in the
 * order given. `entries` are all the todos that
 * were read: a filter would take away parents that give a topic. */
export function topicsOf(
  entries: readonly TodoEntry[],
): Map<BlockUid, string | null> {
  const listed = new Map([...entries].sort(byTitle).map((e) => [e.uid, e]));
  const names = new Map<BlockUid, string | null>();
  for (const start of listed.values()) {
    // The todos from this one up to the one that settles the topic.
    const chain = new Set<BlockUid>();
    let name: string | null = null;
    let above: TodoEntry | undefined = start;
    while (above) {
      const known = names.get(above.uid);
      if (known !== undefined) {
        name = known;
        break;
      }
      chain.add(above.uid);
      name = ownTopic(above.text);
      if (name !== null) break;
      const parent: TodoEntry | undefined =
        above.parent && listed.get(above.parent);
      // A parent met before is a corrupt loop.
      if (!parent || chain.has(parent.uid)) {
        name = (above.section ? lineTopic(above.section.text) : null)
          ?? pageTopic(above.page_title);
        break;
      }
      above = parent;
    }
    for (const uid of chain) names.set(uid, name);
  }
  const spelled = new Map<string, string>();
  return new Map([...listed.keys()].map((uid) => {
    const name = names.get(uid) ?? null;
    if (name === null) return [uid, null];
    const key = topicKey(name);
    if (!spelled.has(key)) spelled.set(key, name);
    return [uid, spelled.get(key) ?? name];
  }));
}
