import { demoNearImplicit } from "./demo-addresses";
import type { Payout, PayoutToken } from "./domain";
import { readEnv } from "./env";
import { rescale, USD_DECIMALS } from "./money";
import { getQuote, oneClickErrorMessage, SUI_USDC_ONECLICK } from "./oneclick";

// What paying someone costs, from a real 1Click DRY quote (no deposit address,
// nothing can be spent): USDC held in the agent's NEAR Intents balance →
// exactly the amount owed, in the payee's token, on the payee's chain.
// Sui edition (the treasury is USDC on Sui): USDC to a Sui address needs no
// quote; anyone else is quoted from 1Click's Sui USDC, deposited and refunded
// on Sui, the way the vault pays them (lib/oneclick.ts liveQuoteFromSui).

export interface PayoutQuote {
  /** Treasury token the account would spend at most (includes the slippage allowance). */
  amountIn: string;
  /** Treasury token the account is expected to spend. */
  minAmountIn: string;
  /** Exactly what the payee receives, in their token's smallest units. */
  amountOut: string;
  /** Withdrawal fee, in the payee token's smallest units. */
  withdrawFee: string;
  timeEstimateSec: number;
  at: string;
  /** Sui, pay fixed in naira (lib/naira-pay.ts nairaQuote): the rate it was priced at, kobo per $1. */
  rate?: string;
  /** Sui, pay fixed in naira: the naira it pays, in kobo. */
  ngnKobo?: string;
  /** Sui: the owner asked for this payment in naira (a chat one-off "Pay Ada ₦50,000"): it is only ever paid in naira. */
  askedIn?: "ngn";
}

export type QuoteResult = { ok: true; quote: PayoutQuote } | { ok: false; reason: string };

export function amountOutFor(amountUsd: bigint, token: PayoutToken): bigint {
  // Stablecoins only: $1 = 1 unit of the token.
  return rescale(amountUsd, USD_DECIMALS, token.decimals);
}

export async function quotePayout(treasury: PayoutToken, payout: Payout, amountUsd: bigint, refundTo?: string): Promise<QuoteResult> {
  const env = readEnv();
  const amountOut = amountOutFor(amountUsd, payout.token);
  const fromSui = treasury.chain === "sui";
  // The vault pays USDC on Sui straight out: nothing is exchanged, so there is no price to ask for and no fee.
  if (fromSui && payout.token.chain === "sui") {
    const amount = amountOut.toString();
    return { ok: true, quote: { amountIn: amount, minAmountIn: amount, amountOut: amount, withdrawFee: "0", timeEstimateSec: 5, at: new Date().toISOString() } };
  }
  try {
    const q = await getQuote({
      dry: true,
      swapType: "EXACT_OUTPUT",
      slippageTolerance: env.ONECLICK_SLIPPAGE_BPS,
      ...(fromSui
        ? {
            // As the vault pays (lib/oneclick.ts liveQuoteFromSui): 1Click's id for USDC on Sui, refunds to the vault.
            originAsset: SUI_USDC_ONECLICK,
            depositType: "ORIGIN_CHAIN" as const,
            // Dry quotes only: with no vault yet, a hash-derived Sui address nobody holds.
            refundTo: refundTo ?? `0x${demoNearImplicit("bursr-sui-vault")}`,
            refundType: "ORIGIN_CHAIN" as const,
            depositMode: "SIMPLE" as const,
          }
        : {
            originAsset: treasury.assetId,
            depositType: "INTENTS" as const,
            // Dry quotes only: in practice mode the refund account is a hash-derived placeholder.
            refundTo: refundTo ?? demoNearImplicit("bursar-agent"),
            refundType: "INTENTS" as const,
          }),
      destinationAsset: payout.token.assetId,
      amount: amountOut.toString(),
      recipient: payout.address,
      recipientType: "DESTINATION_CHAIN",
      deadline: new Date(Date.now() + 10 * 60_000).toISOString(),
      quoteWaitingTimeMs: 3000,
    });
    return {
      ok: true,
      quote: {
        amountIn: q.quote.amountIn,
        minAmountIn: q.quote.minAmountIn ?? q.quote.amountIn,
        amountOut: q.quote.amountOut,
        withdrawFee: q.quote.withdrawFee ?? "0",
        timeEstimateSec: q.quote.timeEstimate ?? 60,
        at: new Date().toISOString(),
      },
    };
  } catch (e) {
    return { ok: false, reason: `No price quote: ${oneClickErrorMessage(e)}` };
  }
}
