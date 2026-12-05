import { createHash, randomBytes } from "node:crypto";
import { parseSerializedSignature } from "@mysten/sui/cryptography";
import { PasskeyPublicKey } from "@mysten/sui/keypairs/passkey";
import { fromBase64 } from "@mysten/sui/utils";
import { verifyPersonalMessageSignature } from "@mysten/sui/verify";
import { z } from "zod";
import type { PrismaClient } from "./generated/prisma/client";
import { openPayload, sealPayload } from "./owner";
import { passkeyConfig } from "./passkey";
import { suiOwnerId } from "./sui-signin";

// Sui edition: an owner signs up and signs in with a passkey, no wallet. The
// passkey (secp256r1, Sui SIP-9) is the owner's Sui address: Sui derives it
// from the passkey's 33-byte public key. Bursr keeps that public key, so a
// returning owner signs in with one passkey prompt: the browser recovers the
// (up to 4) public keys that could have made the signature and Bursr takes
// the one it already knows. Bursr never holds the passkey's private key.
//
// Every passkey answer is a Sui personal-message signature over Bursr's own
// challenge, checked with the Sui SDK's verifyPersonalMessageSignature (it
// takes passkey signatures, flag 0x06), plus the checks Sui itself leaves to
// the site: our passkey domain, our origin, the owner verified on the device.

export const SUI_PASSKEY_COOKIE = "bursar_sui_passkey";
export const SUI_PASSKEY_COOKIE_PATH = "/api/auth/sui-passkey";
const CHALLENGE_MS = 5 * 60 * 1000;

/** What a challenge is for. A sign-up challenge can't sign anyone in, and the other way round. */
export type SuiPasskeyPurpose = "signup" | "signin";
const CHALLENGE_PREFIX: Record<SuiPasskeyPurpose, string> = {
  signup: "Create your Bursr account: ",
  signin: "Sign in to Bursr: ",
};

export class SuiPasskeyError extends Error {}

export const SUI_NEEDS_PASSKEY = "Bursr on Sui needs a passkey. Sign out and create one.";

/**
 * True when this sign-in can't approve anything in the Sui edition: every owner
 * approval is signed with the passkey Bursr saved at sign-up (lib/sui-owner.ts),
 * so an owner who came in with a Sui wallet (or anything else) has none.
 */
export async function suiOwnerNeedsPasskey(db: PrismaClient, accountId: string): Promise<boolean> {
  if (!accountId.startsWith("sui:")) return true;
  return !(await db.suiPasskey.findUnique({ where: { address: accountId.slice("sui:".length) }, select: { address: true } }));
}

/** The passkey domain and site the answer must come from (lib/passkey.ts passkeyConfig). */
export interface PasskeySite {
  rpId: string;
  origin: string;
}

interface Opts {
  now?: number;
  rp?: PasskeySite;
}

export interface SuiPasskeyOwner {
  /** `sui:0x…` */
  ownerId: string;
  /** 33-byte compressed public key, base64. */
  publicKey: string;
  /** WebAuthn credential ID, base64url, if the browser gave one. */
  credentialId: string | null;
}

/** A fresh challenge for the passkey to sign, and the same nonce and purpose sealed for a 5-minute cookie. */
export function suiPasskeyChallenge(purpose: SuiPasskeyPurpose, now = Date.now()): { challenge: string; sealed: string } {
  const nonce = randomBytes(32).toString("base64url");
  return { challenge: challengeText(purpose, nonce), sealed: sealPayload({ k: "sui_passkey", purpose, nonce }, CHALLENGE_MS, now) };
}

function challengeText(purpose: SuiPasskeyPurpose, nonce: string): string {
  return `${CHALLENGE_PREFIX[purpose]}${nonce}`;
}

const PublicKeyB64 = z
  .string()
  .max(100)
  .refine((s) => {
    try {
      return fromBase64(s).length === 33;
    } catch {
      return false;
    }
  });
const Signature = z.string().min(1).max(4000);

export const SuiSignUpBody = z.object({
  publicKey: PublicKeyB64,
  signature: Signature,
  credentialId: z
    .string()
    .regex(/^[A-Za-z0-9_-]{1,1024}$/)
    .optional(),
});
export type SuiSignUpBody = z.infer<typeof SuiSignUpBody>;

/** Each public key the browser recovered from the one passkey answer, with that answer as a Sui signature for that key. */
export const SuiSignInBody = z.object({
  candidates: z.array(z.object({ publicKey: PublicKeyB64, signature: Signature })).min(1).max(4),
});
export type SuiSignInBody = z.infer<typeof SuiSignInBody>;

function parseBody<T>(schema: z.ZodType<T>, input: unknown): T {
  const r = schema.safeParse(input);
  if (!r.success) throw new SuiPasskeyError("Your passkey's answer came back in an unexpected form. Please try again.");
  return r.data;
}

/** The challenge's text, rebuilt from the sealed nonce; only a challenge made for this purpose. */
function openChallenge(sealed: string | undefined, purpose: SuiPasskeyPurpose, now: number): { nonce: string; text: string } {
  let s: { k?: string; purpose?: string; nonce?: string } | null = null;
  try {
    s = sealed ? openPayload<{ k?: string; purpose?: string; nonce?: string }>(sealed, now) : null;
  } catch {
    s = null;
  }
  if (!s || s.k !== "sui_passkey" || typeof s.nonce !== "string" || !s.nonce) throw new SuiPasskeyError("That took too long. Please try again.");
  if (s.purpose !== purpose) throw new SuiPasskeyError("That passkey request was for something else. Please try again.");
  return { nonce: s.nonce, text: challengeText(purpose, s.nonce) };
}

/**
 * Checks one passkey answer: our domain and origin, the owner verified on the
 * device, and a valid Sui passkey signature over the challenge by the key at
 * this public key's address. Returns that address.
 */
async function checkPasskey(signature: string, publicKey: string, challenge: string, rp: PasskeySite): Promise<string> {
  const refused = new SuiPasskeyError("Your passkey couldn't be checked. Please try again.");
  let address: string;
  let parsed: ReturnType<typeof parseSerializedSignature>;
  try {
    address = new PasskeyPublicKey(publicKey).toSuiAddress();
    parsed = parseSerializedSignature(signature);
  } catch {
    throw refused;
  }
  if (parsed.signatureScheme !== "Passkey") throw refused;

  // authenticatorData: sha256(passkey domain) || flags || counter. Flags: 0x01 owner present, 0x04 owner verified.
  const auth = parsed.authenticatorData;
  const rpIdHash = createHash("sha256").update(rp.rpId).digest();
  if (auth.length < 37 || !rpIdHash.equals(Buffer.from(auth.subarray(0, 32)))) throw refused;
  if ((auth[32] & 0x05) !== 0x05) throw refused;

  let client: { type?: unknown; origin?: unknown; crossOrigin?: unknown };
  try {
    client = JSON.parse(parsed.clientDataJson);
  } catch {
    throw refused;
  }
  if (client.type !== "webauthn.get" || client.origin !== rp.origin || client.crossOrigin === true) throw refused;

  try {
    await verifyPersonalMessageSignature(new TextEncoder().encode(challenge), signature, { address });
  } catch {
    throw refused;
  }
  return address;
}

// The WebAuthn signature counter isn't stored: this single-use nonce already stops a passkey answer being replayed.
/** Marks the challenge used. A second use is refused. */
async function spendChallenge(db: PrismaClient, nonce: string, now: number): Promise<void> {
  await db.suiPasskeyChallenge.deleteMany({ where: { expiresAt: { lt: new Date(now) } } });
  try {
    await db.suiPasskeyChallenge.create({ data: { nonce, expiresAt: new Date(now + CHALLENGE_MS) } });
  } catch (e) {
    if ((e as { code?: unknown }).code === "P2002") throw new SuiPasskeyError("That sign-in was already used. Please try again.");
    throw e;
  }
}

/**
 * New owner: the passkey just made signed Bursr's challenge. Checks the
 * signature and that its signer's address is the one derived from the posted
 * public key, then saves the passkey.
 */
export async function completeSuiSignUp(db: PrismaClient, input: SuiSignUpBody, sealed: string | undefined, opts: Opts = {}): Promise<SuiPasskeyOwner> {
  const now = opts.now ?? Date.now();
  const { nonce, text } = openChallenge(sealed, "signup", now);
  const body = parseBody(SuiSignUpBody, input);
  const address = await checkPasskey(body.signature, body.publicKey, text, opts.rp ?? passkeyConfig());
  const linked = new SuiPasskeyError("That passkey is already linked to another Bursr account.");
  if (body.credentialId) {
    const holder = await db.suiPasskey.findUnique({ where: { credentialId: body.credentialId }, select: { address: true } });
    if (holder && holder.address !== address) throw linked;
  }
  await spendChallenge(db, nonce, now);
  let row;
  try {
    row = await db.suiPasskey.upsert({
      where: { address },
      create: { address, publicKey: body.publicKey, credentialId: body.credentialId ?? null, lastUsedAt: new Date(now) },
      update: { lastUsedAt: new Date(now), ...(body.credentialId ? { credentialId: body.credentialId } : {}) },
    });
  } catch (e) {
    // Another sign-up linked this credential ID in the meantime.
    if ((e as { code?: unknown }).code === "P2002") throw linked;
    throw e;
  }
  return { ownerId: suiOwnerId(address), publicKey: row.publicKey, credentialId: row.credentialId };
}

/**
 * Returning owner: one passkey answer, offered for each public key that could
 * have made it. Only a key Bursr already stores is taken, and its signature
 * must check out.
 */
export async function completeSuiSignIn(db: PrismaClient, input: SuiSignInBody, sealed: string | undefined, opts: Opts = {}): Promise<SuiPasskeyOwner> {
  const now = opts.now ?? Date.now();
  const { nonce, text } = openChallenge(sealed, "signin", now);
  const body = parseBody(SuiSignInBody, input);
  const candidates = body.candidates.map((c) => ({ ...c, address: new PasskeyPublicKey(c.publicKey).toSuiAddress() }));
  const rows = await db.suiPasskey.findMany({ where: { address: { in: candidates.map((c) => c.address) } } });
  if (rows.length === 0) throw new SuiPasskeyError("We don't know this passkey. Sign up first.");
  const rp = opts.rp ?? passkeyConfig();

  for (const row of rows) {
    for (const c of candidates.filter((x) => x.address === row.address)) {
      try {
        await checkPasskey(c.signature, row.publicKey, text, rp);
      } catch (e) {
        if (e instanceof SuiPasskeyError) continue;
        throw e;
      }
      await spendChallenge(db, nonce, now);
      await db.suiPasskey.update({ where: { address: row.address }, data: { lastUsedAt: new Date(now) } });
      return { ownerId: suiOwnerId(row.address), publicKey: row.publicKey, credentialId: row.credentialId };
    }
  }
  throw new SuiPasskeyError("Your passkey couldn't be checked. Please try again.");
}
