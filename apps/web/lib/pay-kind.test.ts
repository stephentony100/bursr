import { describe, expect, it } from "vitest";
import { payKindFrom } from "./pay-kind";

const form = (o: Record<string, string>) => (n: string) => o[n] ?? "";

describe("how a person is paid, from the form", () => {
  it("weekly or monthly on the business payday, or their own day", () => {
    expect(payKindFrom(form({ payKind: "week", payAmount: "80" }))).toEqual({ recurring: { amountUsd: "80000000", every: "week" }, oneTime: false });
    expect(payKindFrom(form({ payKind: "week", payAmount: "80", payDayWeek: "1" }))).toEqual({ recurring: { amountUsd: "80000000", every: "week", day: 1 }, oneTime: false });
    expect(payKindFrom(form({ payKind: "month", payAmount: "300.50", payDayMonth: "31" }))).toEqual({ recurring: { amountUsd: "300500000", every: "month", day: 31 }, oneTime: false });
    expect(payKindFrom(form({ payKind: "month", payAmount: "300", payDayMonth: "0" }))).toEqual({ recurring: { amountUsd: "300000000", every: "month", day: 0 }, oneTime: false });
  });

  it("one-time and by invoice have no regular pay", () => {
    expect(payKindFrom(form({ payKind: "once" }))).toEqual({ recurring: null, oneTime: true });
    expect(payKindFrom(form({ payKind: "invoice" }))).toEqual({ recurring: null, oneTime: false });
    expect(payKindFrom(form({}))).toEqual({ recurring: null, oneTime: false }); // the form's default: by invoice
  });

  it("an amount typed for one-time or by invoice is never dropped silently", () => {
    const message = "Choose Every week or Every month to set regular pay.";
    expect(() => payKindFrom(form({ payKind: "once", payAmount: "50" }))).toThrow(message);
    expect(() => payKindFrom(form({ payKind: "invoice", payAmount: "80" }))).toThrow(message);
    expect(() => payKindFrom(form({ payAmount: "80" }))).toThrow(message);
    expect(payKindFrom(form({ payKind: "invoice", payAmount: " " }))).toEqual({ recurring: null, oneTime: false });
  });

  it("asks for an amount and a sensible day", () => {
    expect(() => payKindFrom(form({ payKind: "week" }))).toThrow(/how much/i);
    expect(() => payKindFrom(form({ payKind: "week", payAmount: "80", payDayWeek: "9" }))).toThrow(/day/i);
    expect(() => payKindFrom(form({ payKind: "week", payAmount: "-1" }))).toThrow();
  });
});

describe("pay fixed in naira (Sui edition), from the form", () => {
  it("stores the naira in kobo, never as a float; the dollars are worked out when it's saved", () => {
    expect(payKindFrom(form({ payKind: "week", payAmountNgn: "80,000" }))).toEqual({ recurring: { amountUsd: "0", amountNgn: "8000000", every: "week" }, oneTime: false });
    expect(payKindFrom(form({ payKind: "month", payAmountNgn: "₦150000.50", payDayMonth: "0" }))).toEqual({
      recurring: { amountUsd: "0", amountNgn: "15000050", every: "month", day: 0 },
      oneTime: false,
    });
  });

  it("refuses naira that isn't an amount, and naira pay with no schedule", () => {
    for (const bad of ["abc", "0", "80,00", "1.234", "-5"]) expect(() => payKindFrom(form({ payKind: "week", payAmountNgn: bad }))).toThrow(/naira/);
    expect(() => payKindFrom(form({ payKind: "once", payAmountNgn: "80,000" }))).toThrow(/Every week or Every month/);
  });
});
