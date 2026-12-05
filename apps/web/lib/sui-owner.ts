import { randomBytes } from "node:crypto";
import type { Policy } from "@near-intents-agent-api/sdk";
import { Ed25519Keypair } from "@mysten/sui/keypairs/ed25519";
import { Transaction, TransactionDataBuilder, type TransactionArgument } from "@mysten/sui/transactions";
import { normalizeStructTag, normalizeSuiAddress, toBase64 } from "@mysten/sui/utils";
import { verifyTransactionSignature } from "@mysten/sui/verify";
import type { Payee } from "./domain";
import type { PrismaClient } from "./generated/prisma/client";
import { dataKey, openGrant, sealGrant } from "./grant-store";
import { formatUsd, rescale, USD_DECIMALS } from "./money";
import { isOwnerSession, type OwnerSession } from "./owner";
import { desiredPolicy, NotOwnerError, setFrozen } from "./owner-actions";
import { ownerAddress, ownerChain } from "./owner-id";
import { passkeyConfig } from "./passkey";
import { payeeDiff } from "./stellar-vault";
import { getAccountRecord, getBusiness, listPayees } from "./store";
import { buildSponsored, checkOutcome, executeSigned, readVault, SuiOutcomeUnknown, SuiVaultRefusal, type SuiExecuted } from "./sui";
import { suiNetwork, suiUsdcToken } from "./sui-network";
import { suiPaymentKey, suiPersonKey, suiTzShifted, suiVaultLimits } from "./sui-vault";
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
//   sponsor's signature stay here.
// - The agent's new key waits in memory (at most 4 minutes) until the vault
//   exists, then it is sealed into the database with BURSAR_DATA_KEY
//   (lib/grant-store.ts). It is never returned, logged or put in an audit event.
// - If the network can't say whether a transaction went through
//   (SuiOutcomeUnknown), nothing is applied and the owner is told it's not
//   known yet. Setup in that state is saved as a pending wallet whose agent
//   key is already sealed (bound to the transaction's digest), so it survives
//   a restart and is finished by the next owner action once the network
//   confirms; a second wallet can't be started meanwhile.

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

/** What the vault holds that a Policy doesn't: standing orders by Bursr payee id, and the time zone. */
export interface SuiChainState {
  tzShifted: number;
  orders: Record<string, { kind: 0 | 1; max: string }>;
}

/** The AgentAccount backend of a setup the network hasn't confirmed yet; agentId holds its digest. */
export const SUI_PENDING_BACKEND = "sui-pending";
/** Setting key: the standing orders and time zone last signed into the vault (per business: lib/tenant.ts). */
const SIGNED_STATE_KEY = "sui_signed";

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

interface Pending {
  kind: SuiOwnerKind;
  ownerId: string;
  bytes: Uint8Array;
  digest: string;
  sponsorSignature: string;
  expiresAt: number;
  policy?: Policy;
  state?: SuiChainState;
  agentSecret?: string;
  amount?: bigint;
  /** Sent, but the network couldn't confirm: a second submit checks instead of sending again. */
  sent?: boolean;
  inFlight?: boolean;
}

// Prepared approvals, by correlation id, for the few minutes they are valid.
const pending = new Map<string, Pending>();

function forgetExpired(now: number) {
  for (const [id, e] of pending) if (e.expiresAt < now) pending.delete(id);
}

async function assertSuiOwner(db: PrismaClient, owner: OwnerSession) {
  if (!isOwnerSession(owner) || owner.demo) throw new NotOwnerError("Sign in with your passkey first.");
  if (ownerChain(owner.accountId) !== "sui") throw new NotOwnerError("Sign in with your passkey first.");
  const business = await getBusiness(db);
  if (!business || business.ownerAccountId !== owner.accountId) throw new NotOwnerError();
  return { business, address: normalizeSuiAddress(ownerAddress(owner.accountId)) };
}

// --- what the vault should hold --------------------------------------------------

/** The Sui addresses on a policy's list (people paid on Sui, Bursr's fee, the owner's own wallet). */
function suiPayees(policy: Policy): string[] {
  const list = (policy.destinations?.list ?? []) as { chain?: string; address: string }[];
  return [...new Set(list.filter((d) => "chain" in d && d.chain === "sui").map((d) => normalizeSuiAddress(d.address)))];
}

/**
 * The standing orders the owner's people call for: everyone with weekly or
 * monthly pay, on any payout (the agent pays an order to whatever address the
 * payout needs). The cap is their pay in USDC units. People paid in naira have
 * no separate dollar ceiling in Bursr, so theirs is their dollar pay too.
 */
function ordersFor(payees: Payee[]): SuiChainState["orders"] {
  const usdc = suiUsdcToken();
  const orders: SuiChainState["orders"] = {};
  for (const p of payees) {
    if (!p.recurring || p.oneTime) continue;
    const max = rescale(BigInt(p.recurring.amountUsd), USD_DECIMALS, usdc.decimals);
    if (max <= 0n) continue;
    orders[p.id] = { kind: p.recurring.every === "week" ? 0 : 1, max: max.toString() };
  }
  return orders;
}

/** The vault state the owner's rules and people call for now. */
export async function desiredSuiState(db: PrismaClient): Promise<{ policy: Policy; state: SuiChainState } | null> {
  const business = await getBusiness(db);
  const policy = await desiredPolicy(db);
  if (!business || !policy) return null;
  return { policy, state: { tzShifted: suiTzShifted(business.rules.timeZone, new Date()), orders: ordersFor(await listPayees(db)) } };
}

/** The standing orders and time zone the owner last signed into the vault. */
export async function signedSuiState(db: PrismaClient): Promise<SuiChainState | null> {
  const row = await db.setting.findUnique({ where: { key: SIGNED_STATE_KEY } });
  return row ? (JSON.parse(row.value) as SuiChainState) : null;
}

async function saveSignedState(db: PrismaClient, state: SuiChainState) {
  const value = JSON.stringify(state);
  await db.setting.upsert({ where: { key: SIGNED_STATE_KEY }, create: { key: SIGNED_STATE_KEY, value }, update: { value } });
}

// --- building ------------------------------------------------------------------------

function vaultCall(tx: Transaction, fn: string, args: TransactionArgument[]) {
  const { packageId, usdcType } = suiNetwork();
  return tx.moveCall({ target: `${packageId}::vault::${fn}`, typeArguments: [usdcType], arguments: args });
}

const person = (tx: Transaction, id: string) => tx.pure.vector("u8", Array.from(suiPersonKey(id)));

function namesFor(rows: { id: string; name: string; payout: string }[]) {
  const byId = new Map(rows.map((r) => [r.id, r.name]));
  const byAddress = new Map<string, string>();
  for (const r of rows) {
    try {
      const p = JSON.parse(r.payout) as { token?: { chain?: string }; address?: string };
      if (p.token?.chain === "sui" && p.address) byAddress.set(normalizeSuiAddress(p.address), r.name);
    } catch {
      /* not readable: shown by address */
    }
  }
  const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;
  return { person: (id: string) => byId.get(id) ?? "someone you removed", address: (a: string) => byAddress.get(a) ?? short(a) };
}

const peopleWord = (n: number) => (n === 1 ? "1 person" : `${n} people`);

/** The calls that turn the signed vault (`have`) into the wanted one, and what they mean in plain words. */
async function rulesUpdateCalls(
  db: PrismaClient,
  tx: Transaction,
  vault: TransactionArgument,
  want: { policy: Policy; state: SuiChainState },
  have: { policy: Policy; state: SuiChainState | null },
  home: string,
): Promise<string[]> {
  const lines: string[] = [];
  const names = namesFor(await db.payee.findMany({ select: { id: true, name: true, payout: true } }));

  const lw = suiVaultLimits(want.policy);
  const lh = suiVaultLimits(have.policy);
  if (lw.perPaymentCap !== lh.perPaymentCap || lw.weeklyCap !== lh.weeklyCap) {
    vaultCall(tx, "set_limits", [vault, tx.pure.u64(lw.perPaymentCap), tx.pure.u64(lw.weeklyCap)]);
    const usd = (v: bigint) => formatUsd(rescale(v, suiUsdcToken().decimals, USD_DECIMALS));
    if (lw.weeklyCap !== lh.weeklyCap) lines.push(`Weekly limit ${usd(lh.weeklyCap)} → ${usd(lw.weeklyCap)}`);
    if (lw.perPaymentCap !== lh.perPaymentCap) lines.push(`Largest single payment ${usd(lh.perPaymentCap)} → ${usd(lw.perPaymentCap)}`);
  }

  const { add, remove } = payeeDiff(suiPayees(want.policy), suiPayees(have.policy));
  for (const a of add) {
    vaultCall(tx, "add_payee", [vault, tx.pure.address(a)]);
    lines.push(a === home ? "Let you move money back to your own wallet" : `Add ${names.address(a)}`);
  }
  for (const a of remove) {
    vaultCall(tx, "remove_payee", [vault, tx.pure.address(a)]);
    lines.push(`Remove ${names.address(a)}`);
  }

  const before = have.state?.orders ?? {};
  for (const [id, o] of Object.entries(want.state.orders)) {
    const old = before[id];
    if (old && old.kind === o.kind && old.max === o.max) continue;
    vaultCall(tx, "set_order", [vault, person(tx, id), tx.pure.u8(o.kind), tx.pure.u64(BigInt(o.max))]);
    const usd = formatUsd(rescale(BigInt(o.max), suiUsdcToken().decimals, USD_DECIMALS));
    lines.push(`Pay ${names.person(id)} up to ${usd} ${o.kind === 0 ? "a week" : "a month"}`);
  }
  for (const id of Object.keys(before)) {
    if (want.state.orders[id]) continue;
    vaultCall(tx, "remove_order", [vault, person(tx, id)]);
    lines.push(`Stop regular pay for ${names.person(id)}`);
  }

  if (have.state?.tzShifted !== want.state.tzShifted) {
    vaultCall(tx, "set_time_zone", [vault, tx.pure.u64(want.state.tzShifted)]);
    lines.push("Use your business's time zone for paydays");
  }
  if (want.policy.frozen !== have.policy.frozen) {
    vaultCall(tx, want.policy.frozen ? "freeze_payments" : "unfreeze_payments", [vault]);
    lines.push(want.policy.frozen ? "Pause all payments" : "Turn payments back on");
  }
  return lines;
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
  const passkey = await db.suiPasskey.findUnique({ where: { address } });
  if (!passkey) throw new Error("Approving needs your passkey. Sign in with your passkey first.");
  const { rpId } = passkeyConfig();
  forgetExpired(Date.now());

  // A setup the network hadn't confirmed: settle it before anything else.
  const settled = await settlePendingVault(db, owner);
  if (settled === "unknown") throw new Error("Your Bursr wallet is still being set up. Check again in a minute.");

  const record = await getAccountRecord(db);
  const correlationId = randomBytes(16).toString("hex");
  const tx = new Transaction();
  const entry: Omit<Pending, "bytes" | "digest" | "sponsorSignature" | "expiresAt"> = { kind, ownerId: owner.accountId };
  let summary: string;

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
    const usd = (v: bigint) => formatUsd(rescale(v, suiUsdcToken().decimals, USD_DECIMALS));
    const people = payees.filter((a) => a !== address).length;
    summary =
      `Create your Bursr wallet: largest single payment ${usd(limits.perPaymentCap)}, weekly limit ${usd(limits.weeklyCap)}, ` +
      `${peopleWord(people)} paid on Sui, regular pay for ${peopleWord(orders.length)}. ${FEE_WORDS}`;
    Object.assign(entry, { policy: want.policy, state: want.state, agentSecret: agent.getSecretKey() });
  } else {
    if (!record || record.backend !== "sui") throw new Error("Set up your Bursr wallet first.");
    const vaultId = record.agentId;
    const vault = tx.object(vaultId);
    if (kind === "rules_update") {
      const want = (await desiredSuiState(db))!;
      const lines = await rulesUpdateCalls(db, tx, vault, want, { policy: record.policy, state: await signedSuiState(db) }, address);
      if (lines.length === 0) throw new Error("Nothing to confirm.");
      summary = `${lines.join(". ")}. ${FEE_WORDS}`;
      Object.assign(entry, { policy: want.policy, state: want.state });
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
      summary = `Move ${formatUsd(rescale(amount, suiUsdcToken().decimals, USD_DECIMALS))} from your Bursr wallet back to your own wallet. ${FEE_WORDS}`;
      Object.assign(entry, { amount });
    }
  }

  const built = await buildSponsored(tx, address);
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

const TIMED_OUT = "This confirmation ran out of time. Please press the button again.";

/** The owner's passkey signature comes back; Bursr checks it, adds its own and sends. */
export async function submitSuiOwnerTx(db: PrismaClient, owner: OwnerSession, p: { correlationId: string; signature: string }): Promise<SuiSubmitResult> {
  const { address } = await assertSuiOwner(db, owner);
  const entry = pending.get(p.correlationId);
  // An approval belongs to the sign-in that prepared it.
  if (!entry || entry.expiresAt < Date.now() || entry.ownerId !== owner.accountId) throw new Error(TIMED_OUT);
  if (entry.inFlight) throw new Error("This confirmation is already on its way.");

  if (entry.sent) {
    // Sent before, but not confirmed: check, never send again.
    if (entry.kind === "vault_create") {
      const settled = await settlePendingVault(db, owner);
      if (settled === "unknown") return { state: "unknown", digest: entry.digest };
      pending.delete(p.correlationId);
      if (settled === "failed") throw new Error("Setting up your Bursr wallet didn't go through, so nothing changed. Please try again.");
      const record = await getAccountRecord(db);
      return { state: "done", digest: entry.digest, vaultId: record?.agentId };
    }
    return finish(db, owner, p.correlationId, entry, () => checkOutcome(entry.digest));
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

  return finish(db, owner, p.correlationId, entry, () => executeSigned(entry.bytes, [p.signature, entry.sponsorSignature]));
}

async function finish(db: PrismaClient, owner: OwnerSession, correlationId: string, entry: Pending, send: () => Promise<SuiExecuted>): Promise<SuiSubmitResult> {
  entry.inFlight = true;
  let executed: SuiExecuted;
  try {
    executed = await send();
  } catch (e) {
    if (e instanceof SuiOutcomeUnknown) {
      // The digest of the bytes held here, the same one the network reports.
      await outcomeUnknown(db, owner, entry, entry.digest);
      return { state: "unknown", digest: entry.digest };
    }
    pending.delete(correlationId);
    if (e instanceof SuiVaultRefusal) throw new Error(e.message);
    throw e;
  } finally {
    entry.inFlight = false;
  }
  pending.delete(correlationId);
  const vaultId = await applyEffects(db, owner, entry, executed);
  return vaultId ? { state: "done", digest: executed.digest, vaultId } : { state: "done", digest: executed.digest };
}

/** Nothing is applied. Setup's agent key moves out of memory into a sealed pending wallet. */
async function outcomeUnknown(db: PrismaClient, owner: OwnerSession, entry: Pending, digest: string) {
  entry.sent = true;
  entry.expiresAt = Date.now() + UNKNOWN_MS;
  if (entry.kind !== "vault_create" || !entry.agentSecret) return;
  await db.agentAccount.create({
    data: {
      backend: SUI_PENDING_BACKEND,
      agentId: digest,
      policy: JSON.stringify(entry.policy),
      policyRevision: 0,
      grantSealed: sealGrant(entry.agentSecret, pendingAad(digest), dataKey()),
      grantExpiresAt: null,
    },
  });
  await saveSignedState(db, entry.state!);
  delete entry.agentSecret;
  await db.auditEvent.create({
    data: { kind: "owner_vault_create_unconfirmed", actor: owner.accountId, message: "Your Bursr wallet is being set up on Sui", data: JSON.stringify({ digest }) },
  });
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
    if (!vaultId) throw new Error("Your Bursr wallet was made, but Bursr couldn't find its address. Please contact support.");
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
    await saveSignedState(db, entry.state!);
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
      await saveSignedState(db, entry.state!);
      await trustSignedPayees(db);
    }
    await audit(db, owner, entry.kind, { digest });
    return undefined;
  }
  await audit(db, owner, entry.kind, { digest, amount: entry.amount?.toString() });
  return undefined;
}

/**
 * A setup the network hadn't confirmed (backend "sui-pending"): ask the
 * network again. Confirmed → the wallet is saved with its agent key resealed
 * to the vault's id. Failed → the pending wallet is cleared and setup can start
 * again. Still unknown → left as it is. Nothing pending → "none".
 */
async function settlePendingVault(db: PrismaClient, owner: OwnerSession): Promise<"none" | "done" | "failed" | "unknown"> {
  const record = await getAccountRecord(db);
  if (!record || record.backend !== SUI_PENDING_BACKEND) return "none";
  const digest = record.agentId;
  let executed: SuiExecuted;
  try {
    executed = await checkOutcome(digest);
  } catch (e) {
    if (e instanceof SuiOutcomeUnknown) return "unknown";
    await db.agentAccount.delete({ where: { id: "main" } });
    await db.setting.deleteMany({ where: { key: SIGNED_STATE_KEY } });
    await db.auditEvent.create({
      data: { kind: "owner_vault_create_failed", actor: owner.accountId, message: "Setting up your Bursr wallet didn't go through", data: JSON.stringify({ digest }) },
    });
    return "failed";
  }
  const vaultId = createdVault(executed);
  if (!vaultId) throw new Error("Your Bursr wallet was made, but Bursr couldn't find its address. Please contact support.");
  const key = dataKey();
  const secret = openGrant(record.grantSealed!, pendingAad(digest), key);
  await db.agentAccount.update({
    where: { id: "main" },
    data: { backend: "sui", agentId: vaultId, grantSealed: sealGrant(secret, vaultId, key), policyRevision: 1, signedAt: new Date() },
  });
  await trustSignedPayees(db);
  await audit(db, owner, "vault_create", { digest, vaultId });
  return "done";
}
