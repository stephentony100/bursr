import { PayoutSchema } from "./domain";
import { formatNaira } from "./naira-pay";
import { isNairaPayout } from "./naira-payee";
import { isSuiPracticeOrderId } from "./ramp";
import { LINQ_REF, releaseSuiSetupFee, returnSuiFeeCredit, savedLinqOrder, settleSuiFeeCredit, suiFeeWords } from "./sui-naira";
import type { PrismaClient } from "./generated/prisma/client";
import { formatUsd, rescale, USD_DECIMALS } from "./money";
import { ONECLICK_REF } from "./oneclick";
import { getBusiness } from "./store";
import { transactionStatus, type SuiTxStatus } from "./sui";
import { SUI_OWNER_CODE, SUI_OWNER_PAYING } from "./sui-route";
import { SUI_VAULT_ERRORS, suiPaymentKey } from "./sui-vault";

// Sui edition: the state of a payment the owner pays from the Bursr wallet
// ("Pay it yourself", lib/sui-owner.ts). No owner-only imports, so the agent's
// loop (lib/agent/engine.ts) can settle these too (lib/boundaries.test.ts).
//
//   parked (waiting, "owner:<kind>")
//     -> claimOwnerPay: the approval was prepared ("paying", "owner_paying:<kind>", retryAt = when the claim lapses)
//          -> markOwnerPaySending: about to send; its `<digest>@<maxEpoch>` goes on the item first
//               -> recordOwnerPaid: confirmed ("sent", references [digest]), with one audit row
//               -> the network can't say: stays "paying" with its digest; settleOwnerPays asks again
//               -> refused, failed, or never ran: releaseOwnerPay, back to parked
//          -> cancelled, or the claim lapsed unsent: releaseOwnerPay, back to parked
//
// Every change is a conditional update from the state before it, so two
// approvals can't both claim a payment, and the agent (which only takes
// "planned" and "waiting" items) never pays one the owner is paying.

export type SuiOwnerPayKind = "pay_order_owner" | "pay_owner" | "pay_naira_owner" | "pay_crosschain_owner";

/**
 * Regular pay for a week or month marks that period on the person's standing order (owner_pay_order); anything else is
 * a one-off (owner_pay). Someone paid in naira to a bank is paid through the naira provider (pay_naira_owner): owner_pay
 * to its deposit address, with Bursr's fee in the same approval. Regular pay to someone on another chain is paid through
 * NEAR Intents (pay_crosschain_owner, mainnet only): owner_pay_order to a fresh, checked 1Click deposit address.
 */
export function ownerPayKindFor(item: { kind: string; payPeriod: string | null; payout?: string | { token: { chain: string } } | null }): SuiOwnerPayKind {
  const payout = (typeof item.payout === "string" ? safeJson(item.payout) : item.payout) as { token?: { chain?: string } } | null | undefined;
  if (payout && isNairaPayout(payout as never)) return "pay_naira_owner";
  const regular = item.kind === "wages" && !!item.payPeriod;
  if (regular && typeof payout?.token?.chain === "string" && payout.token.chain !== "sui") return "pay_crosschain_owner";
  return regular ? "pay_order_owner" : "pay_owner";
}

/**
 * pay_crosschain_owner: the live 1Click quote the owner's approval pays, saved on the item (PlanItem.quote, `ownerLive`)
 * once the approval holds the payment and before anything is sent, under the owner's key. recordOwnerPaid reads it to
 * follow the delivery at 1Click (`1click:<deposit address>`) and to keep 1Click's signed quote in the payment's record.
 */
export interface OwnerLiveQuote {
  key: string;
  depositAddress: string;
  /** Sui USDC units the vault pays, and what the person receives in their token (smallest units). */
  amountIn: string;
  amountOut: string;
  deadline: string;
  /** Who and what 1Click's echo said it delivers to (checked against the saved payout before signing and sending). */
  recipient: string;
  assetId: string;
  correlationId: string | null;
  /** 1Click's signature over the quote, kept with the whole answer ("Must be saved on the client side"). */
  signature: string | null;
  timestamp: string | null;
  raw: unknown;
}

/** The owner's saved cross-chain quote for `key`, or null. */
export function savedOwnerLive(quoteJson: string | null | undefined, key: string): OwnerLiveQuote | null {
  const saved = (quoteJson ? (safeJson(quoteJson) as { ownerLive?: OwnerLiveQuote } | null) : null)?.ownerLive;
  return saved && saved.key === key && /^\d+$/.test(saved.amountIn) && /^\d+$/.test(saved.amountOut) && saved.depositAddress ? saved : null;
}

/** The item's quote JSON with the owner's cross-chain quote set (anything else in it kept). */
export function withOwnerLive(quoteJson: string | null | undefined, live: OwnerLiveQuote): string {
  const shown = (quoteJson ? safeJson(quoteJson) : null) as Record<string, unknown> | null;
  return JSON.stringify({ ...(shown && typeof shown === "object" ? shown : {}), ownerLive: live });
}

/**
 * Bursr's own record that this week's (or month's) earlier payment to someone on another chain went out through 1Click
 * and came back (lib/pay.ts alreadyPaidForPeriod reads the same): a refunded payment for that person and period, this
 * item's own 1Click reference, or the mark left on it the first time either was seen (a claim clears its references).
 */
export const CROSS_CAME_BACK = "crossCameBack";
export function crossCameBackMarked(quoteJson: string | null | undefined): boolean {
  const q = (quoteJson ? safeJson(quoteJson) : null) as Record<string, unknown> | null;
  return !!q && q[CROSS_CAME_BACK] === true;
}
export function withCrossCameBack(quoteJson: string | null | undefined): string {
  const shown = (quoteJson ? safeJson(quoteJson) : null) as Record<string, unknown> | null;
  return JSON.stringify({ ...(shown && typeof shown === "object" ? shown : {}), [CROSS_CAME_BACK]: true });
}

function safeJson(s: string): unknown {
  try {
    return JSON.parse(s);
  } catch {
    return null;
  }
}

/** The owner's idempotency key for an item: never one of the agent's (`<id>:withdraw[:n]`, lib/pay.ts stepKey). */
export const ownerPayKey = (itemId: string, attempts: number) => `${itemId}:owner:${attempts}`;
/**
 * The claim's payCode: "owner_paying:<kind>|<claim>|<retryAt before, ms>". `<claim>` is the approval's correlation id,
 * so every change to a claim (send, record, release) is conditional on that exact code: a stale approval (its claim
 * lapsed and a newer approval took the payment) can never release or use the newer one's claim. The retryAt the item
 * had when parked (a one-off skipped until payday) comes back when the claim is released.
 */
export const payingCodeOf = (parkedCode: string, claim: string, before: Date | null) =>
  `${SUI_OWNER_PAYING}${parkedCode.slice(SUI_OWNER_CODE.length)}|${claim}|${before ? before.getTime() : ""}`;
function claimOf(payingCode: string): { parked: string; before: Date | null } {
  const [kind, , before] = payingCode.slice(SUI_OWNER_PAYING.length).split("|");
  return { parked: `${SUI_OWNER_CODE}${kind}`, before: before && /^\d+$/.test(before) ? new Date(Number(before)) : null };
}
export const parkedCodeOf = (payingCode: string) => claimOf(payingCode).parked;

/** After the approval card runs out, how long its claim is kept: a submit already under way writes its digest well within it. */
export const OWNER_CLAIM_GRACE_MS = 60_000;

const ALREADY_PAID = "already-paid:";

/**
 * Claims a parked payment for the owner's approval `claim` (its correlation id). Only from parked as read (code and
 * retryAt), so only one approval can hold it. The claim's payCode, or null when it was taken or changed.
 */
export async function claimOwnerPay(db: PrismaClient, itemId: string, parked: { code: string; retryAt: Date | null }, claim: string, until: Date): Promise<string | null> {
  const payingCode = payingCodeOf(parked.code, claim, parked.retryAt);
  const { count } = await db.planItem.updateMany({
    where: { id: itemId, placement: "in", payStatus: "waiting", payCode: parked.code, retryAt: parked.retryAt },
    data: { payStatus: "paying", payCode: payingCode, retryAt: until, references: "[]" },
  });
  return count === 1 ? payingCode : null;
}

/** Right before sending: the transaction's reference goes on the claim, so from now on only the network decides. False when the claim was lost. */
export async function markOwnerPaySending(db: PrismaClient, itemId: string, payingCode: string, ref: string): Promise<boolean> {
  const { count } = await db.planItem.updateMany({
    where: { id: itemId, payStatus: "paying", payCode: payingCode, references: "[]" },
    data: { references: JSON.stringify([ref]), retryAt: null },
  });
  return count === 1;
}

/** Back with the owner, parked as before. `unsentOnly`: only while nothing was sent for it. */
export async function releaseOwnerPay(db: PrismaClient, itemId: string, payingCode: string, { unsentOnly = false }: { unsentOnly?: boolean } = {}): Promise<boolean> {
  const { count } = await db.planItem.updateMany({
    where: { id: itemId, payStatus: "paying", payCode: payingCode, ...(unsentOnly ? { references: "[]" } : {}) },
    data: { payStatus: "waiting", payCode: claimOf(payingCode).parked, retryAt: claimOf(payingCode).before, references: "[]" },
  });
  // Certainly not paid (cancelled, refused, failed, lapsed unsent): a one-time setup fee it carried, and the fee credit it
  // held, are free again.
  if (count === 1) await giveBackFees(db, itemId);
  return count === 1;
}

/**
 * The owner's payment went through: sent, with its reference (followed to "delivered" like any other,
 * lib/pay.ts refreshLivePayments), and one audit row. Only from the claim, so it is recorded once.
 */
export async function recordOwnerPaid(
  db: PrismaClient,
  itemId: string,
  payingCode: string,
  ref: string,
  { actor, digest, now = new Date() }: { actor: string; digest: string; now?: Date },
): Promise<boolean> {
  const row = await db.planItem.findUnique({ where: { id: itemId } });
  if (!row) return false;
  const token = PayoutSchema.nullable().parse(JSON.parse(row.payout))?.token;
  const amountOut = rescale(BigInt(row.amountUsd), USD_DECIMALS, token?.decimals ?? USD_DECIMALS).toString();
  // Paid in naira (pay_naira_owner): the naira order it paid, followed at Linq for the bank side; the vault sent its USDC.
  const slot = savedLinqOrder(row.quote, "ownerLinq", ownerPayKey(row.id, row.attempts));
  const naira = slot?.order;
  // Paid through NEAR Intents (pay_crosschain_owner): the vault paid 1Click's deposit address; 1Click delivers.
  const live = naira ? null : savedOwnerLive(row.quote, ownerPayKey(row.id, row.attempts));
  const references = naira?.id ? [ref, `${LINQ_REF}${naira.id}`] : live ? [ref, `${ONECLICK_REF}${live.depositAddress}`] : [ref];
  // The exchange fee on top, in the person's token (as lib/pay.ts crossChainAmounts): USDC on Sui has 6 decimals.
  const crossFee = live && token ? rescale(BigInt(live.amountIn), 6, token.decimals) - BigInt(amountOut) : 0n;
  const amounts = naira
    ? { amountSent: naira.usdcUnits, amountReceived: naira.ngnKobo, networkFee: "0" }
    : live
      ? { amountSent: live.amountIn, amountReceived: amountOut, networkFee: (crossFee > 0n ? crossFee : 0n).toString() }
      : { amountSent: amountOut, amountReceived: amountOut, networkFee: "0" };
  const { count } = await db.planItem.updateMany({
    where: { id: itemId, payStatus: "paying", payCode: payingCode },
    data: {
      payStatus: "sent",
      payCode: null,
      payReason: null,
      retryAt: null,
      neededUsd: null,
      sentAt: now,
      ...amounts,
      references: JSON.stringify(references),
    },
  });
  if (count === 0) return false;
  // Bursr's fee in the owner's naira approval went out with it: recorded (so a refund of this payment credits it back),
  // and the fee credit it used is used for good.
  const fee = slot?.fee;
  const gross = fee ? BigInt(fee.feeMicros) + BigInt(fee.setupMicros) : 0n;
  if (fee && gross > 0n) {
    await settleSuiFeeCredit(db, row.businessId, itemId);
    await db.auditEvent.create({
      data: {
        kind: "bursr_fee",
        actor,
        message: `${suiFeeWords(gross, BigInt(fee.creditMicros), BigInt(fee.setupMicros))}, for paying ${row.payeeName} in naira (${row.forWhat}).`,
        data: JSON.stringify({ itemId, feeMicros: fee.feeMicros, setupMicros: fee.setupMicros, creditUsedMicros: fee.creditMicros }),
      },
    });
  }
  await db.auditEvent.create({
    data: {
      kind: `owner_${ownerPayKindFor(row)}`,
      actor,
      message: `You paid ${row.payeeName} ${formatUsd(BigInt(row.amountUsd))} (${row.forWhat}) from your Bursr wallet${isSuiPracticeOrderId(naira?.id) ? `: ${formatNaira(BigInt(naira!.ngnKobo))} to their bank (practice)` : ""}.`,
      // 1Click's signed quote, whole, in the payment's record (pay_crosschain_owner).
      data: JSON.stringify({ itemId, digest, references, ...(live ? { quote: live.raw } : {}) }),
    },
  });
  return true;
}

async function giveBackFees(db: PrismaClient, itemId: string) {
  await releaseSuiSetupFee(db, itemId);
  const row = await db.planItem.findUnique({ where: { id: itemId }, select: { businessId: true } });
  if (row) await returnSuiFeeCredit(db, row.businessId, itemId);
}

/** The reference for "an earlier try with this key went through" (lib/agent-account/sui.ts reads it as paid). */
export const ownerAlreadyPaidRef = (itemId: string, attempts: number) => `${ALREADY_PAID}${Buffer.from(suiPaymentKey(ownerPayKey(itemId, attempts))).toString("hex")}`;

/**
 * Settles the owner's payments that aren't finished (all, or one item): a claim that lapsed with nothing sent goes
 * back to the owner; one that was sent is asked of the network (never blocking): through, or refused because its key
 * was already used (an earlier send with the same key went through), is recorded as paid; failed, or past its last
 * epoch and unknown to the network, goes back to the owner; anything less certain is left for the next check.
 */
export async function settleOwnerPays(
  db: PrismaClient,
  { now = new Date(), itemId, status = transactionStatus }: { now?: Date; itemId?: string; status?: typeof transactionStatus } = {},
): Promise<void> {
  const rows = await db.planItem.findMany({ where: { payStatus: "paying", payCode: { startsWith: SUI_OWNER_PAYING }, ...(itemId ? { id: itemId } : {}) } });
  if (rows.length === 0) return;
  const actor = (await getBusiness(db))?.ownerAccountId ?? "owner";
  for (const row of rows) {
    const code = row.payCode!;
    const refs = JSON.parse(row.references) as string[];
    if (refs.length === 0) {
      if (row.retryAt && row.retryAt.getTime() < now.getTime()) {
        const lapsed = await db.planItem.updateMany({
          where: { id: row.id, payStatus: "paying", payCode: code, references: "[]", retryAt: { lt: now } },
          data: { payStatus: "waiting", payCode: claimOf(code).parked, retryAt: claimOf(code).before },
        });
        if (lapsed.count === 1) await giveBackFees(db, row.id);
      }
      continue;
    }
    const [digest, maxEpoch] = refs[0].split("@");
    let s: SuiTxStatus;
    try {
      s = await status(digest, maxEpoch ? { maxEpoch } : {});
    } catch {
      continue; // the network can't say now: asked again on the next check
    }
    if (s.state === "pending") continue;
    if (s.state === "done") {
      await recordOwnerPaid(db, row.id, code, digest, { actor, digest, now });
    } else if (s.abortCode === SUI_VAULT_ERRORS.EAlreadyPaid) {
      await recordOwnerPaid(db, row.id, code, ownerAlreadyPaidRef(row.id, row.attempts), { actor, digest, now });
    } else if (await releaseOwnerPay(db, row.id, code)) {
      await db.auditEvent.create({
        data: {
          kind: "owner_pay_failed",
          actor,
          message: `Your payment to ${row.payeeName} (${row.forWhat}) didn't go through, so nothing was sent. It's waiting for you again.`,
          data: JSON.stringify({ itemId: row.id, digest }),
        },
      });
    }
  }
}
