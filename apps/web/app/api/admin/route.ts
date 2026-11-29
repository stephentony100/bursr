import { NextResponse } from "next/server";
import { z } from "zod";
import { isAdmin } from "@/lib/admin";
import { db } from "@/lib/db";
import { withdrawEarnings } from "@/lib/earnings";
import { friendlyError } from "@/lib/errors";
import { getOwner } from "@/lib/session";

// /admin's one action: send Bursr's earnings to BURSR_EARNINGS_ADDRESS (lib/earnings.ts).
// The address comes from the server's settings, never from this request.

const Body = z.object({ step: z.literal("withdraw"), usd: z.string().regex(/^\d{1,12}$/) }); // micro-dollars

export async function POST(req: Request) {
  const owner = await getOwner();
  if (!isAdmin(owner)) return NextResponse.json({ error: "Not found." }, { status: 404 });
  const body = Body.safeParse(await req.json());
  if (!body.success) return NextResponse.json({ error: "Bad request." }, { status: 400 });
  try {
    return NextResponse.json(await withdrawEarnings(db(), owner!, BigInt(body.data.usd)));
  } catch (e) {
    return NextResponse.json({ error: friendlyError(e, "That didn't go through. Check the fee account on stellar.expert before trying again.") }, { status: 400 });
  }
}
