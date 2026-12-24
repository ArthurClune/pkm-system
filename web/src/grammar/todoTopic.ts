// pattern: Functional Core
// The todo marker's `topic:` option, the web twin of `with_topic` and
// `topic_value` in server/src/pkm/todo.py. Apart from todo.ts so that it
// loads with the Todos page and stays out of the entry chunk.

import { strip } from "./macroOptions";
import { isDueOption } from "./scan";
import { optionsText, presented, render } from "./todo";

/** The value of a `topic` segment; null for any other segment, and for one
 * with nothing after the colon, which stays as typed. */
function topicIn(segment: string): string | null {
  const colon = segment.indexOf(":");
  if (colon === -1
      || strip(segment.slice(0, colon)).toLowerCase() !== "topic") {
    return null;
  }
  return strip(segment.slice(colon + 1)) || null;
}

/** `name` as a marker can hold it, or null when nothing is left. */
export function topicValue(name: string): string | null {
  return strip(name.replace(/[{}[\]|`\n]/g, " ").replace(/ {2,}/g, " "))
    || null;
}

export function topicOf(text: string): string | null {
  const options = presented(text).marker?.options ?? [];
  return options.reduce<string | null>(
    (topic, segment) => topicIn(segment) ?? topic, null);
}

/** `text` with its marker's topic set to `topicValue(topic)`, or cleared
 * when that or `topic` is null; text with no marker comes back unchanged. A
 * new `topic` goes after the last `due`, else last, but never after a segment
 * ending in " |", where the separator would be misread. */
export function withTopic(text: string, topic: string | null): string {
  const { quote, content, marker } = presented(text);
  if (!marker) return text;
  const { options } = marker;
  const kept = options.filter((s) => topicIn(s) === null);
  const value = topic === null ? null : topicValue(topic);
  if (value !== null) {
    let at = options.findIndex((s) => topicIn(s) !== null);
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
