import { describe, expect, it } from "vitest";
import { isoDateOf as iso } from "../test-mint";
import { dueLabel, dueTone } from "./dueLabel";

const today = iso("2026-12-23");

describe("dueLabel", () => {
  it.each([
    ["2026-12-23", "Today"],
    ["2026-12-24", "Tomorrow"],
    ["2026-12-25", "Fri 25 Dec"],
    ["2026-12-22", "Tue 22 Dec"],
    ["2027-01-04", "Mon 4 Jan 2027"],
    ["2025-12-23", "Tue 23 Dec 2025"],
  ])("labels %s as %s", (due, label) => {
    expect(dueLabel(iso(due), today)).toBe(label);
  });

  it("says Tomorrow across the year end", () => {
    expect(dueLabel(iso("2027-01-01"), iso("2026-12-31"))).toBe("Tomorrow");
  });
});

describe("dueTone", () => {
  it.each([
    ["2026-12-22", "WAITING", "overdue"],
    ["2026-12-23", "TODO", "today"],
    ["2026-12-22", "DONE", "plain"],
    ["2026-12-23", "DONE", "plain"],
    ["2026-12-24", "DOING", "plain"],
  ] as const)("tones %s %s as %s", (due, state, tone) => {
    expect(dueTone(iso(due), today, state)).toBe(tone);
  });
});
