import { describe, expect, it } from "vitest";
import { bpsText, feeTerms, rampFees } from "./bursr-fees";

const terms = feeTerms({ BURSR_RAMP_FEE_BPS: 50, BURSR_SETUP_FEE_CENTS: 50 });

describe("Bursr's naira fees", () => {
  it("takes 0.5% of the amount, in whole cents", () => {
    expect(rampFees(20_000_000n, terms, false)).toEqual({ feeMicros: 100_000n, setupMicros: 0n, totalMicros: 100_000n });
  });

  it("rounds down to the cent, in the owner's favour", () => {
    // 0.5% of $25.50 is 12.75 cents → 12 cents.
    expect(rampFees(25_500_000n, terms, false).feeMicros).toBe(120_000n);
    // 0.5% of $1 is half a cent → nothing.
    expect(rampFees(1_000_000n, terms, false).feeMicros).toBe(0n);
  });

  it("adds the one-time setup fee only when it's due", () => {
    expect(rampFees(20_000_000n, terms, true)).toEqual({ feeMicros: 100_000n, setupMicros: 500_000n, totalMicros: 600_000n });
  });

  it("charges nothing on nothing, and nothing when switched off", () => {
    expect(rampFees(0n, terms, true).totalMicros).toBe(0n);
    expect(rampFees(20_000_000n, feeTerms({ BURSR_RAMP_FEE_BPS: 0, BURSR_SETUP_FEE_CENTS: 0 }), true).totalMicros).toBe(0n);
  });

  it("says the rate in plain words", () => {
    expect(bpsText(50)).toBe("0.5%");
    expect(bpsText(100)).toBe("1%");
    expect(bpsText(125)).toBe("1.25%");
  });
});
