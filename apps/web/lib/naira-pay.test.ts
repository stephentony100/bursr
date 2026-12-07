import { afterEach, describe, expect, it, vi } from "vitest";
import type { Rules } from "./domain";
import { NAIRA_BANK } from "./naira-payee";
import {
  checkNairaRate,
  formatNaira,
  koboPerUsdFrom,
  mentionsNaira,
  nairaAmountsIn,
  nairaCeilingUnits,
  nairaPayProblem,
  nairaQuote,
  nairaRateCardText,
  nairaToUsdMicros,
  ownerMarkedDollars,
  parseNairaAmount,
  paysInNaira,
  suiNairaRate,
  withoutNairaAmounts,
} from "./naira-pay";
import { PRACTICE_KOBO_PER_USD } from "./ramp";
import { suiUsdcToken } from "./sui-network";
import { USDC_NEAR } from "./test-fixtures";

// Pay fixed in naira (Sui edition, spec §4 option A): naira in kobo, dollars in
// micro-dollars, USDC in units. Integers only, rounded so the owner is never
// short: prices round up to whole cents, ceilings round up to the next unit.

const NGN = (naira: number) => BigInt(naira) * 100n; // kobo
const RATE = (naira: number) => BigInt(naira) * 100n; // kobo per $1

describe("nairaToUsdMicros: the dollar price of naira pay, rounded up to whole cents", () => {
  it("an exact amount stays exact", () => {
    expect(nairaToUsdMicros(NGN(80_000), RATE(1_600))).toBe(50_000_000n); // $50.00
  });

  it("anything over a whole cent rounds UP to the next cent, never down", () => {
    // ₦80,000 / 1,655 = 48.3383…  → $48.34
    expect(nairaToUsdMicros(NGN(80_000), RATE(1_655))).toBe(48_340_000n);
    // ₦1 / 1,600 = $0.000625 → $0.01
    expect(nairaToUsdMicros(NGN(1), RATE(1_600))).toBe(10_000n);
    // A rate with kobo: ₦50,000 / 1,655.50 = 30.2023… → $30.21
    expect(nairaToUsdMicros(NGN(50_000), 165_550n)).toBe(30_210_000n);
  });

  it("is always a whole number of cents", () => {
    for (const rate of [159_999n, 160_001n, 165_537n, 99_999n]) {
      for (const ngn of [1n, 99n, 8_000_000n, 12_345_678n]) expect(nairaToUsdMicros(ngn, rate) % 10_000n).toBe(0n);
    }
  });

  it("refuses a rate that isn't one", () => {
    expect(() => nairaToUsdMicros(NGN(1), 0n)).toThrow(/naira rate/);
  });
});

describe("nairaCeilingUnits: the standing order's ceiling, ceil(ngn / rate × 1.05), in USDC units", () => {
  it("is 5% over the naira at the signing rate", () => {
    // ₦80,000 at ₦1,600 = $50 → $52.50
    expect(nairaCeilingUnits(NGN(80_000), RATE(1_600), 6)).toBe(52_500_000n);
  });

  it("rounds up to the next USDC unit", () => {
    // 80,000 × 1.05 / 1,655 = 50.75528700906… → 50.755288
    expect(nairaCeilingUnits(NGN(80_000), RATE(1_655), 6)).toBe(50_755_288n);
    // The exact integer: ceil(8,000,000 × 10^6 × 105 / (165,500 × 100)).
    expect(nairaCeilingUnits(NGN(80_000), RATE(1_655), 6)).toBe((8_000_000n * 1_000_000n * 105n + 16_550_000n - 1n) / 16_550_000n);
  });

  it("is never below the price at that rate (a tiny amount's 5% is under a cent)", () => {
    // ₦10 at ₦1,600 = $0.00625 → priced $0.01; 5% over is $0.0065625
    expect(nairaCeilingUnits(NGN(10), RATE(1_600), 6)).toBe(10_000n);
    expect(nairaCeilingUnits(NGN(10), RATE(1_600), 6)).toBeGreaterThanOrEqual(nairaToUsdMicros(NGN(10), RATE(1_600)));
  });

  it("a price at the same rate always fits under it; 5% more doesn't", () => {
    const max = nairaCeilingUnits(NGN(80_000), RATE(1_600), 6);
    expect(nairaToUsdMicros(NGN(80_000), RATE(1_600))).toBeLessThanOrEqual(max);
    // The naira weakens to ₦1,500: $53.34, over $52.50.
    expect(nairaToUsdMicros(NGN(80_000), RATE(1_500))).toBeGreaterThan(max);
  });
});

describe("koboPerUsdFrom: the provider's rate in whole kobo", () => {
  it("reads numbers and strings, rounding fractions of a kobo down", () => {
    expect(koboPerUsdFrom(1655)).toBe(165_500n);
    expect(koboPerUsdFrom("1655.5")).toBe(165_550n);
    expect(koboPerUsdFrom(1655.375)).toBe(165_537n);
  });

  it("refuses zero, negatives and anything that isn't a plain number", () => {
    for (const bad of [0, -1600, "abc", "", Number.NaN, Number.POSITIVE_INFINITY, 1e21]) expect(() => koboPerUsdFrom(bad)).toThrow(/naira rate/);
  });
});

describe("formatNaira", () => {
  it("shows whole naira without kobo, and kobo when there are some", () => {
    expect(formatNaira(NGN(80_000))).toBe("₦80,000");
    expect(formatNaira(8_000_050n)).toBe("₦80,000.50");
    expect(formatNaira(NGN(1_234_567))).toBe("₦1,234,567");
  });
});

describe("the over-ceiling card", () => {
  it("reads like the spec, dollars to cents", () => {
    expect(nairaRateCardText(NGN(80_000), 53_340_000n, 50_000_000n)).toBe("₦80,000 now costs $53.34, up from $50.00. Pay it?");
  });
});

describe("reading naira in the owner's words", () => {
  it("finds ₦, N, NGN and 'naira' figures, as kobo", () => {
    expect(nairaAmountsIn("Pay Ada ₦50,000 for the cleaning")).toEqual([NGN(50_000)]);
    expect(nairaAmountsIn("pay ada N50,000")).toEqual([NGN(50_000)]);
    expect(nairaAmountsIn("pay ada n 50000")).toEqual([NGN(50_000)]);
    expect(nairaAmountsIn("Pay Ada 50,000 naira")).toEqual([NGN(50_000)]);
    expect(nairaAmountsIn("Pay Ada NGN 50,000.50")).toEqual([5_000_050n]);
    expect(nairaAmountsIn("₦1,500 for Ada and ₦2,000.5 for Ben")).toEqual([NGN(1_500), 200_050n]);
  });

  it("never reads a dollar figure, or a figure that isn't well formed, as naira", () => {
    expect(nairaAmountsIn("Pay Ada $50")).toEqual([]);
    expect(nairaAmountsIn("Pay Ada 50")).toEqual([]);
    expect(nairaAmountsIn("Pay Ada ₦50,00")).toEqual([]); // bad grouping
    expect(nairaAmountsIn("Pay Ada ₦50.555")).toEqual([]); // finer than kobo
    expect(nairaAmountsIn("Pay Ada ₦0")).toEqual([]);
    expect(nairaAmountsIn("in 5 days")).toEqual([]);
  });

  it("parses a plain naira amount from the model without floats", () => {
    expect(parseNairaAmount("50,000")).toBe(NGN(50_000));
    expect(parseNairaAmount("₦50000.5")).toBe(5_000_050n);
    expect(parseNairaAmount("90071992547409931")).toBe(9_007_199_254_740_993_100n); // beyond a float's integers
    for (const bad of ["", "abc", "50,00", "1.234", "-5", "0", "5e3"]) expect(parseNairaAmount(bad)).toBeNull();
  });

  it("takes naira figures out of a message, so they are never read as dollars", () => {
    expect(withoutNairaAmounts("Pay Ada ₦50,000 now").replace(/\s+/g, " ")).toBe("Pay Ada now");
    expect(mentionsNaira("Pay Ada ₦50,000")).toBe(true);
    expect(mentionsNaira("Pay Ada $50")).toBe(false);
  });
});

describe("who has pay fixed in naira", () => {
  const sui = { treasury: suiUsdcToken() } as Pick<Rules, "treasury">;
  const near = { treasury: USDC_NEAR } as Pick<Rules, "treasury">;
  const usdcOnSui = { token: suiUsdcToken() };

  it("only someone paid in naira, with naira pay, in the Sui edition", () => {
    expect(paysInNaira(sui, { payout: { token: NAIRA_BANK }, recurring: { amountNgn: "8000000" } })).toBe(true);
    expect(paysInNaira(sui, { payout: { token: NAIRA_BANK }, recurring: {} })).toBe(false); // older dollar pay
    expect(paysInNaira(near, { payout: { token: NAIRA_BANK }, recurring: { amountNgn: "8000000" } })).toBe(false);
  });

  it("validates both ways round in the Sui edition", () => {
    expect(nairaPayProblem(sui, { token: NAIRA_BANK }, { amountNgn: "8000000" })).toBeNull();
    expect(nairaPayProblem(sui, { token: NAIRA_BANK }, {})).toMatch(/Set their pay in naira/);
    expect(nairaPayProblem(sui, usdcOnSui, { amountNgn: "8000000" })).toMatch(/Only people paid in naira/);
    expect(nairaPayProblem(sui, usdcOnSui, {})).toBeNull();
    // No regular pay: nothing to check.
    expect(nairaPayProblem(sui, { token: NAIRA_BANK }, null)).toBeNull();
  });

  it("other editions: naira pay is refused, and people paid in naira keep dollar pay as before", () => {
    expect(nairaPayProblem(near, { token: NAIRA_BANK }, { amountNgn: "8000000" })).toMatch(/part of Bursr on Sui/);
    expect(nairaPayProblem(near, { token: NAIRA_BANK }, {})).toBeNull();
  });
});

describe("the plan item's naira price", () => {
  it("carries the rate and the naira, and the dollars in USDC units", () => {
    const q = nairaQuote(NGN(80_000), RATE(1_655), 6, new Date("2026-12-09T10:00:00Z"));
    expect(q).toEqual({ amountIn: "48340000", minAmountIn: "48340000", amountOut: "8000000", withdrawFee: "0", timeEstimateSec: 60, at: "2026-12-09T10:00:00.000Z", rate: "165500", ngnKobo: "8000000" });
  });
});

describe("today's rate", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("practice: the practice rate, with no network", async () => {
    vi.stubEnv("BURSAR_MODE", "dry-run");
    expect(await suiNairaRate()).toBe(PRACTICE_KOBO_PER_USD);
    vi.stubEnv("BURSAR_MODE", "live");
    vi.stubEnv("BURSR_CHAIN", "sui");
    vi.stubEnv("SUI_NETWORK", "testnet");
    vi.stubEnv("LINQ_MODE", "live");
    expect(await suiNairaRate()).toBe(PRACTICE_KOBO_PER_USD); // Linq has no testnet
  });
});

describe("naira figures with letters after them", () => {
  it("reads exactly k (thousand) and m (million), in integers", () => {
    expect(nairaAmountsIn("Pay Ada ₦50k")).toEqual([NGN(50_000)]);
    expect(nairaAmountsIn("Pay Ada ₦1.5m")).toEqual([NGN(1_500_000)]);
    expect(nairaAmountsIn("Pay Ada 50k naira")).toEqual([NGN(50_000)]);
    expect(parseNairaAmount("50k")).toBe(NGN(50_000));
    expect(parseNairaAmount("₦2.25M")).toBe(NGN(2_250_000));
  });

  it("refuses anything else glued to the number: never ₦50 for ₦50k, ₦1.50 for ₦1.5bn, or ₦1 for ₦1e9", () => {
    expect(nairaAmountsIn("Pay Ada ₦1e9")).toEqual([]);
    expect(nairaAmountsIn("Pay Ada ₦50kg")).toEqual([]);
    expect(nairaAmountsIn("Pay Ada ₦1.5bn")).toEqual([]);
    expect(nairaAmountsIn("Pay Ada 50 thousand naira")).toEqual([]);
    for (const bad of ["1e9", "50kg", "1.5bn", "50 k"]) expect(parseNairaAmount(bad)).toBeNull();
  });
});

describe("dollars marked as dollars", () => {
  it("only $ or 'dollars' / 'USD' next to the figure", () => {
    expect(ownerMarkedDollars("Pay Ada $50", "50")).toBe(true);
    expect(ownerMarkedDollars("Pay Ada 50 dollars", "50")).toBe(true);
    expect(ownerMarkedDollars("Pay Ada $1,250.50", "1250.50")).toBe(true);
    expect(ownerMarkedDollars("Pay Ada 50 USD", "50.00")).toBe(true);
    expect(ownerMarkedDollars("Pay Ada 50 thousand naira", "50")).toBe(false);
    expect(ownerMarkedDollars("Pay Ada 50k naira", "50")).toBe(false);
    expect(ownerMarkedDollars("Pay Ada $500", "50")).toBe(false);
  });
});

describe("the naira rate must be sane before anything is priced or signed at it", () => {
  it("₦500–₦5,000 per $1", () => {
    expect(() => checkNairaRate(RATE(1_600))).not.toThrow();
    expect(() => checkNairaRate(RATE(499))).toThrow(/can't be right/);
    expect(() => checkNairaRate(RATE(16))).toThrow(/can't be right/); // a decimal slip
    expect(() => checkNairaRate(RATE(5_001))).toThrow(/can't be right/);
  });

  it("within half to double the rate the owner last signed for that person", () => {
    expect(() => checkNairaRate(RATE(1_500), RATE(1_600))).not.toThrow();
    expect(() => checkNairaRate(RATE(3_200), RATE(1_600))).not.toThrow();
    expect(() => checkNairaRate(RATE(3_201), RATE(1_600))).toThrow(/too far/);
    expect(() => checkNairaRate(RATE(799), RATE(1_600))).toThrow(/too far/);
  });
});
