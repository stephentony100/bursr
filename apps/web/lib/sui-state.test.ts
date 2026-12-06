import { describe, expect, it } from "vitest";
import type { Payee, Payout } from "./domain";
import { NAIRA_BANK } from "./naira-payee";
import { suiUsdcToken } from "./sui-network";
import { suiOrdersFor } from "./sui-state";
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
