import { NextResponse } from "next/server";
import { z } from "zod";
import { db } from "@/lib/db";
import { readEnv } from "@/lib/env";
import { linqChain, verifyLinqSignature } from "@/lib/linq";
import { applyLinqOnrampUpdate, applyLinqUpdate, returnRefunds } from "@/lib/ramp-orders";
import { applySuiCashOutUpdate } from "@/lib/sui-cash-out";
import { applySuiLinqUpdate, isSuiLinqOrder } from "@/lib/sui-naira";
import { applySuiNairaInUpdate } from "@/lib/sui-naira-in";

// Linq's webhooks for cash-out and naira-in orders (order.processing,
// order.completed, order.failed). Signed with HMAC-SHA256 over the raw body in
// X-Linq-Signature, with the webhook secret; anything else is refused.
// Linq tries each event once, so the Wallet page also checks status
// (refreshLinqOrders). Register https://<this site>/api/linq/webhook with Linq.

// `chain` is any of Linq's names: a Sui order's is "sui" or, in Linq's webhook example, "usdsui" (linqChain reads both).
// Orders are found by Linq's order id, so the chain is not needed to apply an event and never refuses one.
// `txHash` and `amountStableCoin` (Linq's payload): for a Sui naira-in, the Stellar payment that delivered its USDC, saved
// on the order and checked on Horizon before any of it moves on (lib/sui-naira-in.ts).
const Event = z.object({
  event: z.string(),
  orderId: z.string().min(1),
  status: z.string().default(""),
  chain: z.string().nullish().catch(null),
  txHash: z.string().nullish().catch(null),
  amountStableCoin: z.union([z.number(), z.string()]).nullish().catch(null),
});

export async function POST(req: Request) {
  const secret = readEnv().LINQ_WEBHOOK_SECRET;
  if (!secret) return NextResponse.json({ error: "Not set up." }, { status: 404 });
  const raw = await req.text();
  if (!verifyLinqSignature(raw, req.headers.get("x-linq-signature"), secret)) return NextResponse.json({ error: "Invalid signature" }, { status: 401 });
  let parsed: z.infer<typeof Event>;
  try {
    parsed = Event.parse(JSON.parse(raw));
  } catch {
    return NextResponse.json({ error: "Bad event" }, { status: 400 });
  }
  try {
    // Sui edition (the event says Sui, or the order is a Sui cash-out, naira-in or naira payout): only the Sui handlers.
    // A failed Sui payout is refunded by Linq straight to the business's vault, so the Stellar refund path never runs for
    // it; a Sui naira-in (delivered on Stellar, so its event may say Stellar) is found by its order and moved on to the vault.
    if (linqChain(parsed.chain ?? undefined) === "sui" || (await isSuiLinqOrder(db(), parsed.orderId))) {
      await applySuiCashOutUpdate(db(), parsed.orderId, parsed.status, parsed.event);
      await applySuiLinqUpdate(db(), parsed.orderId, parsed.status, parsed.event);
      // Recorded only (with Linq's payment): moving the money on happens on the next status check or agent run.
      await applySuiNairaInUpdate(db(), parsed.orderId, parsed.status, parsed.event, { txHash: parsed.txHash, amount: parsed.amountStableCoin, advance: false });
      return NextResponse.json({ ok: true });
    }
    // Stellar edition: the same events cover cash-outs and naira in; each handler ignores the other kind.
    await applyLinqUpdate(db(), parsed.orderId, parsed.status, parsed.event);
    await applyLinqOnrampUpdate(db(), parsed.orderId, parsed.status, parsed.event);
    if (parsed.event === "order.failed") await returnRefunds(db()).catch((e) => console.error("[bursar] Linq refund", e));
  } catch (e) {
    console.error("[bursar] Linq webhook", e);
    return NextResponse.json({ error: "Not processed" }, { status: 500 });
  }
  return NextResponse.json({ ok: true });
}
