import type { PrismaClient } from "./generated/prisma/client";
import { formatNaira } from "./naira-pay";
import { cashOutSetupClaim, creditSuiPayoutFee, FEE_CREDITED, LINQ_UNCLEAR, refundSuiFee, SUI_CASH_OUT } from "./sui-naira";

// (No import of lib/sui-cash-out.ts here: lib/agent-account/sui.ts imports this module, and that one reaches
// lib/ramp-orders.ts and lib/plans.ts, which import the agent account back.)

// Sui edition: naira payouts and cash-outs that Linq said failed or timed out after the vault's payment to it went out
// (lib/sui-naira.ts LINQ_UNCLEAR, RampOrder status "held"). They stay held, never paid again, until either a later
// Linq status says the naira reached the bank, or the money is seen coming back to the vault. Linq has no "refunded"
// status, and its refund goes to the vault's address ("the stablecoin is sent back to refundAddress"), where the
// agent's sweep pulls it in (lib/agent-account/sui.ts shieldArrivals). So a refund is matched to a held payment by
// exactly what was sent, one arrival to one payment, oldest first. Unverified until the first live refund: that Linq
// sends back exactly the deposited amount, in one transfer. A match that is wrong at worst lets the owner pay again
// money that did come into the wallet; anything that doesn't match stays held (the owner can say "I paid this another
// way", and Bursr's admin view lists it).

export const NAIRA_REFUNDED = "Their bank payout failed. The money came back to your Bursr wallet; check their bank details and pay them again.";

/**
 * Matches the USDC the sweep just pulled into this business's vault (`arrivals`, each one transfer, in 6-decimal units)
 * to its held naira payouts and cash-outs, one arrival per payment, by exact amount, oldest payment first. Each match
 * is marked refunded once, and Bursr's fee on it becomes credit. `db` is limited to the business. Returns how many.
 */
export async function matchLinqRefunds(db: PrismaClient, arrivals: bigint[]): Promise<number> {
  const pool = arrivals.filter((a) => a > 0n);
  if (pool.length === 0) return 0;
  const take = (amount: bigint): boolean => {
    const i = pool.findIndex((a) => a === amount);
    if (i < 0) return false;
    pool.splice(i, 1);
    return true;
  };
  let matched = 0;
  const items = await db.planItem.findMany({ where: { payStatus: "sent", payCode: LINQ_UNCLEAR }, orderBy: { sentAt: "asc" } });
  for (const i of items) {
    if (!i.amountSent || !/^\d+$/.test(i.amountSent) || !take(BigInt(i.amountSent))) continue;
    const { count } = await db.planItem.updateMany({ where: { id: i.id, payStatus: "sent", payCode: LINQ_UNCLEAR }, data: { payStatus: "refunded", payCode: null, retryAt: null, payReason: NAIRA_REFUNDED } });
    if (count === 0) continue;
    matched++;
    const reason = (await creditSuiPayoutFee(db, i)) ? `${NAIRA_REFUNDED} ${FEE_CREDITED}` : NAIRA_REFUNDED;
    if (reason !== NAIRA_REFUNDED) await db.planItem.updateMany({ where: { id: i.id, payStatus: "refunded" }, data: { payReason: reason } });
    const ngn = i.amountReceived ? formatNaira(BigInt(i.amountReceived)) : "Their naira";
    await db.auditEvent.create({
      data: { kind: "payment_failed", actor: "agent", message: `${ngn} for ${i.payeeName} (${i.forWhat}) didn't reach their bank. ${reason}`, data: JSON.stringify({ itemId: i.id, refundUnits: i.amountSent }) },
    });
  }
  const orders = await db.rampOrder.findMany({ where: { kind: SUI_CASH_OUT, status: "held" }, orderBy: { createdAt: "asc" } });
  for (const o of orders) {
    if (!take(BigInt(o.usdMicros))) continue;
    if (await refundHeldSuiCashOut(db, o)) matched++;
  }
  return matched;
}

type Order = NonNullable<Awaited<ReturnType<PrismaClient["rampOrder"]["findFirst"]>>>;

/**
 * A held cash-out's money came back to the vault (a swept arrival of exactly what it sent): refunded, once; its
 * percentage fee becomes credit and its setup fee claim is released.
 */
export async function refundHeldSuiCashOut(db: PrismaClient, order: Order): Promise<boolean> {
  const { count } = await db.rampOrder.updateMany({ where: { id: order.id, kind: SUI_CASH_OUT, status: "held" }, data: { status: "refunded", reference: null } });
  if (count === 0) return false;
  const credited = (await refundSuiFee(db, order.businessId, cashOutSetupClaim(order.id), BigInt(order.bursrFeeMicros))) && BigInt(order.bursrFeeMicros) > 0n;
  await db.auditEvent.create({
    data: {
      businessId: order.businessId,
      kind: "sui_cash_out_update",
      actor: "agent",
      message: `Cashing out ${formatNaira(BigInt(order.ngnKobo))} didn't reach your bank. The money is back in your Bursr wallet.${credited ? ` ${FEE_CREDITED}` : ""}`,
      data: JSON.stringify({ orderId: order.id, credited }),
    },
  });
  return true;
}

/** Bursr's admin view: every held naira payout and cash-out, across businesses (`db` unscoped). */
export async function heldLinqPayments(
  db: PrismaClient,
): Promise<{ kind: "payout" | "cash_out"; id: string; businessId: string; who: string; ngnKobo: bigint; usdMicros: bigint; since: Date }[]> {
  const items = await db.planItem.findMany({ where: { payStatus: "sent", payCode: LINQ_UNCLEAR }, orderBy: { sentAt: "asc" } });
  const orders = await db.rampOrder.findMany({ where: { kind: SUI_CASH_OUT, status: "held" }, orderBy: { updatedAt: "asc" } });
  return [
    ...items.map((i) => ({
      kind: "payout" as const,
      id: i.id,
      businessId: i.businessId,
      who: `${i.payeeName} (${i.forWhat})`,
      ngnKobo: BigInt(i.amountReceived ?? "0"),
      usdMicros: BigInt(i.amountSent ?? "0"),
      since: i.sentAt ?? new Date(0),
    })),
    ...orders.map((o) => ({ kind: "cash_out" as const, id: o.id, businessId: o.businessId, who: "Cash-out to the owner's bank", ngnKobo: BigInt(o.ngnKobo), usdMicros: BigInt(o.usdMicros), since: o.updatedAt })),
  ];
}
