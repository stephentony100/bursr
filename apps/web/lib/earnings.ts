import type { PrismaClient } from "./generated/prisma/client";
import { readEnv } from "./env";
import type { OwnerSession } from "./owner";
import { FEES_TAKEN } from "./ramp-orders";
import { feeKeypair, hasUsdcTrustline, sendUsdcFromFeeAccount, usdcBalance, waitForTx } from "./stellar";

// Bursr's earnings (Stellar edition): the fees on naira orders (lib/bursr-fees.ts)
// that sit in Bursr's fee account, and sending them to BURSR_EARNINGS_ADDRESS.
// The fee account also holds, for a while, USDC that belongs to businesses:
// naira-in on its way to a vault and refunds on their way back. That money is
// never withdrawable. `db` is the unscoped client: this is across all businesses.
// Amounts are micro-dollars (6 decimals); the fee account's USDC has 7.

const UNITS = 10n;

type Order = { kind: string; status: string; provider: string; usdMicros: string; bursrFeeMicros: string; setupFeeMicros: string; deliverTo: string | null };

/** A Sui naira-in's statuses once its fees are Bursr's: kept on this account as its USDC moves on (lib/sui-naira-in.ts). */
const SUI_ON_FEES_TAKEN = ["swapping", "done"];

/** Bursr's fees on an order, once Bursr has taken them. */
export function earnedOn(o: Order): bigint {
  // Only orders whose fee stays in this account: a Sui cash-out ("sui_off") pays its fee straight to Bursr's Sui
  // address; a Sui naira-in ("sui_on") leaves its fee here, as the Stellar edition's naira in does.
  const taken =
    o.kind === "on"
      ? (FEES_TAKEN.on as readonly string[]).includes(o.status)
      : o.kind === "off"
        ? (FEES_TAKEN.off as readonly string[]).includes(o.status)
        : o.kind === "sui_on"
          ? // Practice on Sui testnet keeps no fee anywhere (the naira is made up): only Linq's orders.
            o.provider === "linq" && SUI_ON_FEES_TAKEN.includes(o.status)
          : false;
  return taken ? BigInt(o.bursrFeeMicros) + BigInt(o.setupFeeMicros) : 0n;
}

/**
 * USDC in the fee account that belongs to a business: Linq naira-in not yet in its vault (a Sui naira-in until it is
 * sent on to the exchange service, and while Bursr holds it), and refunds not yet returned. Counted generously.
 */
export function owedOn(o: Order, feeAccount: string): bigint {
  const whole = BigInt(o.usdMicros) + BigInt(o.bursrFeeMicros) + BigInt(o.setupFeeMicros);
  if (o.kind === "on" && o.provider === "linq" && o.deliverTo === feeAccount && ["paying", "delivering"].includes(o.status)) return whole;
  if (o.kind === "off" && ["refund_pending", "refunding"].includes(o.status)) return whole;
  // Not "swapping": its USDC has left for the exchange service (a refund comes back as "delivering" or "refund_pending").
  if (o.kind === "sui_on" && o.provider === "linq" && ["paying", "delivering", "refund_pending"].includes(o.status)) return whole;
  return 0n;
}

/** What may be sent out now: earnings not yet withdrawn, and never more than the fee account holds beyond what it owes businesses. */
export function withdrawable(p: { earned: bigint; withdrawn: bigint; balance: bigint; owed: bigint }): bigint {
  const left = p.earned - p.withdrawn;
  const free = p.balance - p.owed;
  const most = left < free ? left : free;
  return most > 0n ? most : 0n;
}

export interface EarningsSummary {
  earned: bigint;
  withdrawn: bigint;
  /** USDC in the fee account (micro-dollars). */
  balance: bigint;
  owed: bigint;
  available: bigint;
  /** BURSR_EARNINGS_ADDRESS, or null when withdrawals are off. */
  to: string | null;
  sending: boolean;
}

/** Settles withdrawals Stellar hadn't confirmed when they were sent. */
async function settleSending(db: PrismaClient): Promise<void> {
  const open = await db.earningsWithdrawal.findMany({ where: { status: "sending", txHash: { not: null } } });
  for (const w of open) {
    const r = await waitForTx(w.txHash!, 1).catch(() => null);
    if (r && r.state !== "pending") await db.earningsWithdrawal.update({ where: { id: w.id }, data: { status: r.state === "done" ? "done" : "failed" } });
  }
}

export async function earningsSummary(db: PrismaClient): Promise<EarningsSummary> {
  await settleSending(db);
  const fee = feeKeypair().publicKey();
  const orders = await db.rampOrder.findMany({ select: { kind: true, status: true, provider: true, usdMicros: true, bursrFeeMicros: true, setupFeeMicros: true, deliverTo: true } });
  const earned = orders.reduce((s, o) => s + earnedOn(o), 0n);
  const owed = orders.reduce((s, o) => s + owedOn(o, fee), 0n);
  const outs = await db.earningsWithdrawal.findMany({ where: { status: { in: ["sending", "done"] } } });
  const withdrawn = outs.reduce((s, w) => s + BigInt(w.usdMicros), 0n);
  const balance = (await usdcBalance(fee)) / UNITS;
  return { earned, withdrawn, balance, owed, available: withdrawable({ earned, withdrawn, balance, owed }), to: readEnv().BURSR_EARNINGS_ADDRESS ?? null, sending: outs.some((w) => w.status === "sending") };
}

/** Sends `usdMicros` of Bursr's earnings to BURSR_EARNINGS_ADDRESS. One at a time; never more than is available. */
export async function withdrawEarnings(db: PrismaClient, admin: OwnerSession, usdMicros: bigint): Promise<{ txHash: string }> {
  const to = readEnv().BURSR_EARNINGS_ADDRESS;
  if (!to || !/^G[A-Z2-7]{55}$/.test(to)) throw new Error("Set BURSR_EARNINGS_ADDRESS (your own Stellar G… address) in the server's settings first.");
  if (to === feeKeypair().publicKey()) throw new Error("BURSR_EARNINGS_ADDRESS is the fee account itself. Use your own wallet's address.");
  if (usdMicros <= 0n) throw new Error("Enter an amount more than zero.");
  const s = await earningsSummary(db);
  if (s.sending) throw new Error("A withdrawal is still on its way. Check it on stellar.expert before sending another.");
  if (usdMicros > s.available) throw new Error("That's more than Bursr has earned and holds right now.");
  if (!(await hasUsdcTrustline(to))) throw new Error("Your wallet can't receive USDC yet. Add USDC to it (a trustline) first.");
  const w = await db.earningsWithdrawal.create({ data: { usdMicros: usdMicros.toString(), toAddress: to, status: "sending", by: admin.accountId } });
  let r;
  try {
    r = await sendUsdcFromFeeAccount(to, usdMicros * UNITS);
  } catch (e) {
    await db.earningsWithdrawal.update({ where: { id: w.id }, data: { status: "failed" } });
    throw e;
  }
  // A payment Stellar hasn't confirmed yet stays "sending", so nothing else goes out until it's checked.
  await db.earningsWithdrawal.update({ where: { id: w.id }, data: { txHash: r.hash, ...(r.state === "pending" ? {} : { status: r.state === "done" ? "done" : "failed" }) } });
  if (r.state === "failed") throw new Error("Stellar refused the payment. Nothing was sent.");
  if (r.state === "pending") throw new Error(`Stellar is slow to confirm. Check transaction ${r.hash} on stellar.expert.`);
  return { txHash: r.hash };
}
