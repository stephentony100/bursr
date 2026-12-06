import { normalizeSuiAddress } from "@mysten/sui/utils";
import type { Payee, Payout, PayoutToken } from "./domain";
import { formatUsd, rescale, USD_DECIMALS } from "./money";
import type { PlanItemView } from "./plans";
import type { SuiNetworkName } from "./sui-network";
import type { SuiChainState, SuiMaybeSigned } from "./sui-state";
import { suiPeriodFor, suiPeriodIndex, suiTzShifted } from "./sui-vault";

// Which way the agent may pay one payment from the Sui vault, decided from
// what the owner last SIGNED into it (the vault enforces that, not what the
// owner wants next), with no network and no database. The vault still has the
// final say; this only keeps the agent from asking for what it would refuse,
// and hands the rest to the owner in plain words.
//   - direct:      vault::pay, to an address on the signed approved list (one-offs, invoices);
//   - order:       vault::pay_order, a signed standing order, this period or the next;
//   - cross-chain: the same order, paid through NEAR Intents (mainnet only; lib/pay.ts);
//   - owner:       the agent may not; the owner pays it with their passkey;
//   - not-yet:     regular pay for a week or month that hasn't come close enough: it simply waits.
// The address is always the payee's saved payout, never the plan's copy.

/**
 * Why the owner pays it. Each is parked with the owner for good (lib/pay.ts, lib/agent/engine.ts): the agent never
 * routes it again, so it can't pay what the owner may already have paid another way; only the owner's own action
 * releases it. "unsigned" alone is also handed back to the agent when the owner confirms their changes in Bursr
 * (lib/sui-state.ts releaseUnsignedWaits): confirming is choosing the agent's way. "mismatch" (the period no longer
 * matches their regular pay) is parked like the rest.
 */
export type SuiOwnerKind = "past" | "unlisted" | "over_max" | "cross_chain_testnet" | "unsigned" | "mismatch";

export type SuiRoute =
  | { via: "direct"; to: string }
  | { via: "order"; to: string; person: string; period: number; max: bigint }
  | { via: "cross-chain"; payout: Payout; person: string; period: number; max: bigint }
  | { via: "owner"; kind: SuiOwnerKind; reason: string }
  | { via: "not-yet"; reason: string };

/** PlanItem.payCode for a payment parked with the owner: "owner:<kind>". */
export const SUI_OWNER_CODE = "owner:";
export const suiOwnerCode = (kind: SuiOwnerKind) => `${SUI_OWNER_CODE}${kind}`;
export const isSuiOwnerCode = (code: string | null | undefined): boolean => !!code?.startsWith(SUI_OWNER_CODE);
/** PlanItem.payCode for regular pay whose week or month hasn't come close enough yet: not the owner's, it just waits. */
export const SUI_NOT_YET = "not_yet";
/**
 * The owner is paying it from the Bursr wallet ("Pay it yourself", lib/sui-owner.ts), with payStatus "paying":
 * "owner_paying:<kind>", so it goes back to "owner:<kind>" if that approval is cancelled or runs out (lib/sui-owner-pay.ts).
 */
export const SUI_OWNER_PAYING = "owner_paying:";
export const isSuiOwnerPayingCode = (code: string | null | undefined): boolean => !!code?.startsWith(SUI_OWNER_PAYING);
/** The owner chose "Not this time": taken out (placement "removed"), and its pay date or invoice counts as handled (lib/plans.ts). */
export const SUI_OWNER_SKIPPED = "owner_skipped";
/** The owner said "I paid this another way": delivered, never paid by Bursr. */
export const SUI_OWNER_OUTSIDE = "owner_outside";

export interface SuiRouteInput {
  item: Pick<PlanItemView, "kind" | "amountUsd" | "payPeriod" | "payeeName">;
  /** The payee record as it is now (Bursr's fee has no id or regular pay). */
  payee: { id?: string; payout: Payout; recurring?: Payee["recurring"] };
  /** The Sui addresses on the signed list (normalized: lib/sui-state.ts suiPayees) and the signed orders and time zone. */
  signed: { payees: string[]; state: SuiChainState | null };
  maybeSigned: SuiMaybeSigned;
  today: Date;
  /** The business's time zone, used only when no time zone was signed yet. */
  timeZone: string;
  network: SuiNetworkName;
  /** USDC on this network (lib/sui-network.ts suiUsdcToken): its coin type and decimals (the orders' units). */
  usdc: Pick<PayoutToken, "assetId" | "decimals">;
}

const CONFIRM_FIRST = "Confirm your changes first, or pay it yourself.";
export const SUI_OTHER_CHAINS_LATER = "Paying people on other chains starts when Bursr on Sui goes live.";
const ONLY_USDC = "Bursr on Sui pays in USDC on Sui only, so the agent can't pay this. Pay it yourself.";
const UNCLEAR_PERIOD = "This payment's week or month doesn't match their regular pay any more, so the agent can't pay it. Pay it yourself.";

const owner = (kind: SuiOwnerKind, reason: string): SuiRoute => ({ via: "owner", kind, reason });

/** Why the agent can't pay a week or month that has passed. */
export const suiPastReason = (every: "week" | "month") => `This ${every} has passed, so the agent can't pay it. Pay it yourself.`;

/** "YYYY-MM-DD" (a Monday) is a week, "YYYY-MM" a month (lib/schedule.ts payPeriodOf). */
function periodKind(payPeriod: string): "week" | "month" | null {
  if (/^\d{4}-\d{2}-\d{2}$/.test(payPeriod)) return "week";
  if (/^\d{4}-\d{2}$/.test(payPeriod)) return "month";
  return null;
}

export function suiRoute(input: SuiRouteInput): SuiRoute {
  const { item, payee, signed, maybeSigned, today, timeZone, network, usdc } = input;
  const payout = payee.payout;
  const onSui = payout.token.chain === "sui";
  // On testnet nobody on another chain can be paid from the vault, by the agent or by the owner.
  if (!onSui && network !== "mainnet") return owner("cross_chain_testnet", SUI_OTHER_CHAINS_LATER);
  if (onSui && payout.token.assetId !== usdc.assetId) return owner("unlisted", ONLY_USDC);

  // One-offs, invoices, Bursr's fee (and older pay rows with no saved period): only to an address on the signed list.
  if (item.kind !== "wages" || !item.payPeriod) {
    const to = onSui ? normalizeSuiAddress(payout.address) : null;
    if (to && signed.payees.includes(to)) return { via: "direct", to };
    return owner("unlisted", `${item.payeeName} isn't on your wallet's approved list yet, so the agent can't pay this. Pay it yourself.`);
  }

  // Regular pay: the standing order, for this period or the next one.
  const every = periodKind(item.payPeriod);
  if (!every || !payee.recurring || payee.recurring.every !== every) return owner("mismatch", UNCLEAR_PERIOD);
  let period: number;
  try {
    period = suiPeriodIndex(every, item.payPeriod);
  } catch {
    return owner("mismatch", UNCLEAR_PERIOD);
  }
  // The vault counts periods in the time zone signed into it.
  const tz = signed.state?.tzShifted ?? suiTzShifted(timeZone, today);
  const current = suiPeriodFor(every, today.getTime(), tz);
  if (period < current) return owner("past", suiPastReason(every));
  // The vault pays this period or the next one only: further ahead, it isn't due yet (the owner can't pay it either).
  if (period > current + 1) return { via: "not-yet", reason: `The agent will pay this when that ${every} starts.` };

  const order = payee.id ? signed.state?.orders[payee.id] : undefined;
  if (!payee.id || !order || order.kind !== (every === "week" ? 0 : 1) || maybeSigned.orders.includes(payee.id)) return owner("unsigned", CONFIRM_FIRST);
  // The order's max is in USDC units (lib/sui-state.ts suiOrdersFor).
  const max = BigInt(order.max);
  if (rescale(item.amountUsd, USD_DECIMALS, usdc.decimals) > max) {
    return owner("over_max", `This is more than the ${formatUsd(rescale(max, usdc.decimals, USD_DECIMALS))} your wallet lets the agent pay ${item.payeeName} each ${every}. Pay it yourself.`);
  }
  if (!onSui) return { via: "cross-chain", payout, person: payee.id, period, max };
  return { via: "order", to: normalizeSuiAddress(payout.address), person: payee.id, period, max };
}

/**
 * The route the agent takes today: paying people on other chains comes with mainnet (M4 Task 5), so until then a
 * cross-chain route is the owner's, parked like any other. The one place lib/pay.ts and lib/agent/engine.ts ask;
 * Task 5 replaces it.
 */
export function effectiveSuiRoute(route: SuiRoute): SuiRoute {
  return route.via === "cross-chain" ? owner("cross_chain_testnet", SUI_OTHER_CHAINS_LATER) : route;
}
