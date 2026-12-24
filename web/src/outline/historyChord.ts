// pattern: Functional Core

type Keys = Pick<KeyboardEvent,
                 "key" | "metaKey" | "ctrlKey" | "altKey" | "shiftKey">;

/** What Cmd-Z, Shift-Cmd-Z and their Ctrl variants ask for. */
export function historyChord(e: Keys): "undo" | "redo" | null {
  if ((!e.metaKey && !e.ctrlKey) || e.altKey
      || e.key.toLowerCase() !== "z") return null;
  return e.shiftKey ? "redo" : "undo";
}
