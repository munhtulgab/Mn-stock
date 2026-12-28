/**
 * Dates as Ulaanbaatar states them.
 *
 * Everything the app shows — a closing report, an alert, a headline — happened
 * on a Mongolian trading day, so it is grouped and labelled in Mongolian time
 * rather than the reader's. A phone in another zone would otherwise file this
 * morning's alert under yesterday.
 */

const ULAANBAATAR_TZ = "Asia/Ulaanbaatar";

/** The exchange's session, Ulaanbaatar time. */
export const SESSION_OPEN = "10:00";
export const SESSION_CLOSE = "13:00";

const DAY_FORMAT = new Intl.DateTimeFormat("en-CA", {
  timeZone: ULAANBAATAR_TZ,
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

const TIME_FORMAT = new Intl.DateTimeFormat("en-GB", {
  timeZone: ULAANBAATAR_TZ,
  hour: "2-digit",
  minute: "2-digit",
  // Midnight is 00:00 and not 24:00: the second form reads as the end of the
  // day rather than the start of it, and sorts after every other hour of a
  // day it does not belong to.
  hourCycle: "h23",
});

const STAMP_FORMAT = new Intl.DateTimeFormat("en-GB", {
  timeZone: ULAANBAATAR_TZ,
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hourCycle: "h23",
});

/** `YYYY-MM-DD` in Ulaanbaatar. */
export function ulaanbaatarDay(date: Date): string {
  return DAY_FORMAT.format(date);
}

/** `HH:MM` in Ulaanbaatar. */
export function ulaanbaatarTime(date: Date): string {
  return TIME_FORMAT.format(date);
}

/**
 * `YYYY-MM-DDTHH:MM:SS` in Ulaanbaatar: one sortable string for a moment.
 *
 * The form the news feed stores a stated publication time in. Compared as
 * text, so the seconds matter — a page that posts twice in a minute orders
 * correctly only if the second it happened survives.
 */
export function ulaanbaatarStamp(date: Date): string {
  return `${ulaanbaatarDay(date)}T${STAMP_FORMAT.format(date)}`;
}

/**
 * `YYYY-MM-DD HH:MM` in Ulaanbaatar, for a stamp on something the app itself
 * recorded — an order, an analyst run. Written from the exchange's clock and
 * not the reader's: a filled order is an event on a Mongolian trading day,
 * and a phone in another zone would date it to the wrong session.
 */
export function ulaanbaatarDateTime(date: Date | string): string {
  const at = typeof date === "string" ? new Date(date) : date;
  if (Number.isNaN(at.getTime())) return "";
  return `${ulaanbaatarDay(at)} ${ulaanbaatarTime(at)}`;
}

/**
 * The moment whose Ulaanbaatar clock reads `local` — the inverse of
 * {@link ulaanbaatarStamp}, for a form that lets someone type a time.
 *
 * A datetime-local input has no zone: it hands back the digits on the face of
 * a clock, and which clock is the reader's browser. An administrator in
 * Ulaanbaatar correcting the time an order filled means Ulaanbaatar, and one
 * looking at the same account from abroad means the same thing — the order
 * filled on a Mongolian trading day either way.
 *
 * Found by measuring rather than by adding eight hours. Mongolia keeps no
 * summer time today but did within the span of a broker statement, so the
 * offset is read off the zone at that date instead of assumed.
 *
 * @param local `YYYY-MM-DDTHH:MM` or `YYYY-MM-DDTHH:MM:SS`.
 */
export function fromUlaanbaatarStamp(local: string): Date {
  const padded = local.length === 16 ? `${local}:00` : local;
  const asUtc = new Date(`${padded}Z`);
  if (Number.isNaN(asUtc.getTime())) return asUtc;
  // What that instant's clock reads in Ulaanbaatar, minus what we wanted it
  // to read, is exactly how far the guess is out.
  const drift = Date.parse(`${ulaanbaatarStamp(asUtc)}Z`) - asUtc.getTime();
  return new Date(asUtc.getTime() - drift);
}

/** The Ulaanbaatar day `days` before today, as `YYYY-MM-DD`. */
export function ulaanbaatarDaysAgo(days: number): string {
  return ulaanbaatarDay(new Date(Date.now() - days * 86_400_000));
}

const MONTHS = [
  "1 сарын",
  "2 сарын",
  "3 сарын",
  "4 сарын",
  "5 сарын",
  "6 сарын",
  "7 сарын",
  "8 сарын",
  "9 сарын",
  "10 сарын",
  "11 сарын",
  "12 сарын",
];

const WEEKDAYS = ["Ням", "Даваа", "Мягмар", "Лхагва", "Пүрэв", "Баасан", "Бямба"];

/**
 * The weekdays in three letters, Monday first.
 *
 * For an axis with seven of them side by side, where the full name is three
 * times the width of the column it labels. Three letters rather than two
 * because "Ба" and "Бя" differ by one character and are read as each other
 * at 11px, while "Баа" and "Бям" do not.
 *
 * Monday first because that is where a Mongolian week starts, and because an
 * axis that begins wherever today happens to fall shows a different week
 * every day and can be compared with nothing.
 */
export const WEEKDAYS_SHORT = ["Дав", "Мяг", "Лха", "Пүр", "Баа", "Бям", "Ням"];

/**
 * Which of those a `YYYY-MM-DD` falls on: 0 is Monday, 6 is Sunday.
 *
 * Read off the digits in UTC — these are already Ulaanbaatar days, and
 * handing one to a local Date would move a few of them to the wrong weekday.
 * `getUTCDay` counts from Sunday, which is the shift the modulo undoes.
 */
export function weekdayIndex(date: string): number {
  const [y, m, d] = date.slice(0, 10).split("-").map(Number);
  const at = new Date(Date.UTC(y, m - 1, d));
  return Number.isNaN(at.getTime()) ? 0 : (at.getUTCDay() + 6) % 7;
}

/**
 * Heading for a day of items: "Өнөөдөр", "Өчигдөр", else "Лхагва, 8 сарын 5".
 * Built from the digits rather than through the reader's locale, for the same
 * reason the day itself is.
 */
export function dayHeading(date: string, today: string, yesterday: string): string {
  const day = date.slice(0, 10);
  if (day === today) return "Өнөөдөр";
  if (day === yesterday) return "Өчигдөр";
  const [y, m, d] = day.split("-").map(Number);
  const weekday = WEEKDAYS[new Date(Date.UTC(y, m - 1, d)).getUTCDay()];
  return `${weekday}, ${MONTHS[m - 1]} ${d}`;
}

/** Ulaanbaatar's today and yesterday, for the two named headings. */
export function todayAndYesterday(): { today: string; yesterday: string } {
  const now = Date.now();
  return {
    today: ulaanbaatarDay(new Date(now)),
    yesterday: ulaanbaatarDay(new Date(now - 86_400_000)),
  };
}

/* -------------------------------------------------------------------------
   Calendar arithmetic on `YYYY-MM-DD`.

   Done on the digits, in UTC, because these are already Ulaanbaatar days:
   handing them to a local Date would shift a few of them by one.
   ------------------------------------------------------------------------- */

export function shiftDays(date: string, days: number): string {
  return new Date(Date.parse(`${date}T00:00:00Z`) + days * 86_400_000)
    .toISOString()
    .slice(0, 10);
}

/** The Monday of the week a date falls in. */
export function mondayOf(date: string): string {
  // getUTCDay is 0 on Sunday, which belongs to the week that started six days
  // earlier rather than to the one about to start.
  const weekday = (new Date(`${date}T00:00:00Z`).getUTCDay() + 6) % 7;
  return shiftDays(date, -weekday);
}

/** First and last day of the calendar month before the one `date` is in. */
export function previousMonth(date: string): { from: string; to: string } {
  const [year, month] = date.split("-").map(Number);
  return {
    from: new Date(Date.UTC(year, month - 2, 1)).toISOString().slice(0, 10),
    to: new Date(Date.UTC(year, month - 1, 0)).toISOString().slice(0, 10),
  };
}
