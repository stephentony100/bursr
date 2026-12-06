import { txFrom } from "./admin";
import { isLiveBackend } from "./agent-account/types";
import type { Payout } from "./domain";
import type { PrismaClient } from "./generated/prisma/client";
import { isNairaPayout } from "./naira-payee";
import { isStellarEdition } from "./stellar-owner";
import { stellarExpertTx } from "./stellar-vault";
import { getAccountRecord } from "./store";
import { isSuiOwnerPayingCode, SUI_OWNER_OUTSIDE } from "./sui-route";

// The chat card's live line for a payment it started. "Sending…" only when
// nothing stands in its way: the reasons the agent skips a payment are the
// engine's own (lib/agent/engine.ts), checked in the same order.

export type PaymentStatus = { status: "sending" | "paid" | "failed" | "waiting"; text: string; receipt: string | null };

const NAIRA = "Waiting for you to pay them in naira";

export async function paymentStatus(db: PrismaClient, itemId: string): Promise<PaymentStatus> {
  const i = await db.planItem.findFirst({ where: { id: itemId } });
  if (!i) return { status: "failed", text: "I can't find this payment.", receipt: null };
  const waiting = (text: string): PaymentStatus => ({ status: "waiting", text, receipt: null });
  if (i.payStatus === "delivered" && i.payCode === SUI_OWNER_OUTSIDE) return { status: "paid", text: "Marked as paid outside Bursr.", receipt: null };
  // Sui: the owner's own approval is open, nothing sent yet.
  if (i.payStatus === "paying" && isSuiOwnerPayingCode(i.payCode) && i.references === "[]") return waiting("Waiting for your approval.");
  if (i.payStatus === "delivered") {
    const hash = txFrom(i.references);
    const receipt = hash && isStellarEdition() ? stellarExpertTx(hash) : null;
    return { status: "paid", text: `Paid ✓ ${i.payeeName} received it.`, receipt };
  }
  if (i.payStatus === "failed" || i.payStatus === "refunded") return { status: "failed", text: `Didn't go through. ${i.payReason ?? "The money is back in your Bursr wallet."}`, receipt: null };
  if (i.placement === "held") return waiting(`On hold: ${i.reason ?? "it needs a look."}`);
  if (i.payStatus === "sent" || i.payStatus === "paying") return { status: "sending", text: "Sending…", receipt: null };
  // People paid in naira to a bank are paid by the owner, never by the agent.
  if (isNairaPayout(JSON.parse(i.payout) as Payout)) return waiting(NAIRA);
  if (i.payStatus === "waiting") return waiting(i.payReason ?? "Waiting…");
  // Planned: the agent picks it up next, unless it waits for the owner.
  if (i.needsOwnTap && !i.ownTapAt) return waiting("Waiting for your OK");
  if (i.payeeId && isLiveBackend((await getAccountRecord(db))?.backend)) {
    const payee = await db.payee.findFirst({ where: { id: i.payeeId }, select: { trustedAt: true } });
    if (payee && !payee.trustedAt) return waiting(`Waiting for your wallet to confirm ${i.payeeName}`);
  }
  return { status: "sending", text: "Sending…", receipt: null };
}
