// pattern: Functional Core
// Which view of Current Work an address asks for.
import type { WorkDays } from "../api/payloads";

export const WORK_DAYS = [7, 14, 28] as const satisfies readonly WorkDays[];

export interface WorkView {
  view: "clusters" | "time";
  days: WorkDays;
}

const DEFAULT: WorkView = { view: "clusters", days: 14 };

/** A value it does not know reads as the default. */
export function workViewOf(search: string): WorkView {
  const asked = new URLSearchParams(search);
  return {
    view: asked.get("view") === "time" ? "time" : DEFAULT.view,
    days: WORK_DAYS.find((d) => String(d) === asked.get("days"))
      ?? DEFAULT.days,
  };
}

/** The `?…` of a view, "" for the default one. */
export function workSearchOf({ view, days }: WorkView): string {
  const search = new URLSearchParams();
  if (view !== DEFAULT.view) search.set("view", view);
  if (days !== DEFAULT.days) search.set("days", String(days));
  return search.size === 0 ? "" : `?${search}`;
}
