import { isValidSuiAddress, normalizeSuiAddress } from "@mysten/sui/utils";
import type { Outcome } from "./agent-account/types";
import { readEnv } from "./env";
import { isSuiPracticeOrderId } from "./ramp";
import { sponsorKeypair } from "./sui";
import { linqOutcome } from "./sui-naira";
import { suiNairaPractice } from "./sui-network";

// Practice for naira on the Sui test network (M5 Task 6): every naira screen works without real money.
// - The money side is real test USDC: the vault pays naira payouts and cash-outs to Bursr's testnet stand-in for
//   Linq's deposit address, and naira in really lands test USDC in the vault (lib/sui-naira-in.ts).
// - The bank side is simulated (lib/ramp.ts makeSuiPracticeRamp): no naira moves anywhere.
// Used only when the live Sui edition runs on testnet and Linq isn't live (suiNairaPractice). Mainnet never uses it;
// the NEAR and Stellar editions and the dry-run practice mode (BURSAR_MODE=dry-run) never come here.

export { suiNairaPractice };

/**
 * Where practice naira payouts and cash-outs are paid on testnet: SUI_PRACTICE_LINQ_ADDRESS when set (a public Sui
 * address, not a secret), otherwise Bursr's sponsor's own address (from SUI_SPONSOR_SECRET, already needed for live
 * Sui), so the test USDC the vault pays out comes back to the account that funds practice naira in. No new secret.
 */
export function suiPracticeLinqAddress(): string {
  const set = readEnv().SUI_PRACTICE_LINQ_ADDRESS;
  if (set && isValidSuiAddress(set)) return normalizeSuiAddress(set);
  return normalizeSuiAddress(sponsorKeypair().toSuiAddress());
}

/**
 * Words when `address` (on Sui) is one of Bursr's own: its sponsor, or the practice stand-in for Linq. Nobody is paid
 * there (the stand-in is where practice payouts go; the sponsor funds practice and pays fees). Null otherwise.
 */
export function bursrOwnSuiAddressProblem(chain: string, address: string): string | null {
  if (chain !== "sui" || !isValidSuiAddress(address)) return null;
  const a = normalizeSuiAddress(address);
  const own: string[] = [];
  const standIn = readEnv().SUI_PRACTICE_LINQ_ADDRESS;
  if (standIn && isValidSuiAddress(standIn)) own.push(normalizeSuiAddress(standIn));
  try {
    own.push(normalizeSuiAddress(sponsorKeypair().toSuiAddress()));
  } catch {
    /* no sponsor set here */
  }
  return own.includes(a) ? "That address belongs to Bursr, not to them. Use the person's own Sui address." : null;
}

/**
 * A practice order's status at the made-up Linq. It is only asked after the vault's payment to it is confirmed (lib/pay.ts
 * refreshOne checks the vault first; a cash-out is followed once sent), so its naira has reached the bank: "disbursed".
 * Outside practice there's no such order: it never counts as paid.
 */
export function practiceLinqStatus(orderId: string): string {
  if (!isSuiPracticeOrderId(orderId) || !suiNairaPractice()) throw new Error("That practice order isn't one Bursr can follow here.");
  return "disbursed";
}

/** A practice order's outcome, the way a real one's is read (lib/sui-naira.ts linqOutcome). Pending outside practice. */
export function practiceLinqOutcome(orderId: string): Outcome {
  try {
    return linqOutcome(practiceLinqStatus(orderId));
  } catch (e) {
    return { state: "pending", reason: e instanceof Error ? e.message : "practice" };
  }
}
