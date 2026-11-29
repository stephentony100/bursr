// Bursr's own fees on naira in and cash-out (Stellar edition). Pure math, no
// I/O: lib/ramp-orders.ts applies it and lib/earnings.ts adds it up.
// - A percentage of the amount (BURSR_RAMP_FEE_BPS), and a one-time setup fee
//   per business (BURSR_SETUP_FEE_CENTS) taken with its first naira-in or cash-out.
// - Shown to the owner before they pay, as its own line. Naira in: the owner
//   pays for the fee on top and the vault gets exactly what they asked for.
//   Cash-out: the vault pays the fee to Bursr's fee account in the same approval.
// Amounts are micro-dollars (6 decimals). Fees round down to whole cents, in the
// owner's favour (Linq orders are in whole cents too).

const CENT = 10_000n;

export interface FeeTerms {
  bps: number;
  setupUsdMicros: bigint;
}

export interface RampFees {
  /** The percentage fee. */
  feeMicros: bigint;
  /** The one-time setup fee, if this order is the one that takes it. */
  setupMicros: bigint;
  /** Both together: what Bursr keeps. */
  totalMicros: bigint;
}

export const NO_FEES: RampFees = { feeMicros: 0n, setupMicros: 0n, totalMicros: 0n };

export function feeTerms(env: { BURSR_RAMP_FEE_BPS: number; BURSR_SETUP_FEE_CENTS: number }): FeeTerms {
  return { bps: env.BURSR_RAMP_FEE_BPS, setupUsdMicros: BigInt(env.BURSR_SETUP_FEE_CENTS) * CENT };
}

/** Bursr's fees on an order of `usdMicros`. `setupDue`: this business hasn't paid its setup fee yet. */
export function rampFees(usdMicros: bigint, terms: FeeTerms, setupDue: boolean): RampFees {
  if (usdMicros <= 0n) return NO_FEES;
  const raw = (usdMicros * BigInt(terms.bps)) / 10_000n;
  const feeMicros = (raw / CENT) * CENT;
  const setupMicros = setupDue ? terms.setupUsdMicros : 0n;
  return { feeMicros, setupMicros, totalMicros: feeMicros + setupMicros };
}

/** "0.5%" for 50 basis points. */
export function bpsText(bps: number): string {
  return `${(bps / 100).toFixed(2).replace(/\.?0+$/, "")}%`;
}
