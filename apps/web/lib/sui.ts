import { SuiGrpcClient } from "@mysten/sui/grpc";
import { ObjectError, SimulationError, TransactionError, type SuiClientTypes } from "@mysten/sui/client";
import { Ed25519Keypair } from "@mysten/sui/keypairs/ed25519";
import { bcs } from "@mysten/sui/bcs";
import { Transaction, TransactionDataBuilder } from "@mysten/sui/transactions";
import { deriveDynamicFieldID, fromBase58, fromBase64, isValidSuiAddress, isValidSuiObjectId, normalizeStructTag, normalizeSuiAddress, toHex } from "@mysten/sui/utils";
import { readEnv } from "./env";
import type { PrismaClient } from "./generated/prisma/client";
import { localDay } from "./schedule";
import { getBusiness } from "./store";
import { SUI_NAIRA_IN } from "./sui-naira";
import { suiNairaPractice, suiNetwork, verifySuiChain } from "./sui-network";
import { refusalForSuiVaultError, suiAbortCode, type SuiAbortModule } from "./sui-vault";

// The one module that talks to the Sui network (gRPC fullnode; the public
// JSON-RPC is retired). It reads the vault, builds owner transactions that
// Bursr sponsors (Bursr pays every network fee), executes them with both
// signatures, and pulls in USDC sent to the vault's address. It never decides
// anything: the vault enforces the rules.
//
// Sponsor key rules:
// - it signs only the exact bytes built here, after checking them: only calls
//   into Bursr's current vault package (and a few coin commands on the owner's own
//   inputs), nothing touching the gas coin, no money drawn from anyone's
//   balance but the sender's, gas paid from its address balance, with a fee
//   limit from a simulation (+30%) and never above SUI_MAX_SPONSORED_GAS;
// - it is never the sender of an owner call. The one exception is
//   sweepIntoVault, which only calls vault::receive_refund and
//   vault::receive_funds on USDC (SUI_SWEEP_CALLS: both only add money to the
//   vault, never recover_funds) and draws nothing from the sponsor's balance;
// - on the Sui test network only, practice naira in (preparePracticeTopUp)
//   has the sponsor send its own test USDC to a vault's address balance with
//   balance::send_funds, within daily and lifetime caps, checked before signing
//   (checkPracticeTopUp: the framework's balance calls on USDC only, to that
//   vault, bounded by the amount, testnet-bound; and a simulation moving
//   exactly the amount: checkPracticeBalanceChanges), never on mainnet;
// - the agent's own transactions go through one door, buildAgentSponsored,
//   which always allows only vault::pay, pay_order and freeze_payments on USDC
//   (SUI_AGENT_CALLS) and always charges the business's daily fee allowance
//   (SUI_DAILY_FEE_BUDGET). Neither can be switched off by a caller. Owner
//   approvals have their own daily allowance (SUI_DAILY_OWNER_FEE_BUDGET), sweeps
//   theirs, and all of it together a ceiling across businesses
//   (SUI_DAILY_SPONSOR_CEILING). Only pausing payments is never refused.
// Never log keys, signatures or transaction bytes.
//
// What the sweep pulls in: USDC sent to the vault's id as a Coin (vault::receive_refund),
// and USDC sent to the vault's address balance with `balance::send_funds`
// (vault::receive_funds), which is how NEAR Intents delivers and refunds on Sui,
// how gasless wallet sends pay, and possibly how Linq refunds. What it can't:
// coins and address balances other than USDC. Those stay at the vault's
// address until an owner passes them on (vault::recover, vault::recover_funds),
// which the sweep never calls.

/**
 * The most network fee Bursr allows one sponsored transaction to burn: 0.5 SUI
 * (a setup with a long staff list costs more than a payment). Each
 * transaction's own limit is what a simulation used plus 30%; only what is
 * used is charged. SUI_MAX_SPONSORED_GAS in .env (MIST) can change the ceiling.
 */
export const SUI_MAX_SPONSORED_GAS = 500_000_000n;
/** Margin over the simulated fee, in tenths: 13 = 1.3×. */
const GAS_MARGIN_TENTHS = 13n;

/** The fee ceiling in force: SUI_MAX_SPONSORED_GAS from .env when it is a whole number of MIST, else 0.5 SUI. */
export function maxSponsoredGas(): bigint {
  const raw = readEnv().SUI_MAX_SPONSORED_GAS;
  return raw && /^\d{1,20}$/.test(raw) && BigInt(raw) > 0n ? BigInt(raw) : SUI_MAX_SPONSORED_GAS;
}

/** The transaction would cost more in network fees than Bursr pays for one transaction. */
export class SuiFeeTooHigh extends Error {
  constructor(readonly estimate: bigint) {
    super("This would cost more in network fees than Bursr pays for one approval.");
    this.name = "SuiFeeTooHigh";
  }
}
/** Most receives in one sweep (each coin is one; the address balance, when pulled in, is one more); the rest wait for the next one. */
export const SUI_SWEEP_MAX_COINS = 50;
/**
 * The only vault calls the sponsor signs for a sweep, on USDC only: both can only add money to the vault. Never
 * recover_funds (owner only: it sends money out of the vault object's address balance).
 */
export const SUI_SWEEP_CALLS: readonly string[] = Object.freeze(["vault::receive_refund", "vault::receive_funds"]);
/** Less than this ($0.01 in USDC units) waiting at the vault's address isn't worth a network fee to pull in. */
export const SUI_SWEEP_MIN_UNITS = 10_000n;
/** The only vault calls the sponsor signs for the agent (AGENTS.md rule 3): it pays, and it can pause. */
export const SUI_AGENT_CALLS: readonly string[] = Object.freeze(["vault::pay", "vault::pay_order", "vault::freeze_payments"]);
/** Most pages of coins one sweep reads looking past dust for a real refund. */
export const SUI_SWEEP_MAX_PAGES = 5;
/**
 * The only command kinds the sponsor signs. MoveCall must target Bursr's
 * current vault package (never the original id, whose old code may still run); the coin commands only on the owner's own inputs (no command may
 * touch the gas coin). TransferObjects, Publish and Upgrade are never signed.
 */
export const SPONSORED_COMMAND_KINDS: readonly string[] = ["MoveCall", "SplitCoins", "MergeCoins", "MakeMoveVec"];

const READ_TIMEOUT_MS = 20_000;
const BUILD_TIMEOUT_MS = 30_000;
const EXECUTE_TIMEOUT_MS = 30_000;
const WAIT_TIMEOUT_MS = 60_000;

const clients = new Map<string, SuiGrpcClient>();

/** The gRPC client for this build's network (lib/sui-network.ts), one per network and URL. */
export function suiClient(): SuiGrpcClient {
  const { network, grpcUrl } = suiNetwork();
  const key = `${network}|${grpcUrl}`;
  let client = clients.get(key);
  if (!client) {
    client = new SuiGrpcClient({ network, baseUrl: grpcUrl });
    clients.set(key, client);
  }
  return client;
}

/** Bursr's sponsor account, from SUI_SPONSOR_SECRET (a `suiprivkey…` string). */
export function sponsorKeypair(): Ed25519Keypair {
  const secret = readEnv().SUI_SPONSOR_SECRET;
  if (!secret) throw new Error("Set SUI_SPONSOR_SECRET in .env: Bursr's Sui account that pays the network fees.");
  try {
    return Ed25519Keypair.fromSecretKey(secret);
  } catch {
    // Never echo the secret, even a broken one.
    throw new Error("SUI_SPONSOR_SECRET isn't a valid Sui Ed25519 key (it should start with suiprivkey).");
  }
}

interface ClientOption {
  client?: SuiGrpcClient;
}
/** What a caller of buildSponsored / buildAgentSponsored may choose: the network client and the sponsor key (tests inject both). Nothing that loosens the rules. */
interface SponsorOption extends ClientOption {
  sponsor?: Ed25519Keypair;
}
/** Internal only: never exported, so no caller can narrow, widen or skip the agent's rules. */
interface SponsorRules extends SponsorOption {
  /** Narrows the MoveCalls to these `module::function` names in Bursr's current package, on USDC only, and allows no other command. */
  onlyCalls?: readonly string[];
  /**
   * The business (a client limited to it) and pot whose daily limit, and the sponsor's ceiling, must cover the fee
   * limit; held until recordSponsorSpend. `exempt` (pausing payments only: callers force onlyCalls to freeze_payments)
   * checks and holds nothing, but its spend is still recorded through the returned hold.
   */
  feeBudget?: { db: PrismaClient; pot: FeePot; exempt?: "always" | "daily" };
}

async function withTimeout<T>(work: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`The Sui network took too long to ${what}.`)), ms);
  });
  try {
    return await Promise.race([work, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

const sameAddress = (a: string, b: string) => normalizeSuiAddress(a) === normalizeSuiAddress(b);

/** Bursr's vault package ids, current and first published (they differ after an upgrade): for type checks and reading aborts. Calls go to the current one only. */
function ourPackages(): Set<string> {
  const { packageId, originalPackageId } = suiNetwork();
  return new Set([normalizeSuiAddress(packageId), normalizeSuiAddress(originalPackageId)]);
}

// --- reading the vault -------------------------------------------------------

export interface SuiVaultState {
  id: string;
  balance: bigint;
  owners: string[];
  agent: string;
  perPaymentCap: bigint;
  weeklyCap: bigint;
  spentInWindow: bigint;
  windowStartMs: number;
  frozen: boolean;
  maxBalance: bigint;
  tzShifted: number;
  payees: string[];
  version: number;
  /** The id of the vault's standing-order table (readVaultOrders), when readable. */
  ordersTable: string | null;
  /** The id of the vault's table of used payment keys (vaultKeyUsed), when readable. */
  usedKeysTable: string | null;
}

/** A Bursr vault holding `coinType`: `<original package>::vault::Vault<coinType>`. Look-alikes from other packages, or holding another coin, are refused. */
async function getVaultObject(vaultId: string, client: SuiGrpcClient, coinType: string) {
  if (!isValidSuiObjectId(vaultId)) throw new Error("That isn't a Bursr wallet address.");
  let object;
  try {
    ({ object } = await client.getObject({
      objectId: vaultId,
      include: { json: true },
      signal: AbortSignal.timeout(READ_TIMEOUT_MS),
    }));
  } catch (err) {
    if (err instanceof ObjectError && (err.reason === "notFound" || err.reason === "deleted")) {
      throw new Error("Your Bursr wallet wasn't found on the network.", { cause: err });
    }
    throw new Error("Bursr couldn't read your wallet from the network. Try again in a moment.", { cause: err });
  }
  const expected = normalizeStructTag(`${suiNetwork().originalPackageId}::vault::Vault<${coinType}>`);
  let actual: string | null = null;
  try {
    actual = normalizeStructTag(object.type);
  } catch {
    // not a struct type at all
  }
  if (actual !== expected) throw new Error("That address isn't a Bursr wallet.");
  return object;
}

function u64(value: unknown, field: string): bigint {
  // gRPC gives u64 as a decimal string; Balance<T> as its value (or { value } on other APIs).
  if (value && typeof value === "object" && "value" in value) return u64((value as { value: unknown }).value, field);
  if (typeof value === "string" && /^\d+$/.test(value)) return BigInt(value);
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) return BigInt(value);
  throw new Error(`The vault's ${field} isn't a number Bursr can read.`);
}

function addressSet(value: unknown, field: string): string[] {
  // VecSet<address> is { contents: [...] }.
  const list = value && typeof value === "object" && "contents" in value ? (value as { contents: unknown }).contents : value;
  if (!Array.isArray(list) || !list.every((a) => typeof a === "string")) {
    throw new Error(`The vault's ${field} list isn't readable.`);
  }
  return list.map((a) => normalizeSuiAddress(a));
}

/**
 * The vault's state, read from the network. Only a real Bursr vault holding
 * `coinType` (USDC unless given; tests inject it) is accepted.
 */
export async function readVault(
  vaultId: string,
  { client = suiClient(), coinType = suiNetwork().usdcType }: ClientOption & { coinType?: string } = {},
): Promise<SuiVaultState> {
  const object = await getVaultObject(vaultId, client, coinType);
  const f = object.json;
  if (!f) throw new Error("Your Bursr wallet came back without its details. Try again in a moment.");
  if (typeof f.agent !== "string" || typeof f.frozen !== "boolean") throw new Error("The vault's fields aren't readable.");
  return {
    id: normalizeSuiAddress(object.objectId),
    balance: u64(f.balance, "balance"),
    owners: addressSet(f.owners, "owners"),
    agent: normalizeSuiAddress(f.agent),
    perPaymentCap: u64(f.per_payment_cap, "per_payment_cap"),
    weeklyCap: u64(f.weekly_cap, "weekly_cap"),
    spentInWindow: u64(f.spent_in_window, "spent_in_window"),
    windowStartMs: Number(u64(f.window_start_ms, "window_start_ms")),
    frozen: f.frozen,
    maxBalance: u64(f.max_balance, "max_balance"),
    tzShifted: Number(u64(f.tz_shifted_min, "tz_shifted_min")),
    payees: addressSet(f.payees, "payees"),
    version: Number(u64(f.version, "version")),
    ordersTable: tableId(f.orders),
    usedKeysTable: tableId(f.used_keys),
  };
}

function tableId(value: unknown): string | null {
  const id = value && typeof value === "object" && "id" in value ? (value as { id: unknown }).id : null;
  return typeof id === "string" && isValidSuiObjectId(id) ? normalizeSuiAddress(id) : null;
}

const StandingOrderBcs = bcs.struct("StandingOrder", {
  kind: bcs.u8(),
  max_amount: bcs.u64(),
  paid: bcs.bool(),
  last_period: bcs.u64(),
  paid_through_day: bcs.u64(),
});
const PersonKeyBcs = bcs.vector(bcs.u8());

/**
 * The vault's standing orders for these people (Bursr payee ids), read live
 * from its orders table (`Table<vector<u8>, StandingOrder>`): each record is a
 * dynamic field whose id is derived from the table id and the person key, so
 * all are read in one batch. A removed order shows max 0; a person who never
 * had one is left out.
 */
export async function readVaultOrders(
  ordersTable: string,
  personIds: string[],
  options: ClientOption = {},
): Promise<Record<string, { kind: number; max: bigint }>> {
  const records = await readVaultOrderRecords(ordersTable, personIds, options);
  return Object.fromEntries(Object.entries(records).map(([id, r]) => [id, { kind: r.kind, max: r.max }]));
}

/** A standing order as the vault keeps it (vault.move StandingOrder). */
export interface SuiOrderRecord {
  kind: number;
  max: bigint;
  /** A period was paid at least once (by the agent or an owner). */
  paid: boolean;
  /** The latest period paid (only moves up). */
  lastPeriod: number;
  /** The last local day of that period (days since 1970). */
  paidThroughDay: number;
}

/** readVaultOrders, with the whole record: whether a period was paid and which one was last (vault.move `order` / `order_paid_through_day`). */
export async function readVaultOrderRecords(
  ordersTable: string,
  personIds: string[],
  { client = suiClient() }: ClientOption = {},
): Promise<Record<string, SuiOrderRecord>> {
  if (personIds.length === 0) return {};
  if (!isValidSuiObjectId(ordersTable)) throw new Error("Bursr couldn't read your wallet's standing orders.");
  const keys = personIds.map((id) => PersonKeyBcs.serialize(Array.from(new TextEncoder().encode(id))).toBytes());
  const ids = keys.map((k) => deriveDynamicFieldID(ordersTable, "vector<u8>", k));
  let objects;
  try {
    ({ objects } = await client.getObjects({ objectIds: ids, include: { content: true }, signal: AbortSignal.timeout(READ_TIMEOUT_MS) }));
  } catch (err) {
    throw new Error("Bursr couldn't read your wallet's standing orders. Try again in a moment.", { cause: err });
  }
  const out: Record<string, SuiOrderRecord> = {};
  for (let i = 0; i < personIds.length; i++) {
    const o = objects[i];
    if (o instanceof ObjectError && (o.reason === "notFound" || o.reason === "deleted")) continue;
    if (!o || o instanceof Error) throw new Error("Bursr couldn't read your wallet's standing orders. Try again in a moment.", { cause: o });
    // Field<vector<u8>, StandingOrder>: the field's UID, then the key, then the order.
    const content = await o.content;
    const order = StandingOrderBcs.parse(content.slice(32 + keys[i].length));
    out[personIds[i]] = {
      kind: order.kind,
      max: BigInt(order.max_amount),
      paid: order.paid,
      lastPeriod: Number(order.last_period),
      paidThroughDay: Number(order.paid_through_day),
    };
  }
  return out;
}

/**
 * Whether a payment already used this key (vault.move `used_keys`, the same
 * record `key_used` reads): its entry is a dynamic field of the table, so one
 * read. Throws when the answer isn't clear: an unreadable answer is never
 * "not used".
 */
export async function vaultKeyUsed(usedKeysTable: string, key: Uint8Array, { client = suiClient() }: ClientOption = {}): Promise<boolean> {
  const unclear = (cause?: unknown) => new Error("Bursr couldn't check your wallet's payment records just now.", { cause });
  if (!isValidSuiObjectId(usedKeysTable)) throw unclear();
  const id = deriveDynamicFieldID(usedKeysTable, "vector<u8>", PersonKeyBcs.serialize(Array.from(key)).toBytes());
  let objects;
  try {
    ({ objects } = await client.getObjects({ objectIds: [id], signal: AbortSignal.timeout(READ_TIMEOUT_MS) }));
  } catch (err) {
    throw unclear(err);
  }
  const o = objects[0];
  // The vault never removes a used key, so only "not found" means it was never used.
  if (o instanceof ObjectError && o.reason === "notFound") return false;
  if (!o || o instanceof Error) throw unclear(o);
  return true;
}

const OUT_OF_GAS = /insufficient\s*gas|gas budget|out of gas/i;

/** Why a simulation failed, in the owner's words: the vault's refusal, too big for one approval's fee, or not accepted. Always throws. */
function simulationRefused(result: AnyResult & { $kind: "FailedTransaction" }, ceiling: bigint): never {
  const failed = result.FailedTransaction;
  refusedFor(failed.status.success ? null : failed.status.error, failed.digest, ceiling);
}

/**
 * `ceiling`: the fee limit the simulation ran with, when running out of gas means the change costs more than Bursr
 * pays for one transaction (SuiFeeTooHigh); null when it ran with Bursr's own estimate, where running out of gas only
 * means the network turned it down (the plain "wouldn't accept").
 */
function refusedFor(error: SuiClientTypes.ExecutionError | null, digest: string, ceiling: bigint | null, detail?: string): never {
  const abort = error ? vaultAbort(error) : null;
  if (abort) {
    const refusal = refusalForSuiVaultError(abort.code);
    throw new SuiVaultRefusal(abort.code, abort.module, refusal.retry, digest, refusal.reason);
  }
  if (fundsShort(error)) throw new SuiFundsShort(digest);
  const name = error && error.$kind !== "Unknown" ? JSON.stringify(error) : "";
  if (ceiling !== null && OUT_OF_GAS.test(`${error?.message ?? ""} ${name}`)) throw new SuiFeeTooHigh(ceiling);
  throw new Error("The network wouldn't accept this change. Nothing was sent.", { cause: new Error(error?.message ?? detail ?? "unknown error") });
}

/**
 * tx.build, reading a failure the way simulationRefused does. The gRPC client simulates while it builds (its resolver
 * has the network fill the transaction in) and throws the SDK's SimulationError when it would fail, so a vault refusal
 * (a week already paid, not enough money, a key already used) surfaces here, before Bursr's own simulation: read the
 * same way, it is a SuiVaultRefusal, never "couldn't reach the network". Anything else is thrown as it was. Seen live
 * on testnet (M4 Task 7): without this, the vault's code 14 reached the agent as a network error.
 */
async function buildReading(tx: Transaction, client: SuiGrpcClient, what: string, ceiling: bigint | null): Promise<Uint8Array> {
  try {
    return await withTimeout(tx.build({ client }), BUILD_TIMEOUT_MS, what);
  } catch (err) {
    // The SDK throws SimulationError for two things (grpc/core.mjs): the simulate call itself failing, with that
    // Error as its cause (a transport failure: thrown as it was, so it stays "not sent, try again"); or the simulation
    // running and failing, with the parsed executionError when there is one, and no Error cause. The second is the
    // network turning the transaction down. No digest: there was no transaction yet to name.
    if (err instanceof SimulationError && (err.executionError || !(err.cause instanceof Error))) refusedFor(err.executionError ?? null, "", ceiling, err.message);
    throw err;
  }
}

/**
 * Whether the network has a transaction: "notFound" only when it says so
 * outright (TransactionError notFound); "found" when it returns it; "unknown"
 * for any other error. One call, no waiting.
 */
export async function transactionNotFound(digest: string, { client = suiClient() }: ClientOption = {}): Promise<"notFound" | "found" | "unknown"> {
  try {
    await client.getTransaction({ digest, signal: AbortSignal.timeout(READ_TIMEOUT_MS) });
    return "found";
  } catch (err) {
    return err instanceof TransactionError && err.reason === "notFound" ? "notFound" : "unknown";
  }
}

export interface SuiTxStatus {
  state: "done" | "failed" | "pending";
  /** The vault's abort code (sui-vault.ts refusalForSuiVaultError), only when the failure was a Move abort from Bursr's package. */
  abortCode?: number;
  module?: SuiAbortModule;
  /** Failed because it never ran: past its last valid epoch and the network has no such transaction. */
  neverHappened?: true;
}

/**
 * One non-blocking read of a transaction by digest, for polling a payment's
 * outcome (lib/agent-account/sui.ts): never waits for it to settle, unlike
 * checkOutcome, which the owner's submit path uses right after executing.
 * Not found yet counts as pending, unless `maxEpoch` (the transaction's last
 * valid epoch, maxEpochOf) is given and the network is past it: then it can
 * never run, and it is "failed" with `neverHappened`. Any other read error throws.
 */
export async function transactionStatus(
  digest: string,
  { client = suiClient(), maxEpoch }: ClientOption & { maxEpoch?: string | bigint | null } = {},
): Promise<SuiTxStatus> {
  // What another network says about this digest means nothing here (a "not found" could read as "never ran").
  await verifySuiChain(client);
  try {
    const result = await client.getTransaction({ digest, signal: AbortSignal.timeout(READ_TIMEOUT_MS) });
    if (result.$kind !== "FailedTransaction") return { state: "done" };
    const failed = result.FailedTransaction;
    const error = failed.status.success ? null : failed.status.error;
    const abort = error ? vaultAbort(error) : null;
    return abort ? { state: "failed", abortCode: abort.code, module: abort.module } : { state: "failed" };
  } catch (err) {
    if (!(err instanceof TransactionError && err.reason === "notFound")) throw err;
    // The epoch first, then not-found read again after it: a transaction that landed in between is never called failed.
    return (await neverHappened(digest, maxEpoch, { client })) ? { state: "failed", neverHappened: true } : { state: "pending" };
  }
}

/** True only when the network's epoch is known and later than `maxEpoch`. */
async function pastEpoch(maxEpoch: string | bigint | null | undefined, client: SuiGrpcClient): Promise<boolean> {
  if (maxEpoch == null || !/^\d+$/.test(String(maxEpoch))) return false;
  try {
    return (await currentEpoch({ client })) > BigInt(maxEpoch);
  } catch {
    return false;
  }
}

/**
 * True only when the network is past a transaction's last valid epoch (so it
 * can never run from now on) and says outright it has no such transaction.
 * Any doubt (no expiry, an error, or it has it) is false: keep waiting.
 */
export async function neverHappened(
  digest: string,
  maxEpoch: string | bigint | null | undefined,
  { client = suiClient() }: ClientOption = {},
): Promise<boolean> {
  // Only this build's network can say a transaction never ran; any doubt about the node is "keep waiting".
  try {
    await verifySuiChain(client);
  } catch {
    return false;
  }
  if (!(await pastEpoch(maxEpoch, client))) return false;
  return (await transactionNotFound(digest, { client })) === "notFound";
}

/** The last epoch built transaction bytes can run in (their ValidDuring expiry), if they have one. */
export function maxEpochOf(bytes: Uint8Array): string | null {
  const exp = Transaction.from(bytes).getData().expiration;
  if (exp?.$kind === "ValidDuring" && exp.ValidDuring.maxEpoch != null) return String(exp.ValidDuring.maxEpoch);
  // What the SDK builds now for a transaction paying gas from an address balance (seen on testnet, 9 Dec 2026).
  if (exp?.$kind === "Validity" && exp.Validity.maxEpoch != null) return String(exp.Validity.maxEpoch);
  if (exp?.$kind === "Epoch") return String(exp.Epoch);
  return null;
}

/** The network's current epoch (a setup that expired in an earlier epoch can never run). */
export async function currentEpoch({ client = suiClient() }: ClientOption = {}): Promise<bigint> {
  await verifySuiChain(client);
  const { systemState } = await withTimeout(client.getCurrentSystemState(), READ_TIMEOUT_MS, "say what epoch it is");
  return BigInt(systemState.epoch);
}

// --- sponsored transactions ----------------------------------------------------

export interface SuiSponsored {
  /** The full transaction bytes: the owner's passkey signs these, unchanged. */
  bytes: Uint8Array;
  /** Bursr's signature over exactly `bytes`. */
  sponsorSignature: string;
  digest: string;
  /** The fee limit signed (MIST): the most this transaction can cost the sponsor. */
  gasBudget: bigint;
  /** The business's allowance (and the sponsor's ceiling) held for this one, until recordSponsorSpend (or release, if it is never sent). */
  hold?: SuiFeeHold;
}

function touchesGasCoin(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(touchesGasCoin);
  if (value && typeof value === "object") {
    const obj = value as Record<string, unknown>;
    if (obj.$kind === "GasCoin" || "GasCoin" in obj) return true;
    return Object.values(obj).some(touchesGasCoin);
  }
  return false;
}

type BuiltData = ReturnType<Transaction["getData"]>;

/**
 * What the sponsor checks in the built transaction before it signs. `onlyCalls`
 * narrows the MoveCalls further to `module::function` names. Whatever a caller
 * passes, a transaction the sponsor itself sends may only be a sweep: every
 * command a call in SUI_SWEEP_CALLS on USDC. Exported for its tests only.
 */
export function checkBeforeSigning(data: BuiltData, sender: string, sponsorAddress: string, onlyCalls?: readonly string[]) {
  const refuse = (why: string): never => {
    // Plain words reach the owner; why goes in `cause`, for the logs.
    throw new Error("Bursr can't approve this change.", { cause: new Error(`Bursr won't pay the fee for this transaction: ${why}`) });
  };
  if (!data.sender || !sameAddress(data.sender, sender)) refuse("it has the wrong sender.");
  if (!data.gasData.owner || !sameAddress(data.gasData.owner, sponsorAddress)) refuse("it isn't paid by Bursr's sponsor.");
  if (data.gasData.payment?.length !== 0) refuse("it pays its fee with coins, not Bursr's balance.");
  if (!/^\d+$/.test(String(data.gasData.budget ?? "")) || BigInt(data.gasData.budget!) > maxSponsoredGas()) {
    refuse("its fee limit is too high.");
  }

  const senderIsSponsor = sameAddress(sender, sponsorAddress);
  for (const input of data.inputs) {
    if (input.$kind !== "FundsWithdrawal") continue;
    // Only the sender's own balance, and never the sponsor's (directly, or as the sender of a sweep).
    if (input.FundsWithdrawal.withdrawFrom.$kind !== "Sender" || senderIsSponsor) {
      refuse("it would withdraw money from the sponsor's balance or someone else's.");
    }
  }

  const current = normalizeSuiAddress(suiNetwork().packageId);
  for (const command of data.commands) {
    // Bound here, not by the caller: with the sponsor as sender, only a sweep, never anything that moves money out.
    if (senderIsSponsor) {
      const call = command.$kind === "MoveCall" ? command.MoveCall : null;
      if (!call || !SUI_SWEEP_CALLS.includes(`${call.module}::${call.function}`) || !onlyUsdc(call.typeArguments)) refuse("Bursr's sponsor only sends sweeps.");
    }
    if (!SPONSORED_COMMAND_KINDS.includes(command.$kind)) refuse(`it has a ${command.$kind} command.`);
    if (touchesGasCoin(command)) refuse("it uses the gas coin, which pays the fee.");
    if (command.$kind === "MoveCall") {
      const call = command.MoveCall;
      if (normalizeSuiAddress(call.package) !== current) refuse("it calls a package that isn't Bursr's current vault.");
      if (onlyCalls && !onlyCalls.includes(`${call.module}::${call.function}`)) refuse(`it calls ${call.module}::${call.function}.`);
      if (onlyCalls && !onlyUsdc(call.typeArguments)) refuse(`it calls ${call.module}::${call.function} with a coin type that isn't USDC.`);
    } else if (onlyCalls) {
      refuse(`it has a ${command.$kind} command.`);
    }
  }
}

/** Exactly one type argument, and it is this network's USDC. */
function onlyUsdc(typeArguments: readonly string[]): boolean {
  if (typeArguments.length !== 1) return false;
  try {
    return normalizeStructTag(typeArguments[0]) === normalizeStructTag(suiNetwork().usdcType);
  } catch {
    return false;
  }
}

async function buildAndSponsor(
  tx: Transaction,
  sender: string,
  { client = suiClient(), sponsor = sponsorKeypair(), onlyCalls, feeBudget }: SponsorRules,
): Promise<SuiSponsored> {
  if (!isValidSuiAddress(sender)) throw new Error("That sender isn't a Sui address.");
  // Nothing is built or signed until the node proves it is this build's network (owner, agent and sweep alike).
  await verifySuiChain(client);
  const sponsorAddress = sponsor.toSuiAddress();
  tx.setSender(normalizeSuiAddress(sender));
  tx.setGasOwner(sponsorAddress);
  tx.setGasPayment([]); // pay from the sponsor's SUI address balance, no gas coins
  const ceiling = maxSponsoredGas();
  tx.setGasBudget(ceiling);
  const draft = await buildReading(tx, client, "prepare the transaction", ceiling);

  // What it would cost: simulate (a stand-in gas coin, so the sponsor's balance doesn't limit the estimate), then +30%.
  const simulated = await withTimeout(
    client.core.simulateTransaction({ transaction: draft, include: { effects: true }, doGasSelection: false } as never),
    BUILD_TIMEOUT_MS,
    "work out the network fee",
  );
  if (simulated.$kind === "FailedTransaction") simulationRefused(simulated as unknown as AnyResult & { $kind: "FailedTransaction" }, ceiling);
  const used = (simulated as { Transaction: { effects?: { gasUsed?: SuiClientTypes.GasCostSummary } } }).Transaction.effects?.gasUsed;
  if (!used || !/^\d+$/.test(used.computationCost) || !/^\d+$/.test(used.storageCost)) throw new Error("Bursr couldn't work out the network fee. Try again in a moment.");
  const estimate = ((BigInt(used.computationCost) + BigInt(used.storageCost)) * GAS_MARGIN_TENTHS + 9n) / 10n;
  if (estimate > ceiling) throw new SuiFeeTooHigh(estimate);
  tx.setGasBudget(estimate);
  // Built with Bursr's estimate, not the ceiling: running out of gas here isn't "costs more than Bursr pays".
  const bytes = await buildReading(tx, client, "prepare the transaction", null);

  // Check what is about to be signed, after the network filled in the rest.
  checkBeforeSigning(Transaction.from(bytes).getData(), sender, sponsorAddress, onlyCalls);

  // The fee comes out of the business's daily allowance for this pot and the sponsor's ceiling: held now, so two
  // transactions can't both take the last of it. Pausing payments is exempt (nothing held, its spend still recorded).
  if (feeBudget?.exempt && !(onlyCalls?.length === 1 && onlyCalls[0] === FREEZE_CALL)) throw new Error("Only pausing payments is exempt from the fee allowance.");
  const hold = !feeBudget
    ? undefined
    : feeBudget.exempt === "always"
      ? await exemptHold(feeBudget.db, feeBudget.pot, new Date())
      : feeBudget.exempt === "daily"
        ? await dailyExemptHold(feeBudget.db, feeBudget.pot, estimate, new Date())
        : await budgetCheck(feeBudget.db, feeBudget.pot, estimate, new Date());
  try {
    const { signature } = await sponsor.signTransaction(bytes);
    const digest = await Transaction.from(bytes).getDigest();
    return hold ? { bytes, sponsorSignature: signature, digest, gasBudget: estimate, hold } : { bytes, sponsorSignature: signature, digest, gasBudget: estimate };
  } catch (err) {
    hold?.release();
    throw err;
  }
}

/** The sponsor key, refusing a sender that is the sponsor itself. */
function sponsorFor(sender: string, options: SponsorOption): Ed25519Keypair {
  if (!isValidSuiAddress(sender)) throw new Error("That sender isn't a Sui address.");
  const sponsor = options.sponsor ?? sponsorKeypair();
  if (sameAddress(sender, sponsor.toSuiAddress())) {
    throw new Error("Bursr can't approve this change.", { cause: new Error("Bursr's sponsor account can't be the sender of a sponsored transaction.") });
  }
  return sponsor;
}

/** The one call a fee-exempt transaction may make: pausing payments. */
const FREEZE_CALL = "vault::freeze_payments";

/**
 * Owner senders only. Agent senders must use buildAgentSponsored.
 *
 * Build an owner transaction sponsored by Bursr: sender = owner, gas owner =
 * sponsor, gas from the sponsor's address balance. Returns the bytes for the
 * passkey to sign and the sponsor's signature over exactly those bytes, and
 * the hold on `db`'s business's own daily allowance for owner approvals
 * (SUI_DAILY_OWNER_FEE_BUDGET) and on the sponsor's ceiling: the caller
 * records what sending cost with recordSponsorSpend(db, sponsorChargeOf(...),
 * { hold }), or releases it if it never sends. Refuses (SuiFeeBudgetUsedUp,
 * SuiSponsorBusy) past either. Refuses a transaction whose sender is the
 * sponsor, or that does anything but call Bursr's vault package (see
 * checkBeforeSigning). Only `client` and `sponsor` are read from `options`.
 */
export async function buildSponsored(tx: Transaction, sender: string, db: PrismaClient, options: SponsorOption = {}): Promise<SuiSponsored & { hold: SuiFeeHold }> {
  const sponsor = sponsorFor(sender, options);
  return withHold(await buildAndSponsor(tx, sender, { client: options.client, sponsor, feeBudget: { db, pot: "owner" } }));
}

/**
 * The owner pausing payments: only vault::freeze_payments on USDC, never refused for the owner's allowance (a safety
 * action). The first SUI_FREEZES_EXEMPT_A_DAY of a business's (UTC) day skip the sponsor's ceiling too; after them a
 * pause is held against the ceiling like any approval (SuiSponsorBusy past it), so pausing can't drain the sponsor.
 * What it cost still counts in the owner's pot when recorded with its hold. (lib/sui-owner.ts refuses a pause of a
 * wallet already paused.)
 */
export async function buildOwnerFreezeSponsored(tx: Transaction, sender: string, db: PrismaClient, options: SponsorOption = {}): Promise<SuiSponsored & { hold: SuiFeeHold }> {
  const sponsor = sponsorFor(sender, options);
  return withHold(await buildAndSponsor(tx, sender, { client: options.client, sponsor, onlyCalls: [FREEZE_CALL], feeBudget: { db, pot: "owner", exempt: "daily" } }));
}

function withHold(built: SuiSponsored): SuiSponsored & { hold: SuiFeeHold } {
  const { hold } = built;
  if (!hold) throw new Error("Bursr can't approve this change.", { cause: new Error("The fee allowance wasn't held.") });
  return { ...built, hold };
}

/**
 * The agent's one door to Bursr's sponsor: always only SUI_AGENT_CALLS on
 * USDC in the current package (no other command), and always within `db`'s
 * business's daily fee allowance, checked and held before the sponsor signs
 * (SuiFeeBudgetUsedUp when it's used up). The caller records what sending
 * cost with recordSponsorSpend(db, sponsorChargeOf(...), { hold }), or
 * releases the hold if it never sends. Only `client` and `sponsor` are read
 * from `options`.
 */
export async function buildAgentSponsored(
  tx: Transaction,
  agentAddress: string,
  db: PrismaClient,
  options: SponsorOption = {},
): Promise<SuiSponsored & { hold: SuiFeeHold }> {
  const sponsor = sponsorFor(agentAddress, options);
  return withHold(await buildAndSponsor(tx, agentAddress, { client: options.client, sponsor, onlyCalls: SUI_AGENT_CALLS, feeBudget: { db, pot: "fees" } }));
}

/**
 * The agent's emergency stop: only vault::freeze_payments on USDC, never refused for its allowance or the sponsor's
 * ceiling (a safety action); what it cost still counts in the agent's pot when recorded with its hold. It can't repeat
 * for nothing: lib/agent-account/sui.ts freezePayments refuses a wallet already paused before building.
 */
export async function buildAgentFreezeSponsored(
  tx: Transaction,
  agentAddress: string,
  db: PrismaClient,
  options: SponsorOption = {},
): Promise<SuiSponsored & { hold: SuiFeeHold }> {
  const sponsor = sponsorFor(agentAddress, options);
  return withHold(await buildAndSponsor(tx, agentAddress, { client: options.client, sponsor, onlyCalls: [FREEZE_CALL], feeBudget: { db, pot: "fees", exempt: "always" } }));
}

/**
 * What the network would say to `tx` sent by `sender` with Bursr's sponsor
 * paying the fee, without anyone signing or sending it (the agent account's
 * preview). Throws SuiVaultRefusal when the vault would refuse, SuiFeeTooHigh,
 * or a plain error; returns when it would go through. Charges no allowance.
 */
export async function simulateSponsored(tx: Transaction, sender: string, options: SponsorOption = {}): Promise<void> {
  const sponsor = sponsorFor(sender, options);
  const client = options.client ?? suiClient();
  tx.setSender(normalizeSuiAddress(sender));
  tx.setGasOwner(sponsor.toSuiAddress());
  tx.setGasPayment([]);
  const ceiling = maxSponsoredGas();
  tx.setGasBudget(ceiling);
  const bytes = await buildReading(tx, client, "prepare the transaction", ceiling);
  const simulated = await withTimeout(
    client.core.simulateTransaction({ transaction: bytes, include: { effects: true }, doGasSelection: false } as never),
    BUILD_TIMEOUT_MS,
    "check the payment",
  );
  if (simulated.$kind === "FailedTransaction") simulationRefused(simulated as unknown as AnyResult & { $kind: "FailedTransaction" }, ceiling);
}

// --- executing ------------------------------------------------------------------

export interface SuiExecuted {
  digest: string;
  /** Objects the transaction created, with their Move type when known. */
  created: { objectId: string; type: string | null }[];
  events: { type: string; json: Record<string, unknown> | null }[];
  /** The network fee the sponsor paid (MIST): computation + storage - rebate, never below 0. null when the network left it out. */
  gasUsed: bigint | null;
}

/** The vault said no: `message` is plain words for the owner, `code` the vault's error number. */
export class SuiVaultRefusal extends Error {
  constructor(
    readonly code: number,
    readonly module: SuiAbortModule,
    readonly retry: boolean,
    readonly digest: string,
    reason: string,
    /** Only when it ran on the network (not a simulation): the fee it still burned, or null if the network left it out. */
    readonly gasUsed?: bigint | null,
  ) {
    super(reason);
    this.name = "SuiVaultRefusal";
  }
}

/** The net fee in a transaction's effects (MIST), or null when it isn't there or isn't readable. */
function netGas(effects: { gasUsed?: SuiClientTypes.GasCostSummary } | null | undefined): bigint | null {
  const g = effects?.gasUsed;
  const whole = (v: unknown) => typeof v === "string" && /^\d+$/.test(v);
  if (!g || !whole(g.computationCost) || !whole(g.storageCost) || !whole(g.storageRebate)) return null;
  const net = BigInt(g.computationCost) + BigInt(g.storageCost) - BigInt(g.storageRebate);
  return net > 0n ? net : 0n;
}

const VAULT_MODULES = new Set<string>(["vault", "periods"]);

function vaultAbort(error: SuiClientTypes.ExecutionError): { code: number; module: SuiAbortModule } | null {
  // gRPC returns the abort structured; its message ("MoveAbort in 1st command, abort code: 8, in '0x…::vault::…'")
  // isn't one of the shapes suiAbortCode reads, so read the structured fields, and only from Bursr's package.
  if (error.$kind === "MoveAbort" && error.MoveAbort) {
    const { location, abortCode } = error.MoveAbort;
    const code = Number(abortCode);
    const ours = location?.package ? ourPackages().has(normalizeSuiAddress(location.package)) : false;
    if (ours && location?.module && VAULT_MODULES.has(location.module) && Number.isSafeInteger(code)) {
      return { code, module: location.module as SuiAbortModule };
    }
    return null;
  }
  return suiAbortCode(error.message);
}

/**
 * Less money was settled in an address balance than a withdrawal from it asked for: someone pulled it in first, or a
 * deposit hasn't settled yet (send_funds settles at checkpoint boundaries). The sweep (vault::receive_funds) catches it,
 * reads the balance again and tries once more; anywhere else its neutral words reach the owner.
 */
export class SuiFundsShort extends Error {
  constructor(
    readonly digest: string,
    /** Only when it ran on the network (not a simulation): the fee it still burned, or null if the network left it out. */
    readonly gasUsed?: bigint | null,
  ) {
    super("The network couldn't take that money yet. Try again shortly.");
    this.name = "SuiFundsShort";
  }
}

const FRAMEWORK_PACKAGE = normalizeSuiAddress("0x2");
/** sui::funds_accumulator's abort when a withdrawal asks for more than is settled (Sui v1.84.1, #28290). */
const FUNDS_SHORT_CODE = 5;

/**
 * Whether a failure is a withdrawal from an address balance asking for more than is settled: a MoveAbort with code 5
 * located in the Sui framework's own funds_accumulator module (0x2), never Bursr's vault (whose code 5 is
 * EAlreadyPaid) nor a module of that name in any other package; or the network's own check for it
 * (INSUFFICIENT_FUNDS_FOR_WITHDRAW), which the SDK passes on as Unknown with only its description. The structured
 * MoveAbort is what testnet returned (9 Dec 2026); the description match is the fallback.
 */
function fundsShort(error: SuiClientTypes.ExecutionError | null): boolean {
  if (!error) return false;
  if (error.$kind === "MoveAbort") {
    const location = error.MoveAbort?.location;
    if (!location?.package || location.module !== "funds_accumulator") return false;
    let pkg: string;
    try {
      pkg = normalizeSuiAddress(location.package);
    } catch {
      return false;
    }
    return pkg === FRAMEWORK_PACKAGE && Number(error.MoveAbort.abortCode) === FUNDS_SHORT_CODE;
  }
  return error.$kind === "Unknown" && /insufficient\s+(funds|balance)\s+for\s+(transaction\s+)?withdraw/i.test(error.message ?? "");
}

const EXECUTE_INCLUDE = { effects: true, events: true, objectTypes: true } as const;

/**
 * Sent, or maybe sent, but not confirmed either way: a timeout or a dropped
 * connection. Never tell the owner it failed; call checkOutcome(digest) later.
 */
export class SuiOutcomeUnknown extends Error {
  constructor(
    readonly digest: string,
    options?: { cause?: unknown },
  ) {
    super("We couldn't confirm the payment yet. It may still go through; we'll check again.", options);
    this.name = "SuiOutcomeUnknown";
  }
}

/**
 * Whether an executeTransaction throw is the network turning the transaction
 * down as invalid, so it can't run. The gRPC transport throws an RpcError
 * (@protobuf-ts/runtime-rpc, read by shape as grpc/transport.ts does) whose
 * `code` is the gRPC status name. Only INVALID_ARGUMENT is taken as a sure
 * rejection; timeouts (DEADLINE_EXCEEDED, TimeoutError), CANCELLED,
 * UNAVAILABLE, INTERNAL, UNKNOWN and plain fetch errors leave the outcome unknown.
 */
export function isRejection(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const e = err as { name?: unknown; code?: unknown };
  return e.name === "RpcError" && e.code === "INVALID_ARGUMENT";
}

type AnyResult = SuiClientTypes.TransactionResult<typeof EXECUTE_INCLUDE>;

/** What a finished transaction did, or the vault's refusal, or the network's. */
function outcome(result: AnyResult): SuiExecuted {
  if (result.$kind === "FailedTransaction") {
    const failed = result.FailedTransaction;
    const error = failed.status.success ? null : failed.status.error;
    const abort = error ? vaultAbort(error) : null;
    // It ran, so the sponsor still paid its fee.
    const gasUsed = netGas(failed.effects);
    if (abort) {
      const refusal = refusalForSuiVaultError(abort.code);
      throw new SuiVaultRefusal(abort.code, abort.module, refusal.retry, failed.digest, refusal.reason, gasUsed);
    }
    if (fundsShort(error)) throw new SuiFundsShort(failed.digest, gasUsed);
    throw Object.assign(
      new Error("The network turned this down.", { cause: new Error(`${failed.digest}: ${error?.message ?? "unknown error"}`) }),
      { gasUsed },
    );
  }
  const tx = result.Transaction;
  const types = tx.objectTypes ?? {};
  return {
    digest: tx.digest,
    created: (tx.effects?.changedObjects ?? [])
      .filter((o) => o.idOperation === "Created")
      .map((o) => ({ objectId: o.objectId, type: types[o.objectId] ?? null })),
    events: (tx.events ?? []).map((e) => ({ type: e.eventType, json: e.json })),
    gasUsed: netGas(tx.effects),
  };
}

/** The fee limit in built transaction bytes (the most they can cost), or the ceiling if they can't be read. */
function gasBudgetOf(bytes: Uint8Array): bigint {
  try {
    const budget = Transaction.from(bytes).getData().gasData.budget;
    if (budget != null && /^\d+$/.test(String(budget))) return BigInt(budget);
  } catch {
    // not readable: assume the most Bursr ever pays
  }
  return maxSponsoredGas();
}

/**
 * What sending `bytes` cost the sponsor, from what the send returned or threw:
 * the fee it burned when the network reported it (success or failure); the
 * fee limit (the most it can cost) when it ran but the fee wasn't reported,
 * or the outcome is unknown; nothing when the network turned it away unrun.
 */
export function sponsorChargeOf(result: unknown, bytes: Uint8Array): bigint {
  if (result instanceof SuiOutcomeUnknown) return gasBudgetOf(bytes);
  if (result && typeof result === "object" && "gasUsed" in result) {
    const used = (result as { gasUsed: unknown }).gasUsed;
    if (typeof used === "bigint") return used;
    if (used === null) return gasBudgetOf(bytes);
  }
  return 0n;
}

/** Execute with every signer's signature (owner and sponsor for a sponsored transaction), then wait for it to settle. */
export async function executeSigned(
  bytes: Uint8Array,
  signatures: string[],
  { client = suiClient() }: ClientOption = {},
): Promise<SuiExecuted> {
  if (signatures.length === 0) throw new Error("Bursr can't send this without your approval.");
  // Never sent to a node that isn't this build's network (lib/sui-network.ts verifySuiChain; remembered once passed).
  await verifySuiChain(client);
  let result;
  try {
    result = await client.executeTransaction({
      transaction: bytes,
      signatures,
      include: EXECUTE_INCLUDE,
      signal: AbortSignal.timeout(EXECUTE_TIMEOUT_MS),
    });
  } catch (err) {
    if (isRejection(err)) throw new Error("The network turned this down. Nothing changed.", { cause: err });
    // The digest is the hash of the signed bytes (what Transaction.from(bytes).getDigest() gives), without re-parsing them.
    throw new SuiOutcomeUnknown(TransactionDataBuilder.getDigestFromBytes(bytes), { cause: err });
  }

  if (result.$kind === "FailedTransaction") return outcome(result);
  return checkOutcome(result.Transaction.digest, { client }, result);
}

/**
 * Wait for a transaction by digest and say what it did: after SuiOutcomeUnknown,
 * or right after executing. Throws SuiVaultRefusal or a plain error if it
 * failed, and SuiOutcomeUnknown again if the network still can't confirm it.
 */
export async function checkOutcome(
  digest: string,
  { client = suiClient() }: ClientOption = {},
  executed?: AnyResult,
): Promise<SuiExecuted> {
  let settled: AnyResult;
  try {
    settled = await client.waitForTransaction({ digest, include: EXECUTE_INCLUDE, timeout: WAIT_TIMEOUT_MS });
  } catch (err) {
    throw new SuiOutcomeUnknown(digest, { cause: err });
  }
  // Prefer the settled copy; fall back to what execution returned if the node left fields out.
  if (settled.$kind === "Transaction" && executed?.$kind === "Transaction" && !settled.Transaction.effects) {
    return outcome(executed);
  }
  return outcome(settled);
}

// --- pulling in USDC sent to the vault's address ---------------------------------

interface SweepOption extends SponsorOption {
  /**
   * The vault's business (a client limited to it): the sweep's fee comes out of its own daily limit (never the agent's
   * allowance) and Bursr's ceiling. Required: no sweep is sponsored outside the allowances.
   */
  db: PrismaClient;
}

export interface SuiSweep {
  /** Coins pulled in with vault::receive_refund. */
  swept: number;
  /** Everything pulled in: the coins plus `fromBalance`. */
  amount: bigint;
  /** More coins are waiting than one sweep takes. */
  more: boolean;
  /** Pulled in from the vault's address balance with vault::receive_funds (0 when none was). */
  fromBalance: bigint;
  /**
   * What was pulled in, one entry per coin and one for the address balance (6-decimal units), for matching a refund to
   * the payment it returns (lib/sui-linq-unclear.ts). Present only when something was pulled in.
   */
  arrivals?: bigint[];
  /** Less than SUI_SWEEP_MIN_UNITS was waiting, so nothing was pulled in (not worth a network fee). */
  skippedDust?: true;
  /** The sweep's own daily fee limit (SUI_DAILY_SWEEP_BUDGET) is used up: nothing was pulled in today. */
  skippedBudget?: true;
  /** The address balance had less settled than it read, twice (pulled in by someone else, or not settled yet): nothing was pulled in this run. */
  notSettled?: true;
}

const sweeps = new Map<string, Promise<SuiSweep>>();
const U64_MAX = 2n ** 64n - 1n;

/**
 * Pulls in USDC sent to the vault's id: vault::receive_refund for every
 * Coin<USDC> there, and vault::receive_funds for USDC in the vault's address
 * balance (`balance::send_funds`, how NEAR Intents and gasless sends pay).
 * Anyone may call both; they only add money. Bursr is sender and gas owner
 * here, paying the fee from the sweep's own daily limit. Up to
 * SUI_SWEEP_MAX_COINS receives per run, in one transaction. One sweep per
 * vault at a time in this process: a second call joins the one running.
 */
export function sweepIntoVault(vaultId: string, options: SweepOption): Promise<SuiSweep> {
  if (!isValidSuiObjectId(vaultId)) return Promise.reject(new Error("That isn't a Bursr wallet address."));
  const key = normalizeSuiAddress(vaultId);
  const running = sweeps.get(key);
  if (running) return running;
  const sweep = sweepOnce(vaultId, options).finally(() => sweeps.delete(key));
  sweeps.set(key, sweep);
  return sweep;
}

async function sweepOnce(vaultId: string, options: SweepOption): Promise<SuiSweep> {
  try {
    return await sweepTry(vaultId, options);
  } catch (err) {
    if (!(err instanceof SuiFundsShort)) throw err;
  }
  // The address balance held less than it read (someone pulled it in first, or a deposit hadn't settled): read
  // everything again and try once more, with the sweep's own limit still in force. If that fails the same way, the
  // money waits for the next run; it isn't an error.
  try {
    return await sweepTry(vaultId, options);
  } catch (err) {
    if (err instanceof SuiFundsShort) return { swept: 0, amount: 0n, more: false, fromBalance: 0n, notSettled: true };
    throw err;
  }
}

async function sweepTry(vaultId: string, options: SweepOption): Promise<SuiSweep> {
  const client = options.client ?? suiClient();
  const { packageId, usdcType } = suiNetwork();
  const nothing = { swept: 0, amount: 0n, more: false, fromBalance: 0n };

  // Read pages until the coins add up to the minimum (so dust in front can't hide a refund), at most SUI_SWEEP_MAX_PAGES.
  // listCoins is listOwnedObjects filtered to 0x2::coin::Coin<usdcType>, with each coin's balance typed.
  const found = new Map<string, { objectId: string; version: string; digest: string; balance: bigint }>();
  let total = 0n;
  let cursor: string | null = null;
  let hasNextPage = false;
  for (let pages = 0; pages < SUI_SWEEP_MAX_PAGES; pages++) {
    let page;
    try {
      page = await client.listCoins({
        owner: vaultId,
        coinType: usdcType,
        limit: SUI_SWEEP_MAX_COINS,
        cursor,
        signal: AbortSignal.timeout(READ_TIMEOUT_MS),
      });
    } catch (err) {
      throw new Error("Bursr couldn't check for money sent to your wallet. Try again in a moment.", { cause: err });
    }
    for (const coin of page.objects) {
      if (typeof coin.balance !== "string" || !/^\d+$/.test(coin.balance)) {
        throw new Error("A coin sent to your wallet has a balance Bursr can't read.");
      }
      // A coin listed twice counts once.
      if (found.has(coin.objectId)) continue;
      found.set(coin.objectId, { objectId: coin.objectId, version: coin.version, digest: coin.digest, balance: BigInt(coin.balance) });
      total += BigInt(coin.balance);
    }
    hasNextPage = page.hasNextPage && Boolean(page.cursor);
    cursor = page.cursor ?? null;
    if (total >= SUI_SWEEP_MIN_UNITS || !hasNextPage) break;
  }

  // USDC sent with send_funds sits in the vault object's address balance, not as coins. The read shows only what has
  // settled (send_funds settles at checkpoint boundaries), so it is read here, as late as possible before building.
  let raw: unknown;
  try {
    raw = (await client.getBalance({ owner: vaultId, coinType: usdcType, signal: AbortSignal.timeout(READ_TIMEOUT_MS) })).balance.addressBalance;
  } catch (err) {
    throw new Error("Bursr couldn't check for money sent to your wallet. Try again in a moment.", { cause: err });
  }
  if (typeof raw !== "string" || !/^\d{1,20}$/.test(raw) || BigInt(raw) > U64_MAX) {
    throw new Error("The money sent to your wallet has a balance Bursr can't read.");
  }
  const waiting = BigInt(raw);
  // Dust isn't worth a fee: each kind waits until more arrives. But if every page of coins read was dust and more is
  // waiting, pull in the largest anyway so each run makes progress; the sweep's own daily limit bounds what that costs.
  const fromBalance = waiting >= SUI_SWEEP_MIN_UNITS ? waiting : 0n;
  const takeCoins = found.size > 0 && (total >= SUI_SWEEP_MIN_UNITS || hasNextPage);
  if (!takeCoins && fromBalance === 0n) return found.size === 0 && waiting === 0n ? nothing : { ...nothing, skippedDust: true };

  // The largest coins first, up to SUI_SWEEP_MAX_COINS receives in one transaction (one fewer coin when the address
  // balance is pulled in too); the rest wait for the next sweep.
  const room = fromBalance > 0n ? SUI_SWEEP_MAX_COINS - 1 : SUI_SWEEP_MAX_COINS;
  const coins = takeCoins ? [...found.values()].sort((a, b) => (a.balance === b.balance ? 0 : a.balance > b.balance ? -1 : 1)).slice(0, room) : [];
  const amount = coins.reduce((sum, c) => sum + c.balance, 0n) + fromBalance;
  const more = takeCoins && (hasNextPage || found.size > coins.length);

  const vault = await getVaultObject(vaultId, client, usdcType);
  if (vault.owner.$kind !== "Shared") throw new Error("That address isn't a Bursr wallet.");
  const initialSharedVersion = vault.owner.Shared.initialSharedVersion;

  const sponsor = options.sponsor ?? sponsorKeypair();
  const tx = new Transaction();
  const vaultArg = tx.sharedObjectRef({ objectId: vaultId, initialSharedVersion, mutable: true });
  for (const coin of coins) {
    tx.moveCall({
      target: `${packageId}::vault::receive_refund`,
      typeArguments: [usdcType],
      arguments: [vaultArg, tx.receivingRef({ objectId: coin.objectId, version: coin.version, digest: coin.digest })],
    });
  }
  if (fromBalance > 0n) {
    tx.moveCall({
      target: `${packageId}::vault::receive_funds`,
      typeArguments: [usdcType],
      arguments: [vaultArg, tx.pure.u64(fromBalance)],
    });
  }

  let built: SuiSponsored;
  try {
    built = await buildAndSponsor(tx, sponsor.toSuiAddress(), {
      client,
      sponsor,
      onlyCalls: SUI_SWEEP_CALLS,
      feeBudget: { db: options.db, pot: "sweep" },
    });
  } catch (err) {
    // Past the sweep's own daily limit: the money waits until tomorrow. The agent's allowance is untouched.
    if (err instanceof SuiFeeBudgetUsedUp) return { ...nothing, skippedBudget: true };
    throw err;
  }
  const { bytes, sponsorSignature, hold } = built;
  let sent: unknown;
  try {
    sent = await executeSigned(bytes, [sponsorSignature], { client });
  } catch (err) {
    sent = err;
    throw err;
  } finally {
    // Counts in the sweep's own pot (also a try that ran and failed); a lost count never fails the sweep.
    await countSweepFee(options.db, sponsorChargeOf(sent, bytes), hold);
  }
  return { swept: coins.length, amount, more, fromBalance, arrivals: [...coins.map((c) => c.balance), ...(fromBalance > 0n ? [fromBalance] : [])] };
}

// --- practice naira in: the sponsor's test USDC into a vault (Sui testnet only) --------------
//
// Bursr's sponsor sends its own test USDC, so what anyone can take this way is capped, inside preparePracticeTopUp
// where no caller can skip it: per business $100 and 3 top-ups a (local) day and $200 in all, counted from the
// business's practice naira-in orders that are sending or done; and $300 a day across every business, reserved with a
// compare-and-set on one shared setting. The transaction itself is checked twice before signing: what it does
// (checkPracticeTopUp: the framework's balance calls on USDC only, to that vault, the sponsor's money bounded by the
// amount, on testnet) and what a simulation says it moves (checkPracticeBalanceChanges: exactly the amount, from the
// sponsor to the vault, nothing else).

/** The most one practice top-up sends: $100 of test USDC (6 decimals), the practice limit for one order. */
export const SUI_PRACTICE_TOP_UP_MAX = 100_000_000n;
/** Per business: at most this much a day, in this many top-ups, and this much in all. Across every business: this much a day. */
export const SUI_PRACTICE_DAILY_MAX = 100_000_000n;
export const SUI_PRACTICE_DAILY_TOP_UPS = 3;
export const SUI_PRACTICE_LIFETIME_MAX = 200_000_000n;
export const SUI_PRACTICE_GLOBAL_DAILY_MAX = 300_000_000n;
/** The shared setting holding today's practice top-ups across every business (lib/tenant.ts keeps it unscoped). */
export const SUI_PRACTICE_GLOBAL_KEY = "sui_practice_topups_today";

export const PRACTICE_DAILY_WORDS = "Practice top-ups are limited to $100 a day. Try again tomorrow.";
export const PRACTICE_DAILY_COUNT_WORDS = "Practice top-ups are limited to 3 a day. Try again tomorrow.";
export const PRACTICE_LIFETIME_WORDS = "Practice top-ups are limited to $200 for each business, and this one has had that.";
export const PRACTICE_GLOBAL_WORDS = "Practice top-ups are used up for today across Bursr. Try again tomorrow.";
export const PRACTICE_TESTNET_ONLY = "practice top-ups are for the Sui test network only.";
/** The first 4 bytes of Sui testnet's chain identifier (its genesis checkpoint digest), as the Sui CLI shows them. */
export const SUI_TESTNET_CHAIN_PREFIX = "4c78adac";

/** The framework calls a practice top-up may make, on USDC only: take the sponsor's own USDC and send it on. */
const PRACTICE_TOP_UP_CALLS: readonly string[] = ["balance::send_funds", "balance::redeem_funds", "coin::redeem_funds", "coin::into_balance", "coin::send_funds", "coin::destroy_zero"];
const SUI_FRAMEWORK = normalizeSuiAddress("0x2");
const PRACTICE_STATUSES = ["delivering", "done"];

/** The sponsor holds less test USDC than a practice top-up needs. */
export class SuiPracticeShort extends Error {
  constructor() {
    super("The practice exchange is short of test USDC right now. Try a smaller amount, or try again later.");
    this.name = "SuiPracticeShort";
  }
}

/** A practice cap is reached (the words say which). Nothing was sent. */
export class SuiPracticeLimit extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SuiPracticeLimit";
  }
}

/** True when a ValidDuring `chain` (base58, or hex) is Sui testnet's. */
export function isSuiTestnetChain(chain: string | null | undefined): boolean {
  if (!chain) return false;
  const hex = chain.toLowerCase().replace(/^0x/, "");
  if (/^[0-9a-f]+$/.test(hex) && (hex.length === 8 || hex.length === 64)) return hex.slice(0, 8) === SUI_TESTNET_CHAIN_PREFIX;
  try {
    return toHex(fromBase58(chain)).slice(0, 8) === SUI_TESTNET_CHAIN_PREFIX;
  } catch {
    return false;
  }
}

/** The test USDC a practice naira-in sends: its saved units once sending (a setup fee may ride on it), else its dollars. */
function practiceUnitsOf(o: { swap: string | null; usdMicros: string }): bigint {
  try {
    const u = (JSON.parse(o.swap ?? "{}") as { practice?: { units?: unknown } }).practice?.units;
    if (typeof u === "string" && /^\d{1,20}$/.test(u)) return BigInt(u);
  } catch {
    /* fall back to the order's dollars */
  }
  return /^\d{1,20}$/.test(o.usdMicros) ? BigInt(o.usdMicros) : 0n;
}

/** True once a practice naira-in's top-up was saved for sending (its practice record has a transaction). */
function practiceSending(o: { swap: string | null }): boolean {
  try {
    return typeof (JSON.parse(o.swap ?? "{}") as { practice?: { tx?: unknown } }).practice?.tx === "string";
  } catch {
    return false;
  }
}

/** Today's practice top-ups across every business (`value`: {"day":"YYYY-MM-DD" UTC,"micros":"…"}), 0 on another day. */
function globalSpent(value: string | null | undefined, day: string): bigint {
  try {
    const v = JSON.parse(value ?? "{}") as { day?: unknown; micros?: unknown };
    return v.day === day && typeof v.micros === "string" && /^\d{1,20}$/.test(v.micros) ? BigInt(v.micros) : 0n;
  } catch {
    return 0n;
  }
}

const utcDay = (now: Date) => now.toISOString().slice(0, 10);

/**
 * The business's practice top-ups (a setting kept per business, lib/tenant.ts): order id -> the units and the business's
 * local day it was reserved on. Changed only by compare-and-set, so reservations made at once can't pass a cap together.
 */
const PRACTICE_LEDGER_KEY = "sui_practice_topups";
type PracticeLedger = Record<string, { units: string; day: string }>;

function readPracticeLedger(value: string | null | undefined): PracticeLedger {
  try {
    const v = JSON.parse(value ?? "{}") as Record<string, { units?: unknown; day?: unknown }>;
    const out: PracticeLedger = {};
    for (const [id, e] of Object.entries(v)) if (typeof e?.units === "string" && /^\d{1,20}$/.test(e.units) && typeof e.day === "string") out[id] = { units: e.units, day: e.day };
    return out;
  } catch {
    return {};
  }
}

/**
 * The words for the business's caps if a top-up of `units` for `orderId` would pass one, else null. Counted: the
 * business's reserved top-ups (the ledger), and any practice naira-in done or saved for sending that the ledger
 * doesn't hold (so nothing sent is ever left out), but never `orderId` itself, which counts as `units`.
 */
async function businessCapWords(db: PrismaClient, ledger: PracticeLedger, units: bigint, orderId: string | undefined, now: Date): Promise<string | null> {
  const business = await getBusiness(db);
  if (!business) return "Set up the business first.";
  const tz = business.rules.timeZone;
  const today = localDay(now, tz);
  const used: { units: bigint; day: string }[] = Object.entries(ledger)
    .filter(([id]) => id !== orderId)
    .map(([, e]) => ({ units: BigInt(e.units), day: e.day }));
  const rows = await db.rampOrder.findMany({ where: { kind: SUI_NAIRA_IN, provider: "practice", status: { in: PRACTICE_STATUSES } }, select: { id: true, swap: true, status: true, usdMicros: true, createdAt: true } });
  for (const r of rows) {
    if (r.id === orderId || ledger[r.id] || (r.status !== "done" && !practiceSending(r))) continue;
    used.push({ units: practiceUnitsOf(r), day: localDay(r.createdAt, tz) });
  }
  const todays = used.filter((u) => u.day === today);
  if (todays.length + 1 > SUI_PRACTICE_DAILY_TOP_UPS) return PRACTICE_DAILY_COUNT_WORDS;
  if (todays.reduce((s, u) => s + u.units, 0n) + units > SUI_PRACTICE_DAILY_MAX) return PRACTICE_DAILY_WORDS;
  if (used.reduce((s, u) => s + u.units, 0n) + units > SUI_PRACTICE_LIFETIME_MAX) return PRACTICE_LIFETIME_WORDS;
  return null;
}

/**
 * The practice caps for a top-up of `units` by this business (a client limited to it), or null when it fits: $100 and 3
 * a day (in the business's time zone) and $200 in all for the business (`exceptOrderId`: the order this top-up is for,
 * counted as `units`), and $300 a day across every business. Read only (the owner is told when placing an order):
 * preparePracticeTopUp reserves both with compare-and-sets.
 */
export async function practiceTopUpLimit(db: PrismaClient, units: bigint, { exceptOrderId, now = new Date() }: { exceptOrderId?: string; now?: Date } = {}): Promise<string | null> {
  const ledger = readPracticeLedger((await db.setting.findUnique({ where: { key: PRACTICE_LEDGER_KEY } }))?.value);
  const words = await businessCapWords(db, ledger, units, exceptOrderId, now);
  if (words) return words;
  const shared = await db.setting.findUnique({ where: { key: SUI_PRACTICE_GLOBAL_KEY } });
  if (globalSpent(shared?.value, utcDay(now)) + units > SUI_PRACTICE_GLOBAL_DAILY_MAX) return PRACTICE_GLOBAL_WORDS;
  return null;
}

/** Applies `change` to the business's practice ledger with a compare-and-set, retried on a clash. */
async function changePracticeLedger(db: PrismaClient, change: (l: PracticeLedger) => Promise<PracticeLedger | null>): Promise<void> {
  for (let i = 0; i < 50; i++) {
    const row = await db.setting.findUnique({ where: { key: PRACTICE_LEDGER_KEY } });
    const next = await change(readPracticeLedger(row?.value));
    if (!next) return;
    const value = JSON.stringify(next);
    if (!row) {
      try {
        await db.setting.create({ data: { key: PRACTICE_LEDGER_KEY, value } });
        return;
      } catch {
        continue; // made meanwhile: read it again
      }
    }
    if ((await db.setting.updateMany({ where: { key: PRACTICE_LEDGER_KEY, value: row.value }, data: { value } })).count === 1) return;
  }
  throw new Error("Bursr's practice allowance is busy just now. Please try again.");
}

/**
 * Reserves a top-up of `units` for `orderId` against the business's caps ($100 and 3 a day, $200 in all), with a
 * compare-and-set, or throws SuiPracticeLimit. Asked again for the same order, it replaces that order's reservation.
 */
export async function reservePracticeTopUp(db: PrismaClient, orderId: string, units: bigint, now = new Date()): Promise<void> {
  const business = await getBusiness(db);
  if (!business) throw new SuiPracticeLimit("Set up the business first.");
  const day = localDay(now, business.rules.timeZone);
  await changePracticeLedger(db, async (l) => {
    const words = await businessCapWords(db, l, units, orderId, now);
    if (words) throw new SuiPracticeLimit(words);
    return { ...l, [orderId]: { units: units.toString(), day } };
  });
}

/** The order's top-up certainly added nothing (never sent, or the network refused it): its reservation is given back. */
export async function releasePracticeTopUp(db: PrismaClient, orderId: string): Promise<void> {
  await changePracticeLedger(db, async (l) => {
    if (!l[orderId]) return null;
    const next = { ...l };
    delete next[orderId];
    return next;
  });
}

/**
 * Reserves `units` of today's shared practice allowance ($300 a day across every business) with a compare-and-set, or
 * throws SuiPracticeLimit. Returns the release, for a top-up that is never sent.
 */
export async function reservePracticeGlobal(db: PrismaClient, units: bigint, now = new Date()): Promise<() => Promise<void>> {
  const day = utcDay(now);
  const change = async (delta: bigint, cap: boolean): Promise<void> => {
    for (let i = 0; i < 50; i++) {
      const row = await db.setting.findUnique({ where: { key: SUI_PRACTICE_GLOBAL_KEY } });
      const spent = globalSpent(row?.value, day);
      const next = spent + delta < 0n ? 0n : spent + delta;
      if (cap && next > SUI_PRACTICE_GLOBAL_DAILY_MAX) throw new SuiPracticeLimit(PRACTICE_GLOBAL_WORDS);
      const value = JSON.stringify({ day, micros: next.toString() });
      if (!row) {
        try {
          await db.setting.create({ data: { key: SUI_PRACTICE_GLOBAL_KEY, value } });
          return;
        } catch {
          continue; // made meanwhile: read it again
        }
      }
      if ((await db.setting.updateMany({ where: { key: SUI_PRACTICE_GLOBAL_KEY, value: row.value }, data: { value } })).count === 1) return;
    }
    throw new Error("Bursr's practice allowance is busy just now. Please try again.");
  };
  await change(units, true);
  let released = false;
  return async () => {
    if (released) return;
    released = true;
    // Only today's: tomorrow the shared allowance starts again anyway.
    if (utcDay(new Date()) === day) await change(-units, false);
  };
}

/** A pure input's u64, or null. */
function pureU64(data: BuiltData, arg: unknown): bigint | null {
  const a = arg as { $kind?: string; Input?: number } | undefined;
  if (a?.$kind !== "Input" || typeof a.Input !== "number") return null;
  const input = data.inputs[a.Input] as { $kind?: string; Pure?: { bytes: string } } | undefined;
  if (input?.$kind !== "Pure" || !input.Pure) return null;
  try {
    return BigInt(bcs.u64().parse(fromBase64(input.Pure.bytes)));
  } catch {
    return null;
  }
}

/** The Sui address a pure input holds, or null. */
function pureAddress(data: BuiltData, arg: unknown): string | null {
  const a = arg as { $kind?: string; Input?: number } | undefined;
  if (a?.$kind !== "Input" || typeof a.Input !== "number") return null;
  const input = data.inputs[a.Input] as { $kind?: string; Pure?: { bytes: string } } | undefined;
  if (input?.$kind !== "Pure" || !input.Pure) return null;
  try {
    return normalizeSuiAddress(bcs.Address.parse(fromBase64(input.Pure.bytes)));
  } catch {
    return null;
  }
}

/**
 * What the sponsor checks in a practice top-up it sends itself, before it signs (only preparePracticeTopUp calls it;
 * separate from checkBeforeSigning, whose sponsor-as-sender rule stays "sweeps only"): Sui testnet only, and only valid
 * on testnet (a ValidDuring or Validity expiration naming testnet's chain id); sender and gas owner the sponsor, gas from its address balance under
 * the fee ceiling; only the framework's balance and coin calls on USDC (PRACTICE_TOP_UP_CALLS), with exactly one
 * balance::send_funds, to the vault, and change only ever back to the sponsor; no other command but splitting and
 * merging coins; and the sponsor's money it can touch bounded: every USDC withdrawal reservation plus every split,
 * together, at most `units` and at most SUI_PRACTICE_TOP_UP_MAX. Exported for its tests only.
 */
export function checkPracticeTopUp(data: BuiltData, sponsorAddress: string, vaultId: string, units: bigint) {
  const refuse = (why: string): never => {
    throw new Error("Bursr couldn't add the practice money.", { cause: new Error(`Bursr won't sign this practice top-up: ${why}`) });
  };
  if (suiNetwork().network !== "testnet") refuse(PRACTICE_TESTNET_ONLY);
  // Bound to testnet's chain: ValidDuring, or Validity (what the SDK builds now for address-balance gas: seen on testnet,
  // 9 Dec 2026, with the same chain field and allowed proposers added). Anything else (none, Epoch) isn't bound.
  const exp = data.expiration;
  const chain = exp?.$kind === "ValidDuring" ? exp.ValidDuring.chain : exp?.$kind === "Validity" ? exp.Validity.chain : null;
  if (!isSuiTestnetChain(chain)) refuse("it isn't bound to the Sui test network.");
  if (units <= 0n || units > SUI_PRACTICE_TOP_UP_MAX) refuse("its amount is more than a practice top-up.");
  if (!data.sender || !sameAddress(data.sender, sponsorAddress)) refuse("it isn't sent by Bursr's sponsor.");
  if (!data.gasData.owner || !sameAddress(data.gasData.owner, sponsorAddress)) refuse("it isn't paid by Bursr's sponsor.");
  if (data.gasData.payment?.length !== 0) refuse("it pays its fee with coins, not the sponsor's balance.");
  if (!/^\d+$/.test(String(data.gasData.budget ?? "")) || BigInt(data.gasData.budget!) > maxSponsoredGas()) refuse("its fee limit is too high.");
  let touched = 0n;
  for (const input of data.inputs) {
    if (input.$kind !== "FundsWithdrawal") continue;
    const w = input.FundsWithdrawal;
    if (w.withdrawFrom.$kind !== "Sender") refuse("it would withdraw money from someone else's balance.");
    if (w.typeArg.$kind !== "Balance" || !onlyUsdc([w.typeArg.Balance])) refuse("it would withdraw a coin other than USDC.");
    if (w.reservation.$kind !== "MaxAmountU64" || !/^\d{1,20}$/.test(String(w.reservation.MaxAmountU64))) refuse("it withdraws an amount it doesn't name.");
    touched += BigInt(w.reservation.MaxAmountU64);
  }
  const vault = normalizeSuiAddress(vaultId);
  let sends = 0;
  for (const command of data.commands) {
    if (touchesGasCoin(command)) refuse("it uses the gas coin, which pays the fee.");
    if (command.$kind === "MergeCoins") continue;
    if (command.$kind === "SplitCoins") {
      for (const amount of command.SplitCoins!.amounts) {
        const n = pureU64(data, amount);
        if (n === null) refuse("it splits off an amount it doesn't name.");
        touched += n!;
      }
      continue;
    }
    if (command.$kind !== "MoveCall") refuse(`it has a ${command.$kind} command.`);
    const call = command.MoveCall!;
    const name = `${call.module}::${call.function}`;
    if (normalizeSuiAddress(call.package) !== SUI_FRAMEWORK || !PRACTICE_TOP_UP_CALLS.includes(name)) refuse(`it calls ${call.package}::${name}.`);
    if (!onlyUsdc(call.typeArguments)) refuse(`it calls ${name} with a coin type that isn't USDC.`);
    if (name === "balance::send_funds") {
      sends++;
      if (pureAddress(data, call.arguments[1]) !== vault) refuse("it sends the money somewhere other than the wallet.");
    }
    if (name === "coin::send_funds" && pureAddress(data, call.arguments[1]) !== normalizeSuiAddress(sponsorAddress)) refuse("it sends change somewhere other than the sponsor.");
  }
  if (sends !== 1) refuse("it doesn't send the money to the wallet exactly once.");
  if (touched > units) refuse("it could move more of the sponsor's USDC than the top-up.");
}

/**
 * What a simulation of the practice top-up says it moves, checked before signing: in USDC, exactly `units` out of the
 * sponsor and exactly `units` into the vault, and nothing else (network fees are SUI and aren't counted). Exported for
 * its tests only.
 */
export function checkPracticeBalanceChanges(changes: readonly { coinType: string; address: string; amount: string }[], sponsorAddress: string, vaultId: string, units: bigint) {
  const usdc = changes.filter((c) => {
    try {
      return normalizeStructTag(c.coinType) === normalizeStructTag(suiNetwork().usdcType);
    } catch {
      return false;
    }
  });
  const of = (a: string) => usdc.filter((c) => sameAddress(c.address, a)).reduce((s, c) => s + BigInt(c.amount), 0n);
  const others = usdc.filter((c) => !sameAddress(c.address, sponsorAddress) && !sameAddress(c.address, vaultId));
  if (of(sponsorAddress) !== -units || of(vaultId) !== units || others.length > 0) {
    throw new Error("Bursr couldn't add the practice money.", { cause: new Error("Bursr won't sign this practice top-up: a simulation shows it moving other amounts than the top-up.") });
  }
}

export interface SuiPracticeTopUp {
  /** The signed transaction's digest (it can be asked about before it is sent). */
  digest: string;
  /** The last epoch it can run in, when its bytes say. */
  maxEpoch: string | null;
  /** Sends it; its network fee is counted in the sweep's own daily limit (never the agent's allowance). */
  send(): Promise<SuiExecuted>;
  /** It will never be sent (another try took the order): its fee hold, its share of today's shared allowance and its reservation are freed. */
  discard(): Promise<void>;
}

/** The sponsor's USDC split by where it is: its address balance, and coins. */
async function sponsorUsdc(client: SuiGrpcClient, owner: string, coinType: string): Promise<{ address: bigint; coins: bigint }> {
  try {
    const { balance } = await client.getBalance({ owner, coinType, signal: AbortSignal.timeout(READ_TIMEOUT_MS) });
    const n = (v: unknown) => (typeof v === "string" && /^\d{1,20}$/.test(v) ? BigInt(v) : 0n);
    return { address: n(balance.addressBalance), coins: n(balance.coinBalance) };
  } catch (err) {
    throw new Error("Bursr couldn't reach the Sui test network just now. Try again in a moment.", { cause: err });
  }
}

/**
 * The practice top-up transaction, unbuilt: `units` of the sponsor's test USDC to the vault's address balance with
 * balance::send_funds, from its address balance alone or its coins alone (never mixed, so it touches exactly the
 * amount). SuiPracticeShort when neither holds enough. Exported for preparePracticeTopUp and its read-only diagnosis.
 */
export async function practiceTopUpTx(client: SuiGrpcClient, sponsorAddress: string, vault: string, units: bigint): Promise<Transaction> {
  const net = suiNetwork();
  const held = await sponsorUsdc(client, sponsorAddress, net.usdcType);

  const tx = new Transaction();
  tx.setSender(sponsorAddress);
  tx.setGasOwner(sponsorAddress);
  tx.setGasPayment([]); // from the sponsor's SUI address balance
  if (held.address >= units) {
    // From its address balance alone: one withdrawal of exactly the amount.
    tx.moveCall({ target: "0x2::balance::send_funds", typeArguments: [net.usdcType], arguments: [tx.balance({ type: net.usdcType, balance: units, useGasCoin: false }), tx.pure.address(vault)] });
  } else if (held.coins >= units) {
    // From its coins alone: merged, exactly the amount split off and sent on; the rest stays the sponsor's coin.
    const coins: { objectId: string; version: string; digest: string }[] = [];
    let total = 0n;
    let cursor: string | null = null;
    for (let pages = 0; pages < SUI_SWEEP_MAX_PAGES && total < units; pages++) {
      const page = await client.listCoins({ owner: sponsorAddress, coinType: net.usdcType, limit: SUI_SWEEP_MAX_COINS, cursor, signal: AbortSignal.timeout(READ_TIMEOUT_MS) });
      for (const c of page.objects) {
        if (total >= units) break;
        if (typeof c.balance !== "string" || !/^\d+$/.test(c.balance)) continue;
        coins.push({ objectId: c.objectId, version: c.version, digest: c.digest });
        total += BigInt(c.balance);
      }
      if (!page.hasNextPage || !page.cursor) break;
      cursor = page.cursor;
    }
    if (total < units) throw new SuiPracticeShort();
    const [base, ...rest] = coins.map((c) => tx.objectRef(c));
    if (rest.length) tx.mergeCoins(base, rest);
    const [part] = tx.splitCoins(base, [units]);
    const funds = tx.moveCall({ target: "0x2::coin::into_balance", typeArguments: [net.usdcType], arguments: [part] });
    tx.moveCall({ target: "0x2::balance::send_funds", typeArguments: [net.usdcType], arguments: [funds, tx.pure.address(vault)] });
  } else {
    throw new SuiPracticeShort();
  }
  return tx;
}

/**
 * Practice naira in, Sui testnet only, for one practice naira-in order (`orderId`) of the business `db` is limited to:
 * Bursr's sponsor sends `units` of its own test USDC into the vault's address balance with balance::send_funds (the way
 * NEAR Intents delivers), signed but not sent yet, so the caller can save its digest first; the vault then pulls it in
 * with vault::receive_funds (sweepIntoVault). In order, none of which a caller can skip:
 * - refused off testnet, outside Sui practice (suiNairaPractice), over SUI_PRACTICE_TOP_UP_MAX, or over a practice cap
 *   (practiceTopUpLimit: SuiPracticeLimit);
 * - built from the sponsor's address balance alone or its coins alone, so it never touches more than the amount;
 *   SuiPracticeShort when neither holds enough;
 * - checked (checkPracticeTopUp), simulated and checked again (checkPracticeBalanceChanges);
 * - its network fee held from the business's sweep limit (SUI_DAILY_SWEEP_BUDGET, never the agent's allowance; past it,
 *   SuiFeeBudgetUsedUp), and its amount reserved against the business's caps and today's shared allowance; all freed by
 *   discard(). A send that certainly added nothing gives the business's reservation back with releasePracticeTopUp.
 */
export async function preparePracticeTopUp(db: PrismaClient, orderId: string, vaultId: string, units: bigint, options: SponsorOption & { now?: Date } = {}): Promise<SuiPracticeTopUp> {
  const net = suiNetwork();
  if (net.network !== "testnet") throw new Error(`Bursr won't sign this: ${PRACTICE_TESTNET_ONLY}`);
  if (!suiNairaPractice()) throw new Error("Practice top-ups are only for Bursr on Sui's test network in practice mode.");
  if (!isValidSuiObjectId(vaultId)) throw new Error("That isn't a Bursr wallet address.");
  if (units <= 0n || units > SUI_PRACTICE_TOP_UP_MAX) throw new Error("One practice top-up can be up to $100.");
  const now = options.now ?? new Date();
  const limit = await practiceTopUpLimit(db, units, { exceptOrderId: orderId, now });
  if (limit) throw new SuiPracticeLimit(limit);

  const client = options.client ?? suiClient();
  // The node must be Sui testnet's itself, not only the settings (lib/sui-network.ts verifySuiChain).
  await verifySuiChain(client, "testnet");
  const sponsor = options.sponsor ?? sponsorKeypair();
  const sponsorAddress = normalizeSuiAddress(sponsor.toSuiAddress());
  const vault = normalizeSuiAddress(vaultId);
  const tx = await practiceTopUpTx(client, sponsorAddress, vault, units);
  const bytes = await buildReading(tx, client, "prepare the practice top-up", null);
  const data = Transaction.from(bytes).getData();
  checkPracticeTopUp(data, sponsorAddress, vault, units);
  const simulated = await withTimeout(
    client.core.simulateTransaction({ transaction: bytes, include: { balanceChanges: true } } as never),
    BUILD_TIMEOUT_MS,
    "check the practice top-up",
  );
  const result = simulated as { $kind: string; Transaction?: { balanceChanges?: { coinType: string; address: string; amount: string }[] } };
  if (result.$kind !== "Transaction" || !result.Transaction?.balanceChanges) throw new Error("Bursr couldn't add the practice money.", { cause: new Error("its simulation failed or showed no balance changes.") });
  checkPracticeBalanceChanges(result.Transaction.balanceChanges, sponsorAddress, vault, units);

  // Reserved, each with a compare-and-set: the business's caps, today's shared allowance, and the network fee.
  await reservePracticeTopUp(db, orderId, units, now);
  let releaseGlobal: (() => Promise<void>) | null = null;
  let hold: SuiFeeHold | null = null;
  const giveBack = async () => {
    hold?.release();
    await releaseGlobal?.();
    await releasePracticeTopUp(db, orderId);
  };
  let signature: string;
  try {
    releaseGlobal = await reservePracticeGlobal(db, units, now);
    hold = await budgetCheck(db, "sweep", BigInt(data.gasData.budget!), now);
    signature = (await sponsor.signTransaction(bytes)).signature;
  } catch (err) {
    await giveBack();
    throw err;
  }
  const feeHold = hold;
  let state: "ready" | "sent" | "discarded" = "ready";
  return {
    digest: TransactionDataBuilder.getDigestFromBytes(bytes),
    maxEpoch: maxEpochOf(bytes),
    async send() {
      if (state !== "ready") throw new Error("This practice top-up was already sent or set aside.");
      state = "sent";
      let sent: unknown;
      try {
        sent = await executeSigned(bytes, [signature], { client });
        return sent as SuiExecuted;
      } catch (err) {
        sent = err;
        throw err;
      } finally {
        await countSweepFee(db, sponsorChargeOf(sent, bytes), feeHold);
      }
    },
    async discard() {
      if (state !== "ready") return;
      state = "discarded";
      await giveBack();
    },
  };
}

/** USDC waiting in the vault's address balance (settled only), not yet pulled into its balance. */
export async function vaultAddressBalance(vaultId: string, { client = suiClient() }: ClientOption = {}): Promise<bigint> {
  const raw = (await client.getBalance({ owner: vaultId, coinType: suiNetwork().usdcType, signal: AbortSignal.timeout(READ_TIMEOUT_MS) })).balance.addressBalance;
  if (typeof raw !== "string" || !/^\d{1,20}$/.test(raw)) throw new Error("The money sent to your wallet has a balance Bursr can't read.");
  return BigInt(raw);
}

async function countSweepFee(db: PrismaClient, mist: bigint, hold: SuiFeeHold | undefined) {
  try {
    await recordSponsorSpend(db, mist, { hold });
  } catch (e) {
    console.error("Bursr couldn't count a network fee it paid:", e instanceof Error ? e.message : String(e));
  }
}

// --- the daily network-fee allowances --------------------------------------------------
//
// Three pots per business per local day, and one ceiling for Bursr's sponsor across every business per UTC day:
// - "fees": the agent's payments (refused past SUI_DAILY_FEE_BUDGET; the agent waits until tomorrow);
// - "owner": the owner's own approvals (refused past SUI_DAILY_OWNER_FEE_BUDGET: "try again tomorrow");
// - "sweep": pulling in coins sent to the vault's address, and practice top-ups (skipped past
//   SUI_DAILY_SWEEP_BUDGET). Anyone can send coins there, so the sweep's spend never touches the
//   agent's allowance: nobody can use up payday by sending dust;
// - the ceiling (SUI_DAILY_SPONSOR_CEILING): everything the sponsor pays, all pots and all businesses together,
//   counted in one shared setting with a compare-and-set. Owner approvals, sweeps and practice top-ups together
//   (spent and held) may use only SUI_SPONSOR_NON_AGENT_PERCENT of it (60%): the rest is kept for agent payments,
//   so approvals prepared and never signed can't hold up anyone's payday. Agent payments are refused only at the
//   whole ceiling. Past their share the owner is told Bursr is busy and sweeps and practice top-ups wait; past the
//   ceiling the agent waits a little (lib/agent-account/sui.ts: 15-30 minutes, as unsigned approvals lapse).
// The agent's emergency freeze is a safety action: never refused by any of them, what it cost still counted. The
// owner's pause is never refused for the owner's pot; the first SUI_FREEZES_EXEMPT_A_DAY a (UTC) day skip the
// ceiling too, later ones are held in the owner's share like any approval. Each exemption is bound to a transaction
// that only calls vault::freeze_payments (buildOwnerFreezeSponsored, buildAgentFreezeSponsored).

/** What Bursr's sponsor pays in network fees for one business's agent in a day by default: 0.2 SUI. */
export const SUI_DAILY_FEE_BUDGET = 200_000_000n;
/** What Bursr pays in a day, per business, for the owner's own approvals, by default: 0.5 SUI. */
export const SUI_DAILY_OWNER_FEE_BUDGET = 500_000_000n;
/** What Bursr pays in a day, per business, to pull in coins sent to the vault's address, by default: 0.05 SUI. */
export const SUI_DAILY_SWEEP_BUDGET = 50_000_000n;
/** The most Bursr's sponsor pays in a UTC day across every business, by default: 5 SUI. */
export const SUI_DAILY_SPONSOR_CEILING = 5_000_000_000n;
/**
 * Of that ceiling, the most (percent) owner approvals, sweeps and practice top-ups may use together, spent and held, by
 * default: 60. The rest is kept for agent payments. SUI_SPONSOR_NON_AGENT_PERCENT in .env (1-100) can change it.
 */
export const SUI_SPONSOR_NON_AGENT_PERCENT = 60;
export const SUI_FEE_BUDGET_USED_UP = "Bursr's daily network-fee allowance for your wallet is used up. Payments continue tomorrow.";
export const SUI_OWNER_FEE_USED_UP = "Bursr's network-fee allowance for your wallet is used up for today. Try again tomorrow.";
/** The owner's words past the sponsor's daily ceiling. */
export const SUI_SPONSOR_BUSY = "Bursr is busy. Try again later.";
/** The agent's words past the sponsor's daily ceiling (it tries again in 15-30 minutes, as unsigned approvals lapse). */
export const SUI_SPONSOR_BUSY_AGENT = "Bursr is busy just now. I'll try again in under half an hour.";
/**
 * The shared setting (lib/tenant.ts GLOBAL_SETTINGS) counting the sponsor's spend today: JSON { day (UTC), mist, others }
 * (others: the part of mist that wasn't agent payments).
 */
export const SUI_SPONSOR_SPENT_KEY = "sui_sponsor_spent_today";
export type FeePot = "fees" | "sweep" | "owner";
/** Setting keys (kept per business: lib/tenant.ts), one per local day and pot: `<prefix>YYYY-MM-DD`, MIST as a decimal string. */
const SPENT_KEY: Record<FeePot, string> = { fees: "sui_fee_spent:", sweep: "sui_sweep_fee_spent:", owner: "sui_owner_fee_spent:" };
/** A hold never recorded (a payment that stopped before it was sent) frees itself after this long. */
const FEE_HOLD_MS = 10 * 60 * 1000;

function mistFromEnv(raw: string | undefined, fallback: bigint): bigint {
  return raw && /^\d{1,20}$/.test(raw) && BigInt(raw) > 0n ? BigInt(raw) : fallback;
}

/** The daily allowance in force: SUI_DAILY_FEE_BUDGET from .env when it is a whole number of MIST above 0, else 0.2 SUI. */
export function dailyFeeBudget(): bigint {
  return mistFromEnv(readEnv().SUI_DAILY_FEE_BUDGET, SUI_DAILY_FEE_BUDGET);
}

/** The owner's own daily allowance: SUI_DAILY_OWNER_FEE_BUDGET from .env when it is a whole number of MIST above 0, else 0.5 SUI. */
export function dailyOwnerFeeBudget(): bigint {
  return mistFromEnv(readEnv().SUI_DAILY_OWNER_FEE_BUDGET, SUI_DAILY_OWNER_FEE_BUDGET);
}

/** The sweep's own daily limit: SUI_DAILY_SWEEP_BUDGET from .env when it is a whole number of MIST above 0, else 0.05 SUI. */
export function dailySweepBudget(): bigint {
  return mistFromEnv(readEnv().SUI_DAILY_SWEEP_BUDGET, SUI_DAILY_SWEEP_BUDGET);
}

/** The sponsor's daily ceiling across every business: SUI_DAILY_SPONSOR_CEILING from .env when it is a whole number of MIST above 0, else 5 SUI. */
export function dailySponsorCeiling(): bigint {
  return mistFromEnv(readEnv().SUI_DAILY_SPONSOR_CEILING, SUI_DAILY_SPONSOR_CEILING);
}

/** The non-agent share of the ceiling in force: SUI_SPONSOR_NON_AGENT_PERCENT from .env when a whole number 1-100, else 60. */
export function sponsorNonAgentPercent(): number {
  const raw = readEnv().SUI_SPONSOR_NON_AGENT_PERCENT;
  return raw && /^\d{1,3}$/.test(raw) && Number(raw) >= 1 && Number(raw) <= 100 ? Number(raw) : SUI_SPONSOR_NON_AGENT_PERCENT;
}

/** The most owner approvals, sweeps and practice top-ups may use of today's ceiling together, in MIST. */
export function sponsorNonAgentShare(): bigint {
  return (dailySponsorCeiling() * BigInt(sponsorNonAgentPercent())) / 100n;
}

const budgetOf = (pot: FeePot) => (pot === "fees" ? dailyFeeBudget() : pot === "owner" ? dailyOwnerFeeBudget() : dailySweepBudget());

/** The transaction would take the business past today's limit for its pot. Transient: tomorrow it goes through. */
export class SuiFeeBudgetUsedUp extends Error {
  constructor(
    readonly spent: bigint,
    readonly budget: bigint,
    readonly pot: FeePot = "fees",
  ) {
    super(pot === "owner" ? SUI_OWNER_FEE_USED_UP : SUI_FEE_BUDGET_USED_UP);
    this.name = "SuiFeeBudgetUsedUp";
  }
}

/**
 * The transaction would take Bursr's sponsor past today's ceiling across every business (UTC day). A kind of
 * SuiFeeBudgetUsedUp, so anything that waits for an allowance (sweeps, practice) waits for this too.
 */
export class SuiSponsorBusy extends SuiFeeBudgetUsedUp {
  constructor(spent: bigint, ceiling: bigint, pot: FeePot) {
    super(spent, ceiling, pot);
    this.message = SUI_SPONSOR_BUSY;
    this.name = "SuiSponsorBusy";
  }
}

/** Part of a business's allowance (and of the sponsor's ceiling) kept for one transaction between the check and recording what it cost. */
export interface SuiFeeHold {
  readonly businessId: string;
  /** The business's local day the hold (and its spend) counts on. */
  readonly day: string;
  /** The UTC day it counts on in the sponsor's ceiling. */
  readonly globalDay: string;
  readonly mist: bigint;
  /** Which pot it is held from: the agent's ("fees"), the owner's, or the sweep's. */
  readonly pot: FeePot;
  /** A safety action (pausing payments): nothing held or checked, but what it costs is still recorded. */
  readonly exempt?: true;
  /** Frees the hold; safe to call more than once. */
  release(): void;
}

// Holds by `${businessId}|${pot}|${day}` and by the ceiling's `${GLOBAL}|${utcDay}`, and one lock per business plus one
// for the ceiling, in this process (Bursr runs as one instance; the ceiling's count is also a compare-and-set).
const feeHolds = new Map<string, Set<SuiFeeHold>>();
const feeLocks = new Map<string, Promise<void>>();
const GLOBAL = "\u0000sponsor";
const holdKey = (businessId: string, pot: FeePot, day: string) => `${businessId}|${pot}|${day}`;
const globalHoldKey = (day: string) => `${GLOBAL}|${day}`;

/** Runs `work` alone for this key (a business, or the ceiling): checks and records never interleave. */
async function withFeeLock<T>(lockKey: string, work: () => Promise<T>): Promise<T> {
  const before = feeLocks.get(lockKey) ?? Promise.resolve();
  let done!: () => void;
  const tail = before.then(() => new Promise<void>((resolve) => (done = resolve)));
  feeLocks.set(lockKey, tail);
  await before;
  try {
    return await work();
  } finally {
    done();
    if (feeLocks.get(lockKey) === tail) feeLocks.delete(lockKey);
  }
}

/** The business (from a client limited to it) and its local day now. */
async function feeDay(db: PrismaClient, now: Date): Promise<{ businessId: string; day: string }> {
  const business = await getBusiness(db);
  if (!business) throw new Error("Set up the business first.");
  return { businessId: business.id, day: localDay(now, business.rules.timeZone) };
}

async function readSpent(db: PrismaClient, pot: FeePot, day: string): Promise<bigint> {
  const row = await db.setting.findUnique({ where: { key: `${SPENT_KEY[pot]}${day}` } });
  return row && /^\d+$/.test(row.value) ? BigInt(row.value) : 0n;
}

/** The ceiling's count as stored: { day, mist, others } (others: the non-agent part of mist), or nothing readable. */
function readGlobal(value: string | undefined): { day: string; mist: bigint; others: bigint } | null {
  if (!value) return null;
  try {
    const v = JSON.parse(value) as { day?: unknown; mist?: unknown; others?: unknown };
    if (typeof v.day !== "string" || typeof v.mist !== "string" || !/^\d+$/.test(v.mist)) return null;
    const others = typeof v.others === "string" && /^\d+$/.test(v.others) ? BigInt(v.others) : 0n;
    return { day: v.day, mist: BigInt(v.mist), others };
  } catch {
    return null;
  }
}

/** What the sponsor spent on `day` (UTC) across every business: all of it, and the part that wasn't agent payments. */
async function readGlobalCounts(db: PrismaClient, day: string): Promise<{ all: bigint; others: bigint }> {
  const g = readGlobal((await db.setting.findUnique({ where: { key: SUI_SPONSOR_SPENT_KEY } }))?.value);
  return g && g.day === day ? { all: g.mist, others: g.others } : { all: 0n, others: 0n };
}

async function readGlobalSpent(db: PrismaClient, day: string): Promise<bigint> {
  return (await readGlobalCounts(db, day)).all;
}

/**
 * Adds `mist` to the ceiling's count for `day` (UTC) with a compare-and-set, and to its non-agent part unless it was an
 * agent payment (`pot` "fees"). A day already past is left as it is.
 */
async function addGlobalSpent(db: PrismaClient, day: string, mist: bigint, pot: FeePot): Promise<void> {
  for (let i = 0; i < 50; i++) {
    const row = await db.setting.findUnique({ where: { key: SUI_SPONSOR_SPENT_KEY } });
    const g = readGlobal(row?.value);
    if (g && g.day > day) return; // a later day is counted now: an earlier day's spend no longer matters
    const same = g && g.day === day ? g : null;
    const value = JSON.stringify({
      day,
      mist: ((same?.mist ?? 0n) + mist).toString(),
      others: ((same?.others ?? 0n) + (pot === "fees" ? 0n : mist)).toString(),
    });
    if (!row) {
      try {
        await db.setting.create({ data: { key: SUI_SPONSOR_SPENT_KEY, value } });
        return;
      } catch {
        continue; // made meanwhile: read it again
      }
    }
    if ((await db.setting.updateMany({ where: { key: SUI_SPONSOR_SPENT_KEY, value: row.value }, data: { value } })).count === 1) return;
  }
  throw new Error("Bursr's fee count is busy just now.");
}

/** Tests only: frees every hold in this process (a test that builds without sending leaves its hold for 10 minutes). */
export function releaseFeeHoldsForTests(): void {
  for (const set of [...feeHolds.values()]) for (const h of [...set]) h.release();
  feeHolds.clear();
}

function heldFor(key: string, { othersOnly = false }: { othersOnly?: boolean } = {}): bigint {
  let sum = 0n;
  for (const h of feeHolds.get(key) ?? []) if (!othersOnly || h.pot !== "fees") sum += h.mist;
  return sum;
}

/**
 * The sponsor's ceiling for one more transaction in `pot`, run inside the ceiling's lock: refuses with SuiSponsorBusy
 * when today's spend everywhere plus what is held plus `estimateMist` would pass the ceiling, or, for anything but an
 * agent payment, when the same counted over owner approvals, sweeps and practice top-ups would pass their share.
 */
async function ceilingCheck(db: PrismaClient, globalDay: string, pot: FeePot, estimateMist: bigint): Promise<void> {
  const counts = await readGlobalCounts(db, globalDay);
  const all = counts.all + heldFor(globalHoldKey(globalDay));
  const ceiling = dailySponsorCeiling();
  if (all + estimateMist > ceiling) throw new SuiSponsorBusy(all, ceiling, pot);
  if (pot === "fees") return;
  const others = counts.others + heldFor(globalHoldKey(globalDay), { othersOnly: true });
  const share = sponsorNonAgentShare();
  if (others + estimateMist > share) throw new SuiSponsorBusy(others, share, pot);
}

function addHold(businessId: string, pot: FeePot, day: string, globalDay: string, mist: bigint, { inPot = true }: { inPot?: boolean } = {}): SuiFeeHold {
  const keys = inPot ? [holdKey(businessId, pot, day), globalHoldKey(globalDay)] : [globalHoldKey(globalDay)];
  const hold: SuiFeeHold = {
    businessId,
    day,
    globalDay,
    mist,
    pot,
    release() {
      clearTimeout(timer);
      for (const key of keys) {
        const set = feeHolds.get(key);
        if (!set?.delete(hold)) continue;
        if (set.size === 0) feeHolds.delete(key);
      }
    },
  };
  for (const key of keys) {
    const set = feeHolds.get(key) ?? new Set<SuiFeeHold>();
    set.add(hold);
    feeHolds.set(key, set);
  }
  // release() only runs once this is set (here, or by the caller after it returns).
  const timer = setTimeout(() => hold.release(), FEE_HOLD_MS);
  timer.unref?.();
  return hold;
}

/**
 * Refuses with SuiFeeBudgetUsedUp when the pot's spend today, plus what is held from it, plus this estimate would pass
 * its limit, or with SuiSponsorBusy when the same across every business would pass the sponsor's ceiling; else holds
 * the estimate in both.
 */
async function budgetCheck(db: PrismaClient, pot: FeePot, estimateMist: bigint, now: Date): Promise<SuiFeeHold> {
  if (estimateMist < 0n) throw new Error("A network fee can't be negative.");
  const { businessId, day } = await feeDay(db, now);
  const globalDay = utcDay(now);
  return withFeeLock(businessId, async () => {
    const spent = (await readSpent(db, pot, day)) + heldFor(holdKey(businessId, pot, day));
    const budget = budgetOf(pot);
    if (spent + estimateMist > budget) throw new SuiFeeBudgetUsedUp(spent, budget, pot);
    // The ceiling's lock is only ever taken inside a business's, never the other way round.
    return withFeeLock(GLOBAL, async () => {
      await ceilingCheck(db, globalDay, pot, estimateMist);
      return addHold(businessId, pot, day, globalDay, estimateMist);
    });
  });
}

/** How many of a business's pauses a (UTC) day skip the sponsor's ceiling; later ones are held against it. */
export const SUI_FREEZES_EXEMPT_A_DAY = 3;
/** Per business (lib/tenant.ts), per UTC day: how many pauses were let past the ceiling. */
const FREEZE_EXEMPT_KEY = "sui_freeze_exempt:";

/**
 * The owner's pause: never checked against the business's pot. The first SUI_FREEZES_EXEMPT_A_DAY of the UTC day skip
 * the ceiling as well (counted with a compare-and-set); any later one is held against the ceiling (and the owner,
 * sweep and practice share of it) only.
 */
async function dailyExemptHold(db: PrismaClient, pot: FeePot, estimateMist: bigint, now: Date): Promise<SuiFeeHold> {
  const { businessId, day } = await feeDay(db, now);
  const globalDay = utcDay(now);
  const key = `${FREEZE_EXEMPT_KEY}${globalDay}`;
  return withFeeLock(businessId, async () => {
    for (let i = 0; i < 50; i++) {
      const row = await db.setting.findUnique({ where: { key } });
      const used = row && /^\d+$/.test(row.value) ? Number(row.value) : 0;
      if (used >= SUI_FREEZES_EXEMPT_A_DAY) break;
      const value = String(used + 1);
      if (!row) {
        try {
          await db.setting.create({ data: { key, value } });
        } catch {
          continue; // made meanwhile: read it again
        }
      } else if ((await db.setting.updateMany({ where: { key, value: row.value }, data: { value } })).count !== 1) continue;
      return { businessId, day, globalDay, mist: 0n, pot, exempt: true as const, release() {} };
    }
    return withFeeLock(GLOBAL, async () => {
      await ceilingCheck(db, globalDay, pot, estimateMist);
      return addHold(businessId, pot, day, globalDay, estimateMist, { inPot: false });
    });
  });
}

/** A safety action's "hold": nothing is checked or held, but recordSponsorSpend still counts what it cost, in `pot`. */
async function exemptHold(db: PrismaClient, pot: FeePot, now: Date): Promise<SuiFeeHold> {
  const { businessId, day } = await feeDay(db, now);
  return { businessId, day, globalDay: utcDay(now), mist: 0n, pot, exempt: true, release() {} };
}

/** What the sponsor has paid today for this business's agent payments (a client limited to it), in MIST. Sweeps and owner approvals aren't in it. */
export async function sponsorSpentToday(db: PrismaClient, { now = new Date() }: { now?: Date } = {}): Promise<bigint> {
  const { day } = await feeDay(db, now);
  return readSpent(db, "fees", day);
}

/** What the sponsor has paid today for this business's own approvals, in MIST. */
export async function ownerSpentToday(db: PrismaClient, { now = new Date() }: { now?: Date } = {}): Promise<bigint> {
  const { day } = await feeDay(db, now);
  return readSpent(db, "owner", day);
}

/** What the sponsor has paid today to pull in coins sent to this business's vault, in MIST. */
export async function sweepSpentToday(db: PrismaClient, { now = new Date() }: { now?: Date } = {}): Promise<bigint> {
  const { day } = await feeDay(db, now);
  return readSpent(db, "sweep", day);
}

/** What the sponsor has paid today (UTC) across every business, in MIST: what the ceiling counts (agent payments and the rest). */
export async function sponsorSpentEverywhereToday(db: PrismaClient, { now = new Date() }: { now?: Date } = {}): Promise<bigint> {
  return readGlobalSpent(db, utcDay(now));
}

/**
 * For the agent's transactions only, before the sponsor signs: refuses with
 * SuiFeeBudgetUsedUp when today's spend, plus what other agent transactions
 * hold, plus this estimate (the fee limit) would pass the daily allowance
 * (SuiSponsorBusy past the sponsor's ceiling). Otherwise holds the estimate
 * until recordSponsorSpend (or release), so two payments at once can't both
 * take the last of it.
 */
export function sponsorBudgetCheck(db: PrismaClient, estimateMist: bigint, { now = new Date() }: { now?: Date } = {}): Promise<SuiFeeHold> {
  return budgetCheck(db, "fees", estimateMist, now);
}

/** The same check for the owner's own approvals, in their own pot (SUI_DAILY_OWNER_FEE_BUDGET). */
export function ownerBudgetCheck(db: PrismaClient, estimateMist: bigint, { now = new Date() }: { now?: Date } = {}): Promise<SuiFeeHold> {
  return budgetCheck(db, "owner", estimateMist, now);
}

/**
 * Adds what a sent transaction cost the sponsor (sponsorChargeOf) to the
 * business's spend for the day, and to the sponsor's count across every
 * business. Never refuses, even past a limit. With a `hold`, counts on the
 * hold's days and in the hold's pot, and frees it once recorded; without one,
 * in `pot` (the agent's "fees" unless said) on today's days.
 */
export async function recordSponsorSpend(
  db: PrismaClient,
  mist: bigint,
  { hold, pot, now = new Date() }: { hold?: SuiFeeHold; pot?: FeePot; now?: Date } = {},
): Promise<void> {
  const { businessId, day } = hold ?? (await feeDay(db, now));
  const into: FeePot = hold?.pot ?? pot ?? "fees";
  const globalDay = hold?.globalDay ?? utcDay(now);
  await withFeeLock(businessId, async () => {
    if (mist > 0n) {
      const key = `${SPENT_KEY[into]}${day}`;
      const value = ((await readSpent(db, into, day)) + mist).toString();
      await db.setting.upsert({ where: { key }, create: { key, value }, update: { value } });
      await withFeeLock(GLOBAL, () => addGlobalSpent(db, globalDay, mist, into));
    }
    // Only once recorded: if a write failed, the hold keeps counting until it frees itself.
    hold?.release();
  });
}

// --- one new wallet a day per sign-in ------------------------------------------------------

export const SUI_ONE_WALLET_A_DAY = "You can create one wallet a day. Try again tomorrow.";
/** The shared setting (lib/tenant.ts GLOBAL_PREFIXES) per passkey address: `<UTC day>|<approval id>` of its last wallet creation. */
const walletKey = (address: string) => `sui_wallet_created:${normalizeSuiAddress(address)}`;

/** True when this sign-in (the owner's passkey address) already created a wallet today (UTC day), or one is being sent. */
export async function walletCreatedToday(db: PrismaClient, address: string, now = new Date()): Promise<boolean> {
  const row = await db.setting.findUnique({ where: { key: walletKey(address) } });
  return !!row && row.value.startsWith(`${utcDay(now)}|`);
}

/**
 * Claims today's one wallet creation for this sign-in (UTC day) for the approval `claim`, with a compare-and-set:
 * true when claimed (or already claimed by this same approval), false when another was made or claimed today.
 * Two at once: one wins.
 */
export async function claimWalletCreation(db: PrismaClient, address: string, claim: string, now = new Date()): Promise<boolean> {
  const key = walletKey(address);
  const value = `${utcDay(now)}|${claim}`;
  for (let i = 0; i < 50; i++) {
    const row = await db.setting.findUnique({ where: { key } });
    if (row && row.value.startsWith(`${utcDay(now)}|`)) return row.value === value;
    if (!row) {
      try {
        await db.setting.create({ data: { key, value } });
        return true;
      } catch {
        continue; // made meanwhile: read it again
      }
    }
    if ((await db.setting.updateMany({ where: { key, value: row.value }, data: { value } })).count === 1) return true;
  }
  throw new Error("Bursr is busy just now. Please try again.");
}

/**
 * The approval `claim` certainly created nothing (refused, failed, never sent): its claim is given back. Without a
 * claim (a setup whose outcome was unknown, later found to have failed): whatever this sign-in claimed.
 */
export async function releaseWalletCreation(db: PrismaClient, address: string, claim?: string): Promise<void> {
  await db.setting.deleteMany({ where: { key: walletKey(address), ...(claim ? { value: { endsWith: `|${claim}` } } : {}) } });
}
