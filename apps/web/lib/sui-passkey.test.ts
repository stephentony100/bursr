import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import type { PasskeyProvider } from "@mysten/sui/keypairs/passkey";
import { PasskeyPublicKey } from "@mysten/sui/keypairs/passkey";
import { toBase64 } from "@mysten/sui/utils";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { passkeySignInBody, passkeySignUpBody } from "@/components/sui-passkey";
import { openPayload, sealPayload } from "./owner";
import { completeSuiSignIn, completeSuiSignUp, SUI_NEEDS_PASSKEY, SuiPasskeyError, suiOwnerNeedsPasskey, suiPasskeyChallenge } from "./sui-passkey";
import { createTestDb } from "./test-db";

// A software passkey: a real P-256 key in Node's crypto, answering WebAuthn
// the way an authenticator does (authenticatorData || sha256(clientDataJSON),
// signed with ES256, DER). The SDK's own PasskeyKeypair drives it, exactly as
// it drives the browser's authenticator, so the signatures are real SIP-9
// passkey signatures.

const RP = { rpId: "bursr.xyz", origin: "https://app.bursr.xyz" };
const sha256 = (b: Uint8Array) => createHash("sha256").update(b).digest();
const ab = (b: Uint8Array) => new Uint8Array(b).buffer;

function softPasskey(rp = RP, flags = 0x05) {
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const spki = publicKey.export({ type: "spki", format: "der" });
  const rawId = randomBytes(16);
  const provider: PasskeyProvider = {
    async create() {
      return { rawId: ab(rawId), response: { getPublicKey: () => ab(spki) } } as never;
    },
    async get(challenge: Uint8Array) {
      const authenticatorData = Buffer.concat([sha256(Buffer.from(rp.rpId)), Buffer.from([flags]), Buffer.alloc(4)]);
      const clientDataJSON = Buffer.from(JSON.stringify({ type: "webauthn.get", challenge: Buffer.from(challenge).toString("base64url"), origin: rp.origin, crossOrigin: false }));
      const signature = sign("sha256", Buffer.concat([authenticatorData, sha256(clientDataJSON)]), privateKey);
      return { rawId: ab(rawId), response: { authenticatorData: ab(authenticatorData), clientDataJSON: ab(clientDataJSON), signature: ab(signature) } } as never;
    },
  };
  return provider;
}

const t = createTestDb();
afterAll(() => t.close());
beforeEach(async () => {
  await t.db.suiPasskey.deleteMany();
  await t.db.suiPasskeyChallenge.deleteMany();
});

async function signedUp(provider = softPasskey()) {
  const c = suiPasskeyChallenge("signup");
  const body = await passkeySignUpBody(provider, c.challenge);
  const r = await completeSuiSignUp(t.db, body, c.sealed, { rp: RP });
  return { provider, body, r };
}

describe("challenge", () => {
  it("is a short sentence for its purpose with a nonce, sealed for five minutes", () => {
    const c = suiPasskeyChallenge("signin");
    expect(c.challenge).toMatch(/^Sign in to Bursr: [A-Za-z0-9_-]{32,}$/);
    expect(openPayload(c.sealed)).toMatchObject({ k: "sui_passkey", purpose: "signin" });
    expect(openPayload(c.sealed, Date.now() + 5 * 60 * 1000 + 1)).toBeNull();
    expect(suiPasskeyChallenge("signin").challenge).not.toBe(c.challenge);
    const up = suiPasskeyChallenge("signup");
    expect(up.challenge).toMatch(/^Create your Bursr account: [A-Za-z0-9_-]{32,}$/);
    expect(openPayload(up.sealed)).toMatchObject({ k: "sui_passkey", purpose: "signup" });
  });

  it("is used only for its purpose", async () => {
    const provider = softPasskey();
    const inC = suiPasskeyChallenge("signin");
    const body = await passkeySignUpBody(provider, inC.challenge);
    await expect(completeSuiSignUp(t.db, body, inC.sealed, { rp: RP })).rejects.toThrow(SuiPasskeyError);
    expect(await t.db.suiPasskey.count()).toBe(0);

    await signedUp(provider);
    const upC = suiPasskeyChallenge("signup");
    const signIn = await passkeySignInBody(provider, upC.challenge);
    await expect(completeSuiSignIn(t.db, signIn, upC.sealed, { rp: RP })).rejects.toThrow(SuiPasskeyError);
  });
});

describe("sign-up", () => {
  it("accepts a valid passkey signature and stores the passkey as the owner's Sui address", async () => {
    const { body, r } = await signedUp();
    const address = new PasskeyPublicKey(body.publicKey).toSuiAddress();
    expect(r.ownerId).toBe(`sui:${address}`);
    expect(r.publicKey).toBe(body.publicKey);
    const row = await t.db.suiPasskey.findUnique({ where: { address } });
    expect(row).toMatchObject({ publicKey: body.publicKey, credentialId: body.credentialId });
    expect(Buffer.from(body.publicKey, "base64")).toHaveLength(33);
  });

  it("refuses a public key whose address isn't the signer's", async () => {
    const c = suiPasskeyChallenge("signup");
    const body = await passkeySignUpBody(softPasskey(), c.challenge);
    const other = await passkeySignUpBody(softPasskey(), suiPasskeyChallenge("signup").challenge);
    await expect(completeSuiSignUp(t.db, { ...body, publicKey: other.publicKey }, c.sealed, { rp: RP })).rejects.toThrow(SuiPasskeyError);
    expect(await t.db.suiPasskey.count()).toBe(0);
  });

  it("refuses an expired challenge", async () => {
    const c = suiPasskeyChallenge("signup");
    const body = await passkeySignUpBody(softPasskey(), c.challenge);
    await expect(completeSuiSignUp(t.db, body, c.sealed, { rp: RP, now: Date.now() + 6 * 60 * 1000 })).rejects.toThrow(/took too long/);
  });

  it("refuses a forged or missing challenge", async () => {
    const c = suiPasskeyChallenge("signup");
    const body = await passkeySignUpBody(softPasskey(), c.challenge);
    const [b64] = c.sealed.split(".");
    await expect(completeSuiSignUp(t.db, body, `${b64}.forged`, { rp: RP })).rejects.toThrow(SuiPasskeyError);
    await expect(completeSuiSignUp(t.db, body, undefined, { rp: RP })).rejects.toThrow(SuiPasskeyError);
    // A sealed payload of another kind (an action card) isn't a passkey challenge.
    const nonce = c.challenge.split(": ")[1];
    await expect(completeSuiSignUp(t.db, body, sealPayload({ k: "card", nonce }, 60_000), { rp: RP })).rejects.toThrow(SuiPasskeyError);
  });

  it("refuses a signature over a different challenge", async () => {
    const provider = softPasskey();
    const body = await passkeySignUpBody(provider, suiPasskeyChallenge("signup").challenge);
    await expect(completeSuiSignUp(t.db, body, suiPasskeyChallenge("signup").sealed, { rp: RP })).rejects.toThrow(SuiPasskeyError);
  });

  it("refuses a challenge used twice", async () => {
    const c = suiPasskeyChallenge("signup");
    const body = await passkeySignUpBody(softPasskey(), c.challenge);
    await completeSuiSignUp(t.db, body, c.sealed, { rp: RP });
    await expect(completeSuiSignUp(t.db, body, c.sealed, { rp: RP })).rejects.toThrow(/already used/);
  });

  it("refuses a credential ID already linked to another address", async () => {
    const { body: first } = await signedUp();
    const c = suiPasskeyChallenge("signup");
    const body = await passkeySignUpBody(softPasskey(), c.challenge);
    await expect(completeSuiSignUp(t.db, { ...body, credentialId: first.credentialId }, c.sealed, { rp: RP })).rejects.toThrow(
      new SuiPasskeyError("That passkey is already linked to another Bursr account."),
    );
    expect(await t.db.suiPasskey.count()).toBe(1);
  });

  it("refuses a passkey made for another site", async () => {
    const c = suiPasskeyChallenge("signup");
    const evil = await passkeySignUpBody(softPasskey({ rpId: "evil.example", origin: "https://evil.example" }), c.challenge);
    await expect(completeSuiSignUp(t.db, evil, c.sealed, { rp: RP })).rejects.toThrow(SuiPasskeyError);
    const c2 = suiPasskeyChallenge("signup");
    const wrongOrigin = await passkeySignUpBody(softPasskey({ rpId: RP.rpId, origin: "https://evil.example" }), c2.challenge);
    await expect(completeSuiSignUp(t.db, wrongOrigin, c2.sealed, { rp: RP })).rejects.toThrow(SuiPasskeyError);
  });

  it("refuses a passkey that didn't check it's the owner (no user verification)", async () => {
    const c = suiPasskeyChallenge("signup");
    const body = await passkeySignUpBody(softPasskey(RP, 0x01), c.challenge);
    await expect(completeSuiSignUp(t.db, body, c.sealed, { rp: RP })).rejects.toThrow(SuiPasskeyError);
  });
});

describe("sign-in", () => {
  it("picks the stored candidate from one passkey prompt and bumps lastUsedAt", async () => {
    const { provider, body, r } = await signedUp();
    const c = suiPasskeyChallenge("signin");
    const signIn = await passkeySignInBody(provider, c.challenge);
    expect(signIn.candidates.length).toBeGreaterThanOrEqual(1);
    expect(signIn.candidates.length).toBeLessThanOrEqual(4);
    expect(signIn.candidates.map((x) => x.publicKey)).toContain(body.publicKey);
    const got = await completeSuiSignIn(t.db, signIn, c.sealed, { rp: RP });
    expect(got).toEqual(r);
    const row = await t.db.suiPasskey.findUnique({ where: { address: r.ownerId.slice(4) } });
    expect(row?.lastUsedAt).toBeInstanceOf(Date);
  });

  it("refuses a passkey Bursr doesn't know", async () => {
    await signedUp();
    const c = suiPasskeyChallenge("signin");
    const signIn = await passkeySignInBody(softPasskey(), c.challenge);
    await expect(completeSuiSignIn(t.db, signIn, c.sealed, { rp: RP })).rejects.toThrow("We don't know this passkey. Sign up first.");
  });

  it("refuses a stored public key paired with someone else's signature", async () => {
    const { body } = await signedUp();
    const c = suiPasskeyChallenge("signin");
    const attacker = await passkeySignInBody(softPasskey(), c.challenge);
    const forged = { candidates: [{ publicKey: body.publicKey, signature: attacker.candidates[0].signature }] };
    await expect(completeSuiSignIn(t.db, forged, c.sealed, { rp: RP })).rejects.toThrow(SuiPasskeyError);
  });

  it("refuses a signature replayed with a new challenge, and a challenge used twice", async () => {
    const { provider } = await signedUp();
    const c = suiPasskeyChallenge("signin");
    const signIn = await passkeySignInBody(provider, c.challenge);
    await expect(completeSuiSignIn(t.db, signIn, suiPasskeyChallenge("signin").sealed, { rp: RP })).rejects.toThrow(SuiPasskeyError);
    await completeSuiSignIn(t.db, signIn, c.sealed, { rp: RP });
    await expect(completeSuiSignIn(t.db, signIn, c.sealed, { rp: RP })).rejects.toThrow(/already used/);
  });

  it("refuses an expired challenge", async () => {
    const { provider } = await signedUp();
    const c = suiPasskeyChallenge("signin");
    const signIn = await passkeySignInBody(provider, c.challenge);
    await expect(completeSuiSignIn(t.db, signIn, c.sealed, { rp: RP, now: Date.now() + 6 * 60 * 1000 })).rejects.toThrow(/took too long/);
  });

  it("refuses malformed candidates", async () => {
    const c = suiPasskeyChallenge("signin");
    await expect(completeSuiSignIn(t.db, { candidates: [{ publicKey: toBase64(new Uint8Array(32)), signature: "AA==" }] }, c.sealed, { rp: RP })).rejects.toThrow(SuiPasskeyError);
  });
});

describe("an owner signed in some other way than a passkey", () => {
  it("needs a passkey when they signed in with a Sui wallet (no passkey saved for their address)", async () => {
    expect(await suiOwnerNeedsPasskey(t.db, "sui:0x" + "ab".repeat(32))).toBe(true);
    expect(SUI_NEEDS_PASSKEY).toBe("Bursr on Sui needs a passkey. Sign out and create one.");
  });

  it("needs a passkey when the sign-in isn't a Sui address at all", async () => {
    expect(await suiOwnerNeedsPasskey(t.db, "alice.near")).toBe(true);
  });

  it("is fine when they signed up with a passkey", async () => {
    const { r } = await signedUp();
    expect(await suiOwnerNeedsPasskey(t.db, r.ownerId)).toBe(false);
  });
});
