import { cookies } from "next/headers";
import { NextResponse } from "next/server";
import { db } from "@/lib/db";
import { friendlyError } from "@/lib/errors";
import { issueSessionCookie, SESSION_COOKIE } from "@/lib/owner";
import { isSuiEdition } from "@/lib/sui-network";
import { completeSuiSignUp, SUI_PASSKEY_COOKIE, SUI_PASSKEY_COOKIE_PATH, SuiPasskeyError, SuiSignUpBody } from "@/lib/sui-passkey";

// Sui edition, passkey sign-up: the new passkey signed Bursr's challenge. Its
// public key becomes the owner's Sui address (lib/sui-passkey.ts), and the
// owner is signed in. No wallet needed.

export async function POST(req: Request) {
  if (!isSuiEdition()) return NextResponse.json({ error: "Passkey sign-up is part of Bursr on Sui." }, { status: 404 });
  const body = SuiSignUpBody.safeParse(await req.json().catch(() => null));
  if (!body.success) return NextResponse.json({ error: "Bad sign-up request." }, { status: 400 });
  const jar = await cookies();
  try {
    const owner = await completeSuiSignUp(db(), body.data, jar.get(SUI_PASSKEY_COOKIE)?.value);
    const res = NextResponse.json({ accountId: owner.ownerId, publicKey: owner.publicKey, credentialId: owner.credentialId });
    res.cookies.delete({ name: SUI_PASSKEY_COOKIE, path: SUI_PASSKEY_COOKIE_PATH });
    // No key in the session (as for Stellar passkeys): the owner's key is looked up from SuiPasskey by address when needed.
    res.cookies.set(SESSION_COOKIE, issueSessionCookie(owner.ownerId, ""), { httpOnly: true, sameSite: "strict", secure: process.env.NODE_ENV === "production", path: "/", maxAge: 12 * 60 * 60 });
    return res;
  } catch (e) {
    // Never log keys or signatures: only unexpected errors, which carry neither.
    if (!(e instanceof SuiPasskeyError)) console.error("[bursar] sui passkey sign-up failed", e instanceof Error ? e.message : e);
    return NextResponse.json({ error: friendlyError(e) }, { status: 400 });
  }
}
