// pattern: Functional Core
// Calendar days as `YYYY-MM-DD`, in the local zone. The only place an
// IsoDate is made; all arithmetic is by calendar day, never by milliseconds,
// so a clock change cannot move a date.

import type { IsoDate } from "../api/brands";

const ISO_DATE_RE = /^([1-9][0-9]{3})-([0-9]{2})-([0-9]{2})$/;

const pad = (n: number): string => String(n).padStart(2, "0");

/** The local calendar day `d` falls on. */
export function isoDate(d: Date): IsoDate {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}` as
    IsoDate;
}

/** `text` as a day, or null unless the whole of it names a real one. */
export function parseIsoDate(text: string): IsoDate | null {
  const m = ISO_DATE_RE.exec(text);
  if (m === null) return null;
  // Date rolls 30 February over into March, so the parts must come back.
  const day = isoDate(new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  return day === text ? day : null;
}

/** Local midnight of the day. */
export function dateOfIso(iso: IsoDate): Date {
  const [year, month, day] = iso.split("-").map(Number);
  return new Date(year, month - 1, day);
}

export function addDays(iso: IsoDate, days: number): IsoDate {
  const d = dateOfIso(iso);
  d.setDate(d.getDate() + days);
  return isoDate(d);
}

/** The first Monday strictly after `today`. */
export function nextMonday(today: IsoDate): IsoDate {
  const weekday = dateOfIso(today).getDay(); // Sunday is 0
  return addDays(today, (8 - weekday) % 7 || 7);
}
