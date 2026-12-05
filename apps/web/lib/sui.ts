import { SuiGrpcClient } from "@mysten/sui/grpc";
import { ObjectError, TransactionError, type SuiClientTypes } from "@mysten/sui/client";
import { Ed25519Keypair } from "@mysten/sui/keypairs/ed25519";
import { bcs } from "@mysten/sui/bcs";
import { Transaction, TransactionDataBuilder } from "@mysten/sui/transactions";
import { deriveDynamicFieldID, isValidSuiAddress, isValidSuiObjectId, normalizeStructTag, normalizeSuiAddress } from "@mysten/sui/utils";
import { readEnv } from "./env";
import { suiNetwork } from "./sui-network";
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
//   sweepIntoVault, which only calls vault::receive_refund (it can only add
//   money to the vault) and draws nothing from any balance.
// Never log keys, signatures or transaction bytes.
//
// What the sweep can't pull in (a limit of the contract, whose receive_refund
// takes a Coin<USDC> object): USDC sent with `send_funds` to the vault's
// address balance rather than as a Coin, and coins other than USDC. Both stay
// at the vault's address.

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
/** Most coins pulled in by one sweep; the rest wait for the next one. */
export const SUI_SWEEP_MAX_COINS = 50;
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
interface SponsorOption extends ClientOption {
  sponsor?: Ed25519Keypair;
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
  { client = suiClient() }: ClientOption = {},
): Promise<Record<string, { kind: number; max: bigint }>> {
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
  const out: Record<string, { kind: number; max: bigint }> = {};
  for (let i = 0; i < personIds.length; i++) {
    const o = objects[i];
    if (o instanceof ObjectError && (o.reason === "notFound" || o.reason === "deleted")) continue;
    if (!o || o instanceof Error) throw new Error("Bursr couldn't read your wallet's standing orders. Try again in a moment.", { cause: o });
    // Field<vector<u8>, StandingOrder>: the field's UID, then the key, then the order.
    const content = await o.content;
    const order = StandingOrderBcs.parse(content.slice(32 + keys[i].length));
    out[personIds[i]] = { kind: order.kind, max: BigInt(order.max_amount) };
  }
  return out;
}

const OUT_OF_GAS = /insufficient\s*gas|gas budget|out of gas/i;

/** Why a simulation failed, in the owner's words: the vault's refusal, too big for one approval's fee, or not accepted. Always throws. */
function simulationRefused(result: AnyResult & { $kind: "FailedTransaction" }, ceiling: bigint): never {
  const failed = result.FailedTransaction;
  const error = failed.status.success ? null : failed.status.error;
  const abort = error ? vaultAbort(error) : null;
  if (abort) {
    const refusal = refusalForSuiVaultError(abort.code);
    throw new SuiVaultRefusal(abort.code, abort.module, refusal.retry, failed.digest, refusal.reason);
  }
  const name = error && error.$kind !== "Unknown" ? JSON.stringify(error) : "";
  if (OUT_OF_GAS.test(`${error?.message ?? ""} ${name}`)) throw new SuiFeeTooHigh(ceiling);
  throw new Error("The network wouldn't accept this change. Nothing was sent.", { cause: new Error(error?.message ?? "unknown error") });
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
}

/**
 * One non-blocking read of a transaction by digest, for polling a payment's
 * outcome (lib/agent-account/sui.ts): never waits for it to settle, unlike
 * checkOutcome, which the owner's submit path uses right after executing.
 * Not found yet counts as pending; any other read error throws.
 */
export async function transactionStatus(digest: string, { client = suiClient() }: ClientOption = {}): Promise<SuiTxStatus> {
  try {
    const result = await client.getTransaction({ digest, signal: AbortSignal.timeout(READ_TIMEOUT_MS) });
    if (result.$kind !== "FailedTransaction") return { state: "done" };
    const failed = result.FailedTransaction;
    const error = failed.status.success ? null : failed.status.error;
    const abort = error ? vaultAbort(error) : null;
    return abort ? { state: "failed", abortCode: abort.code, module: abort.module } : { state: "failed" };
  } catch (err) {
    if (err instanceof TransactionError && err.reason === "notFound") return { state: "pending" };
    throw err;
  }
}

/** The network's current epoch (a setup that expired in an earlier epoch can never run). */
export async function currentEpoch({ client = suiClient() }: ClientOption = {}): Promise<bigint> {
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
 * narrows the MoveCalls further to `module::function` names (the sweep).
 */
function checkBeforeSigning(data: BuiltData, sender: string, sponsorAddress: string, onlyCalls?: string[]) {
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
    if (!SPONSORED_COMMAND_KINDS.includes(command.$kind)) refuse(`it has a ${command.$kind} command.`);
    if (touchesGasCoin(command)) refuse("it uses the gas coin, which pays the fee.");
    if (command.$kind === "MoveCall") {
      const call = command.MoveCall;
      if (normalizeSuiAddress(call.package) !== current) refuse("it calls a package that isn't Bursr's current vault.");
      if (onlyCalls && !onlyCalls.includes(`${call.module}::${call.function}`)) refuse(`it calls ${call.module}::${call.function}.`);
    } else if (onlyCalls) {
      refuse(`it has a ${command.$kind} command.`);
    }
  }
}

async function buildAndSponsor(
  tx: Transaction,
  sender: string,
  { client = suiClient(), sponsor = sponsorKeypair() }: SponsorOption,
  onlyCalls?: string[],
): Promise<SuiSponsored> {
  if (!isValidSuiAddress(sender)) throw new Error("That sender isn't a Sui address.");
  const sponsorAddress = sponsor.toSuiAddress();
  tx.setSender(normalizeSuiAddress(sender));
  tx.setGasOwner(sponsorAddress);
  tx.setGasPayment([]); // pay from the sponsor's SUI address balance, no gas coins
  const ceiling = maxSponsoredGas();
  tx.setGasBudget(ceiling);
  const draft = await withTimeout(tx.build({ client }), BUILD_TIMEOUT_MS, "prepare the transaction");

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
  const bytes = await withTimeout(tx.build({ client }), BUILD_TIMEOUT_MS, "prepare the transaction");

  // Check what is about to be signed, after the network filled in the rest.
  checkBeforeSigning(Transaction.from(bytes).getData(), sender, sponsorAddress, onlyCalls);

  const { signature } = await sponsor.signTransaction(bytes);
  return { bytes, sponsorSignature: signature, digest: await Transaction.from(bytes).getDigest() };
}

/**
 * Build an owner transaction sponsored by Bursr: sender = owner, gas owner =
 * sponsor, gas from the sponsor's address balance. Returns the bytes for the
 * passkey to sign and the sponsor's signature over exactly those bytes.
 * Refuses a transaction whose sender is the sponsor, or that does anything but
 * call Bursr's vault package (see checkBeforeSigning).
 */
export async function buildSponsored(tx: Transaction, sender: string, options: SponsorOption = {}): Promise<SuiSponsored> {
  if (!isValidSuiAddress(sender)) throw new Error("That sender isn't a Sui address.");
  const sponsor = options.sponsor ?? sponsorKeypair();
  if (sameAddress(sender, sponsor.toSuiAddress())) {
    throw new Error("Bursr can't approve this change.", { cause: new Error("Bursr's sponsor account can't be the sender of an owner's transaction.") });
  }
  return buildAndSponsor(tx, sender, { ...options, sponsor });
}

// --- executing ------------------------------------------------------------------

export interface SuiExecuted {
  digest: string;
  /** Objects the transaction created, with their Move type when known. */
  created: { objectId: string; type: string | null }[];
  events: { type: string; json: Record<string, unknown> | null }[];
}

/** The vault said no: `message` is plain words for the owner, `code` the vault's error number. */
export class SuiVaultRefusal extends Error {
  constructor(
    readonly code: number,
    readonly module: SuiAbortModule,
    readonly retry: boolean,
    readonly digest: string,
    reason: string,
  ) {
    super(reason);
    this.name = "SuiVaultRefusal";
  }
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
function isRejection(err: unknown): boolean {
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
    if (abort) {
      const refusal = refusalForSuiVaultError(abort.code);
      throw new SuiVaultRefusal(abort.code, abort.module, refusal.retry, failed.digest, refusal.reason);
    }
    throw new Error("The network turned this down.", {
      cause: new Error(`${failed.digest}: ${error?.message ?? "unknown error"}`),
    });
  }
  const tx = result.Transaction;
  const types = tx.objectTypes ?? {};
  return {
    digest: tx.digest,
    created: (tx.effects?.changedObjects ?? [])
      .filter((o) => o.idOperation === "Created")
      .map((o) => ({ objectId: o.objectId, type: types[o.objectId] ?? null })),
    events: (tx.events ?? []).map((e) => ({ type: e.eventType, json: e.json })),
  };
}

/** Execute with every signer's signature (owner and sponsor for a sponsored transaction), then wait for it to settle. */
export async function executeSigned(
  bytes: Uint8Array,
  signatures: string[],
  { client = suiClient() }: ClientOption = {},
): Promise<SuiExecuted> {
  if (signatures.length === 0) throw new Error("Bursr can't send this without your approval.");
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

export interface SuiSweep {
  swept: number;
  amount: bigint;
  /** More coins are waiting than one sweep takes. */
  more: boolean;
}

const sweeps = new Map<string, Promise<SuiSweep>>();

/**
 * Bursr calls vault::receive_refund for every Coin<USDC> sent to the vault's
 * address (anyone may call it; it only adds money). Bursr is sender and gas
 * owner here, paying the fee. Up to SUI_SWEEP_MAX_COINS per run. One sweep per
 * vault at a time in this process: a second call joins the one running.
 */
export function sweepIntoVault(vaultId: string, options: SponsorOption = {}): Promise<SuiSweep> {
  if (!isValidSuiObjectId(vaultId)) return Promise.reject(new Error("That isn't a Bursr wallet address."));
  const key = normalizeSuiAddress(vaultId);
  const running = sweeps.get(key);
  if (running) return running;
  const sweep = sweepOnce(vaultId, options).finally(() => sweeps.delete(key));
  sweeps.set(key, sweep);
  return sweep;
}

async function sweepOnce(vaultId: string, options: SponsorOption): Promise<SuiSweep> {
  const client = options.client ?? suiClient();
  const { packageId, usdcType } = suiNetwork();
  // listCoins is listOwnedObjects filtered to 0x2::coin::Coin<usdcType>, with each coin's balance typed.
  let page;
  try {
    page = await client.listCoins({
      owner: vaultId,
      coinType: usdcType,
      limit: SUI_SWEEP_MAX_COINS,
      signal: AbortSignal.timeout(READ_TIMEOUT_MS),
    });
  } catch (err) {
    throw new Error("Bursr couldn't check for money sent to your wallet. Try again in a moment.", { cause: err });
  }
  const coins = page.objects.slice(0, SUI_SWEEP_MAX_COINS);
  const more = page.hasNextPage || page.objects.length > coins.length;
  if (coins.length === 0) return { swept: 0, amount: 0n, more: false };

  const vault = await getVaultObject(vaultId, client, usdcType);
  if (vault.owner.$kind !== "Shared") throw new Error("That address isn't a Bursr wallet.");
  const initialSharedVersion = vault.owner.Shared.initialSharedVersion;

  const sponsor = options.sponsor ?? sponsorKeypair();
  const tx = new Transaction();
  const vaultArg = tx.sharedObjectRef({ objectId: vaultId, initialSharedVersion, mutable: true });
  let amount = 0n;
  for (const coin of coins) {
    if (typeof coin.balance !== "string" || !/^\d+$/.test(coin.balance)) {
      throw new Error("A coin sent to your wallet has a balance Bursr can't read.");
    }
    amount += BigInt(coin.balance);
    tx.moveCall({
      target: `${packageId}::vault::receive_refund`,
      typeArguments: [usdcType],
      arguments: [vaultArg, tx.receivingRef({ objectId: coin.objectId, version: coin.version, digest: coin.digest })],
    });
  }

  const { bytes, sponsorSignature } = await buildAndSponsor(tx, sponsor.toSuiAddress(), { client, sponsor }, [
    "vault::receive_refund",
  ]);
  await executeSigned(bytes, [sponsorSignature], { client });
  return { swept: coins.length, amount, more };
}
