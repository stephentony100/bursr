import { NIGERIAN_BANKS, PRACTICE_BANK } from "./banks";
import type { Payee, PayoutToken } from "./domain";
import { isNairaPayout, NAIRA_BANK, nairaTicked, parseNairaAddress } from "./naira-payee";
import type { RampProvider } from "./ramp";
import { chainName } from "./tokens";

// What the "Where they get paid" form offers (components/payee-fields.tsx): each
// wallet token, and naira to a bank in the Stellar and Sui editions when a
// naira provider is set up here. Pure, so the choices can be tested.

export interface PayoutChoices {
  options: { value: string; label: string; naira: boolean }[];
  banks: { code: string; name: string }[];
  current?: { token: string; address: string; memo: string | null; bankCode?: string; accountNumber?: string };
  /** Offer a memo (not in the Sui edition, which can't send one). */
  memo: boolean;
  /** Sui, a new person: their pay in naira is entered beside their bank (the edit page has its own box). */
  nairaPay: boolean;
}

export function payoutChoices(
  tokens: PayoutToken[],
  payee: Pick<Payee, "payout"> | undefined,
  edition: { stellar: boolean; sui: boolean; provider: () => Pick<RampProvider, "name" | "chain"> | null },
): PayoutChoices {
  // Only a provider for this edition's own chain (a Stellar provider can't pay from a Sui wallet, nor the reverse).
  const offered = edition.stellar || edition.sui ? edition.provider() : null;
  const ownChain = offered && offered.chain === (edition.sui ? "sui" : "stellar") ? offered : null;
  // Sui: only while the owner keeps naira ticked in their spending rules (someone already paid in naira keeps it).
  const ticked = !edition.sui || nairaTicked(tokens) || isNairaPayout(payee?.payout);
  const provider = ticked ? ownChain : null;
  const options = tokens.filter((t) => !isNairaPayout({ token: t })).map((t) => ({ value: t.assetId, label: `${t.symbol} on ${chainName(t.chain)}`, naira: false }));
  if (provider) options.push({ value: NAIRA_BANK.assetId, label: "Naira to a bank", naira: true });
  const bank = payee && isNairaPayout(payee.payout) ? parseNairaAddress(payee.payout.address) : null;
  return {
    options,
    banks: [...(provider?.name === "practice" ? [PRACTICE_BANK] : []), ...NIGERIAN_BANKS],
    current: payee ? { token: payee.payout.token.assetId, address: payee.payout.address, memo: payee.payout.memo, ...(bank ?? {}) } : undefined,
    memo: !edition.sui,
    nairaPay: edition.sui && !payee && provider !== null,
  };
}
