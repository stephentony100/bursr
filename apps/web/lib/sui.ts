import { SuiGrpcClient } from "@mysten/sui/grpc";
import type { SuiClientTypes } from "@mysten/sui/client";
import { Ed25519Keypair } from "@mysten/sui/keypairs/ed25519";
import { Transaction } from "@mysten/sui/transactions";
import { normalizeSuiAddress } from "@mysten/sui/utils";
import { readEnv } from "./env";
import { suiNetwork } from "./sui-network";
import { refusalForSuiVaultError, suiAbortCode, type SuiAbortModule } from "./sui-vault";

// The one module that talks to the Sui network (gRPC fullnode; the public
// JSON-RPC is retired). It reads the vault, builds owner transactions that
// Bursr sponsors (Bursr pays every network fee), executes them with both
// signatures, and pulls in USDC sent to the vault's address. It never decides
// anything: the vault enforces the rules.
//
// Sponsor key rules: it signs only the exact bytes built here, and it is never
// the sender of an owner call. The one exception is sweepIntoVault, which only
// calls vault::receive_refund (it can only add money to the vault).
// Never log keys, signatures or transaction bytes.

/** The most network fee Bursr allows one transaction to burn: 0.05 SUI. Only what is used is charged. */
export const SUI_GAS_BUDGET = 50_000_000n;
/** Most coins pulled in by one sweep; the rest wait for the next one. */
export const SUI_SWEEP_MAX_COINS = 50;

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
}

const VAULT_TYPE = /::vault::Vault<.+>$/;

async function getVaultObject(vaultId: string, client: SuiGrpcClient) {
  const { object } = await client.getObject({
    objectId: vaultId,
    include: { json: true },
    signal: AbortSignal.timeout(READ_TIMEOUT_MS),
  });
  if (!VAULT_TYPE.test(object.type)) throw new Error(`${vaultId} isn't a Bursr vault.`);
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

/** The vault's state, read from the network. */
export async function readVault(vaultId: string, { client = suiClient() }: ClientOption = {}): Promise<SuiVaultState> {
  const object = await getVaultObject(vaultId, client);
  const f = object.json;
  if (!f) throw new Error(`The vault ${vaultId} came back without its fields.`);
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
  };
}

// --- sponsored transactions ----------------------------------------------------

export interface SuiSponsored {
  /** The full transaction bytes: the owner's passkey signs these, unchanged. */
  bytes: Uint8Array;
  /** Bursr's signature over exactly `bytes`. */
  sponsorSignature: string;
  digest: string;
}

async function buildAndSponsor(
  tx: Transaction,
  sender: string,
  { client = suiClient(), sponsor = sponsorKeypair() }: SponsorOption,
): Promise<SuiSponsored> {
  const sponsorAddress = sponsor.toSuiAddress();
  tx.setSender(normalizeSuiAddress(sender));
  tx.setGasOwner(sponsorAddress);
  tx.setGasPayment([]); // pay from the sponsor's SUI address balance, no gas coins
  tx.setGasBudget(SUI_GAS_BUDGET);
  const bytes = await withTimeout(tx.build({ client }), BUILD_TIMEOUT_MS, "prepare the transaction");

  // Check what is about to be signed, after the network filled in the rest.
  const data = Transaction.from(bytes).getData();
  if (!data.sender || !sameAddress(data.sender, sender)) throw new Error("The built transaction has the wrong sender.");
  if (!data.gasData.owner || !sameAddress(data.gasData.owner, sponsorAddress)) {
    throw new Error("The built transaction isn't paid by Bursr's sponsor.");
  }
  if (data.gasData.payment?.length !== 0) throw new Error("The built transaction pays its fee with coins, not Bursr's balance.");
  if (BigInt(data.gasData.budget ?? 0) > SUI_GAS_BUDGET) throw new Error("The built transaction's fee limit is too high.");

  const { signature } = await sponsor.signTransaction(bytes);
  return { bytes, sponsorSignature: signature, digest: await Transaction.from(bytes).getDigest() };
}

/**
 * Build an owner transaction sponsored by Bursr: sender = owner, gas owner =
 * sponsor, gas from the sponsor's address balance. Returns the bytes for the
 * passkey to sign and the sponsor's signature over exactly those bytes.
 * Refuses a transaction whose sender is the sponsor.
 */
export async function buildSponsored(tx: Transaction, sender: string, options: SponsorOption = {}): Promise<SuiSponsored> {
  const sponsor = options.sponsor ?? sponsorKeypair();
  if (sameAddress(sender, sponsor.toSuiAddress())) {
    throw new Error("Bursr's sponsor account can't be the sender of an owner's transaction.");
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
  // isn't one of the shapes suiAbortCode reads, so prefer the structured fields.
  if (error.$kind === "MoveAbort" && error.MoveAbort) {
    const module = error.MoveAbort.location?.module;
    const code = Number(error.MoveAbort.abortCode);
    if (module && VAULT_MODULES.has(module) && Number.isSafeInteger(code)) return { code, module: module as SuiAbortModule };
  }
  return suiAbortCode(error.message);
}

const EXECUTE_INCLUDE = { effects: true, events: true, objectTypes: true } as const;

/** Execute with every signer's signature (owner and sponsor for a sponsored transaction), then wait for it to settle. */
export async function executeSigned(
  bytes: Uint8Array,
  signatures: string[],
  { client = suiClient() }: ClientOption = {},
): Promise<SuiExecuted> {
  if (signatures.length === 0) throw new Error("A Sui transaction needs at least one signature.");
  const result = await client.executeTransaction({
    transaction: bytes,
    signatures,
    include: EXECUTE_INCLUDE,
    signal: AbortSignal.timeout(EXECUTE_TIMEOUT_MS),
  });

  if (result.$kind === "FailedTransaction") {
    const failed = result.FailedTransaction;
    const error = failed.status.success ? null : failed.status.error;
    const abort = error ? vaultAbort(error) : null;
    if (abort) {
      const refusal = refusalForSuiVaultError(abort.code);
      throw new SuiVaultRefusal(abort.code, abort.module, refusal.retry, failed.digest, refusal.reason);
    }
    throw new Error(`The Sui transaction failed: ${error?.message ?? "unknown error"} (${failed.digest}).`);
  }

  const settled = await client.waitForTransaction({ result, include: EXECUTE_INCLUDE, timeout: WAIT_TIMEOUT_MS });
  const tx = settled.Transaction ?? result.Transaction;
  const types = tx.objectTypes ?? {};
  return {
    digest: tx.digest,
    created: (tx.effects?.changedObjects ?? [])
      .filter((o) => o.idOperation === "Created")
      .map((o) => ({ objectId: o.objectId, type: types[o.objectId] ?? null })),
    events: (tx.events ?? []).map((e) => ({ type: e.eventType, json: e.json })),
  };
}

// --- pulling in USDC sent to the vault's address ---------------------------------

/**
 * Bursr calls vault::receive_refund for every Coin<USDC> sent to the vault's
 * address (anyone may call it; it only adds money). Bursr is sender and gas
 * owner here, paying the fee. Up to SUI_SWEEP_MAX_COINS per run.
 */
export async function sweepIntoVault(vaultId: string, options: SponsorOption = {}): Promise<{ swept: number; amount: bigint }> {
  const client = options.client ?? suiClient();
  const { packageId, usdcType } = suiNetwork();
  // listCoins is listOwnedObjects filtered to 0x2::coin::Coin<usdcType>, with each coin's balance typed.
  const { objects: coins } = await client.listCoins({
    owner: vaultId,
    coinType: usdcType,
    limit: SUI_SWEEP_MAX_COINS,
    signal: AbortSignal.timeout(READ_TIMEOUT_MS),
  });
  if (coins.length === 0) return { swept: 0, amount: 0n };

  const vault = await getVaultObject(vaultId, client);
  if (vault.owner.$kind !== "Shared") throw new Error(`The vault ${vaultId} isn't shared.`);
  const initialSharedVersion = vault.owner.Shared.initialSharedVersion;

  const sponsor = options.sponsor ?? sponsorKeypair();
  const tx = new Transaction();
  const vaultArg = tx.sharedObjectRef({ objectId: vaultId, initialSharedVersion, mutable: true });
  let amount = 0n;
  for (const coin of coins) {
    tx.moveCall({
      target: `${packageId}::vault::receive_refund`,
      typeArguments: [usdcType],
      arguments: [vaultArg, tx.receivingRef({ objectId: coin.objectId, version: coin.version, digest: coin.digest })],
    });
    amount += BigInt(coin.balance);
  }

  const { bytes, sponsorSignature } = await buildAndSponsor(tx, sponsor.toSuiAddress(), { client, sponsor });
  await executeSigned(bytes, [sponsorSignature], { client });
  return { swept: coins.length, amount };
}
