import { isValidSuiAddress, normalizeSuiAddress } from "@mysten/sui/utils";
import { normaliseAddress, type Payee, type Payout, type PayoutToken } from "./domain";
import { formatUsd, rescale, USD_DECIMALS } from "./money";
import { isNairaPayout } from "./naira-payee";
import { nairaRateCardText, nairaToUsdMicros } from "./naira-pay";
import { ONECLICK_REF, SUI_USDC_ONECLICK, type LiveSuiQuote } from "./oneclick";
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
 * matches their regular pay) is parked like the rest. "rate" (pay fixed in naira now costs more than the ceiling the
 * owner signed) is released only by the owner's "Pay it" (lib/sui-owner.ts rate_update), which signs a new ceiling. "naira" (a one-off or an invoice to
 * someone paid in naira to a bank: the agent pays only regular naira pay) is paid by the owner's "Pay it yourself"
 * (lib/sui-owner.ts pay_naira_owner).
 */
export type SuiOwnerKind = "past" | "unlisted" | "over_max" | "cross_chain_testnet" | "unsigned" | "mismatch" | "memo" | "rate" | "naira";

export type SuiRoute =
  | { via: "direct"; to: string }
  | { via: "order"; to: string; person: string; period: number; max: bigint }
  | { via: "cross-chain"; payout: Payout; person: string; period: number; max: bigint }
  /** Regular pay to someone paid in naira to a bank, under their standing order (paid through the naira provider). */
  | { via: "naira"; payout: Payout; person: string; period: number; max: bigint }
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
/** 1Click's quote has no field for a recipient memo, so a payout that needs one could be lost on the way. */
export const SUI_NEEDS_MEMO = "This payout needs a memo, which the exchange service can't carry. Pay it yourself.";
export const SUI_OTHER_CHAINS_LATER = "Paying people on other chains starts when Bursr on Sui goes live.";
const ONLY_USDC = "Bursr on Sui pays in USDC on Sui only, so the agent can't pay this. Pay it yourself.";
const UNCLEAR_PERIOD = "This payment's week or month doesn't match their regular pay any more, so the agent can't pay it. Pay it yourself.";
/** The agent pays people in naira only their regular pay, under the standing order the owner signed. */
export const SUI_NAIRA_OWNER = "The agent only pays regular pay in naira. Pay this one yourself.";

const owner = (kind: SuiOwnerKind, reason: string): SuiRoute => ({ via: "owner", kind, reason });

/** Headroom on the standing order of someone paid on another chain, for 1Click's fee (owner decision, M4 plan): 3%. */
export const SUI_OTHER_CHAIN_HEADROOM_PCT = 3n;

/**
 * The standing order's max for someone's pay, in USDC units: their pay, or for someone paid on another chain (through
 * 1Click) 3% more, rounded up. People paid in naira keep their dollar pay. lib/sui-state.ts suiOrdersFor signs this.
 */
export function suiOrderMax(payout: Payout, amountUsd: bigint, usdcDecimals: number): bigint {
  const pay = rescale(amountUsd, USD_DECIMALS, usdcDecimals);
  const otherChain = payout.token.chain !== "sui" && !isNairaPayout(payout);
  return otherChain ? (pay * (100n + SUI_OTHER_CHAIN_HEADROOM_PCT) + 99n) / 100n : pay;
}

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
  // Regular pay to someone paid in naira goes by their standing order (its memo is the bank's account name, not a memo).
  const naira = isNairaPayout(payout);
  const nairaPay = naira && item.kind === "wages" && !!item.payPeriod;
  // Anything else to someone paid in naira (a one-off, an invoice, older pay with no period) is the owner's, on any
  // network: it is paid through the naira provider with the owner's passkey, never to an address on the list.
  if (naira && !nairaPay) return owner("naira", SUI_NAIRA_OWNER);
  // On testnet nobody on another chain can be paid from the vault, by the agent or by the owner.
  if (!onSui && !nairaPay && network !== "mainnet") return owner("cross_chain_testnet", SUI_OTHER_CHAINS_LATER);
  if (!onSui && !nairaPay && payout.memo?.trim()) return owner("memo", SUI_NEEDS_MEMO);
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
  // Pay fixed in naira: the ceiling the owner signed is for this naira. Today's price above it waits for the owner's
  // "Pay it" (a new ceiling at today's rate), never paid by the agent at a rate the owner didn't sign.
  if (isNairaPayout(payout) && payee.recurring.amountNgn) {
    const ngn = BigInt(payee.recurring.amountNgn);
    if (order.ngn !== ngn.toString() || !order.koboPerUsd) return owner("unsigned", CONFIRM_FIRST);
    if (rescale(item.amountUsd, USD_DECIMALS, usdc.decimals) > max) return owner("rate", nairaRateCardText(ngn, item.amountUsd, nairaToUsdMicros(ngn, BigInt(order.koboPerUsd))));
    return { via: "naira", payout, person: payee.id, period, max };
  }
  // The signed max isn't what their pay and payout call for now (their pay changed, or they moved to or from another
  // chain, which changes the headroom): the owner confirms the new order first.
  if (suiOrderMax(payout, BigInt(payee.recurring.amountUsd), usdc.decimals) !== BigInt(order.max)) return owner("unsigned", CONFIRM_FIRST);
  if (rescale(item.amountUsd, USD_DECIMALS, usdc.decimals) > max) {
    return owner("over_max", `This is more than the ${formatUsd(rescale(max, usdc.decimals, USD_DECIMALS))} your wallet lets the agent pay ${item.payeeName} each ${every}. Pay it yourself.`);
  }
  if (nairaPay) return { via: "naira", payout, person: payee.id, period, max };
  if (!onSui) return { via: "cross-chain", payout, person: payee.id, period, max };
  return { via: "order", to: normalizeSuiAddress(payout.address), person: payee.id, period, max };
}

/**
 * The route the agent takes on this network: paying people on other chains goes through NEAR Intents 1Click, which has
 * no testnet, so a cross-chain route is the agent's on mainnet only; anywhere else it is the owner's, parked like any
 * other. The one place lib/pay.ts and lib/agent/engine.ts ask. (suiRoute already hands other chains to the owner off
 * mainnet; this keeps the switch in one helper.)
 */
export function effectiveSuiRoute(route: SuiRoute, network: SuiNetworkName): SuiRoute {
  return route.via === "cross-chain" && network !== "mainnet" ? owner("cross_chain_testnet", SUI_OTHER_CHAINS_LATER) : route;
}

/** What the vault is about to pay 1Click, and what it must deliver: every field the quote has to match. */
export interface SuiCrossQuoteInput {
  quote: Pick<LiveSuiQuote, "depositAddress" | "depositMemo" | "amountIn" | "amountOut" | "deadline" | "echo">;
  /** The payee's saved payout (never the plan's copy). */
  payout: Payout;
  /** What they're owed, in their token's smallest units. */
  amountOut: bigint;
  /** Their standing order's max, in USDC units: the vault refuses more anyway. */
  max: bigint;
  /** The owner's largest single payment, in USDC units. */
  capUnits: bigint;
  /** The vault: refunds must come back to it. */
  refundTo: string;
  now: Date;
}

export type SuiCrossQuoteVerdict = { ok: true } | { ok: false; kind: "mismatch" | "over_max" | "over_cap" | "expired"; reason: string };

/**
 * Proof that a payment through 1Click came back to the vault: `refund:<status>:<amount>` on the item's references, written
 * by lib/pay.ts refreshOne from 1Click's status, only for REFUNDED, or INCOMPLETE_DEPOSIT once 1Click reports what it
 * sent back (`swapDetails.refundedAmount` > 0). FAILED is never proof.
 */
export const REFUND_REF = "refund:";
export const refundRef = (status: "REFUNDED" | "INCOMPLETE_DEPOSIT", amount: bigint) => `${REFUND_REF}${status}:${amount}`;

/** The item's last payment through 1Click came back: after its last `1click:` reference, a proven refund (refundRef). */
export function provenCrossRefund(references: readonly string[]): boolean {
  let last = -1;
  references.forEach((r, i) => {
    if (r.startsWith(ONECLICK_REF)) last = i;
  });
  if (last < 0) return false;
  return references.slice(last + 1).some((r) => {
    const m = /^refund:(REFUNDED|INCOMPLETE_DEPOSIT):(\d{1,30})$/.exec(r);
    return !!m && BigInt(m[2]) > 0n;
  });
}

/** A quote is used only while its deposit address has at least this long left to take the vault's payment. */
export const SUI_QUOTE_MARGIN_MS = 2 * 60_000;

/** The same address the way its chain compares them: Sui by its normal form, EVM without case, the rest exactly. */
export function sameAddressOn(chain: string, a: string, b: string): boolean {
  if (chain === "sui") return isValidSuiAddress(normalizeSuiAddress(a)) && normalizeSuiAddress(a) === normalizeSuiAddress(b);
  return normaliseAddress(a) === normaliseAddress(b);
}

/**
 * Checks a live 1Click quote before the vault pays its deposit address (spec §3: "Before sending, the server checks that
 * the quote's final recipient is the destination saved for that person"). The vault can't tell where a deposit address
 * leads, so nothing is paid unless 1Click's own echo of the request names the saved address and token, delivers at least
 * what they're owed, refunds to the vault, and the cost fits their order and the largest single payment.
 */
export function checkSuiCrossQuote(input: SuiCrossQuoteInput): SuiCrossQuoteVerdict {
  const { quote, payout, amountOut, max, capUnits, refundTo, now } = input;
  const no = (kind: Exclude<SuiCrossQuoteVerdict, { ok: true }>["kind"], reason: string): SuiCrossQuoteVerdict => ({ ok: false, kind, reason });
  const NOT_THEIRS = "The exchange service's price wasn't for their saved payment details, so nothing was sent.";
  if (payout.memo?.trim()) return no("mismatch", "Their payout needs a memo, which the exchange service can't carry, so nothing was sent.");
  const echo = quote.echo;
  if (!echo?.recipient || !echo.destinationAsset || !echo.refundTo) return no("mismatch", "The exchange service didn't confirm where this payment goes, so nothing was sent.");
  // Delivered on their chain, refunded to the vault on Sui, deposited on Sui: never into an Intents account instead.
  if ((echo.recipientType ?? "DESTINATION_CHAIN") !== "DESTINATION_CHAIN") return no("mismatch", NOT_THEIRS);
  if ((echo.refundType ?? "ORIGIN_CHAIN") !== "ORIGIN_CHAIN" || (echo.depositType ?? "ORIGIN_CHAIN") !== "ORIGIN_CHAIN") {
    return no("mismatch", "The exchange service wouldn't send a refund back to your Bursr wallet, so nothing was sent.");
  }
  if (!sameAddressOn(payout.token.chain, echo.recipient, payout.address)) return no("mismatch", NOT_THEIRS);
  if (echo.destinationAsset !== payout.token.assetId) return no("mismatch", NOT_THEIRS);
  if (echo.originAsset !== undefined && echo.originAsset !== SUI_USDC_ONECLICK) return no("mismatch", "The exchange service's price wasn't for USDC on Sui, so nothing was sent.");
  if (!sameAddressOn("sui", echo.refundTo, refundTo)) return no("mismatch", "The exchange service wouldn't send a refund back to your Bursr wallet, so nothing was sent.");
  if (quote.amountOut < amountOut) return no("mismatch", "The exchange service's price wouldn't deliver the full amount, so nothing was sent.");
  if (!isValidSuiAddress(quote.depositAddress) || (quote.depositMemo ?? "") !== "") {
    return no("mismatch", "The exchange service gave a payment address your Bursr wallet can't pay, so nothing was sent.");
  }
  if (quote.amountIn <= 0n) return no("mismatch", "The exchange service's price had nothing to pay, so nothing was sent.");
  // USDC on Sui has 6 decimals (lib/sui-network.ts suiUsdcToken).
  const usd = (units: bigint) => formatUsd(rescale(units, 6, USD_DECIMALS));
  if (quote.amountIn > max) {
    return no("over_max", `With the exchange fee this costs ${usd(quote.amountIn)}, more than the ${usd(max)} your wallet lets the agent pay them each time, so nothing was sent.`);
  }
  if (quote.amountIn > capUnits) {
    return no("over_cap", `With the exchange fee this costs ${usd(quote.amountIn)}, more than your largest single payment (${usd(capUnits)}), so nothing was sent. Raise the limit on the Limits page.`);
  }
  const deadline = Date.parse(quote.deadline);
  if (!Number.isFinite(deadline) || deadline - now.getTime() < SUI_QUOTE_MARGIN_MS) return no("expired", "The exchange service's price ran out before it was paid, so nothing was sent.");
  return { ok: true };
}
