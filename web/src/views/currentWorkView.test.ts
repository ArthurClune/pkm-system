import { expect, it } from "vitest";
import { WORK_DAYS, workSearchOf, workViewOf } from "./currentWorkView";

it("opens on clusters over 14 days, whatever it does not know", () => {
  for (const search of ["", "?", "?view=board&days=9", "?days=", "?days=014"]) {
    expect(workViewOf(search)).toEqual({ view: "clusters", days: 14 });
  }
});

it("an address reads back as the view it was made from", () => {
  expect(workSearchOf({ view: "clusters", days: 14 })).toBe("");
  expect(workSearchOf({ view: "time", days: 28 })).toBe("?view=time&days=28");
  for (const view of ["clusters", "time"] as const) {
    for (const days of WORK_DAYS) {
      expect(workViewOf(workSearchOf({ view, days }))).toEqual({ view, days });
    }
  }
});
