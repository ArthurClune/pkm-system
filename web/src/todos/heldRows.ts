// pattern: Functional Core
// The rows a daily note's strip lists, held or not. The rules, with their
// reasons, are in docs/architecture/contracts/frontend.md
// § The due strip's rows.
import type { TodoEntry } from "./sections";
import { still } from "./stripHold";

/** `shown` is what the strip lists, `due` what it would without a hold. */
export function heldRows({ held, shown, due, entries }: {
  held: boolean;
  shown: readonly TodoEntry[];
  due: readonly TodoEntry[];
  entries: readonly TodoEntry[];
}): readonly TodoEntry[] {
  return still(held, shown, due).map((row) =>
    entries.find((e) => e.uid === row.uid) ?? row);
}
