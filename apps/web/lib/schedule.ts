import type { Payee, Rules } from "./domain";

// When a payment is due, as calendar dates ("YYYY-MM-DD") in the business's
// own time zone. Pure functions: the agent asks "what is due by today?" every
// time it wakes. Weekly people are paid on the business weekly payday or their
// own weekday; monthly people on the business monthly payday or their own date.

export type Recurring = NonNullable<Payee["recurring"]>;
export type PaydayRules = Pick<Rules, "paydayWeekday" | "monthlyPayday">;
type Day = string; // YYYY-MM-DD

export const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
/** The agent pays from this hour (business time) on a payday. */
export const PAY_FROM_HOUR = 8;

const MS_DAY = 24 * 60 * 60 * 1000;
const toUtc = (d: Day) => Date.parse(`${d}T00:00:00Z`);
const fromUtc = (ms: number): Day => new Date(ms).toISOString().slice(0, 10);
export const addDays = (d: Day, n: number): Day => fromUtc(toUtc(d) + n * MS_DAY);
const weekday = (d: Day) => new Date(toUtc(d)).getUTCDay();
const isWeekend = (d: Day) => weekday(d) === 0 || weekday(d) === 6;
const daysInMonth = (d: Day) => new Date(Date.UTC(Number(d.slice(0, 4)), Number(d.slice(5, 7)), 0)).getUTCDate();
const monthStart = (d: Day): Day => `${d.slice(0, 7)}-01`;
const nextMonthStart = (d: Day): Day => addDays(monthStart(d), daysInMonth(d));

/** The calendar date it is now for the business. */
export function localDay(now: Date, timeZone: string): Day {
  return new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(now);
}

/** The hour (0–23) it is now for the business. */
export function localHour(now: Date, timeZone: string): number {
  return Number(new Intl.DateTimeFormat("en-GB", { timeZone, hour: "2-digit", hourCycle: "h23" }).format(now));
}

/** The first business weekly payday on or after a date. */
export function paydayOnOrAfter(d: Day, paydayWeekday: number): Day {
  return addDays(d, (paydayWeekday - weekday(d) + 7) % 7);
}

function weeklyDay(r: Recurring, rules: PaydayRules): number {
  return r.every === "week" && r.day !== undefined ? r.day : rules.paydayWeekday;
}

function monthlyDay(r: Recurring, rules: PaydayRules): number {
  return r.every === "month" && r.day !== undefined ? r.day : rules.monthlyPayday;
}

/** The pay date in the month of `anyDayInMonth`: the date (or the month's last day), moved back to the Friday before if it falls on a weekend. 0 = the last working day. */
export function monthlyPayDate(anyDayInMonth: Day, date: number): Day {
  const last = daysInMonth(anyDayInMonth);
  let d = addDays(monthStart(anyDayInMonth), (date === 0 ? last : Math.min(date, last)) - 1);
  while (isWeekend(d)) d = addDays(d, -1);
  return d;
}

function isDueDay(r: Recurring, rules: PaydayRules, d: Day): boolean {
  if (r.every === "week") return weekday(d) === weeklyDay(r, rules);
  const date = monthlyDay(r, rules);
  // A weekend move can pull next month's pay date (a Saturday 1st) back into this month.
  return d === monthlyPayDate(d, date) || d === monthlyPayDate(nextMonthStart(d), date);
}

/** The most recent due date on or before `today` (never before the person was added); null if none. */
export function lastDueOn(r: Recurring, rules: PaydayRules, addedOn: Day, today: Day): Day | null {
  for (let n = 0; n <= 62; n++) {
    const d = addDays(today, -n);
    if (d < addedOn) return null;
    if (isDueDay(r, rules, d)) return d;
  }
  return null;
}

/** The next due date on or after `from`. */
export function nextDueOn(r: Recurring, rules: PaydayRules, addedOn: Day, from: Day): Day | null {
  for (let n = 0; n <= 62; n++) {
    const d = addDays(from, n);
    if (d >= addedOn && isDueDay(r, rules, d)) return d;
  }
  return null;
}

/**
 * The fewest days between two regular payments to one person. A changed payday
 * never pays a period twice: no pay date within this gap after the latest one
 * paid. The Sui vault's standing orders enforce the same gap.
 */
export const MIN_GAP_DAYS = { week: 6, month: 27 } as const;

const REGULAR_KEY = /^(.+)@(\d{4}-\d{2}-\d{2})$/;

/** Each person's latest regular pay date already handled, from dueKeys ("<payeeId>@YYYY-MM-DD"; "inv:" and "oneoff:" keys don't count). */
export function latestPaidDates(keys: Iterable<string>): Map<string, Day> {
  const latest = new Map<string, Day>();
  for (const key of keys) {
    if (key.startsWith("inv:") || key.startsWith("oneoff:")) continue;
    const m = REGULAR_KEY.exec(key);
    if (!m) continue;
    const [, payeeId, d] = m;
    const before = latest.get(payeeId);
    if (!before || d > before) latest.set(payeeId, d);
  }
  return latest;
}

/** True when `d` may be paid to someone whose latest handled pay date is `latest`: never on or before it, never within the minimum gap after it. */
export function clearOfLastPay(r: Recurring, latest: Day | null | undefined, d: Day): boolean {
  return !latest || d >= addDays(latest, MIN_GAP_DAYS[r.every]);
}

/** What a regular payment is for, as the feed and the chat say it. */
export function payWords(r: Recurring): "Weekly pay" | "Monthly pay" {
  return r.every === "week" ? "Weekly pay" : "Monthly pay";
}

const ordinal = (n: number) => `${n}${n % 10 === 1 && n !== 11 ? "st" : n % 10 === 2 && n !== 12 ? "nd" : n % 10 === 3 && n !== 13 ? "rd" : "th"}`;

/** Plain words for a schedule: "every Friday", "on the 25th of each month"… */
export function scheduleWords(r: Recurring, rules: PaydayRules): string {
  if (r.every === "week") return `every ${WEEKDAYS[weeklyDay(r, rules)]}`;
  const n = monthlyDay(r, rules);
  return n === 0 ? "on the last working day of each month" : `on the ${ordinal(n)} of each month`;
}

/**
 * When an invoice should be paid. "asap": the day it passed its checks.
 * "due": the day before its due date (overdue ones at once); no due date
 * printed: the first payday after it arrived.
 */
export function invoiceDueOn(
  inv: { receivedOn: Day; dueDate: string | null },
  rules: Pick<Rules, "paydayWeekday" | "invoiceTiming">,
): Day {
  if (rules.invoiceTiming === "asap") return inv.receivedOn;
  if (inv.dueDate && /^\d{4}-\d{2}-\d{2}$/.test(inv.dueDate)) {
    const dayBefore = addDays(inv.dueDate, -1);
    return dayBefore < inv.receivedOn ? inv.receivedOn : dayBefore;
  }
  return paydayOnOrAfter(inv.receivedOn, rules.paydayWeekday);
}
