import { randomBytes } from "node:crypto";
import type { Policy } from "@near-intents-agent-api/sdk";
import { Ed25519Keypair } from "@mysten/sui/keypairs/ed25519";
import { Transaction, TransactionDataBuilder, type TransactionArgument } from "@mysten/sui/transactions";
import { isValidSuiAddress, normalizeStructTag, normalizeSuiAddress, toBase64 } from "@mysten/sui/utils";
import { verifyTransactionSignature } from "@mysten/sui/verify";
import type { PrismaClient } from "./generated/prisma/client";
import { dataKey, openGrant, sealGrant } from "./grant-store";
import { formatUsd, rescale, USD_DECIMALS } from "./money";
import { isOwnerSession, type OwnerSession } from "./owner";
import { desiredPolicy, NotOwnerError, setFrozen } from "./owner-actions";
import { ownerAddress, ownerChain } from "./owner-id";
import { passkeyConfig } from "./passkey";
import { payeeDiff } from "./stellar-vault";
import { getAccountRecord, getBusiness, listPayees } from "./store";
import {
  buildSponsored,
  checkOutcome,
  executeSigned,
  maxEpochOf,
  neverHappened,
  readVault,
  readVaultOrders,
  recordSponsorSpend,
  sponsorChargeOf,
  SuiFeeTooHigh,
  SuiOutcomeUnknown,
  SuiVaultRefusal,
  type SuiExecuted,
  type SuiVaultState,
} from "./sui";
import { suiNetwork, suiUsdcToken } from "./sui-network";
import {
  addMaybeSigned,
  clearMaybeSigned,
  clearSuiSetup,
  maybeSignedSuiState,
  releaseUnsignedWaits,
  pendingSetup,
  saveSignedSuiState,
  savePendingSetup,
  signedSuiState,
  SUI_PENDING_BACKEND,
  suiPayees,
  suiStateFor,
  type SuiChainState,
} from "./sui-state";
import { suiPaymentKey, suiPersonKey, suiVaultLimits } from "./sui-vault";
import { SUI_SETUP_STILL_PENDING, SUI_UNRECORDED } from "./sui-words";
import { trustSignedPayees } from "./trust";

// Owner actions in the Sui edition, the same steps as lib/stellar-owner.ts:
// Bursr's server builds the transaction, the owner's passkey signs it in the
// browser, and the server checks the signature is the owner's over the very
// bytes it built, adds its own signature as the sponsor (Bursr pays every
// network fee) and sends it. The server never holds the owner's key, and the
// agent's key can do none of these (AGENTS.md rules 3 and 4).
//
// - The sender is always the owner's passkey address; buildSponsored refuses
//   anything but calls into Bursr's vault package, and never lets the sponsor
//   be the sender.
// - The browser gets only the bytes to sign, the passkey's public key and its
//   name. It sends back only { correlationId, signature }: the bytes and the
//   sponsor's signature stay here. Each approval is sent at most once.
// - Rule changes are worked out against the vault as it is on the network
//   (readVault, readVaultOrders), not Bursr's own record, so a change the
//   network never confirmed can't leave a payee or an order behind.
// - The agent's new key waits in memory (at most 4 minutes) until the vault
//   exists, then it is sealed into the database with BURSAR_DATA_KEY
//   (lib/grant-store.ts). It is never returned, logged or put in an audit event.
// - If the network can't say whether a transaction went through
//   (SuiOutcomeUnknown), nothing is applied and the owner is told it's not
//   known yet. Setup in that state is saved as a pending wallet whose agent
//   key is already sealed (bound to the transaction's digest), so it survives
//   a restart and is finished by the next owner action once the network
//   confirms. If the setup's last valid epoch has passed without it landing,
//   it is cleared and setup can start again.
// - Bursr pays each approval's network fee. What it cost counts toward the
//   business's daily fee allowance (lib/sui.ts), but the owner's own approvals
//   are never refused by it.

export type SuiOwnerKind = "vault_create" | "rules_update" | "agent_freeze" | "agent_unfreeze" | "withdraw";

/** What the browser needs to ask the passkey: the bytes, and which passkey. Never the sponsor's signature. */
export interface PreparedSuiTx {
  correlationId: string;
  kind: SuiOwnerKind;
  /** The full transaction bytes, base64: the passkey signs these unchanged. */
  bytes: string;
  /** The owner's passkey public key (33 bytes, base64). */
  publicKey: string;
  credentialId: string | null;
  /** The passkey domain (lib/passkey.ts passkeyConfig). */
  rpId: string;
  expiresAt: string;
  /** Plain English, shown on the approval card. */
  summary: string;
}

export type SuiSubmitResult = { state: "done"; digest: string; vaultId?: string } | { state: "unknown"; digest: string };
export { SUI_PENDING_BACKEND, signedSuiState, type SuiChainState };

const APPROVAL_MS = 4 * 60 * 1000;
/** How long a sent-but-unconfirmed approval can still be checked by submitting it again. */
const UNKNOWN_MS = 10 * 60 * 1000;

const WORDS: Record<SuiOwnerKind, string> = {
  vault_create: "You set up your Bursr wallet on Sui with your spending rules",
  rules_update: "You confirmed your new spending rules with your passkey",
  agent_freeze: "You paused all payments",
  agent_unfreeze: "You turned payments back on",
  withdraw: "You moved money back to your own wallet",
};

const FEE_WORDS = "Bursr pays the network fee.";
const TIMED_OUT = "This confirmation ran out of time. Please press the button again.";
const UNRECORDED = SUI_UNRECORDED;
const SETUP_FAILED = "Setting up your Bursr wallet didn't go through, so nothing changed. Please try again.";
const TOO_MANY_PEOPLE = "That's a lot of people for one approval. Set up with fewer, then add the rest.";
const TOO_MANY_CHANGES = "That's a lot of changes for one approval. Make some now and the rest after.";

interface Pending {
  kind: SuiOwnerKind;
  ownerId: string;
  bytes: Uint8Array;
  digest: string;
  sponsorSignature: string;
  expiresAt: number;
  policy?: Policy;
  state?: SuiChainState;
  /** rules_update: what the change may add on the network, remembered if its outcome is unknown. */
  adds?: { payees: string[]; orders: string[] };
  agentSecret?: string;
  amount?: bigint;
  /** Sent, but the network couldn't confirm: a second submit checks instead of sending again. */
  sent?: boolean;
  /** Claimed by a submit that hasn't finished: no other submit may use it. */
  inFlight?: boolean;
}

// Prepared approvals, by correlation id, for the few minutes they are valid.
const pending = new Map<string, Pending>();
// Owners with a setup being prepared right now (one at a time per owner, in this process).
const preparingSetup = new Set<string>();
// A settle running for an owner: a second caller joins it instead of settling again.
const settling = new Map<string, Promise<"none" | "done" | "failed" | "unknown">>();

let sweeper: ReturnType<typeof setInterval> | null = null;
function forgetExpired(now = Date.now()) {
  for (const [id, e] of pending) if (e.expiresAt < now && !e.inFlight) pending.delete(id);
  if (!sweeper) {
    sweeper = setInterval(() => forgetExpired(), 60_000);
    sweeper.unref?.();
  }
}

async function assertSuiOwner(db: PrismaClient, owner: OwnerSession) {
  if (!isOwnerSession(owner) || owner.demo) throw new NotOwnerError("Sign in with your passkey first.");
  if (ownerChain(owner.accountId) !== "sui") throw new NotOwnerError("Sign in with your passkey first.");
  const business = await getBusiness(db);
  if (!business || business.ownerAccountId !== owner.accountId) throw new NotOwnerError();
  return { business, address: normalizeSuiAddress(ownerAddress(owner.accountId)) };
}

// --- what the vault should hold --------------------------------------------------

/** The vault state the owner's rules and people call for now. Every Sui address on it must be a real Sui address. */
export async function desiredSuiState(db: PrismaClient): Promise<{ policy: Policy; state: SuiChainState } | null> {
  const business = await getBusiness(db);
  const policy = await desiredPolicy(db);
  if (!business || !policy) return null;
  const payees = await listPayees(db);
  for (const d of (policy.destinations?.list ?? []) as { chain?: string; address: string }[]) {
    if (d.chain !== "sui" || isValidSuiAddress(d.address)) continue;
    const who = payees.find((p) => p.payout.token.chain === "sui" && p.payout.address === d.address)?.name;
    throw new Error(`${who ? `${who}'s` : "A"} Sui address isn't valid. Fix it on the People page, then try again.`);
  }
  return { policy, state: suiStateFor(business.rules, payees) };
}

// --- building ------------------------------------------------------------------------

function vaultCall(tx: Transaction, fn: string, args: TransactionArgument[]) {
  const { packageId, usdcType } = suiNetwork();
  return tx.moveCall({ target: `${packageId}::vault::${fn}`, typeArguments: [usdcType], arguments: args });
}

const person = (tx: Transaction, id: string) => tx.pure.vector("u8", Array.from(suiPersonKey(id)));
const usdText = (v: bigint) => formatUsd(rescale(v, suiUsdcToken().decimals, USD_DECIMALS));
const peopleWord = (n: number) => (n === 1 ? "1 person" : `${n} people`);

function namesFor(rows: { id: string; name: string; payout: string }[]) {
  const byId = new Map(rows.map((r) => [r.id, r.name]));
  const byAddress = new Map<string, string>();
  for (const r of rows) {
    try {
      const p = JSON.parse(r.payout) as { token?: { chain?: string }; address?: string };
      if (p.token?.chain === "sui" && p.address && isValidSuiAddress(p.address)) byAddress.set(normalizeSuiAddress(p.address), r.name);
    } catch {
      /* not readable: shown by address */
    }
  }
  const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;
  return { person: (id: string) => byId.get(id) ?? "someone you removed", address: (a: string) => byAddress.get(a) ?? short(a) };
}

/**
 * The calls that turn the vault as it is on the network into the wanted one,
 * and what they mean in plain words. Orders are read for everyone Bursr ever
 * knew (every payee row, removed ones too), plus anything signed or maybe
 * signed, so no order is left behind.
 */
async function rulesUpdateCalls(
  db: PrismaClient,
  tx: Transaction,
  vault: TransactionArgument,
  want: { policy: Policy; state: SuiChainState },
  chain: SuiVaultState,
  home: string,
): Promise<{ lines: string[]; adds: { payees: string[]; orders: string[] } }> {
  const lines: string[] = [];
  const rows = await db.payee.findMany({ select: { id: true, name: true, payout: true } });
  const names = namesFor(rows);

  const lw = suiVaultLimits(want.policy);
  if (lw.perPaymentCap !== chain.perPaymentCap || lw.weeklyCap !== chain.weeklyCap) {
    vaultCall(tx, "set_limits", [vault, tx.pure.u64(lw.perPaymentCap), tx.pure.u64(lw.weeklyCap)]);
    if (lw.weeklyCap !== chain.weeklyCap) lines.push(`Weekly limit ${usdText(chain.weeklyCap)} → ${usdText(lw.weeklyCap)}`);
    if (lw.perPaymentCap !== chain.perPaymentCap) lines.push(`Largest single payment ${usdText(chain.perPaymentCap)} → ${usdText(lw.perPaymentCap)}`);
  }

  const { add, remove } = payeeDiff(suiPayees(want.policy), chain.payees);
  for (const a of add) {
    vaultCall(tx, "add_payee", [vault, tx.pure.address(a)]);
    lines.push(a === home ? "Let you move money back to your own wallet" : `Add ${names.address(a)}`);
  }
  for (const a of remove) {
    vaultCall(tx, "remove_payee", [vault, tx.pure.address(a)]);
    lines.push(`Remove ${names.address(a)}`);
  }

  if (!chain.ordersTable) throw new Error("Bursr couldn't read your wallet's standing orders. Try again in a moment.");
  const signed = await signedSuiState(db);
  const maybe = await maybeSignedSuiState(db);
  const ids = [...new Set([...rows.map((r) => r.id), ...Object.keys(want.state.orders), ...Object.keys(signed?.orders ?? {}), ...maybe.orders])];
  const live = await readVaultOrders(chain.ordersTable, ids);
  const setOrders: string[] = [];
  for (const [id, o] of Object.entries(want.state.orders)) {
    const old = live[id];
    if (old && old.max > 0n && old.kind === o.kind && old.max === BigInt(o.max)) continue;
    vaultCall(tx, "set_order", [vault, person(tx, id), tx.pure.u8(o.kind), tx.pure.u64(BigInt(o.max))]);
    setOrders.push(id);
    lines.push(`Pay ${names.person(id)} up to ${usdText(BigInt(o.max))} ${o.kind === 0 ? "a week" : "a month"}`);
  }
  for (const [id, o] of Object.entries(live)) {
    if (o.max === 0n || want.state.orders[id]) continue;
    vaultCall(tx, "remove_order", [vault, person(tx, id)]);
    lines.push(`Stop regular pay for ${names.person(id)}`);
  }

  if (chain.tzShifted !== want.state.tzShifted) {
    vaultCall(tx, "set_time_zone", [vault, tx.pure.u64(want.state.tzShifted)]);
    lines.push("Use your business's time zone for paydays");
  }
  if (want.policy.frozen !== chain.frozen) {
    vaultCall(tx, want.policy.frozen ? "freeze_payments" : "unfreeze_payments", [vault]);
    lines.push(want.policy.frozen ? "Pause all payments" : "Turn payments back on");
  }
  return { lines, adds: { payees: add, orders: setOrders } };
}

/** Builds and sponsors; a fee over the ceiling becomes plain words for this kind of approval. */
async function sponsor(tx: Transaction, sender: string, tooBig: string) {
  try {
    return await buildSponsored(tx, sender);
  } catch (e) {
    if (e instanceof SuiFeeTooHigh) throw new Error(tooBig);
    if (e instanceof SuiVaultRefusal) throw new Error(e.message);
    throw e;
  }
}

// --- prepare --------------------------------------------------------------------------

/** Prepares an owner action for the owner's passkey. Nothing is signed or sent yet. */
export async function prepareSuiOwnerTx(
  db: PrismaClient,
  owner: OwnerSession,
  kind: SuiOwnerKind,
  opts: { amount?: bigint } = {},
): Promise<PreparedSuiTx> {
  const { address } = await assertSuiOwner(db, owner);
  if (kind !== "vault_create") return prepareOwnerTx(db, owner, address, kind, opts);
  // One setup at a time per owner: a second press while one is being prepared is refused.
  if (preparingSetup.has(owner.accountId)) throw new Error("Your Bursr wallet is already being set up. Please wait a moment.");
  preparingSetup.add(owner.accountId);
  try {
    for (const e of pending.values()) {
      // A sent setup is covered by its pending wallet, which the prepare below settles first.
      if (e.kind === "vault_create" && e.ownerId === owner.accountId && e.inFlight) {
        throw new Error("Your Bursr wallet is already being set up. Please wait a moment.");
      }
    }
    const prepared = await prepareOwnerTx(db, owner, address, kind, opts);
    // Only the newest setup approval stays usable, so two can never both be sent.
    for (const [id, e] of pending) if (e.kind === "vault_create" && e.ownerId === owner.accountId && id !== prepared.correlationId) pending.delete(id);
    return prepared;
  } finally {
    preparingSetup.delete(owner.accountId);
  }
}

async function prepareOwnerTx(db: PrismaClient, owner: OwnerSession, address: string, kind: SuiOwnerKind, opts: { amount?: bigint }): Promise<PreparedSuiTx> {
  const passkey = await db.suiPasskey.findUnique({ where: { address } });
  if (!passkey) throw new Error("Approving needs your passkey. Sign in with your passkey first.");
  const { rpId } = passkeyConfig();
  forgetExpired();

  // A setup the network hadn't confirmed: settle it before anything else.
  const settled = await settlePendingVault(db, owner);
  if (settled === "unknown") throw new Error(SUI_SETUP_STILL_PENDING);

  const record = await getAccountRecord(db);
  const correlationId = randomBytes(16).toString("hex");
  const tx = new Transaction();
  const entry: Omit<Pending, "bytes" | "digest" | "sponsorSignature" | "expiresAt"> = { kind, ownerId: owner.accountId };
  let summary: string;
  let tooBig = TOO_MANY_CHANGES;

  if (kind === "vault_create") {
    if (record) throw new Error("This business already has a Bursr wallet.");
    dataKey(); // fail before the owner signs if the agent's key couldn't be stored
    const want = (await desiredSuiState(db))!;
    const limits = suiVaultLimits(want.policy);
    const agent = Ed25519Keypair.generate();
    const vault = vaultCall(tx, "new", [
      tx.pure.address(agent.toSuiAddress()),
      tx.pure.u64(limits.perPaymentCap),
      tx.pure.u64(limits.weeklyCap),
      tx.pure.u64(want.state.tzShifted),
    ]);
    const payees = suiPayees(want.policy);
    for (const a of payees) vaultCall(tx, "add_payee", [vault, tx.pure.address(a)]);
    const orders = Object.entries(want.state.orders);
    for (const [id, o] of orders) vaultCall(tx, "set_order", [vault, person(tx, id), tx.pure.u8(o.kind), tx.pure.u64(BigInt(o.max))]);
    if (want.policy.frozen) vaultCall(tx, "freeze_payments", [vault]);
    vaultCall(tx, "share", [vault]);
    const people = payees.filter((a) => a !== address).length;
    summary =
      `Create your Bursr wallet: largest single payment ${usdText(limits.perPaymentCap)}, weekly limit ${usdText(limits.weeklyCap)}, ` +
      `${peopleWord(people)} paid on Sui, regular pay for ${peopleWord(orders.length)}. ${FEE_WORDS}`;
    tooBig = TOO_MANY_PEOPLE;
    Object.assign(entry, { policy: want.policy, state: want.state, agentSecret: agent.getSecretKey() });
  } else {
    if (!record || record.backend !== "sui") throw new Error("Set up your Bursr wallet first.");
    const vaultId = record.agentId;
    const vault = tx.object(vaultId);
    if (kind === "rules_update") {
      const want = (await desiredSuiState(db))!;
      const { lines, adds } = await rulesUpdateCalls(db, tx, vault, want, await readVault(vaultId), address);
      if (lines.length === 0) throw new Error("Nothing to confirm.");
      summary = `${lines.join(". ")}. ${FEE_WORDS}`;
      Object.assign(entry, { policy: want.policy, state: want.state, adds });
    } else if (kind === "agent_freeze" || kind === "agent_unfreeze") {
      // Only the pause changes: the limits and people stay as last signed.
      const frozen = kind === "agent_freeze";
      vaultCall(tx, frozen ? "freeze_payments" : "unfreeze_payments", [vault]);
      summary = `${frozen ? "Pause all payments from your Bursr wallet" : "Turn payments from your Bursr wallet back on"}. ${FEE_WORDS}`;
      Object.assign(entry, { policy: { ...record.policy, frozen } });
    } else {
      const amount = opts.amount ?? 0n;
      if (amount <= 0n) throw new Error("Enter an amount more than zero.");
      const { balance } = await readVault(vaultId);
      if (amount > balance) throw new Error("Your Bursr wallet doesn't hold that much. Take out less.");
      // Only ever to the owner's own address; the key makes this approval pay once.
      vaultCall(tx, "withdraw", [vault, tx.pure.vector("u8", Array.from(suiPaymentKey(`withdraw:${correlationId}`))), tx.pure.address(address), tx.pure.u64(amount)]);
      summary = `Move ${usdText(amount)} from your Bursr wallet back to your own wallet. ${FEE_WORDS}`;
      Object.assign(entry, { amount });
    }
  }

  const built = await sponsor(tx, address, tooBig);
  const expiresAt = Date.now() + APPROVAL_MS;
  pending.set(correlationId, { ...entry, bytes: built.bytes, digest: built.digest, sponsorSignature: built.sponsorSignature, expiresAt });
  return {
    correlationId,
    kind,
    bytes: toBase64(built.bytes),
    publicKey: passkey.publicKey,
    credentialId: passkey.credentialId,
    rpId,
    expiresAt: new Date(expiresAt).toISOString(),
    summary,
  };
}

// --- submit -----------------------------------------------------------------------------

/** The owner's passkey signature comes back; Bursr checks it, adds its own and sends. */
export async function submitSuiOwnerTx(db: PrismaClient, owner: OwnerSession, p: { correlationId: string; signature: string }): Promise<SuiSubmitResult> {
  const { address } = await assertSuiOwner(db, owner);
  forgetExpired();
  const entry = pending.get(p.correlationId);
  // An approval belongs to the sign-in that prepared it.
  if (!entry || entry.ownerId !== owner.accountId) throw new Error(TIMED_OUT);
  if (entry.expiresAt < Date.now() && !entry.inFlight) {
    pending.delete(p.correlationId);
    throw new Error(TIMED_OUT);
  }
  if (entry.inFlight) throw new Error("This confirmation is already on its way.");
  // Claimed before any await: a second submit of the same approval can't get past here.
  entry.inFlight = true;
  let release = true;
  try {
    if (entry.sent) {
      // Sent before, but not confirmed: check, never send again.
      if (entry.kind === "vault_create") {
        const settled = await settlePendingVault(db, owner);
        if (settled === "unknown") return { state: "unknown", digest: entry.digest };
        pending.delete(p.correlationId);
        release = false;
        if (settled === "failed") throw new Error(SETUP_FAILED);
        const record = await getAccountRecord(db);
        // "none": already settled elsewhere (e.g. the page's own check). Only a wallet on the network is done.
        if (record?.backend !== "sui") throw new Error(SETUP_FAILED);
        return { state: "done", digest: entry.digest, vaultId: record.agentId };
      }
      // Its fee was counted when it was sent: checking counts nothing more.
      const r = await finish(db, owner, p.correlationId, entry, () => checkOutcome(entry.digest), { charge: false });
      release = r.state === "unknown";
      return r;
    }

    // Only the bytes Bursr built, unchanged, and only the owner's own passkey signature over them.
    if (TransactionDataBuilder.getDigestFromBytes(entry.bytes) !== entry.digest) throw new Error(TIMED_OUT);
    let signer: string;
    try {
      signer = (await verifyTransactionSignature(entry.bytes, p.signature)).toSuiAddress();
    } catch {
      throw new Error("Your passkey signed something different from what Bursr prepared, so nothing was sent.");
    }
    if (normalizeSuiAddress(signer) !== address) throw new Error("That approval wasn't made with your passkey, so nothing was sent.");

    const r = await finish(db, owner, p.correlationId, entry, () => executeSigned(entry.bytes, [p.signature, entry.sponsorSignature]), { charge: true });
    release = r.state === "unknown";
    return r;
  } finally {
    // A refusal or a bad signature leaves the approval usable (it was never sent); a finished one is gone.
    if (release) entry.inFlight = false;
  }
}

/**
 * Sends (or checks), then applies the database side. The entry is removed once
 * the outcome is known. With `charge`, what sending cost Bursr counts toward
 * the business's daily fee allowance (never refusing the owner).
 */
async function finish(
  db: PrismaClient,
  owner: OwnerSession,
  correlationId: string,
  entry: Pending,
  send: () => Promise<SuiExecuted>,
  { charge }: { charge: boolean },
): Promise<SuiSubmitResult> {
  let executed: SuiExecuted;
  try {
    executed = await send();
  } catch (e) {
    if (charge) await countFee(db, e, entry.bytes);
    if (e instanceof SuiOutcomeUnknown) {
      // The digest of the bytes held here, the same one the network reports.
      await outcomeUnknown(db, owner, entry);
      return { state: "unknown", digest: entry.digest };
    }
    pending.delete(correlationId);
    if (e instanceof SuiVaultRefusal) throw new Error(e.message);
    throw e;
  }
  if (charge) await countFee(db, executed, entry.bytes);
  pending.delete(correlationId);
  try {
    const vaultId = await applyEffects(db, owner, entry, executed);
    return vaultId ? { state: "done", digest: executed.digest, vaultId } : { state: "done", digest: executed.digest };
  } catch {
    // It happened on the network; only Bursr's record of it failed. Never say "nothing changed".
    if (entry.kind === "vault_create") await keepSetupRecoverable(db, entry).catch(() => undefined);
    await db.auditEvent
      .create({ data: { kind: `owner_${entry.kind}_unrecorded`, actor: owner.accountId, message: "A change went through but Bursr couldn't record it", data: JSON.stringify({ digest: executed.digest }) } })
      .catch(() => undefined);
    throw new Error(UNRECORDED);
  }
}

/** Counts what sending cost Bursr toward the day's fee allowance. Never fails the owner's action: a lost count is only logged. */
async function countFee(db: PrismaClient, result: unknown, bytes: Uint8Array) {
  try {
    await recordSponsorSpend(db, sponsorChargeOf(result, bytes));
  } catch (e) {
    console.error("Bursr couldn't count a network fee it paid:", e instanceof Error ? e.message : String(e));
  }
}

/** A setup that went (or may have gone) through, whose wallet isn't recorded: its agent key sealed to the digest, finished later by settlePendingVault. */
async function keepSetupRecoverable(db: PrismaClient, entry: Pending) {
  if (!entry.agentSecret) return;
  if (await getAccountRecord(db)) return;
  await db.agentAccount.create({
    data: {
      backend: SUI_PENDING_BACKEND,
      agentId: entry.digest,
      policy: JSON.stringify(entry.policy),
      policyRevision: 0,
      grantSealed: sealGrant(entry.agentSecret, pendingAad(entry.digest), dataKey()),
      grantExpiresAt: null,
    },
  });
  await savePendingSetup(db, { digest: entry.digest, maxEpoch: maxEpochOf(entry.bytes) });
  await saveSignedSuiState(db, entry.state!);
  delete entry.agentSecret;
}

/** Nothing is applied. Setup's agent key moves out of memory into a sealed pending wallet; a rule change remembers what it may have added. */
async function outcomeUnknown(db: PrismaClient, owner: OwnerSession, entry: Pending) {
  if (entry.kind === "vault_create") {
    await keepSetupRecoverable(db, entry);
    await db.auditEvent.create({
      data: { kind: "owner_vault_create_unconfirmed", actor: owner.accountId, message: "Your Bursr wallet is being set up on Sui", data: JSON.stringify({ digest: entry.digest }) },
    });
  } else if (entry.kind === "rules_update" && entry.adds) {
    await addMaybeSigned(db, entry.adds);
  }
  // Only once what must survive is written.
  entry.sent = true;
  entry.expiresAt = Date.now() + UNKNOWN_MS;
}

const pendingAad = (digest: string) => `pending:${digest}`;

/** The vault a successful setup made: the created Vault<USDC> of Bursr's package, or its Created event. */
function createdVault(executed: SuiExecuted): string | null {
  const { originalPackageId, usdcType } = suiNetwork();
  const want = normalizeStructTag(`${originalPackageId}::vault::Vault<${usdcType}>`);
  for (const o of executed.created) {
    try {
      if (o.type && normalizeStructTag(o.type) === want) return normalizeSuiAddress(o.objectId);
    } catch {
      /* not a struct type */
    }
  }
  const createdEvent = normalizeStructTag(`${originalPackageId}::vault::Created`);
  for (const e of executed.events) {
    try {
      if (normalizeStructTag(e.type) === createdEvent && typeof e.json?.vault === "string") return normalizeSuiAddress(e.json.vault);
    } catch {
      /* not ours */
    }
  }
  return null;
}

async function audit(db: PrismaClient, owner: OwnerSession, kind: SuiOwnerKind, data: Record<string, unknown>) {
  await db.auditEvent.create({ data: { kind: `owner_${kind}`, actor: owner.accountId, message: WORDS[kind], data: JSON.stringify(data) } });
}

/** The database side of a confirmed transaction, as lib/stellar-owner.ts does it. Returns the new vault's id for setup. */
async function applyEffects(db: PrismaClient, owner: OwnerSession, entry: Pending, executed: SuiExecuted): Promise<string | undefined> {
  const digest = executed.digest;
  if (entry.kind === "vault_create") {
    const vaultId = createdVault(executed);
    if (!vaultId) throw new Error("The new wallet's address wasn't in the result.");
    await db.agentAccount.create({
      data: {
        backend: "sui",
        agentId: vaultId,
        policy: JSON.stringify(entry.policy),
        policyRevision: 1,
        grantSealed: sealGrant(entry.agentSecret!, vaultId, dataKey()),
        grantExpiresAt: null,
      },
    });
    delete entry.agentSecret;
    await saveSignedSuiState(db, entry.state!);
    // The owner's passkey just signed the people list: that is their OK for each person's first payment too.
    await trustSignedPayees(db);
    await audit(db, owner, entry.kind, { digest, vaultId });
    return vaultId;
  }
  if (entry.kind === "rules_update" || entry.kind === "agent_freeze" || entry.kind === "agent_unfreeze") {
    if (entry.kind !== "rules_update") await setFrozen(db, owner, entry.kind === "agent_freeze");
    await db.agentAccount.update({
      where: { id: "main" },
      data: { policy: JSON.stringify(entry.policy), policyRevision: { increment: 1 }, signedAt: new Date() },
    });
    if (entry.kind === "rules_update") {
      // Worked out against the network, so it covers anything an unconfirmed change left.
      await saveSignedSuiState(db, entry.state!);
      await clearMaybeSigned(db);
      await trustSignedPayees(db);
      await releaseUnsignedWaits(db);
    }
    await audit(db, owner, entry.kind, { digest });
    return undefined;
  }
  await audit(db, owner, entry.kind, { digest, amount: entry.amount?.toString() });
  return undefined;
}

/**
 * The screens' check on a setup the network hadn't confirmed: the welcome and
 * Limits pages call this while they show "being set up" (each load asks the
 * network once). Safe to repeat; only the business's owner can call it.
 */
export async function checkSuiSetup(db: PrismaClient, owner: OwnerSession): Promise<"none" | "done" | "failed" | "unknown"> {
  await assertSuiOwner(db, owner);
  return settlePendingVault(db, owner);
}

/**
 * A setup the network hadn't confirmed (backend "sui-pending"): ask the
 * network again. Confirmed → the wallet is saved with its agent key resealed
 * to the vault's id. Failed on the network, or past its last valid epoch AND
 * the network says outright it has no such transaction → the pending wallet is
 * cleared (its sealed key archived) and setup can start again. Anything less
 * certain → left as it is ("unknown"). Nothing pending → "none". One settle per
 * owner at a time; the database changes are conditional, so repeating is safe.
 */
function settlePendingVault(db: PrismaClient, owner: OwnerSession): Promise<"none" | "done" | "failed" | "unknown"> {
  const running = settling.get(owner.accountId);
  if (running) return running;
  const run = settleOnce(db, owner).finally(() => settling.delete(owner.accountId));
  settling.set(owner.accountId, run);
  return run;
}

async function settleOnce(db: PrismaClient, owner: OwnerSession): Promise<"none" | "done" | "failed" | "unknown"> {
  const record = await getAccountRecord(db);
  if (!record || record.backend !== SUI_PENDING_BACKEND) return "none";
  const digest = record.agentId;
  let executed: SuiExecuted;
  try {
    executed = await checkOutcome(digest);
  } catch (e) {
    if (e instanceof SuiOutcomeUnknown && !(await setupNeverHappened(db, digest))) return "unknown";
    // Keep the sealed agent key (still sealed, never plain) in case the network ever shows otherwise.
    const archive = JSON.stringify({ grantSealed: record.grantSealed, policy: record.policy, at: new Date().toISOString() });
    await db.setting.upsert({ where: { key: `sui_failed_setup:${digest}` }, create: { key: `sui_failed_setup:${digest}`, value: archive }, update: {} });
    const { count } = await db.agentAccount.deleteMany({ where: { id: "main", backend: SUI_PENDING_BACKEND, agentId: digest } });
    if (count > 0) {
      await clearSuiSetup(db, { signed: true });
      await db.auditEvent.create({
        data: { kind: "owner_vault_create_failed", actor: owner.accountId, message: "Setting up your Bursr wallet didn't go through", data: JSON.stringify({ digest }) },
      });
    }
    return "failed";
  }
  const vaultId = createdVault(executed);
  if (!vaultId) throw new Error(UNRECORDED);
  const key = dataKey();
  const secret = openGrant(record.grantSealed!, pendingAad(digest), key);
  const { count } = await db.agentAccount.updateMany({
    where: { id: "main", backend: SUI_PENDING_BACKEND, agentId: digest },
    data: { backend: "sui", agentId: vaultId, grantSealed: sealGrant(secret, vaultId, key), policyRevision: 1, signedAt: new Date() },
  });
  if (count > 0) {
    await clearSuiSetup(db, { signed: false });
    await trustSignedPayees(db);
    await audit(db, owner, "vault_create", { digest, vaultId });
  }
  return "done";
}

/** The pending setup can never run: past its last valid epoch, and the network has no such transaction (lib/sui.ts neverHappened). */
async function setupNeverHappened(db: PrismaClient, digest: string): Promise<boolean> {
  const setup = await pendingSetup(db);
  return neverHappened(digest, setup?.maxEpoch ?? null);
}
