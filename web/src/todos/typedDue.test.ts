import { describe, expect, it } from "vitest";
import { isoDateOf } from "../test-mint";
import { typedDue } from "./typedDue";

const today = isoDateOf("2026-12-23"); // a Wednesday

describe("typedDue", () => {
  it.each([
    ["call the bank friday", "call the bank", "2026-12-25", "friday"],
    ["call the bank by Fri", "call the bank", "2026-12-25", "by Fri"],
    ["call the bank on friday", "call the bank", "2026-12-25", "on friday"],
    ["call the bank wednesday", "call the bank", "2026-12-30", "wednesday"],
    ["x THU", "x", "2026-12-24", "THU"],
    ["x sunday", "x", "2026-12-27", "sunday"],
    ["x today", "x", "2026-12-23", "today"],
    ["x Tomorrow", "x", "2026-12-24", "Tomorrow"],
    ["x 2027-01-05", "x", "2027-01-05", "2027-01-05"],
    ["x 25 dec", "x", "2026-12-25", "25 dec"],
    ["x 25 December", "x", "2026-12-25", "25 December"],
    ["x 3 jan", "x", "2027-01-03", "3 jan"],
    ["x 23 dec", "x", "2026-12-23", "23 dec"],
    ["x 22 dec", "x", "2027-12-22", "22 dec"],
    ["x 3 jan 2028", "x", "2028-01-03", "3 jan 2028"],
    ["x by 3 jan 2028", "x", "2028-01-03", "by 3 jan 2028"],
    ["x 29 feb", "x", "2028-02-29", "29 feb"],
    ["buy 2 friday", "buy 2", "2026-12-25", "friday"],
  ])("reads %j", (line, text, due, words) => {
    expect(typedDue(line, today)).toEqual({ text, due, words });
  });

  it("collapses the spacing only where the line is split", () => {
    expect(typedDue("  call  the bank   by  friday  ", today)).toEqual(
      { text: "call  the bank", due: "2026-12-25", words: "by  friday" });
  });

  it.each([
    "", "friday", "by friday", "3 jan", "x 30 feb", "x 30 feb 2027",
    "x friyay", "today is long", "x 2026-02-30", "x 29 feb 2027",
    "x 0 jan", "x frid", "x may", "xfriday", "x friday.",
  ])("finds no date in %j", (line) => {
    expect(typedDue(line, today)).toBeNull();
  });
});
