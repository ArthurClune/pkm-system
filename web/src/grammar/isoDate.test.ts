import { expect, test } from "vitest";
import { isoDateOf } from "../test-mint";
import {
  addDays, dateOfIso, isoDate, nextMonday, parseIsoDate,
} from "./isoDate";

test("isoDate uses the local day, and parse refuses a day that does not exist", () => {
  expect(isoDate(new Date(2026, 11, 25, 23, 59))).toBe("2026-12-25");
  expect(isoDate(new Date(2026, 0, 5, 0, 0))).toBe("2026-01-05");
  expect(parseIsoDate("2026-02-30")).toBeNull();
  expect(parseIsoDate("2026-13-01")).toBeNull();
  expect(parseIsoDate("0026-01-01")).toBeNull();
  expect(parseIsoDate("2028-02-29")).toBe("2028-02-29");
});

test("parse takes the whole text or nothing", () => {
  for (const text of ["2026-12-25 ", " 2026-12-25", "2026-12-25\n",
                      "12026-12-25", "2026-12-25x", "2026-1-05"]) {
    expect(parseIsoDate(text), JSON.stringify(text)).toBeNull();
  }
});

test("dateOfIso is local midnight of that day", () => {
  expect(dateOfIso(isoDateOf("2026-12-25"))).toEqual(new Date(2026, 11, 25));
});

test("addDays crosses clock changes, months and years by calendar day", () => {
  expect(addDays(isoDateOf("2026-03-28"), 2)).toBe("2026-03-30");
  expect(addDays(isoDateOf("2026-10-24"), 2)).toBe("2026-10-26");
  expect(addDays(isoDateOf("2026-12-31"), 1)).toBe("2027-01-01");
});

test("nextMonday is never today", () => {
  expect(nextMonday(isoDateOf("2026-12-23"))).toBe("2026-12-28");
  expect(nextMonday(isoDateOf("2026-12-27"))).toBe("2026-12-28");
  expect(nextMonday(isoDateOf("2026-12-28"))).toBe("2027-01-04");
});
