import { describe, expect, it } from "vitest";
import { earnedOn, owedOn, withdrawable } from "./earnings";

const FEE = "GFEEACCOUNT";
const order = (o: Partial<Parameters<typeof earnedOn>[0]>) => ({ kind: "on", status: "done", provider: "linq", usdMicros: "20000000", bursrFeeMicros: "100000", setupFeeMicros: "500000", deliverTo: FEE, ...o });

describe("Bursr's earnings", () => {
  it("counts fees once Bursr has taken them", () => {
    expect(earnedOn(order({}))).toBe(600_000n);
    expect(earnedOn(order({ kind: "off", status: "paying" }))).toBe(600_000n);
    expect(earnedOn(order({ kind: "off", status: "done" }))).toBe(600_000n);
  });

  it("doesn't count fees on orders that haven't paid, failed, or are being refunded", () => {
    for (const status of ["awaiting_payment", "paying", "failed", "expired"]) expect(earnedOn(order({ status }))).toBe(0n);
    for (const status of ["quoted", "failed", "refund_pending", "refunding", "refunded"]) expect(earnedOn(order({ kind: "off", status }))).toBe(0n);
  });

  it("treats naira-in on its way to a vault, and refunds on their way back, as the business's money", () => {
    expect(owedOn(order({ status: "paying" }), FEE)).toBe(20_600_000n);
    expect(owedOn(order({ status: "delivering" }), FEE)).toBe(20_600_000n);
    expect(owedOn(order({ kind: "off", status: "refund_pending" }), FEE)).toBe(20_600_000n);
    expect(owedOn(order({}), FEE)).toBe(0n);
    expect(owedOn(order({ status: "paying", deliverTo: "CVAULT" }), FEE)).toBe(0n);
    expect(owedOn(order({ status: "paying", provider: "practice" }), FEE)).toBe(0n);
  });

  it("never lets more out than was earned, or than the account holds beyond what it owes", () => {
    expect(withdrawable({ earned: 10n, withdrawn: 3n, balance: 100n, owed: 0n })).toBe(7n);
    expect(withdrawable({ earned: 10n, withdrawn: 0n, balance: 25n, owed: 20n })).toBe(5n);
    expect(withdrawable({ earned: 10n, withdrawn: 10n, balance: 100n, owed: 0n })).toBe(0n);
    expect(withdrawable({ earned: 10n, withdrawn: 0n, balance: 5n, owed: 20n })).toBe(0n);
  });
});
