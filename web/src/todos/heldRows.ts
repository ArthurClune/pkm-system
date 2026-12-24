// pattern: Functional Core
// What a daily note's strip shows while a block is being edited or a press
// lasts. The rules, with their reasons, are in
// docs/architecture/contracts/frontend.md § The due strip's rows.
import type { TodoEntry } from "./sections";

export interface Hold {
  readonly editing: boolean;
  /** "over" until the task that ended it is done. */
  readonly press: "none" | "on" | "over";
}

export const UNHELD: Hold = { editing: false, press: "none" };

export type HoldEvent =
  /** An editor takes the focus. */
  | { readonly t: "edit" }
  /** A mouse button goes down. */
  | { readonly t: "down" }
  /** The press ends, or shows that its end went unheard. */
  | { readonly t: "end" }
  /** The task after a press ended or an editor lost the focus. */
  | { readonly t: "settle"; readonly editing: boolean };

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

/** `failed`: the line that says so stands in for the rows. */
export interface StripView {
  readonly rows: readonly TodoEntry[];
  readonly failed: boolean;
}

export const NOTHING_SHOWN: StripView = { rows: [], failed: false };

/** `shown` is what the strip shows, `now` what it would without a hold. */
export function stripView({ held, shown, now, entries }: {
  held: boolean;
  shown: StripView;
  now: StripView;
  entries: readonly TodoEntry[];
}): StripView {
  if (!held) return now;
  return {
    ...shown,
    rows: shown.rows.map((row) => entries.find((e) => e.uid === row.uid) ?? row),
  };
}
