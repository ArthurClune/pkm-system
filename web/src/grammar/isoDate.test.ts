import { afterEach, describe, expect, test, vi } from "vitest";
import { isoDateOf } from "../test-mint";
import {
  addDays, dateOfIso, isoDate, isoDateOrNull, nextMonday, parseIsoDate,
} from "./isoDate";

afterEach(() => vi.unstubAllEnvs());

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

test("only a day the marker can hold is made", () => {
  for (const d of [new Date(9999, 11, 32), new Date(999, 11, 31),
                   new Date(NaN)]) {
    expect(isoDateOrNull(d)).toBeNull();
    expect(() => isoDate(d)).toThrow(RangeError);
  }
  expect(isoDateOrNull(new Date(9999, 11, 31))).toBe("9999-12-31");
  expect(isoDateOrNull(new Date(1000, 0, 1))).toBe("1000-01-01");
});

test("parse takes a day the local zone skipped, as the server does", () => {
  vi.stubEnv("TZ", "Pacific/Apia");
  // Proof the zone took hold: Samoa had no 30 December 2011.
  expect(new Date(2011, 11, 30).getDate()).toBe(31);
  expect(parseIsoDate("2011-12-30")).toBe("2011-12-30");
});

test("addDays crosses months and years", () => {
  expect(addDays(isoDateOf("2026-12-31"), 1)).toBe("2027-01-01");
  expect(addDays(isoDateOf("2028-03-01"), -1)).toBe("2028-02-29");
});

// London loses an hour on 29 March 2026 and gains one on 25 October. Adding
// milliseconds goes wrong backwards over the first, forwards over the second.
describe("addDays over a clock change", () => {
  test.each([
    ["2026-03-28", 2, "2026-03-30"],
    ["2026-03-30", -2, "2026-03-28"],
    ["2026-10-24", 2, "2026-10-26"],
    ["2026-10-26", -2, "2026-10-24"],
  ])("%s %i days", (from, days, to) => {
    vi.stubEnv("TZ", "Europe/London");
    expect(new Date(2026, 6, 1).getTimezoneOffset()).toBe(-60);
    expect(addDays(isoDateOf(from), days)).toBe(to);
  });
});

test("nextMonday is never today", () => {
  expect(nextMonday(isoDateOf("2026-12-23"))).toBe("2026-12-28");
  expect(nextMonday(isoDateOf("2026-12-27"))).toBe("2026-12-28");
  expect(nextMonday(isoDateOf("2026-12-28"))).toBe("2027-01-04");
});
