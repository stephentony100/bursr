import { createHash } from "node:crypto";
import { isValidSuiAddress, normalizeSuiAddress } from "@mysten/sui/utils";
import type { Outcome } from "./agent-account/types";
import { NIGERIAN_BANKS, PRACTICE_BANK } from "./banks";
import { feeTerms, rampFees, type RampFees } from "./bursr-fees";
import type { Payout } from "./domain";
import { readEnv } from "./env";
import type { PrismaClient } from "./generated/prisma/client";
import { formatUsd } from "./money";
import { formatNaira } from "./naira-pay";
import { isNairaPayout, parseNairaAddress } from "./naira-payee";
import type { BankAccount, RampProvider } from "./ramp";
import { LINQ_UNCLEAR_WORDS } from "./sui-words";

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
  /** The idempotency key Linq was asked with (linqOrderKey: bound to the bank, the account and the amount). */
  linqKey?: string;
}

/**
 * The order saved under one payment key. `requestedAt` is written before Linq is asked, so the order (made then or
 * later) can never be older than it: an order is only paid while it has enough of its window left.
 */
export interface SavedLinqOrder {
  key: string;
  requestedAt: string;
  order?: LinqOrderSaved;
  /** The owner's approval only: Bursr's fee in it (before the credit used), recorded once it goes out. */
  fee?: SuiFeeRecord;
}

/** Bursr's fee on one payment, integer micro-dollars as strings: the fee, the one-time setup in it, and the credit used. */
export interface SuiFeeRecord {
  feeMicros: string;
  setupMicros: string;
  creditMicros: string;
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

/**
 * Linq said the bank payout failed (or timed out) after the vault's payment to it went out, and no refund has been seen:
 * Bursr can't tell whether the naira reached the bank or the USDC is coming back. The payment stays "sent" (so nothing
 * pays it again) with this payCode; Linq is asked again hourly, and a refund seen in the vault (a swept arrival of
 * exactly that amount: lib/sui-linq-unclear.ts) or a later Linq status settles it. Cash-outs: RampOrder status "held".
 */
export const LINQ_UNCLEAR = "linq_unclear";
export { LINQ_UNCLEAR_WORDS };
/** How often Linq is asked again about a payment or cash-out in that state. */
export const LINQ_RECHECK_MS = 60 * 60_000;

/** True when Linq's word is that the bank payout failed or timed out: after the vault's payment went out, that is unclear, never final. */
export function linqUnclear(status: string, event?: string): boolean {
  const o = linqOutcome(status, event);
  return o.state === "failed" || o.state === "refunded";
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

/**
 * The one-time setup fee goes with one payment of this business only: the first to claim it (a setting holding that
 * item's id, created once: a unique key, so two claims at once can't both win). The claim is given up only when that
 * payment's fee certainly wasn't paid (a certain refusal, or the owner's approval cancelled or lapsed unsent:
 * releaseSuiSetupFee), never because of what later happened to the payment (refunded, failed). True when this item
 * carries the setup fee.
 */
export async function claimSuiSetupFee(db: PrismaClient, itemId: string): Promise<boolean> {
  const row = await db.setting.findUnique({ where: { key: SETUP_KEY } });
  if (row) return row.value === itemId;
  try {
    await db.setting.create({ data: { key: SETUP_KEY, value: itemId } });
    return true;
  } catch {
    // Claimed meanwhile: only by this item, if ever.
    return (await db.setting.findUnique({ where: { key: SETUP_KEY } }))?.value === itemId;
  }
}

/** Whether this item would carry the setup fee now (nobody holds the claim, or this item does), without claiming it. */
export async function suiSetupFeeFree(db: PrismaClient, itemId: string): Promise<boolean> {
  const row = await db.setting.findUnique({ where: { key: SETUP_KEY } });
  return !row || row.value === itemId;
}

/** The setup fee's claim back, when this item's fee certainly wasn't paid. */
export async function releaseSuiSetupFee(db: PrismaClient, itemId: string): Promise<void> {
  await db.setting.deleteMany({ where: { key: SETUP_KEY, value: itemId } });
}

/**
 * Bursr's fees on a naira payout of `usdcUnits` (6 decimals, the same as micro-dollars): 0.5% and, if this payment
 * carries it, the one-time setup fee. `claim: false` only looks (the owner's approval claims it with its own claim).
 */
export async function suiNairaFees(db: PrismaClient, itemId: string, usdcUnits: bigint, { claim = true }: { claim?: boolean } = {}): Promise<RampFees> {
  const terms = feeTerms(readEnv());
  const setupDue = terms.setupUsdMicros > 0n && (await (claim ? claimSuiSetupFee(db, itemId) : suiSetupFeeFree(db, itemId)));
  return rampFees(usdcUnits, terms, setupDue);
}

// --- Bursr's fee credit: a fee paid on a payment that came back --------------------------------

/**
 * When a Sui cash-out or naira payout comes back refunded after Bursr's fee on it was paid, its percentage fee is owed
 * back as a credit (the setup fee isn't: its claim is released instead, refundSuiFee): it comes off the business's next Bursr fee on Sui (a cash-out, a naira payout, or the owner's naira pay), down
 * to 0, and anything left carries forward. One setting per business (integer micro-dollars), changed only by
 * compare-and-set, so a credit is never used twice nor recorded twice:
 * - `credit`: what is owed now;
 * - `holds`: credit taken by a payment not yet known to have gone out (given back if it certainly didn't);
 * - `credited`: the payments whose refunded fee was credited (each once).
 * Keys are written per business by hand, so the webhook's unscoped client and the business's own client agree.
 */
interface FeeLedger {
  credit: string;
  holds: Record<string, string>;
  credited: string[];
}
const CREDIT_KEY = "sui_fee_credit";
const creditKey = (businessId: string) => (businessId === "main" ? CREDIT_KEY : `${businessId}:${CREDIT_KEY}`);

function readLedger(value: string | null | undefined): FeeLedger {
  try {
    const v = value ? (JSON.parse(value) as Partial<FeeLedger>) : {};
    return { credit: /^\d+$/.test(v.credit ?? "") ? v.credit! : "0", holds: v.holds ?? {}, credited: Array.isArray(v.credited) ? v.credited : [] };
  } catch {
    return { credit: "0", holds: {}, credited: [] };
  }
}

/** Applies `change` to the ledger with a compare-and-set, retried on a clash. `change` returns null to leave it as it is. */
async function changeLedger<T>(db: PrismaClient, businessId: string, change: (l: FeeLedger) => { next: FeeLedger | null; result: T }): Promise<T> {
  const key = creditKey(businessId);
  for (let i = 0; i < 50; i++) {
    const row = await db.setting.findUnique({ where: { key } });
    const { next, result } = change(readLedger(row?.value));
    if (!next) return result;
    const value = JSON.stringify(next);
    if (!row) {
      try {
        await db.setting.create({ data: { key, value } });
        return result;
      } catch {
        continue; // made meanwhile: read it again
      }
    }
    const { count } = await db.setting.updateMany({ where: { key, value: row.value }, data: { value } });
    if (count === 1) return result;
  }
  throw new Error("Bursr's fee credit is busy just now. Please try again.");
}

/** The business's fee credit now (micro-dollars). */
export async function suiFeeCredit(db: PrismaClient, businessId: string): Promise<bigint> {
  return BigInt(readLedger((await db.setting.findUnique({ where: { key: creditKey(businessId) } }))?.value).credit);
}

/**
 * Records the refunded payment's fee (`grossMicros`: everything Bursr was paid on it, credit used included) as credit,
 * once per payment (`payId`: the plan item's id, or "ramp:<order id>"). True when it was credited now.
 */
export async function creditSuiFee(db: PrismaClient, businessId: string, payId: string, grossMicros: bigint): Promise<boolean> {
  if (grossMicros <= 0n) return false;
  return changeLedger(db, businessId, (l) =>
    l.credited.includes(payId)
      ? { next: null, result: false }
      : { next: { ...l, credit: (BigInt(l.credit) + grossMicros).toString(), credited: [...l.credited, payId] }, result: true },
  );
}

/**
 * Takes credit for a fee on `payId`, in the same compare-and-set as the hold that records it: exactly `amount` (an
 * approval built with it; null when there's no longer that much), or up to `amount` (what there is). A payment that
 * already holds credit gets its hold back, never a second one.
 */
export async function takeSuiFeeCredit(db: PrismaClient, businessId: string, payId: string, amount: bigint, { exact = false }: { exact?: boolean } = {}): Promise<bigint | null> {
  return changeLedger<bigint | null>(db, businessId, (l) => {
    if (l.holds[payId] !== undefined) {
      const held = BigInt(l.holds[payId]);
      return { next: null, result: exact && held !== amount ? null : held };
    }
    const credit = BigInt(l.credit);
    const use = credit < amount ? credit : amount;
    if (exact && use !== amount) return { next: null, result: null };
    if (use <= 0n) return { next: null, result: 0n };
    return { next: { ...l, credit: (credit - use).toString(), holds: { ...l.holds, [payId]: use.toString() } }, result: use };
  });
}

/** The payment certainly wasn't paid (cancelled, refused, lapsed, never ran): the credit it held is owed again. */
export async function returnSuiFeeCredit(db: PrismaClient, businessId: string, payId: string): Promise<void> {
  await changeLedger(db, businessId, (l) => {
    const held = l.holds[payId];
    if (held === undefined) return { next: null, result: undefined };
    const holds = { ...l.holds };
    delete holds[payId];
    return { next: { ...l, credit: (BigInt(l.credit) + BigInt(held)).toString(), holds }, result: undefined };
  });
}

/** The payment went out: the credit it held is used for good. */
export async function settleSuiFeeCredit(db: PrismaClient, businessId: string, payId: string): Promise<void> {
  await changeLedger(db, businessId, (l) => {
    if (l.holds[payId] === undefined) return { next: null, result: undefined };
    const holds = { ...l.holds };
    delete holds[payId];
    return { next: { ...l, holds }, result: undefined };
  });
}

/** "Bursr's fee: $0.65 ($0.16 credit used)", for the approval cards and the records. */
export function suiFeeWords(grossMicros: bigint, creditMicros: bigint, setupMicros = 0n): string {
  const notes = [setupMicros > 0n ? `with the one-time ${formatUsd(setupMicros)} setup` : null, creditMicros > 0n ? `${formatUsd(creditMicros)} credit used` : null].filter(Boolean);
  return `Bursr's fee: ${formatUsd(grossMicros)}${notes.length ? ` (${notes.join(", ")})` : ""}`;
}

/**
 * A naira payout came back refunded: the percentage fee recorded as paid on it (its "bursr_fee" record: the agent's, or
 * the owner's own naira pay) becomes credit, and the setup fee claim it held is released (refundSuiFee), once. True
 * when a fee was credited now.
 */
export async function creditSuiPayoutFee(db: PrismaClient, item: { id: string; businessId: string }): Promise<boolean> {
  // The latest fee record on this item is the one paid with the payment that came back (an owner's re-pay after an
  // agent payout was refunded has its own). Credited once per fee record, so a second refund credits the second fee.
  const row = await db.auditEvent.findFirst({
    where: { kind: "bursr_fee", data: { contains: `"itemId":${JSON.stringify(item.id)}` } },
    orderBy: [{ at: "desc" }, { id: "desc" }],
  });
  const d = row?.data ? (JSON.parse(row.data) as { feeMicros?: string }) : {};
  const fee = BigInt(d.feeMicros ?? "0");
  // Even with no fee on record, a setup claim this payment held is released.
  return (await refundSuiFee(db, item.businessId, row ? `fee:${row.id}` : item.id, fee, item.id)) && fee > 0n;
}

/** Bursr's fee credits still owed, across every business (`db` unscoped: the admin view). */
export async function suiFeeCreditsOwed(db: PrismaClient): Promise<bigint> {
  const rows = await db.setting.findMany({ where: { key: { endsWith: CREDIT_KEY } } });
  return rows.filter((r) => r.key === CREDIT_KEY || r.key.endsWith(`:${CREDIT_KEY}`)).reduce((sum, r) => sum + BigInt(readLedger(r.value).credit), 0n);
}

class LedgerClash extends Error {}

/**
 * A Sui cash-out or naira payout came back refunded (owner decision, 8 Dec 2026): its percentage fee (`feeMicros`)
 * becomes credit, and the one-time setup fee is not credited but its claim is released (only if this payment still
 * holds it), so the next payment that goes through carries it, once. Both in one transaction with the ledger's
 * compare-and-set: the payment is marked credited, so of any number of refund handlers exactly one credits and
 * releases. True for that one. `payId` keys the credit; `setupHolder` holds the setup claim (a payout's plan item id,
 * while its credit is keyed per fee record).
 */
export async function refundSuiFee(db: PrismaClient, businessId: string, payId: string, feeMicros: bigint, setupHolder = payId): Promise<boolean> {
  const key = creditKey(businessId);
  const setupKey = businessId === "main" ? SETUP_KEY : `${businessId}:${SETUP_KEY}`;
  for (let i = 0; i < 50; i++) {
    try {
      return await db.$transaction(async (tx) => {
        const row = await tx.setting.findUnique({ where: { key } });
        const l = readLedger(row?.value);
        if (l.credited.includes(payId)) return false;
        const value = JSON.stringify({ ...l, credit: (BigInt(l.credit) + (feeMicros > 0n ? feeMicros : 0n)).toString(), credited: [...l.credited, payId] });
        if (!row) await tx.setting.create({ data: { key, value } });
        else if ((await tx.setting.updateMany({ where: { key, value: row.value }, data: { value } })).count !== 1) throw new LedgerClash();
        await tx.setting.deleteMany({ where: { key: setupKey, value: setupHolder } });
        return true;
      });
    } catch (e) {
      if (e instanceof LedgerClash || /Unique constraint/i.test(String(e))) continue; // changed meanwhile: read it again
      throw e;
    }
  }
  throw new Error("Bursr's fee credit is busy just now. Please try again.");
}

/** Words added to a refund when its fee became credit. */
export const FEE_CREDITED = "Bursr's fee is credited to your next payout.";

// --- What a naira order pays, bound into its key -----------------------------------------

/**
 * Linq's idempotency key for an order ("Sending the same key twice returns the original order"): the payment's own key
 * bound to what the order pays (the bank, the account and the amount). The same payment key asked again for another
 * bank or amount (their details changed) gets a NEW order, never the original one; the vault's own key (the payment
 * key) still lets only one of them be paid. Hashed when long.
 */
export function linqOrderKey(paymentKey: string, bank: { bankCode: string; accountNumber: string }, amount: { ngnKobo: bigint } | { usdcUnits: bigint }): string {
  const pays = `${bank.bankCode}:${bank.accountNumber}:${"ngnKobo" in amount ? `n${amount.ngnKobo}` : `u${amount.usdcUnits}`}`;
  const key = `${paymentKey}:${pays}`;
  return key.length <= 100 ? key : `${paymentKey}:${createHash("sha256").update(pays).digest("hex").slice(0, 32)}`;
}

/** True when a saved order pays this bank account and this amount (anything else is never paid). */
export function orderPays(order: LinqOrderSaved, bank: { bankCode: string; accountNumber: string }, ngn: bigint | null, usdcUnits: bigint): boolean {
  if (order.bankCode !== bank.bankCode || order.accountNumber !== bank.accountNumber) return false;
  return ngn !== null ? order.exactNgn && BigInt(order.ngnKobo) === ngn : !order.exactNgn && BigInt(order.usdcUnits) === usdcUnits;
}

/**
 * The item's quote as it may be kept when the rest is cleared (a new payout, "Try again"): the naira it pays (its
 * `ngnKobo` and `rate`, so a retry pays the same naira and a one-off never falls back to dollars) and, unless the key
 * moves on, the naira orders saved under it (`keepOrders`). Null when there is nothing to keep.
 */
export function keptNairaQuote(quoteJson: string | null | undefined, { keepOrders, keepNaira = true }: { keepOrders: boolean; keepNaira?: boolean }): string | null {
  if (!quoteJson) return null;
  let q: Record<string, unknown>;
  try {
    q = JSON.parse(quoteJson) as Record<string, unknown>;
  } catch {
    return null;
  }
  const kept: Record<string, unknown> = {};
  if (keepNaira && typeof q.ngnKobo === "string") for (const k of ["amountIn", "minAmountIn", "amountOut", "withdrawFee", "timeEstimateSec", "at", "rate", "ngnKobo", "askedIn"]) if (k in q) kept[k] = q[k];
  if (keepOrders) for (const k of ["linq", "ownerLinq"] as const) if (q[k]) kept[k] = q[k];
  return Object.keys(kept).length ? JSON.stringify(kept) : null;
}

// --- Linq's webhook, for the Sui edition ------------------------------------------------

/**
 * RampOrder.kind of the owner's cash-out from the Sui wallet (lib/sui-cash-out.ts). The Stellar edition's order code
 * (lib/ramp-orders.ts) only ever takes kind "on" or "off", so it never touches one of these, nor returns its refund.
 */
export const SUI_CASH_OUT = "sui_off";
/** Who holds Bursr's one-time setup fee claim when a cash-out carries it (a plan item's id when a payout does). */
export const cashOutSetupClaim = (orderId: string) => `ramp:${orderId}`;

/**
 * RampOrder.kind of naira in for a Sui wallet (lib/sui-naira-in.ts): Linq's Stellar onramp to Bursr's fee account,
 * then NEAR Intents to the vault. The Stellar edition's order code never touches one of these either.
 */
export const SUI_NAIRA_IN = "sui_on";

/** True when a Sui cash-out or naira-in, or a sent naira payout of the Sui edition, carries this Linq order (found across all businesses: `db` unscoped). */
export async function isSuiLinqOrder(db: PrismaClient, linqOrderId: string): Promise<boolean> {
  if ((await db.rampOrder.count({ where: { providerOrderId: linqOrderId, kind: { in: [SUI_CASH_OUT, SUI_NAIRA_IN] } } })) > 0) return true;
  return (await db.planItem.count({ where: { references: { contains: JSON.stringify(`${LINQ_REF}${linqOrderId}`) } } })) > 0;
}

/**
 * Applies a Linq webhook to the Sui edition's naira payouts carrying that order (unscoped `db`), with the same mapping
 * as the status check (linqOutcome). Only a payment still "sent" moves, so it is idempotent. A refunded payout's Bursr
 * fee becomes credit on the next payout. Never touches the Stellar edition's orders or refunds: on Sui a refund lands
 * on the vault itself. (The owner's cash-outs: lib/sui-cash-out.ts applySuiCashOutUpdate.)
 */
export async function applySuiLinqUpdate(db: PrismaClient, linqOrderId: string, status: string, event?: string, now = new Date()): Promise<void> {
  const o = linqOutcome(status, event);
  if (o.state === "pending") return;
  const items = await db.planItem.findMany({ where: { payStatus: "sent", references: { contains: JSON.stringify(`${LINQ_REF}${linqOrderId}`) } } });
  for (const i of items) {
    if (o.state !== "done") {
      // Failed or timed out, with no refund seen: never final (the naira may have reached the bank, or the money may be
      // coming back). Held and followed hourly until a refund or a later status settles it.
      await markLinqUnclear(db, i, linqOrderId, status, now);
      continue;
    }
    const { count } = await db.planItem.updateMany({ where: { id: i.id, payStatus: "sent" }, data: { payStatus: "delivered", payReason: null, payCode: null, retryAt: null } });
    if (count === 0) continue;
    const ngn = i.amountReceived ? formatNaira(BigInt(i.amountReceived)) : "Their naira";
    await db.auditEvent.create({
      data: { businessId: i.businessId, kind: "payment_delivered", actor: "linq", message: `${ngn} reached ${i.payeeName}'s bank (${i.forWhat}).`, data: JSON.stringify({ itemId: i.id, linqOrderId, status }) },
    });
  }
}

/**
 * A sent naira payout Linq says failed or timed out, with no refund seen: held (LINQ_UNCLEAR, LINQ_UNCLEAR_WORDS) and
 * asked again in an hour. The owner is told once, when it first turns unclear. Only a payment still "sent" moves.
 */
export async function markLinqUnclear(
  db: PrismaClient,
  i: { id: string; businessId: string; payeeName: string; forWhat: string; payCode: string | null },
  linqOrderId: string,
  status: string,
  now = new Date(),
): Promise<void> {
  const first = i.payCode !== LINQ_UNCLEAR;
  const { count } = await db.planItem.updateMany({
    where: { id: i.id, payStatus: "sent" },
    data: { payCode: LINQ_UNCLEAR, payReason: LINQ_UNCLEAR_WORDS, retryAt: new Date(now.getTime() + LINQ_RECHECK_MS) },
  });
  if (count === 0 || !first) return;
  await db.auditEvent.create({
    data: {
      businessId: i.businessId,
      kind: "payment_unclear",
      actor: "linq",
      message: `Paying ${i.payeeName} in naira (${i.forWhat}): ${LINQ_UNCLEAR_WORDS}`,
      data: JSON.stringify({ itemId: i.id, linqOrderId, status }),
    },
  });
}
