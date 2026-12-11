import { NIGERIAN_BANKS, PRACTICE_BANK } from "./banks";
import type { Payout, PayoutToken } from "./domain";

// People paid in naira to a Nigerian bank (Stellar edition), not to a wallet.
// Their payout is { token: NAIRA_BANK, address: "<bank code>:<account number>",
// memo: the account name the bank confirmed }. They are never on the vault's
// list (lib/policy.ts), so the agent can't pay them: on payday their payments
// wait for the owner, who pays them all with one approval through the naira
// provider (lib/ramp-orders.ts startNairaPayouts).

export const NAIRA_BANK: PayoutToken = { assetId: "ngn:bank", symbol: "NGN", chain: "ngn-bank", decimals: 2 };

export function isNairaPayout(p: Pick<Payout, "token"> | null | undefined): boolean {
  return p?.token.chain === NAIRA_BANK.chain;
}

/** The owner kept "Naira to a Nigerian bank" ticked in "Ways people can ask to be paid" (the Sui edition's switch for naira). */
export function nairaTicked(tokens: PayoutToken[]): boolean {
  return tokens.some((t) => isNairaPayout({ token: t }));
}

export function nairaAddress(bankCode: string, accountNumber: string): string {
  return `${bankCode}:${accountNumber}`;
}

export function parseNairaAddress(address: string): { bankCode: string; accountNumber: string } | null {
  const m = /^(\d{3,6}):(\d{10})$/.exec(address.trim());
  return m ? { bankCode: m[1], accountNumber: m[2] } : null;
}

/** "Ada Obi · GTBank 0123456789" for screens. */
export function nairaAccountText(p: Pick<Payout, "address" | "memo">): string {
  const a = parseNairaAddress(p.address);
  if (!a) return p.address;
  const bank = [...NIGERIAN_BANKS, PRACTICE_BANK].find((b) => b.code === a.bankCode)?.name ?? `bank ${a.bankCode}`;
  return `${p.memo ? `${p.memo} · ` : ""}${bank} ${a.accountNumber}`;
}
