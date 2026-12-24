// pattern: Functional Core
// A due date typed at the end of a new todo's line: `today`, `tomorrow`, a
// weekday, `3 jan`, `3 jan 2028` or `2027-01-05`. English, in any case;
// weekdays and months in full or by their first three letters. A `by` or `on`
// before the date goes with it, but not an `on` before `today` or `tomorrow`:
// nobody says that of a day, so it is part of the text ("log on today").

import type { IsoDate } from "../api/brands";
import { addDays, dateOfIso, parseIsoDate } from "../grammar/isoDate";
import { MONTHS } from "../replica/daily";

export interface TypedDue {
  text: string;
  due: IsoDate;
  /** What was taken from the line, as typed. */
  words: string;
  /** Whether `words` hold more than the date itself. */
  more: boolean;
}

/** Indexed as Date's getDay. */
const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday",
                  "Friday", "Saturday"];

/** The index of the name `word` spells, or -1. */
function named(names: readonly string[], word: string): number {
  const lower = word.toLowerCase();
  return names.findIndex((name) => {
    const full = name.toLowerCase();
    return lower === full || lower === full.slice(0, 3);
  });
}

/** A day of a month: in `year`, or without one the next time it comes round,
 * today included. 29 February waits for a leap year, at most eight away. */
function dayOfMonth(
  day: string, month: string, year: string | null, today: IsoDate,
): IsoDate | null {
  const m = named(MONTHS, month);
  if (m < 0 || !/^[0-9]{1,2}$/.test(day)) return null;
  const inYear = (y: string | number) => parseIsoDate(
    `${y}-${String(m + 1).padStart(2, "0")}-${day.padStart(2, "0")}`);
  if (year !== null) return inYear(year);
  const thisYear = Number(today.slice(0, 4));
  for (let ahead = 0; ahead <= 8; ahead++) {
    const date = inYear(thisYear + ahead);
    if (date !== null && date >= today) return date;
  }
  return null;
}

/** One word as a day; a weekday is the next one, never today. */
function oneWord(word: string, today: IsoDate): IsoDate | null {
  const lower = word.toLowerCase();
  if (lower === "today") return today;
  if (lower === "tomorrow") return addDays(today, 1);
  const weekday = named(WEEKDAYS, word);
  if (weekday < 0) return parseIsoDate(word);
  return addDays(today, (weekday - dateOfIso(today).getDay() + 7) % 7 || 7);
}

function dayOf(words: readonly string[], today: IsoDate): IsoDate | null {
  if (words.length === 1) return oneWord(words[0], today);
  const [day, month, year = null] = words;
  return dayOfMonth(day, month, year, today);
}

/** A word and the first of the date after it, when the word goes too. */
const LEADS = /^(by|on(?! (today|tomorrow)$)) /i;

/** `line` split into its text and the date it ends with; null when it ends
 * with none, or when no text would be left. */
export function typedDue(line: string, today: IsoDate): TypedDue | null {
  const found = [...line.matchAll(/\S+/g)];
  const words = found.map((m) => m[0]);
  // Longest first: the year of `3 jan 2028` is no date by itself.
  for (const length of [3, 2, 1]) {
    let first = words.length - length;
    if (first < 0) continue;
    const due = dayOf(words.slice(first), today);
    if (due === null) continue;
    const more = LEADS.test(words.slice(first - 1, first + 1).join(" "));
    if (more) first -= 1;
    const cut = found[first].index;
    const text = line.slice(0, cut).trim();
    return text
      ? { text, due, words: line.slice(cut).trimEnd(), more } : null;
  }
  return null;
}
