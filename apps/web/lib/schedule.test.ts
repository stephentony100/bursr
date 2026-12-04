import { describe, expect, it } from "vitest";
import { PayeeSchema } from "./domain";
import { invoiceDueOn, lastDueOn, localDay, localHour, mayPayOn, nextDueOn, paidDatesByPayee, payPeriodOf, payWords, scheduleWords } from "./schedule";

// Fridays are business weekly paydays; the last working day is the business monthly payday.
const RULES = { paydayWeekday: 5, monthlyPayday: 0 };
const amountUsd = "1000000";

describe("payment schedules", () => {
  it("weekly: the business payday, or the person's own weekday", () => {
    const r = { amountUsd, every: "week" as const };
    expect(lastDueOn(r, RULES, "2026-10-01", "2026-11-09")).toBe("2026-11-06"); // Monday → last Friday
    expect(nextDueOn(r, RULES, "2026-10-01", "2026-11-09")).toBe("2026-11-13");
    expect(lastDueOn(r, RULES, "2026-11-09", "2026-11-09")).toBeNull(); // never before the person was added
    const monday = { ...r, day: 1 };
    expect(lastDueOn(monday, RULES, "2026-10-01", "2026-11-09")).toBe("2026-11-09");
    expect(nextDueOn(monday, RULES, "2026-10-01", "2026-11-10")).toBe("2026-11-16");
  });

  it("monthly: the business payday follows the business; an own date stays put", () => {
    const r = { amountUsd, every: "month" as const };
    expect(nextDueOn(r, RULES, "2026-10-01", "2026-10-01")).toBe("2026-10-30"); // 31 Oct 2026 is a Saturday
    expect(nextDueOn(r, { ...RULES, monthlyPayday: 15 }, "2026-10-01", "2026-11-01")).toBe("2026-11-13"); // 15 Nov is a Sunday → Friday 13th
    expect(nextDueOn({ ...r, day: 25 }, { ...RULES, monthlyPayday: 15 }, "2026-10-01", "2026-11-01")).toBe("2026-11-25");
  });

  it("monthly: a date the month doesn't have moves to its last day, and weekends move to the Friday before", () => {
    expect(nextDueOn({ amountUsd, every: "month", day: 31 }, RULES, "2026-10-01", "2027-02-01")).toBe("2027-02-26"); // 28 Feb 2027 is a Sunday
    // 1 Aug 2026 is a Saturday: August's pay goes out on Friday 31 July.
    expect(nextDueOn({ amountUsd, every: "month", day: 1 }, RULES, "2026-07-01", "2026-07-15")).toBe("2026-07-31");
    expect(nextDueOn({ amountUsd, every: "month", day: 1 }, RULES, "2026-07-01", "2026-08-01")).toBe("2026-09-01");
  });

  it("each person's regular pay dates come from the handled keys; invoices and one-off payments don't count", () => {
    const paid = paidDatesByPayee(["a@2026-11-06", "a@2026-11-13", "a@2026-10-30", "b@2026-10-30", "inv:a@2026-12-01", "oneoff:a@2026-12-01", "oneoff:123"]);
    expect([...paid.entries()].sort()).toEqual([
      ["a", ["2026-10-30", "2026-11-06", "2026-11-13"]],
      ["b", ["2026-10-30"]],
    ]);
  });

  it("pay periods: a Monday-to-Sunday week, or the month the pay date is for", () => {
    const week = { amountUsd, every: "week" as const };
    expect(payPeriodOf(week, RULES, "2026-11-16")).toBe("2026-11-16"); // a Monday
    expect(payPeriodOf(week, RULES, "2026-11-13")).toBe("2026-11-09"); // Friday → that week's Monday
    expect(payPeriodOf(week, RULES, "2026-11-22")).toBe("2026-11-16"); // Sunday ends the week
    const month = { amountUsd, every: "month" as const };
    expect(payPeriodOf(month, RULES, "2026-10-30")).toBe("2026-10");
    // 1 Aug 2026 is a Saturday: a person paid on the 1st gets August's pay on Friday 31 July.
    const first = { ...month, day: 1 };
    expect(payPeriodOf(first, RULES, "2026-07-31")).toBe("2026-08");
    expect(payPeriodOf(first, RULES, "2026-07-01")).toBe("2026-07");
    // A date their rule doesn't produce (an old rule's date): its own month.
    expect(payPeriodOf({ ...month, day: 25 }, RULES, "2026-10-30")).toBe("2026-10");
  });

  it("a date may be paid only after the latest one paid, and only in a period not paid yet", () => {
    const week = { amountUsd, every: "week" as const };
    expect(mayPayOn(week, RULES, undefined, "2026-11-09")).toBe(true); // no history
    expect(mayPayOn(week, RULES, ["2026-11-13"], "2026-11-09")).toBe(false); // before the latest
    expect(mayPayOn(week, RULES, ["2026-11-13"], "2026-11-13")).toBe(false); // the same date
    expect(mayPayOn({ ...week, day: 1 }, RULES, ["2026-11-13"], "2026-11-16")).toBe(true); // a new week
    expect(mayPayOn(week, RULES, ["2026-11-16"], "2026-11-20")).toBe(false); // that week is paid
    const month = { amountUsd, every: "month" as const };
    expect(mayPayOn(month, RULES, ["2026-11-25"], "2026-11-30")).toBe(false); // November is paid
    expect(mayPayOn({ ...month, day: 25 }, RULES, ["2026-10-30"], "2026-11-25")).toBe(true); // November isn't
  });

  it("old 'every 2 weeks' records read as weekly; a weekly day must be a weekday", () => {
    const recurring = PayeeSchema.shape.recurring;
    expect(recurring.parse({ amountUsd, every: "two_weeks", startsOn: "2026-11-13" })).toEqual({ amountUsd, every: "week" });
    expect(() => recurring.parse({ amountUsd, every: "week", day: 7 })).toThrow();
    expect(recurring.parse(null)).toBeNull();
  });

  it("invoices: the day before the due date, at once if overdue, next payday without a date, or as soon as checked", () => {
    const rules = { ...RULES, invoiceTiming: "due" as const };
    expect(invoiceDueOn({ receivedOn: "2026-11-09", dueDate: "2026-11-20" }, rules)).toBe("2026-11-19");
    expect(invoiceDueOn({ receivedOn: "2026-11-09", dueDate: "2026-11-01" }, rules)).toBe("2026-11-09");
    expect(invoiceDueOn({ receivedOn: "2026-11-09", dueDate: null }, rules)).toBe("2026-11-13");
    expect(invoiceDueOn({ receivedOn: "2026-11-09", dueDate: "2026-11-20" }, { ...rules, invoiceTiming: "asap" })).toBe("2026-11-09");
  });

  it("uses the business's own calendar and clock, and says the schedule in plain words", () => {
    expect(localDay(new Date("2026-11-09T23:30:00Z"), "Africa/Lagos")).toBe("2026-11-10");
    expect(localHour(new Date("2026-11-09T06:59:00Z"), "Africa/Lagos")).toBe(7);
    expect(scheduleWords({ amountUsd, every: "week" }, RULES)).toBe("every Friday");
    expect(scheduleWords({ amountUsd, every: "week", day: 1 }, RULES)).toBe("every Monday");
    expect(scheduleWords({ amountUsd, every: "month", day: 22 }, RULES)).toBe("on the 22nd of each month");
    expect(scheduleWords({ amountUsd, every: "month" }, RULES)).toBe("on the last working day of each month");
    expect(payWords({ amountUsd, every: "month" })).toBe("Monthly pay");
  });
});
