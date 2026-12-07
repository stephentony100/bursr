import { isValidSuiAddress, normalizeSuiAddress } from "@mysten/sui/utils";
import type { Outcome } from "./agent-account/types";
import { NIGERIAN_BANKS, PRACTICE_BANK } from "./banks";
import { feeTerms, rampFees, type RampFees } from "./bursr-fees";
import type { Payout } from "./domain";
import { readEnv } from "./env";
import type { PrismaClient } from "./generated/prisma/client";
import { formatNaira } from "./naira-pay";
import { isNairaPayout, parseNairaAddress } from "./naira-payee";
import type { BankAccount, RampProvider } from "./ramp";

// Sui edition: paying people in naira through the naira provider (Linq), from
// the business's Sui vault. Shared by the agent (lib/pay.ts: regular naira
// pay under the person's standing order), the owner ("Pay it yourself",
// lib/sui-owner.ts pay_naira_owner) and Linq's webhook. No owner-only code.
//
// - A Linq order is made right before paying (its deposit window is 10
//   minutes), with the payment's own key as its idempotency key, and saved on
//   the plan item (PlanItem.quote) BEFORE the vault pays it: a later try under
//   the same key follows that one order, never another.
// - Once paid, the item's references end with "linq:<order id>", and Linq's
//   status (or its webhook) says how the bank payout ended.
// - Bursr's fee (0.5% plus a one-time $0.50 setup, lib/bursr-fees.ts) goes to
//   Bursr's Sui earnings address (BURSR_SUI_EARNINGS_ADDRESS).

/** The reference of a naira payout: Linq's order id, followed for the bank side. */
export const LINQ_REF = "linq:";
/** Linq's deposit window: "Deposit window | 10 minutes". */
export const LINQ_WINDOW_MS = 10 * 60_000;

/** A Linq order as Bursr keeps it on the item, all amounts as integer strings. */
export interface LinqOrderSaved {
  /** Linq's order id (null for a provider that has none). */
  id: string | null;
  depositAddress: string;
  /** USDC (6 decimals) the vault sends: Linq's amountStableCoin, rounded up. */
  usdcUnits: string;
  /** The naira the person gets, in kobo. */
  ngnKobo: string;
  koboPerUsd: string;
  /** The bank account it pays, as asked. */
  bankCode: string;
  accountNumber: string;
  exactNgn: boolean;
}

/**
 * The order saved under one payment key. `requestedAt` is written before Linq is asked, so the order (made then or
 * later) can never be older than it: an order is only paid while it has enough of its window left.
 */
export interface SavedLinqOrder {
  key: string;
  requestedAt: string;
  order?: LinqOrderSaved;
}

/** Where on the item: the agent's own order ("linq") or the owner's ("ownerLinq"), never mixed up. */
export type LinqSlot = "linq" | "ownerLinq";

/** The order saved on the item under exactly this key, or null. */
export function savedLinqOrder(quoteJson: string | null | undefined, slot: LinqSlot, key: string): SavedLinqOrder | null {
  if (!quoteJson) return null;
  try {
    const saved = (JSON.parse(quoteJson) as Record<string, unknown>)[slot] as SavedLinqOrder | undefined;
    return saved && saved.key === key && typeof saved.requestedAt === "string" ? saved : null;
  } catch {
    return null;
  }
}

/** The item's quote JSON with this order saved in its slot; everything else in it is kept. */
export function withLinqSlot(quoteJson: string | null | undefined, slot: LinqSlot, saved: SavedLinqOrder): string {
  let rest: Record<string, unknown> = {};
  try {
    rest = quoteJson ? (JSON.parse(quoteJson) as Record<string, unknown>) : {};
  } catch {
    /* the plan's price is only for show */
  }
  return JSON.stringify({ ...rest, [slot]: saved });
}

/** True while an order asked for at `requestedAt` is younger than `maxAgeMs`. */
export function linqOrderFresh(saved: Pick<SavedLinqOrder, "requestedAt">, now: Date, maxAgeMs: number): boolean {
  const at = Date.parse(saved.requestedAt);
  return Number.isFinite(at) && now.getTime() - at < maxAgeMs;
}

/** The bank account a naira payout pays (the account name is the one the bank confirmed), or null if Bursr can't pay that bank. */
export function nairaBankFor(payout: Payout, provider: Pick<RampProvider, "name">): BankAccount | null {
  if (!isNairaPayout(payout)) return null;
  const a = parseNairaAddress(payout.address);
  const entry = [...NIGERIAN_BANKS, ...(provider.name === "practice" ? [PRACTICE_BANK] : [])].find((b) => b.code === a?.bankCode);
  if (!a || !entry || !payout.memo?.trim()) return null;
  return { bankCode: entry.code, bankName: entry.name, accountNumber: a.accountNumber, accountName: payout.memo.trim() };
}

/**
 * Linq's order status as a payment's outcome (docs, "Status values"; the webhook's order.* events):
 * - `disbursed` or `Settled in treasury`: the naira reached their bank;
 * - `failed`: the bank payout failed, and Linq sends the USDC back to the vault ("If the bank payout fails, the
 *   stablecoin is sent back to refundAddress"; the agent's sweep pulls it into the balance): refunded;
 * - `timeout: no deposit received`: Linq didn't see the money in time: failed;
 * - anything else (`initiated`, `processing: …`): still on its way.
 */
export function linqOutcome(status: string, event?: string): Outcome {
  const s = status.trim();
  if (s === "disbursed" || s === "Settled in treasury" || (!s && event === "order.completed")) return { state: "done" };
  if (s === "failed" || (!s && event === "order.failed")) {
    return { state: "refunded", reason: "Their bank payout failed. The money is coming back to your Bursr wallet; check their bank details and pay them again." };
  }
  if (s.startsWith("timeout")) return { state: "failed", reason: "The naira service didn't see the money in time, so their bank wasn't paid. Any money it sends back goes into your Bursr wallet." };
  return { state: "pending", reason: s || event || "pending" };
}

/** Bursr's Sui address for its naira fees (BURSR_SUI_EARNINGS_ADDRESS), normalized, or null when not set. */
export function suiEarningsAddress(): string | null {
  const a = readEnv().BURSR_SUI_EARNINGS_ADDRESS;
  return a && isValidSuiAddress(a) ? normalizeSuiAddress(a) : null;
}

/** How Bursr's earnings address is named on the owner's screens and approval cards. */
export const BURSR_FEE_ADDRESS = "Bursr's fee address";

/**
 * The policy with Bursr's earnings address on its approved list (decision 2, M5 plan): Sui edition, once someone is
 * paid in naira and the address is set, so the agent can pay Bursr's fee on naira pay with vault::pay. The owner
 * confirms it like any other change; nothing else is touched. Returns the same policy object, changed in place.
 */
export function withSuiFeeDestination<P extends { destinations: { list: unknown[] } }>(policy: P, rules: { treasury: { chain: string } }, payees: { payout: Payout }[]): P {
  const fee = rules.treasury.chain === "sui" && payees.some((p) => isNairaPayout(p.payout)) ? suiEarningsAddress() : null;
  if (!fee) return policy;
  const list = policy.destinations.list as { chain?: string; address: string }[];
  if (!list.some((d) => d.chain === "sui" && isValidSuiAddress(normalizeSuiAddress(d.address)) && normalizeSuiAddress(d.address) === fee)) {
    list.push({ action: "withdraw", chain: "sui", address: fee, memo: null } as never);
  }
  return policy;
}

// --- Bursr's one-time setup fee, taken once per business --------------------------------

const SETUP_KEY = "sui_naira_setup_fee";
const FEE_TAKEN = ["sent", "delivered", "paying"];

/**
 * The one-time setup fee goes with one payment of this business only: the first to claim it (a setting holding that
 * item's id, written with a compare-and-set). A claim whose payment never went out (cancelled, refused) can be taken
 * over by another. True when this item carries the setup fee.
 */
export async function claimSuiSetupFee(db: PrismaClient, itemId: string): Promise<boolean> {
  for (let i = 0; i < 4; i++) {
    const row = await db.setting.findUnique({ where: { key: SETUP_KEY } });
    if (!row) {
      try {
        await db.setting.create({ data: { key: SETUP_KEY, value: itemId } });
        return true;
      } catch {
        continue; // claimed meanwhile: read it again
      }
    }
    if (row.value === itemId) return true;
    const holder = await db.planItem.findUnique({ where: { id: row.value }, select: { payStatus: true } });
    if (holder && FEE_TAKEN.includes(holder.payStatus)) return false;
    const { count } = await db.setting.updateMany({ where: { key: SETUP_KEY, value: row.value }, data: { value: itemId } });
    if (count === 1) return true;
  }
  return false;
}

/** The setup fee's claim back, when this item's fee certainly wasn't paid. */
export async function releaseSuiSetupFee(db: PrismaClient, itemId: string): Promise<void> {
  await db.setting.deleteMany({ where: { key: SETUP_KEY, value: itemId } });
}

/**
 * Bursr's fees on a naira payout of `usdcUnits` (6 decimals, the same as micro-dollars): 0.5% and, if this payment
 * claims it, the one-time setup fee. Nothing when no earnings address is set.
 */
export async function suiNairaFees(db: PrismaClient, itemId: string, usdcUnits: bigint): Promise<RampFees> {
  const terms = feeTerms(readEnv());
  const setupDue = terms.setupUsdMicros > 0n && (await claimSuiSetupFee(db, itemId));
  return rampFees(usdcUnits, terms, setupDue);
}

// --- Linq's webhook, for the Sui edition ------------------------------------------------

/** True when a sent naira payout of the Sui edition carries this Linq order (found across all businesses: `db` unscoped). */
export async function isSuiLinqOrder(db: PrismaClient, linqOrderId: string): Promise<boolean> {
  return (await db.planItem.count({ where: { references: { contains: JSON.stringify(`${LINQ_REF}${linqOrderId}`) } } })) > 0;
}

/**
 * Applies a Linq webhook to the Sui edition's naira payouts carrying that order (unscoped `db`), with the same
 * mapping as the status check (linqOutcome). Only a payment still "sent" moves, so it is idempotent. Never touches
 * the Stellar edition's orders or refunds: on Sui a refund lands on the vault itself.
 */
export async function applySuiLinqUpdate(db: PrismaClient, linqOrderId: string, status: string, event?: string): Promise<void> {
  const o = linqOutcome(status, event);
  if (o.state === "pending") return;
  const items = await db.planItem.findMany({ where: { payStatus: "sent", references: { contains: JSON.stringify(`${LINQ_REF}${linqOrderId}`) } } });
  for (const i of items) {
    const next = o.state === "done" ? "delivered" : o.state;
    const { count } = await db.planItem.updateMany({ where: { id: i.id, payStatus: "sent" }, data: { payStatus: next, payReason: o.state === "done" ? null : (o.reason ?? null) } });
    if (count === 0) continue;
    const ngn = i.amountReceived ? formatNaira(BigInt(i.amountReceived)) : "Their naira";
    await db.auditEvent.create({
      data: {
        businessId: i.businessId,
        kind: o.state === "done" ? "payment_delivered" : "payment_failed",
        actor: "linq",
        message: o.state === "done" ? `${ngn} reached ${i.payeeName}'s bank (${i.forWhat}).` : `Paying ${i.payeeName} in naira (${i.forWhat}) didn't go through. ${o.reason}`,
        data: JSON.stringify({ itemId: i.id, linqOrderId, status }),
      },
    });
  }
}
