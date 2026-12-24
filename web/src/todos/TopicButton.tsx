// pattern: Imperative Shell
// A todo's topic as a button that opens a picker: the topics in use, a field
// for a new one, and a way back to the topic its place gives it. The list
// writes the change, as for a TodoRow.
import { useEffect, useId, useRef, useState,
         type KeyboardEvent } from "react";
import { PopoverButton, type Opened } from "../components/PopoverButton";
import { pickFromList, pickTyped, type TopicPick } from "./todoTable";

interface Props {
  topic: string | null;
  /** It has a `topic:` in its marker. */
  ownTopic: boolean;
  /** Those to pick from. */
  topics: readonly string[];
  /** The topic it would have without its own. */
  placeTopic: () => string | null;
  /** The id of the todo's text. */
  describedBy: string;
  onPick: (topic: string | null) => void;
}

export function TopicButton(props: Props) {
  const { topic, describedBy } = props;
  return (
    <PopoverButton dialog="topic" face={{
      "aria-label": topic === null ? "Set topic" : `Topic ${topic}, change topic`,
      "aria-describedby": describedBy, title: topic ?? undefined,
      className: topic === null ? "todo-unset" : "todo-topic-name",
      children: topic ?? "Set topic",
    }}>
      {(opened) => <TopicPicker {...props} {...opened} />}
    </PopoverButton>
  );
}

/** Up and Down go through the topics, the field and the way back. A letter
 * typed on any of them goes to the field: Enter would otherwise pick the
 * topic that had the focus. */
function movePlace(e: KeyboardEvent<HTMLElement>,
                   field: HTMLInputElement | null): void {
  if (e.key.length === 1 && e.key !== " "
      && !e.metaKey && !e.ctrlKey && !e.altKey) {
    field?.focus();
    return;
  }
  const step = { ArrowDown: 1, ArrowUp: -1 }[e.key];
  if (step === undefined) return;
  const stops = [...e.currentTarget.querySelectorAll<HTMLElement>(
    "input, button:not([type=submit])")];
  // Add belongs to the field.
  const on = document.activeElement?.matches("[type=submit]")
    ? field : document.activeElement;
  const at = stops.findIndex((el) => el === on);
  e.preventDefault();
  stops[(at + step + stops.length) % stops.length]?.focus();
}

function TopicPicker({ topic, ownTopic, topics, placeTopic, onPick,
                       close, note, setNote }: Props & Opened) {
  const field = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const noteId = useId();
  // What another device changes takes no button away, since one that had the
  // focus would lose it.
  const [offered] = useState(topics);
  const [hadOwn] = useState(ownTopic);
  useEffect(() => {
    const start = list.current?.querySelector("button[aria-pressed=true]")
      ?? list.current?.querySelector("button") ?? field.current;
    if (!(start instanceof HTMLElement)) return;
    start.focus({ preventScroll: true });
    // Of the list alone, which may be longer than it is high.
    if ("scrollIntoView" in start) start.scrollIntoView({ block: "nearest" });
  }, []);
  const has = { topic, ownTopic };
  const act = (pick: TopicPick) => {
    if (pick.kind === "refuse") {
      setNote(pick.why);
      return;
    }
    close();
    if (pick.kind === "ask") onPick(pick.topic);
  };
  return (
    <div className="topic-picker"
         onKeyDown={(e) => movePlace(e, field.current)}>
      {offered.length > 0 && (
        <div className="topic-picker-list" ref={list}>
          {offered.map((name) => (
            <button key={name} type="button" title={name}
                    aria-pressed={name === topic}
                    onClick={() => act(pickFromList(name, has))}>
              {name}
            </button>
          ))}
        </div>
      )}
      <form onSubmit={(e) => {
        e.preventDefault();
        act(pickTyped(field.current?.value ?? "", has, topics));
      }}>
        <input ref={field} className="input-control" placeholder="New topic"
               aria-label="New topic" autoComplete="off"
               aria-describedby={note === null ? undefined : noteId}
               onChange={() => setNote(null)} />
        <button type="submit" className="btn-secondary">Add</button>
      </form>
      {note !== null && (
        <p className="topic-picker-note" id={noteId} role="alert">{note}</p>
      )}
      {(hadOwn || ownTopic) && (
        <button type="button" className="topic-picker-clear"
                onClick={() => act({ kind: "ask", topic: null })}>
          Use its section: {placeTopic() ?? "no topic"}
        </button>
      )}
    </div>
  );
}
