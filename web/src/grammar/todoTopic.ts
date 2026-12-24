// pattern: Functional Core
// The todo marker's `topic:` option, the web twin of `with_topic` and
// `topic_value` in server/src/pkm/todo.py. Apart from todo.ts so that it
// loads with the Todos page and stays out of the entry chunk.

import { strip } from "./macroOptions";
import { isDueOption, UID_TOKEN } from "./scan";
import { optionsText, presented, render } from "./todo";

function isTopicOption(segment: string): boolean {
  const colon = segment.indexOf(":");
  return colon !== -1
    && strip(segment.slice(0, colon)).toLowerCase() === "topic";
}

/** The topic of a `topic` segment, empty when it names none. */
function topicName(segment: string): string {
  return strip(segment.slice(segment.indexOf(":") + 1));
}

// What no option can hold, the "|" that separates them, and every character
// Python's `str.splitlines` breaks at.
const NOT_IN_TOPIC = /[{}[\]|`\n\r\v\f\x1c-\x1e\x85\u2028\u2029]/g;

/** `name` without each `#` that stands where the ref grammar lets a tag
 * start, or would once the brackets go. */
function withoutTagMarks(name: string): string {
  const blank = (at: number) => strip(name[at] ?? "") === "";
  return name.replace(/#/g, (mark, at: number) =>
    (blank(at - 1) || "({}[]|`".includes(name[at - 1]))
      && !blank(at + 1) && name[at + 1] !== "#" ? "" : mark);
}

// With the tag marks that, once taken out, would leave a reference behind.
const BLOCK_REF_RE = new RegExp(`\\(#?\\(#?${UID_TOKEN}\\)\\)`, "g");

/** `text` with a space for each `((uid))`, which names nothing to a
 * reader. */
export const withoutBlockRefs = (text: string): string =>
  text.replace(BLOCK_REF_RE, " ");

/** `name` as a marker can hold it, without its tag marks and block
 * references, or null when nothing is left. */
export function topicValue(name: string): string | null {
  return strip(withoutTagMarks(withoutBlockRefs(name))
    .replace(NOT_IN_TOPIC, " ").replace(/ {2,}/g, " ")) || null;
}

export function topicOf(text: string): string | null {
  const options = presented(text).marker?.options ?? [];
  return options.filter(isTopicOption).map(topicName).filter(Boolean)
    .at(-1) ?? null;
}

/** `text` with its marker's topic set to `topicValue(topic)`, or cleared
 * when that or `topic` is null; text with no marker comes back unchanged.
 * Every `topic` segment goes, empty ones too, and the new one stands where
 * the first did; with none it goes after the last `due`, else last, but
 * never after a segment ending in " |", where the separator would be
 * misread. */
export function withTopic(text: string, topic: string | null): string {
  const { quote, content, marker } = presented(text);
  if (!marker) return text;
  const { options } = marker;
  const kept = options.filter((s) => !isTopicOption(s));
  const value = topic === null ? null : topicValue(topic);
  if (value !== null) {
    let at = options.findIndex(isTopicOption);
    if (at === -1) {
      at = kept.reduce(
        (after, s, i) => (isDueOption(s) ? i + 1 : after), kept.length);
      if (kept[at - 1]?.endsWith(" |")) at -= 1;
    }
    kept.splice(at, 0, `topic: ${value}`);
  }
  const written = optionsText(content, marker);
  // The padding and first separator, kept as typed.
  const lead = written ? written.slice(0, written.indexOf("| ") + 2) : " | ";
  const after = kept.length > 0 ? lead + kept.join(" | ") : "";
  return quote + render(marker, marker.state, after)
    + content.slice(marker.end);
}
