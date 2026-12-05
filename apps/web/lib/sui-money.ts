import { parseUnits } from "./money";

// Sui edition, wallet page: the checks that run before the owner's Sui wallet
// (adding money) or passkey (taking it out) is asked to sign. Pure and safe
// for the browser. Amounts are integers in USDC's smallest units (6 decimals
// on Sui; the page passes suiUsdcToken().decimals). The vault checks the same
// things again (vault.move `deposit`, `withdraw`); these only spare the owner
// a signature that would be refused.

export type MoneyCheck = { ok: true } | { ok: false; reason: string };

const ZERO = "Enter an amount more than zero.";

/** Dollars in words, rounded down to the cent so a limit is never overstated: "$500", "$4.50". */
export function suiDollars(amount: bigint, decimals: number): string {
  const cents = decimals >= 2 ? amount / 10n ** BigInt(decimals - 2) : amount * 10n ** BigInt(2 - decimals);
  const whole = cents / 100n;
  const rest = cents % 100n;
  return `$${whole.toLocaleString("en-US")}${rest === 0n ? "" : `.${rest.toString().padStart(2, "0")}`}`;
}

/** "12.50" (or "$12.50") → 12500000n at 6 decimals. Never a float; plain reasons when it isn't an amount. */
export function parseDollars(text: string, decimals: number): { ok: true; amount: bigint } | { ok: false; reason: string } {
  const t = text.trim().replace(/^\$\s*/, "");
  if (text.trim() === "") return { ok: false, reason: "Enter an amount, like 25." };
  if (/^-\s*\d/.test(t)) return { ok: false, reason: ZERO };
  // "12." is 12; "." alone isn't an amount.
  const m = /^(\d*)(?:\.(\d*))?$/.exec(t);
  const whole = m?.[1] ?? "";
  const frac = m?.[2] ?? "";
  if (!m || (whole === "" && frac === "")) return { ok: false, reason: "Enter an amount in dollars, like 25 or 12.50." };
  if (frac.length > decimals) return { ok: false, reason: `Use at most ${decimals} digits after the point, like 12.50.` };
  const amount = parseUnits(`${whole || "0"}${frac ? `.${frac}` : ""}`, decimals);
  if (amount <= 0n) return { ok: false, reason: ZERO };
  return { ok: true, amount };
}

/** How much more one tap from a Sui wallet can add: the vault's `max_balance` less what it holds (never below zero). */
export function suiDepositRoom(vaultBalance: bigint, maxBalance: bigint): bigint {
  return vaultBalance >= maxBalance ? 0n : maxBalance - vaultBalance;
}

/**
 * Adding money from the owner's Sui wallet (vault::deposit): more than zero,
 * no more than the room under the vault's max balance (the vault refuses
 * above it, abort 11), and no more than the Sui wallet holds when that could
 * be read. Sending USDC to the wallet's address has no such limit.
 */
export function checkSuiDeposit(p: { amount: bigint; vaultBalance: bigint; maxBalance: bigint; walletBalance?: bigint | null; decimals?: number }): MoneyCheck {
  const decimals = p.decimals ?? 6;
  if (p.amount <= 0n) return { ok: false, reason: ZERO };
  const room = suiDepositRoom(p.vaultBalance, p.maxBalance);
  const cap = suiDollars(p.maxBalance, decimals);
  if (room === 0n) return { ok: false, reason: `Your Bursr wallet holds up to ${cap} and is full. To add more, send USDC to its address below.` };
  if (p.amount > room) return { ok: false, reason: `Your Bursr wallet holds up to ${cap}. You can add up to ${suiDollars(room, decimals)} now.` };
  if (p.walletBalance != null && p.amount > p.walletBalance) {
    return { ok: false, reason: `Your Sui wallet holds ${suiDollars(p.walletBalance, decimals)}, less than that. Add less, or get more USDC into your Sui wallet first.` };
  }
  return { ok: true };
}

/** Taking money out to the owner's passkey wallet (vault::withdraw): more than zero and no more than the Bursr wallet holds. */
export function checkSuiWithdraw(p: { amount: bigint; vaultBalance: bigint; decimals?: number }): MoneyCheck {
  if (p.amount <= 0n) return { ok: false, reason: ZERO };
  if (p.vaultBalance <= 0n) return { ok: false, reason: "Your Bursr wallet is empty, so there's nothing to take out." };
  if (p.amount > p.vaultBalance) return { ok: false, reason: `Your Bursr wallet holds ${suiDollars(p.vaultBalance, p.decimals ?? 6)}. Take out up to that.` };
  return { ok: true };
}

/** The part of a failed transaction's status this reads (@mysten/sui ExecutionError). */
export interface SuiFailure {
  $kind?: string;
  message?: string;
  MoveAbort?: { abortCode: string; location?: { module?: string } };
}

/**
 * Plain words for a deposit the network refused. The transaction makes one
 * Move call, vault::deposit, so an abort in module `vault` is the vault's own
 * (contracts/bursr-sui-vault README "Error codes"). Never the network's text.
 */
export function suiDepositFailure(error: SuiFailure | null | undefined): string {
  if (error?.$kind === "MoveAbort" && error.MoveAbort?.location?.module === "vault") {
    switch (Number(error.MoveAbort.abortCode)) {
      case 11: // EOverMaxBalance
        return "That would take your Bursr wallet over the most it holds, so nothing moved. Add less.";
      case 4: // EBadAmount
        return ZERO;
      case 19: // EWrongVersion
        return "Your Bursr wallet needs an update before it can take money this way, so nothing moved. Send USDC to its address instead.";
    }
  }
  return "Adding the money didn't go through on Sui, so nothing moved. Please try again.";
}

/**
 * Plain words for what a Sui wallet throws when asked to connect or sign, or
 * null to leave it to friendlyError. dApp Kit's own errors are matched by
 * message (their class names don't survive bundling).
 */
export function suiWalletErrorWords(e: unknown, network: "testnet" | "mainnet"): string | null {
  const text = typeof e === "string" ? e : e instanceof Error ? e.message : "";
  if (!text) return null;
  const net = network === "testnet" ? "Testnet" : "Mainnet";
  if (/does not support the chain|network mismatch|wrong network|different network|chain mismatch|unsupported (chain|network)/i.test(text)) {
    return `Your Sui wallet is on a different network. Switch it to ${net} in its settings, then try again.`;
  }
  if (/no accounts were authori[sz]ed/i.test(text)) return `Your Sui wallet didn't share an account on ${net}. Open it, switch it to ${net}, unlock it, and try again.`;
  if (/reject|cancel|denied|declined|closed/i.test(text)) return "You closed your Sui wallet before approving, so nothing moved. Try again when you're ready.";
  return null;
}
