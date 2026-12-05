import { NextResponse } from "next/server";
import { friendlyError } from "@/lib/errors";
import { passkeyConfig } from "@/lib/passkey";
import { isSuiEdition } from "@/lib/sui-network";
import { SUI_PASSKEY_COOKIE, SUI_PASSKEY_COOKIE_PATH, suiPasskeyChallenge } from "@/lib/sui-passkey";

// Sui edition, passkey step 1: Bursr's challenge for the passkey to sign,
// for sign-up (`?for=signup`) or sign-in (`?for=signin`, the default), sealed
// with its purpose in a 5-minute cookie, plus the passkey domain the browser
// must use (BURSAR_PASSKEY_RP_ID).

export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  if (!isSuiEdition()) return NextResponse.json({ error: "Passkey sign-in is part of Bursr on Sui." }, { status: 404 });
  try {
    const { rpId } = passkeyConfig();
    const purpose = new URL(req.url).searchParams.get("for") === "signup" ? "signup" : "signin";
    const { challenge, sealed } = suiPasskeyChallenge(purpose);
    const res = NextResponse.json({ challenge, rpId });
    res.cookies.set(SUI_PASSKEY_COOKIE, sealed, { httpOnly: true, sameSite: "strict", secure: process.env.NODE_ENV === "production", path: SUI_PASSKEY_COOKIE_PATH, maxAge: 5 * 60 });
    return res;
  } catch (e) {
    return NextResponse.json({ error: friendlyError(e) }, { status: 400 });
  }
}
