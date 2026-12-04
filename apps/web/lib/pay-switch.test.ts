import { describe, expect, it } from "vitest";
import { paySwitchDates, paySwitchMessage } from "./pay-switch";

// Fridays are business weekly paydays; the last working day is the business monthly payday.
const RULES = { paydayWeekday: 5, monthlyPayday: 0 };
const amountUsd = "1000000";
const week = { amountUsd, every: "week" as const };
const month = { amountUsd, every: "month" as const };
const old = (...entries: [string, string | null][]) => entries.map(([on, period]) => ({ on, period }));

describe("switching someone between weekly and monthly pay", () => {
  it("weekly paid once, switched to monthly on the Monday after", () => {
    const paid = old(["2026-11-06", null]);
    const dates = paySwitchDates(week, month, RULES, "2026-10-01", "2026-11-09", paid);
    expect(dates).toEqual({ last: "2026-11-06", next: "2026-12-31" });
    expect(paySwitchMessage("Tunde", week, month, dates!)).toBe(
      "Tunde's last weekly pay was Fri 6 Nov; Tunde's first monthly pay will be Thu 31 Dec. If you owe Tunde for the time in between, pay it from the chat.",
    );
  });

  it("weekly paid four times in November, switched on Wed 2 Dec", () => {
    const paid = old(["2026-11-06", null], ["2026-11-13", null], ["2026-11-20", null], ["2026-11-27", null]);
    const dates = paySwitchDates(week, month, RULES, "2026-10-01", "2026-12-02", paid);
    expect(dates?.next).toBe("2026-12-31");
  });

  it("monthly paid Mon 30 Nov, switched to weekly Fridays on 2 Dec", () => {
    const paid = old(["2026-11-30", null]);
    const dates = paySwitchDates(month, week, RULES, "2026-10-01", "2026-12-02", paid);
    expect(dates).toEqual({ last: "2026-11-30", next: "2026-12-11" });
  });

  it("never paid before: last is null, and the message only has the first pay", () => {
    const dates = paySwitchDates(week, month, RULES, "2026-11-09", "2026-11-09", undefined);
    expect(dates?.last).toBeNull();
    expect(paySwitchMessage("Bisi", week, month, dates!)).toBe("Bisi's first monthly pay will be Mon 30 Nov.");
  });

  it("no next date within the lookahead: the message only has the last pay, with no advice line", () => {
    const dates = { last: "2026-11-06", next: null };
    expect(paySwitchMessage("Tunde", week, month, dates)).toBe("Tunde's last weekly pay was Fri 6 Nov.");
  });

  it("a payday change within the same kind isn't a switch: no dates, no message", () => {
    expect(paySwitchDates(week, { ...week, day: 1 }, RULES, "2026-10-01", "2026-11-09", old(["2026-11-06", null]))).toBeNull();
    expect(paySwitchDates(month, { ...month, day: 15 }, RULES, "2026-10-01", "2026-11-09", undefined)).toBeNull();
  });

  it("one-time or invoice (no recurring) on either side: no message", () => {
    expect(paySwitchDates(null, month, RULES, "2026-10-01", "2026-11-09", undefined)).toBeNull();
    expect(paySwitchDates(week, null, RULES, "2026-10-01", "2026-11-09", undefined)).toBeNull();
  });
});
