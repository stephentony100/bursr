"use client";

import type { PasskeyProvider } from "@mysten/sui/keypairs/passkey";
import { toBase64 } from "@mysten/sui/utils";
import { friendlyError } from "@/lib/errors";

// Sui edition, in the browser: sign up and sign in with a passkey, no wallet.
// The passkey is the owner's Sui address. The Sui SDK's PasskeyKeypair
// (Apache-2.0) drives the passkey and builds Sui passkey signatures; Bursr's
// server checks them (app/api/auth/sui-passkey/*, lib/sui-passkey.ts).
// `@mysten/sui/keypairs/passkey` is loaded only inside the functions, so
// nothing here touches `navigator` on the server.

type Credential = Awaited<ReturnType<PasskeyProvider["get"]>>;
type PasskeyLib = typeof import("@mysten/sui/keypairs/passkey");

const passkeyLib = (): Promise<PasskeyLib> => import("@mysten/sui/keypairs/passkey");

export interface SuiPasskeyOwner {
  accountId: string;
  publicKey: string;
  credentialId: string | null;
}

async function getJson<T>(url: string): Promise<T> {
  const res = await fetch(url);
  const data = await res.json();
  if (!res.ok) throw new Error(data.error ?? "Something went wrong. Please try again.");
  return data as T;
}

async function postJson<T>(url: string, body: unknown): Promise<T> {
  const res = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error ?? "Something went wrong. Please try again.");
  return data as T;
}

const base64url = (b: Uint8Array) => toBase64(b).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const fromBase64url = (s: string) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
const fromB64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && a.every((x, i) => x === b[i]);
}

async function challenge(purpose: "signup" | "signin"): Promise<{ challenge: string; rpId: string }> {
  return getJson<{ challenge: string; rpId: string }>(`/api/auth/sui-passkey/challenge?for=${purpose}`);
}

/**
 * The browser's passkey prompts for Bursr's passkey domain (it can be a parent
 * of this site: bursr.xyz for app.bursr.xyz). The SDK's BrowserPasskeyProvider
 * creates the passkey; its get() leaves the domain out, so get() is asked here.
 */
async function browserProvider(rpId: string): Promise<PasskeyProvider> {
  const { BrowserPasskeyProvider } = await passkeyLib();
  const base = new BrowserPasskeyProvider("Bursr", {
    rp: { id: rpId, name: "Bursr" },
    // Any passkey the owner has (this device's, a phone, a security key), not only cross-platform ones.
    authenticatorSelection: { authenticatorAttachment: undefined, residentKey: "required", userVerification: "required" },
  });
  return {
    create: () => base.create(),
    get: async (c, credentialId) =>
      (await navigator.credentials.get({
        publicKey: {
          challenge: c as BufferSource,
          rpId,
          userVerification: "required",
          timeout: 60_000,
          ...(credentialId && { allowCredentials: [{ type: "public-key" as const, id: credentialId as BufferSource }] }),
        },
      })) as Credential,
  };
}

/**
 * What the passkey is asked to sign for a Sui personal message: the SDK's own
 * intent digest, read by letting PasskeyKeypair start signing and stopping it
 * at the prompt (the SDK doesn't export the digest).
 */
async function personalMessageChallenge(lib: PasskeyLib, message: Uint8Array): Promise<Uint8Array> {
  class Captured extends Error {
    constructor(readonly challenge: Uint8Array) {
      super("captured");
    }
  }
  const capture: PasskeyProvider = {
    create: () => Promise.reject(new Error("unused")),
    get: async (c) => {
      throw new Captured(c);
    },
  };
  try {
    await new lib.PasskeyKeypair(new Uint8Array(33), capture).signPersonalMessage(message);
  } catch (e) {
    if (e instanceof Captured) return e.challenge;
    throw e;
  }
  throw new Error("Your passkey couldn't be asked. Please try again.");
}

/** Sign-up, given a passkey provider: makes the passkey, then it signs Bursr's challenge. Exported for tests. */
export async function passkeySignUpBody(provider: PasskeyProvider, challengeText: string): Promise<{ publicKey: string; signature: string; credentialId?: string }> {
  const { PasskeyKeypair } = await passkeyLib();
  const keypair = await PasskeyKeypair.getPasskeyInstance(provider);
  const { signature } = await keypair.signPersonalMessage(new TextEncoder().encode(challengeText));
  const id = keypair.getCredentialId();
  return { publicKey: toBase64(keypair.getPublicKey().toRawBytes()), signature, ...(id ? { credentialId: base64url(id) } : {}) };
}

/**
 * Sign-in, given a passkey provider: one passkey prompt. The SDK recovers the
 * (up to 4) public keys that could have made the answer; the same answer is
 * then turned into a Sui signature for each of them, and Bursr keeps the one
 * it knows. Exported for tests.
 */
export async function passkeySignInBody(provider: PasskeyProvider, challengeText: string): Promise<{ candidates: { publicKey: string; signature: string }[] }> {
  const lib = await passkeyLib();
  const message = new TextEncoder().encode(challengeText);
  const digest = await personalMessageChallenge(lib, message);

  let answer: Credential | undefined;
  const recording: PasskeyProvider = {
    create: () => provider.create(),
    get: async (c, id) => (answer = await provider.get(c, id)),
  };
  const keys = await lib.PasskeyKeypair.signAndRecover(recording, digest);

  // Replays that one answer: no second prompt.
  const replay: PasskeyProvider = {
    create: () => Promise.reject(new Error("unused")),
    get: async (c) => {
      if (!answer || !sameBytes(c, digest)) throw new Error("Your passkey couldn't be checked. Please try again.");
      return answer;
    },
  };
  const candidates = [];
  for (const pk of keys) {
    const raw = pk.toRawBytes();
    const { signature } = await new lib.PasskeyKeypair(raw, replay).signPersonalMessage(message);
    candidates.push({ publicKey: toBase64(raw), signature });
  }
  return { candidates };
}

/** New owner: makes a passkey (it becomes their Sui address) and signs them in. Two passkey prompts: make it, then sign. */
export async function suiSignUp(): Promise<SuiPasskeyOwner> {
  const c = await challenge("signup");
  let body: Awaited<ReturnType<typeof passkeySignUpBody>>;
  try {
    body = await passkeySignUpBody(await browserProvider(c.rpId), c.challenge);
  } catch (e) {
    throw new Error(friendlyError(e, "Your passkey wasn't made. Please try again."));
  }
  return postJson<SuiPasskeyOwner>("/api/auth/sui-passkey/signup", body);
}

/** Returning owner: one passkey prompt. */
export async function suiSignIn(): Promise<SuiPasskeyOwner> {
  const c = await challenge("signin");
  let body: Awaited<ReturnType<typeof passkeySignInBody>>;
  try {
    body = await passkeySignInBody(await browserProvider(c.rpId), c.challenge);
  } catch (e) {
    throw new Error(friendlyError(e, "Your passkey didn't answer. Please try again."));
  }
  return postJson<SuiPasskeyOwner>("/api/auth/sui-passkey/signin", body);
}

/**
 * Signs Sui transaction bytes with the owner's passkey (one prompt). Returns
 * the signature, base64. `rpId`: the passkey domain, from the server
 * (passkeyConfig), sent with the transaction to sign.
 */
export async function suiSignTransaction(bytes: Uint8Array, publicKeyB64: string, rpId: string, credentialId?: string | null): Promise<string> {
  const { PasskeyKeypair } = await passkeyLib();
  try {
    const keypair = new PasskeyKeypair(fromB64(publicKeyB64), await browserProvider(rpId), credentialId ? fromBase64url(credentialId) : undefined);
    const { signature } = await keypair.signTransaction(bytes);
    return signature;
  } catch (e) {
    throw new Error(friendlyError(e, "Your passkey didn't approve this. Nothing changed."));
  }
}
