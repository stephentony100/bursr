import { NextResponse } from "next/server";
import { z } from "zod";
import { friendlyError } from "@/lib/errors";
import { LinqError } from "@/lib/linq";
import { finishPracticeNairaIn, rampOrderView, startNairaIn, startNairaOut, startNairaPayouts, verifyForNaira } from "@/lib/ramp-orders";
import { isStellarEdition } from "@/lib/stellar-owner";
import { appDb, getOwner } from "@/lib/session";
import { suiCashOutStatus } from "@/lib/sui-cash-out";
import { isSuiEdition } from "@/lib/sui-network";
import { suiNairaInStatus } from "@/lib/sui-naira-in";
import { finishSuiPracticeNairaIn, startSuiNairaIn, startSuiNairaOut, verifySuiForNaira } from "@/lib/sui-owner";

// Naira in and out (lib/ramp-orders.ts). Cash-out is confirmed through
// /api/owner/intent (kind "cash_out"), where the owner's passkey signs.
// Sui edition: the owner's cash-out to their bank (lib/sui-cash-out.ts), in
// naira or dollars, and naira in (lib/sui-naira-in.ts: Linq to Stellar, then
// NEAR Intents to the Sui wallet; in practice on Sui testnet, "in_paid" adds
// test USDC); its own steps, below. The Stellar steps are unchanged.

const Usd = z.string().regex(/^\d{1,9}$/); // micro-dollars
const Body = z.discriminatedUnion("step", [
  z.object({ step: z.literal("in_start"), usd: Usd.optional(), ngn: z.string().regex(/^\d{1,13}$/).optional() }), // ngn: kobo
  z.object({ step: z.literal("in_paid"), orderId: z.string().min(1).max(64) }),
  z.object({ step: z.literal("in_status"), orderId: z.string().min(1).max(64) }),
  // Linq naira in: the business's person, verified once. The NIN is passed to Linq and not kept.
  z.object({ step: z.literal("verify"), firstName: z.string().max(60), lastName: z.string().max(60), email: z.string().max(120), phone: z.string().max(20), nin: z.string().max(20) }),
  // Paying people in naira: lock the rate for everyone due, then the owner confirms through /api/owner/intent (kind "naira_payouts").
  z.object({ step: z.literal("payouts_start") }),
  z.object({ step: z.literal("out_start"), usd: Usd, bankCode: z.string().regex(/^\d{3,6}$/), accountNumber: z.string().max(20) }),
]);

const SuiBody = z.discriminatedUnion("step", [
  // Exactly one amount: the naira to land in the bank (kobo), or the dollars to send (micro-dollars).
  z.object({ step: z.literal("out_start"), usd: Usd.optional(), ngn: z.string().regex(/^\d{1,13}$/).optional(), bankCode: z.string().regex(/^\d{3,6}$/), accountNumber: z.string().max(20) }),
  z.object({ step: z.literal("out_status"), orderId: z.string().min(1).max(64) }),
  // Naira in: exactly one amount, the naira to send (kobo) or the dollars to move (micro-dollars).
  z.object({ step: z.literal("in_start"), usd: Usd.optional(), ngn: z.string().regex(/^\d{1,13}$/).optional() }),
  z.object({ step: z.literal("in_status"), orderId: z.string().min(1).max(64) }),
  // Practice on Sui testnet: the owner says they sent the naira; Bursr adds the order's test USDC to the wallet.
  z.object({ step: z.literal("in_paid"), orderId: z.string().min(1).max(64) }),
  // Linq naira in: the business's person, verified once. The NIN is passed to Linq and not kept.
  z.object({ step: z.literal("verify"), firstName: z.string().max(60), lastName: z.string().max(60), email: z.string().max(120), phone: z.string().max(20), nin: z.string().max(20) }),
]);

/** The Sui edition (refused, like the rest of it, where it isn't set up). */
function suiEdition(): boolean {
  try {
    return isSuiEdition();
  } catch {
    return false;
  }
}

async function suiRamp(req: Request) {
  const owner = await getOwner();
  if (!owner || owner.demo) return NextResponse.json({ error: "Sign in first." }, { status: 401 });
  const body = SuiBody.safeParse(await req.json());
  if (!body.success) return NextResponse.json({ error: "Bad request." }, { status: 400 });
  const db = await appDb();
  try {
    const b = body.data;
    if (b.step === "out_status") return NextResponse.json(await suiCashOutStatus(db, b.orderId));
    if (b.step === "in_status") return NextResponse.json(await suiNairaInStatus(db, b.orderId));
    if (b.step === "in_paid") return NextResponse.json(await finishSuiPracticeNairaIn(db, owner, b.orderId));
    if (b.step === "verify") return NextResponse.json(await verifySuiForNaira(db, owner, b));
    if (!b.ngn === !b.usd) return NextResponse.json({ error: "Enter an amount, in naira or in dollars." }, { status: 400 });
    if (b.step === "in_start") return NextResponse.json(await startSuiNairaIn(db, owner, b.ngn ? { ngnKobo: BigInt(b.ngn) } : { usdMicros: BigInt(b.usd!) }));
    return NextResponse.json(await startSuiNairaOut(db, owner, b.ngn ? { ngnKobo: BigInt(b.ngn) } : { usdMicros: BigInt(b.usd!) }, b.bankCode, b.accountNumber.trim()));
  } catch (e) {
    console.error(`[bursar] /api/ramp (Sui) ${body.data.step}`, e);
    if (e instanceof LinqError && e.status === 429) return NextResponse.json({ error: "We couldn't start this just now. Nothing was charged. Please try again in a little while." }, { status: 429 });
    return NextResponse.json({ error: friendlyError(e, "That didn't go through, so nothing changed. Please try again.") }, { status: 400 });
  }
}

export async function POST(req: Request) {
  if (suiEdition()) return suiRamp(req);
  if (!isStellarEdition()) return NextResponse.json({ error: "Naira in and out is part of Bursr on Stellar." }, { status: 404 });
  const owner = await getOwner();
  if (!owner || owner.demo) return NextResponse.json({ error: "Sign in first." }, { status: 401 });
  const body = Body.safeParse(await req.json());
  if (!body.success) return NextResponse.json({ error: "Bad request." }, { status: 400 });
  const db = await appDb();
  try {
    const b = body.data;
    if (b.step === "in_start") {
      if (!b.ngn && !b.usd) return NextResponse.json({ error: "Enter an amount." }, { status: 400 });
      return NextResponse.json(await startNairaIn(db, owner, b.ngn ? { ngnKobo: BigInt(b.ngn) } : { usdMicros: BigInt(b.usd!) }));
    }
    if (b.step === "in_paid") return NextResponse.json(await finishPracticeNairaIn(db, owner, b.orderId));
    if (b.step === "in_status") return NextResponse.json(await rampOrderView(db, b.orderId));
    if (b.step === "payouts_start") return NextResponse.json(await startNairaPayouts(db, owner));
    if (b.step === "verify") return NextResponse.json(await verifyForNaira(db, owner, b));
    return NextResponse.json(await startNairaOut(db, owner, BigInt(b.usd), b.bankCode, b.accountNumber.trim()));
  } catch (e) {
    console.error(`[bursar] /api/ramp ${body.data.step}`, e);
    // Linq limits how often orders can be made; say so plainly rather than "too many tries".
    if (e instanceof LinqError && e.status === 429) return NextResponse.json({ error: "We couldn't start this just now. Nothing was charged. Please try again in a little while." }, { status: 429 });
    return NextResponse.json({ error: friendlyError(e, "That didn't go through, so nothing changed. Please try again.") }, { status: 400 });
  }
}
