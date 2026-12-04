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

const REGULAR_KEY = /^(.+)@(\d{4}-\d{2}-\d{2})$/;

/** A regular pay already handled: its date, and the week or month it was for (null on payments saved before that was stored). */
export interface PaidPay {
  on: Day;
  period: string | null;
}

/**
 * Each person's regular pays already handled, oldest first, from dueKeys ("<payeeId>@YYYY-MM-DD"; "inv:" and
 * "oneoff:" keys don't count). Given a map of dueKey → saved pay period (lib/plans.ts handledDueKeys), each keeps its period.
 */
export function paidDatesByPayee(keys: Iterable<string | readonly [string, string | null]>): Map<string, PaidPay[]> {
  const paid = new Map<string, PaidPay[]>();
  for (const entry of keys) {
    const [key, period] = typeof entry === "string" ? [entry, null] : entry;
    if (key.startsWith("inv:") || key.startsWith("oneoff:")) continue;
    const m = REGULAR_KEY.exec(key);
    if (!m) continue;
    const [, payeeId, on] = m;
    paid.set(payeeId, [...(paid.get(payeeId) ?? []), { on, period }]);
  }
  for (const pays of paid.values()) pays.sort((a, b) => a.on.localeCompare(b.on));
  return paid;
}

/**
 * The pay period a due date belongs to: its Monday-to-Sunday week ("YYYY-MM-DD"
 * of the Monday) for weekly people; for monthly people the month the date is
 * for ("YYYY-MM"), which is next month when a weekend move pulled next month's
 * pay date back (a Saturday 1st paid on Friday the 31st). A date their current
 * rule doesn't produce (an old rule's date) counts for its own month.
 * Saved on each regular payment when it is made (PlanItem.payPeriod), so a later payday change can't refile it.
 */
export function payPeriodOf(r: Recurring, rules: PaydayRules, d: Day): string {
  if (r.every === "week") return addDays(d, -((weekday(d) + 6) % 7));
  const next = nextMonthStart(d);
  if (d !== monthlyPayDate(d, monthlyDay(r, rules)) && d === monthlyPayDate(next, monthlyDay(r, rules))) return next.slice(0, 7);
  return d.slice(0, 7);
}

/**
 * True when the agent may pay `d` to someone whose handled regular pays are
 * `paid`: after the latest of them up to `today` (never a catch-up on or before
 * it; a pay early for a later date doesn't count here), and in a pay period none
 * of them is in (each one's saved period; for older payments, or one saved as a
 * week for someone now paid monthly or the reverse, the period its date has
 * under the current rule). Each person is paid once per week or month,
 * so changing a payday neither pays a period twice nor skips one.
 */
export function mayPayOn(r: Recurring, rules: PaydayRules, paid: readonly PaidPay[] | undefined, d: Day, today: Day): boolean {
  if (!paid?.length) return true;
  if (paid.some((p) => p.on >= d && p.on <= today)) return false;
  const period = payPeriodOf(r, rules, d);
  return !paid.some((p) => (p.period && isPeriodOfKind(p.period, r) ? p.period : payPeriodOf(r, rules, p.on)) === period);
}

/** True when a saved pay period is of the person's current kind: a week ("YYYY-MM-DD", its Monday) or a month ("YYYY-MM"). */
function isPeriodOfKind(period: string, r: Recurring): boolean {
  return period.length === (r.every === "week" ? 10 : 7);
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
