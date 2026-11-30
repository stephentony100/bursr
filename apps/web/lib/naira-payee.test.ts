import { describe, expect, it } from "vitest";
import { addressProblem } from "./address";
import { STELLAR_USDC } from "./stellar-vault";
import { isNairaPayout, NAIRA_BANK, nairaAccountText, nairaAddress, parseNairaAddress } from "./naira-payee";
import { buildPolicy } from "./policy";
import type { Payee, Rules } from "./domain";

describe("people paid in naira", () => {
  it("keeps the bank and account number together, and reads them back", () => {
    expect(nairaAddress("058", "0123456789")).toBe("058:0123456789");
    expect(parseNairaAddress("058:0123456789")).toEqual({ bankCode: "058", accountNumber: "0123456789" });
    expect(parseNairaAddress("058:12345")).toBeNull();
    expect(parseNairaAddress("GABC")).toBeNull();
  });

  it("checks the account number like any other address", () => {
    expect(addressProblem("ngn-bank", "058:0123456789")).toBeNull();
    expect(addressProblem("ngn-bank", "058:123")).toMatch(/10-digit/);
  });

  it("says the bank and name in plain words", () => {
    expect(nairaAccountText({ address: "058:0123456789", memo: "ADA OBI" })).toBe("ADA OBI · GTBank 0123456789");
  });

  it("never puts a bank account on the list the agent may pay", () => {
    const rules = {
      weeklyCapUsd: "50000000",
      perPaymentCapUsd: "20000000",
      approvalThresholdUsd: "20000000",
      treasury: STELLAR_USDC,
      payoutTokens: [STELLAR_USDC],
      paydayWeekday: 5,
      timeZone: "Africa/Lagos",
      frozen: false,
      autopilot: true,
      invoiceTiming: "due",
      fee: null,
    } as Rules;
    const wallet = { id: "a", payout: { token: STELLAR_USDC, address: "GAAA", memo: null } } as Payee;
    const bank = { id: "b", payout: { token: NAIRA_BANK, address: "058:0123456789", memo: "ADA OBI" } } as Payee;
    expect(isNairaPayout(bank.payout)).toBe(true);
    expect(isNairaPayout(wallet.payout)).toBe(false);
    const list = buildPolicy(rules, [wallet, bank]).destinations.list as { address: string }[];
    expect(list.map((d) => d.address)).toEqual(["GAAA"]);
  });
});
