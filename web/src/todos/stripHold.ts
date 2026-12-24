// pattern: Functional Core
// When a daily note's strip is held: while a block is being edited or a press
// lasts. The rules, with their reasons, are in
// docs/architecture/contracts/frontend.md § The due strip's rows.

export interface Hold {
  readonly editing: boolean;
  /** "over" until the task that ended it is done. */
  readonly press: "none" | "on" | "over";
}

export const UNHELD: Hold = { editing: false, press: "none" };

export type HoldEvent =
  /** An editor takes the focus. */
  | { readonly t: "edit" }
  /** A press begins. */
  | { readonly t: "down" }
  /** The press ends, or shows that its end went unheard. */
  | { readonly t: "end" }
  /** The task after a press ended or an editor lost the focus. */
  | { readonly t: "settle"; readonly editing: boolean };

const MODIFIERS = new Set(["Shift", "Control", "Alt", "Meta"]);

/** What an event says of a press; `blur` is the window's own. A drag is a
 * press too, and by touch may be all there is of it. A release can go
 * unheard: over an embedded frame, or taken by a menu. */
export function pressSign(
  { type, buttons, key = "" }: { type: string; buttons?: number; key?: string },
): "down" | "end" | null {
  switch (type) {
    case "mousedown": case "dragstart": return "down";
    case "mouseup": case "contextmenu": case "dragend": case "drop":
    case "blur": return "end";
    case "mousemove": return buttons === 0 ? "end" : null;
    // A modifier belongs to the click: where a held one repeats, it would end
    // the press of each Ctrl-click.
    case "keydown": return MODIFIERS.has(key) ? null : "end";
    // Not pointercancel, which a browser sends as a drag begins.
    default: return null;
  }
}

export function stepHold(hold: Hold, event: HoldEvent): Hold {
  switch (event.t) {
    case "edit": return { ...hold, editing: true };
    case "down": return { ...hold, press: "on" };
    case "end": return hold.press === "on" ? { ...hold, press: "over" } : hold;
    case "settle": return {
      editing: event.editing,
      press: hold.press === "over" ? "none" : hold.press,
    };
    default: {
      const exhaustive: never = event;
      return exhaustive;
    }
  }
}

export const isHeld = ({ editing, press }: Hold): boolean =>
  editing || press !== "none";

/** What to show: `now`, or while held what was `shown`. */
export const still = <T>(held: boolean, shown: T, now: T): T =>
  held ? shown : now;
