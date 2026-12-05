import type { PayoutToken, Rules } from "./domain";
import { parseUnits, USD_DECIMALS } from "./money";
import { findPayoutToken } from "./tokens";
import { readEnv } from "./env";
import { STELLAR_USDC } from "./stellar-vault";
import { isSuiEdition, suiUsdcToken } from "./sui-network";

/** Live mode's first rules: deliberately tiny caps. The owner can raise them later. */
export function starterRules(tokens: PayoutToken[]): Rules {
  if (readEnv().BURSR_CHAIN === "stellar") return stellarStarterRules();
  if (isSuiEdition()) return suiStarterRules();
  const t = (symbol: string, chain: string) => findPayoutToken(tokens, symbol, chain);
  const usd = (s: string) => parseUnits(s, USD_DECIMALS).toString();
  return {
    weeklyCapUsd: usd("20"),
    perPaymentCapUsd: usd("10"),
    approvalThresholdUsd: usd("5"),
    treasury: t("USDC", "near"),
    payoutTokens: [t("USDC", "near"), t("USDT", "tron"), t("USDC", "base")],
    paydayWeekday: 5,
    monthlyPayday: 0,
    timeZone: "Africa/Lagos",
    frozen: false,
    autopilot: true,
    invoiceTiming: "due",
    // Live: only with an explicit fee account (a NEAR account that receives USDC).
    fee: (() => {
      const env = readEnv();
      return env.BURSAR_FEE_BPS > 0 && env.BURSAR_FEE_ACCOUNT_ID
        ? { bps: env.BURSAR_FEE_BPS, payout: { token: t("USDC", "near"), address: env.BURSAR_FEE_ACCOUNT_ID, memo: null } }
        : null;
    })(),
  };
}

/** The Stellar edition (testnet): everything in USDC on Stellar, no Bursr fee. */
export function stellarStarterRules(): Rules {
  const usd = (s: string) => parseUnits(s, USD_DECIMALS).toString();
  return {
    weeklyCapUsd: usd("50"),
    perPaymentCapUsd: usd("20"),
    approvalThresholdUsd: usd("10"),
    treasury: STELLAR_USDC,
    payoutTokens: [STELLAR_USDC],
    paydayWeekday: 5,
    monthlyPayday: 0,
    timeZone: "Africa/Lagos",
    frozen: false,
    autopilot: true,
    invoiceTiming: "due",
    fee: null,
  };
}

/** The Sui edition (testnet): everything in USDC on Sui (its coin type, so the vault balance shows), no Bursr fee. */
export function suiStarterRules(): Rules {
  const usd = (s: string) => parseUnits(s, USD_DECIMALS).toString();
  const usdc = suiUsdcToken();
  return {
    weeklyCapUsd: usd("50"),
    perPaymentCapUsd: usd("20"),
    approvalThresholdUsd: usd("10"),
    treasury: usdc,
    payoutTokens: [usdc],
    paydayWeekday: 5,
    monthlyPayday: 0,
    timeZone: "Africa/Lagos",
    frozen: false,
    autopilot: true,
    invoiceTiming: "due",
    fee: null,
  };
}
