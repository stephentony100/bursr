import { NextResponse } from "next/server";
import { z } from "zod";
import { prepareOwnerIntent, submitOwnerIntent } from "@/lib/owner-intents";
import { isStellarEdition, prepareStellarOwnerTx, submitStellarOwnerTx } from "@/lib/stellar-owner";
import { getOwner, appDb } from "@/lib/session";
import { isSuiEdition } from "@/lib/sui-network";
import { cancelSuiOwnerTx, prepareSuiOwnerTx, submitSuiOwnerTx } from "@/lib/sui-owner";
import { friendlyError } from "@/lib/errors";

// Live mode owner actions: prepare an intent for the wallet, then submit the
// wallet's signature. The owner session is checked on both steps.
// Stellar edition: the same two steps, with a Stellar transaction to sign
// (lib/stellar-owner.ts), plus adding money and moving it back.
// Sui edition: the same two steps; the passkey signs the transaction bytes and
// sends back only its signature (lib/sui-owner.ts). Bursr pays the network fee.

const Kind = z.enum(["agent_create", "policy_update", "agent_freeze", "agent_unfreeze", "grant_issue"]);
const Body = z.discriminatedUnion("step", [
  z.object({ step: z.literal("prepare"), kind: Kind }),
  z.object({
    step: z.literal("submit"),
    kind: Kind,
    correlationId: z.string().min(1),
    agentId: z.string().min(1),
    signedData: z.record(z.string(), z.unknown()),
  }),
]);

const StellarBody = z.discriminatedUnion("step", [
  z.object({
    step: z.literal("prepare"),
    kind: z.enum(["agent_create", "policy_update", "agent_freeze", "agent_unfreeze", "fund", "withdraw", "test_usdc", "cash_out", "naira_payouts"]),
    /** fund / withdraw: USDC in its smallest units (7 decimals), as a string. */
    amount: z.string().regex(/^\d{1,20}$/).optional(),
    /** cash_out: the naira order (lib/ramp-orders.ts). */
    orderId: z.string().min(1).max(64).optional(),
    /** naira_payouts: the naira orders, one per person. */
    orderIds: z.array(z.string().min(1).max(64)).min(1).max(8).optional(),
  }),
  z.object({
    step: z.literal("submit"),
    correlationId: z.string().regex(/^[0-9a-f]{64}$/),
    // A wallet owner sends the signed transaction; a passkey owner sends their signed approvals.
    signedData: z.union([z.object({ signedXdr: z.string().min(1).max(100_000) }), z.object({ signedEntries: z.array(z.string().min(1).max(20_000)).min(1).max(4) })]),
  }),
]);

const SuiBody = z.discriminatedUnion("step", [
  z.object({
    chain: z.literal("sui"),
    step: z.literal("prepare"),
    kind: z.enum(["vault_create", "rules_update", "agent_freeze", "agent_unfreeze", "withdraw", "pay_order_owner", "pay_owner", "pay_naira_owner", "pay_crosschain_owner", "rate_update", "cash_out"]),
    /** withdraw: USDC in its smallest units (6 decimals), as a string. */
    amount: z.string().regex(/^\d{1,20}$/).optional(),
    /** pay_order_owner / pay_owner / pay_naira_owner / pay_crosschain_owner / rate_update: the plan item only. What is paid, to whom and for which week is Bursr's record. */
    itemId: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/).optional(),
    /** cash_out: the cash-out order only (lib/sui-cash-out.ts). Where it goes, how much and Bursr's fee are Bursr's record. */
    orderId: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/).optional(),
  }),
  z.object({
    chain: z.literal("sui"),
    step: z.literal("cancel"),
    correlationId: z.string().regex(/^[0-9a-f]{32}$/),
  }),
  z.object({
    chain: z.literal("sui"),
    step: z.literal("submit"),
    correlationId: z.string().regex(/^[0-9a-f]{32}$/),
    /** The passkey's serialized signature, base64. Never the transaction: Bursr kept it. */
    signature: z.string().regex(/^[A-Za-z0-9+/=]+$/).min(1).max(4000),
  }),
]);

export async function POST(req: Request) {
  const owner = await getOwner();
  if (!owner || owner.demo) return NextResponse.json({ error: "Sign in with your wallet first." }, { status: 401 });
  const raw = await req.json();
  try {
    if (isSuiEdition()) {
      const body = SuiBody.safeParse(raw);
      if (!body.success) return NextResponse.json({ error: "Bad request." }, { status: 400 });
      if (body.data.step === "prepare") {
        const { kind, amount, itemId, orderId } = body.data;
        const pay = kind === "pay_order_owner" || kind === "pay_owner" || kind === "pay_naira_owner" || kind === "pay_crosschain_owner" || kind === "rate_update";
        const opts = kind === "cash_out" ? { orderId } : pay ? { itemId } : { amount: amount ? BigInt(amount) : undefined };
        return NextResponse.json(await prepareSuiOwnerTx(await appDb(), owner, kind, opts));
      }
      if (body.data.step === "cancel") {
        await cancelSuiOwnerTx(await appDb(), owner, body.data.correlationId);
        return NextResponse.json({ ok: true });
      }
      return NextResponse.json(await submitSuiOwnerTx(await appDb(), owner, { correlationId: body.data.correlationId, signature: body.data.signature }));
    }
    if (isStellarEdition()) {
      const body = StellarBody.safeParse(raw);
      if (!body.success) return NextResponse.json({ error: "Bad request." }, { status: 400 });
      if (body.data.step === "prepare") {
        const { kind, amount, orderId, orderIds } = body.data;
        return NextResponse.json(await prepareStellarOwnerTx(await appDb(), owner, kind, { amount: amount ? BigInt(amount) : undefined, orderId, orderIds }));
      }
      return NextResponse.json(await submitStellarOwnerTx(await appDb(), owner, { correlationId: body.data.correlationId, ...body.data.signedData }));
    }
    const body = Body.safeParse(raw);
    if (!body.success) return NextResponse.json({ error: "Bad request." }, { status: 400 });
    if (body.data.step === "prepare") return NextResponse.json(await prepareOwnerIntent((await appDb()), owner, body.data.kind));
    const { kind, correlationId, agentId, signedData } = body.data;
    return NextResponse.json(await submitOwnerIntent((await appDb()), owner, { kind, correlationId, agentId, signedData: signedData as never }));
  } catch (e) {
    return NextResponse.json({ error: friendlyError(e, "That didn't go through, so nothing changed. Please try again.") }, { status: 400 });
  }
}
