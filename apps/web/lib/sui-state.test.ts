import { describe, expect, it } from "vitest";
import type { Payee, Payout } from "./domain";
import { NAIRA_BANK } from "./naira-payee";
import { suiUsdcToken } from "./sui-network";
import { needsNairaRate, suiOrdersFor, suiStateChanges } from "./sui-state";
import { payee, USDT_TRON } from "./test-fixtures";

// The standing orders the owner signs into the Sui vault: the most the agent may
// pay each person each week or month, in USDC units.

const USDC = suiUsdcToken();
const onSui: Payout = { token: USDC, address: `0x${"a1".repeat(32)}`, memo: null };
const onTron: Payout = { token: USDT_TRON, address: "TXYZ1234567890abcdefghijklmnopqrst", memo: null };
const weekly = (id: string, payout: Payout, amountUsd: string): Payee => payee({ id, payout, recurring: { amountUsd, every: "week" } });

describe("suiOrdersFor", () => {
  it("someone paid in USDC on Sui: exactly their pay", () => {
    expect(suiOrdersFor([weekly("ada", onSui, "50000000")])).toEqual({ ada: { kind: 0, max: "50000000" } });
  });

  it("someone paid on another chain: 3% headroom above their pay, for the exchange fee", () => {
    expect(suiOrdersFor([weekly("tunde", onTron, "50000000")])).toEqual({ tunde: { kind: 0, max: "51500000" } });
  });

  it("the headroom rounds up to the next USDC unit, never down", () => {
    // 33.333333 × 1.03 = 34.33333299
    expect(suiOrdersFor([weekly("tunde", onTron, "33333333")]).tunde.max).toBe("34333333");
  });

  it("people paid in naira keep their dollar pay (the owner pays them, not 1Click from the vault)", () => {
    const naira: Payout = { token: NAIRA_BANK, address: "058:0123456789", memo: null };
    expect(suiOrdersFor([weekly("kemi", naira, "50000000")])).toEqual({ kemi: { kind: 0, max: "50000000" } });
  });
});

describe("suiOrdersFor: pay fixed in naira", () => {
  const naira: Payout = { token: NAIRA_BANK, address: "058:0123456789", memo: null };
  const ada = (amountNgn: string, every: "week" | "month" = "week"): Payee => payee({ id: "ada", payout: naira, recurring: { amountUsd: "50000000", amountNgn, every } });

  it("the ceiling is the naira at today's rate plus 5%, with the rate kept", () => {
    expect(suiOrdersFor([ada("8000000")], { koboPerUsd: 160_000n })).toEqual({ ada: { kind: 0, max: "52500000", ngn: "8000000", koboPerUsd: "160000" } });
  });

  it("while the naira and schedule stay as signed, the signed ceiling and rate stand: the rate moving asks nothing of the owner", () => {
    const signed = { tzShifted: 900, orders: { ada: { kind: 0 as const, max: "52500000", ngn: "8000000", koboPerUsd: "160000" } } };
    expect(suiOrdersFor([ada("8000000")], { signed, koboPerUsd: 150_000n })).toEqual(signed.orders);
    expect(needsNairaRate([ada("8000000")], signed)).toBe(false);
  });

  it("a new naira amount (or schedule) is priced at today's rate, so it needs the owner's confirm", () => {
    const signed = { tzShifted: 900, orders: { ada: { kind: 0 as const, max: "52500000", ngn: "8000000", koboPerUsd: "160000" } } };
    expect(needsNairaRate([ada("9000000")], signed)).toBe(true);
    const want = { tzShifted: 900, orders: suiOrdersFor([ada("9000000")], { signed, koboPerUsd: 150_000n }) };
    expect(want.orders.ada).toEqual({ kind: 0, max: "63000000", ngn: "9000000", koboPerUsd: "150000" });
    const policy = { destinations: { list: [] } } as never;
    const changes = suiStateChanges({ policy, state: want }, { policy, state: signed }, { payees: [], orders: [] }, { person: () => "Ada", address: (a) => a });
    expect(changes).toEqual({ lines: ["Pay Ada ₦90,000 a week: up to $63.00 (₦1,500 per $1, plus 5%)"], onlyTighter: false });
    expect(needsNairaRate([ada("8000000", "month")], signed)).toBe(true);
  });

  it("refuses to make up a ceiling without a rate", () => {
    expect(() => suiOrdersFor([ada("8000000")])).toThrow(/naira rate/);
  });
});
