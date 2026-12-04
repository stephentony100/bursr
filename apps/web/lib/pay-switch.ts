import { addDays, mayPayOn, nextDueOn, payWords, type PaidPay, type PaydayRules, type Recurring } from "./schedule";

// When the owner switches someone between weekly and monthly pay, this tells
// them plainly when that person was last paid and when the agent will pay
// them next. A mid-cycle switch can leave a gap or an overlap: the agent
// never pays one week or month twice, but it can't know whether pay is for
// time worked or time ahead, so the owner is told and left to settle any gap
// themselves (from the chat).

type Day = string; // YYYY-MM-DD

/** How far ahead to look for the first pay under the new schedule. */
const LOOKAHEAD_DAYS = 62;

export interface PaySwitchDates {
  /** The latest paid regular date on or before today, under the old schedule; null if never paid. */
  last: Day | null;
  /** The first date the agent will pay under the new schedule, within the lookahead; null if none. */
  next: Day | null;
}

/**
 * The last and next pay dates for a weekly ↔ monthly switch. null when there
 * is nothing to say: either side isn't a plain weekly/monthly schedule
 * (one-time or invoice), or the kind didn't actually change (a payday change
 * within the same week or month, or an amount change).
 */
export function paySwitchDates(
  oldRecurring: Recurring | null,
  newRecurring: Recurring | null,
  rules: PaydayRules,
  addedOn: Day,
  today: Day,
  paid: readonly PaidPay[] | undefined,
): PaySwitchDates | null {
  if (!oldRecurring || !newRecurring || oldRecurring.every === newRecurring.every) return null;

  const last = [...(paid ?? [])].filter((p) => p.on <= today).reduce<Day | null>((best, p) => (best === null || p.on > best ? p.on : best), null);

  const limit = addDays(today, LOOKAHEAD_DAYS);
  let from = today;
  let next: Day | null = null;
  while (from <= limit) {
    const d = nextDueOn(newRecurring, rules, addedOn, from);
    if (!d || d > limit) break;
    if (mayPayOn(newRecurring, rules, paid, d, today)) {
      next = d;
      break;
    }
    from = addDays(d, 1);
  }

  return { last, next };
}

const dayWords = (d: Day) => new Date(`${d}T12:00:00Z`).toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short", timeZone: "UTC" });

/**
 * Plain English for the owner: "<name>'s last weekly pay was <date>;
 * <name>'s first monthly pay will be <date>." Either half is left out when
 * its date is missing (never paid before; no next date within the
 * lookahead). When both halves are present, adds a reminder to settle any
 * gap or overlap from the chat (the agent can't tell whether pay is for time
 * worked or time ahead). null when there's nothing to say at all.
 */
export function paySwitchMessage(name: string, oldRecurring: Recurring, newRecurring: Recurring, dates: PaySwitchDates): string | null {
  const { last, next } = dates;
  if (!last && !next) return null;
  const lastPart = last ? `${name}'s last ${payWords(oldRecurring).toLowerCase()} was ${dayWords(last)}` : null;
  const nextPart = next ? `${name}'s first ${payWords(newRecurring).toLowerCase()} will be ${dayWords(next)}` : null;
  if (lastPart && nextPart) return `${lastPart}; ${nextPart}. If you owe ${name} for the time in between, pay it from the chat.`;
  return `${lastPart ?? nextPart}.`;
}
