import type { Policy } from "@near-intents-agent-api/sdk";
import type { SuiGrpcClient } from "@mysten/sui/grpc";
import { Ed25519Keypair } from "@mysten/sui/keypairs/ed25519";
import { Transaction } from "@mysten/sui/transactions";
import { isValidSuiAddress, normalizeSuiAddress } from "@mysten/sui/utils";
import { friendlyError } from "../errors";
import { getStatus, ONECLICK_REF, type StatusResponse } from "../oneclick";
import type { PrismaClient } from "../generated/prisma/client";
import { rescale, USD_DECIMALS } from "../money";
import { addDays, localDay } from "../schedule";
import { getBusiness } from "../store";
import {
  buildAgentFreezeSponsored,
  buildAgentSponsored,
  executeSigned,
  isRejection,
  maxEpochOf,
  readVault,
  readVaultOrderRecords,
  recordSponsorSpend,
  simulateSponsored,
  sponsorChargeOf,
  suiClient,
  SUI_FEE_BUDGET_USED_UP,
  SUI_SPONSOR_BUSY_AGENT,
  SuiFeeBudgetUsedUp,
  SuiOutcomeUnknown,
  SuiSponsorBusy,
  SuiVaultRefusal,
  sweepIntoVault,
  transactionStatus,
  vaultKeyUsed,
  type SuiFeeHold,
  type SuiSponsored,
} from "../sui";
import { isChainRefusal, suiNetwork, suiUsdcToken, verifySuiChain } from "../sui-network";
import { linqFromEnv } from "../linq";
import { LINQ_REF, linqOutcome } from "../sui-naira";
import { matchLinqRefunds } from "../sui-linq-unclear";
import { isSuiPracticeOrderId } from "../ramp";
import { practiceLinqOutcome } from "../sui-practice";
import { refusalForSuiVaultError, SUI_VAULT_ERRORS, suiPaymentKey, suiPersonKey, suiTzShifted } from "../sui-vault";
import type { ActionRequest, Refusal } from "./evaluate";
import { AlreadyPausedError, type AccountStatus, type ActionOutcome, type AgentAccount, type Outcome } from "./types";

// Live agent account on Sui (testnet): the business's Move vault
// (contracts/bursr-sui-vault). The agent is the sender of vault::pay (an
// address on the owner's approved list) and vault::pay_order (a standing-order
// person, for one week or month), and signs nothing else; Bursr's sponsor pays
// the network fee, only through buildAgentSponsored, which allows nothing else
// and charges the business's daily fee allowance. The vault enforces every
// limit; this file turns its answers into plain words. USDC sent straight to
// the vault's address, as a coin or into its address balance (how NEAR Intents
// delivers and refunds), is pulled in on every agent run (shieldArrivals), the
// same as the NEAR and Stellar editions.
//
// Correlation ids: `<digest>@<maxEpoch>` for a payment that was sent (or may
// have been), so outcome() can tell one that can never run any more from one
// still on its way; `already-paid:<key hex>` when the vault had already paid
// that key (an earlier try went through); `1click:<deposit address>` for the
// delivery of a payment to someone on another chain (mainnet only): the vault
// paid 1Click's deposit address, and 1Click's status says how it ended.

export interface SuiVaultConfig {
  vaultId: string;
  /** The agent's own Sui key (`suiprivkey…`): it signs pay and pay_order, nothing else. */
  agentSecret: string;
  /** The policy the owner last signed (payee names, caps in USD) as Bursr stores it. */
  policy: Policy;
  policyRevision: number;
  /** The business's database (a client limited to it): what Bursr's sponsor pays in fees for it counts toward its daily allowance. Paying needs it. */
  db?: PrismaClient;
  /** Tests only: the network client and the sponsor key (lib/sui.ts reads both from .env otherwise). */
  client?: SuiGrpcClient;
  sponsor?: Ed25519Keypair;
  /** Tests only: Linq's order status (GET /b2b/status), for a naira payout's bank side. lib/linq.ts otherwise. */
  linqStatus?: (orderId: string) => Promise<{ status: string }>;
}

const WEEK_MS = 7 * 24 * 60 * 60 * 1000;
const ALREADY_PAID = "already-paid:";
/** The vault's amounts are u64. */
const U64_MAX = 2n ** 64n - 1n;

const NO_RECORDS = "Can't pay without the business's records.";
/** Fixed words: the SDK's own error for a broken key quotes the key, so it never goes anywhere. */
const KEY_UNUSABLE = "Bursr can't use the agent's key for this wallet. Contact us.";
const NOT_USDC_ON_SUI = "Bursr on Sui pays in USDC on Sui only.";
const ONLY_SENDS = "Your Bursr wallet on Sui only sends USDC; it doesn't exchange currencies.";
const NOT_SUI_ADDRESS = "That isn't a Sui address, so nothing was sent.";
const NO_PERIOD = "Bursr can't tell which week or month this pays for, so nothing was sent.";
const NOT_STARTED = "That week or month hasn't started yet. The agent will pay it when it does.";
const HOUR_MS = 60 * 60 * 1000;

const refused = (code: Refusal["code"], layer: Refusal["layer"], message: string, retryAt?: Date): ActionOutcome => ({
  status: "refused",
  refusal: retryAt ? { code, layer, message, retryAt } : { code, layer, message },
});
const keyUnusable = (): ActionOutcome => refused("policy_action_denied", "policy", KEY_UNUSABLE);
/** How soon the agent tries again past the sponsor's ceiling: 15 minutes, plus up to 15 more spread at random. */
export const SPONSOR_BUSY_RETRY_MIN_MS = 15 * 60 * 1000;
export const SPONSOR_BUSY_RETRY_SPREAD_MS = 15 * 60 * 1000;
export function sponsorBusyRetryAt(now = new Date(), random = Math.random): Date {
  return new Date(now.getTime() + SPONSOR_BUSY_RETRY_MIN_MS + Math.floor(random() * SPONSOR_BUSY_RETRY_SPREAD_MS));
}
const accepted = (correlationId: string): ActionOutcome => ({ status: "accepted", correlationId, simulated: false });
const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString("hex");

/**
 * The vault's refusal as the engine reads it (lib/pay.ts problemFromRefusal):
 * a low balance waits for money, the weekly limit waits for it to refill,
 * paused waits for payments to be turned back on; everything else is final and
 * goes to the owner, in the vault's own plain words.
 */
export function refusalForSuiVaultCode(code: number, now = new Date()): Refusal {
  const reason = refusalForSuiVaultError(code).reason;
  switch (code) {
    case SUI_VAULT_ERRORS.ELowBalance:
      return { code: "insufficient_balance", layer: "balance", message: reason };
    case SUI_VAULT_ERRORS.EOverWeeklyCap:
      return { code: "spend_budget_exceeded", layer: "budget", message: reason };
    case SUI_VAULT_ERRORS.EOverPaymentCap:
    case SUI_VAULT_ERRORS.EOverOrder:
      return { code: "policy_transaction_limit_exceeded", layer: "policy", message: reason };
    // vault.move agent_spend checks the version, the agent, paused and the amount before the used key: a replay of a
    // payment that already went through can be refused for these, so the next try keeps the same key.
    case SUI_VAULT_ERRORS.EFrozen:
      return { code: "wallet_frozen", layer: "policy", message: reason, keepKey: true };
    case SUI_VAULT_ERRORS.EWrongVersion:
    case SUI_VAULT_ERRORS.ENotAgent:
    case SUI_VAULT_ERRORS.EBadAmount:
      return { code: "policy_action_denied", layer: "policy", message: reason, keepKey: true };
    case SUI_VAULT_ERRORS.ENotPayee:
    case SUI_VAULT_ERRORS.ENoOrder:
      return { code: "policy_destination_denied", layer: "policy", message: reason };
    case SUI_VAULT_ERRORS.EPeriodPaid:
      // Not this payment's own earlier try (agent_spend checks the used key first, and that comes back as paid).
      // The order's last paid period only moves up, so this means THIS period or a LATER one was paid: lib/pay.ts
      // treats it as done only when Bursr has that period's payment, and otherwise hands it to the owner, whose
      // owner_pay_order can still pay an earlier period.
      return { code: "period_already_paid", layer: "policy", message: reason };
    case SUI_VAULT_ERRORS.EPeriodTooFar:
      // The vault's clock is a little ahead of Bursr's route at a week boundary: a wait, not a failure. retryAt makes it
      // an uncounted try (lib/pay.ts), so the same key is replayed.
      return { code: "policy_action_denied", layer: "policy", message: NOT_STARTED, retryAt: new Date(now.getTime() + HOUR_MS) };
    case SUI_VAULT_ERRORS.EPeriodPast:
      // The week or month ended between the route and the payment: the owner pays it (lib/pay.ts).
      return { code: "period_past", layer: "policy", message: reason };
    default:
      return { code: "policy_action_denied", layer: "policy", message: reason };
  }
}

/** A minute past the start of the business's next day, in its time zone: when its daily fee allowance is fresh. */
export function startOfTomorrow(now: Date, timeZone: string): Date {
  const [y, m, d] = addDays(localDay(now, timeZone), 1).split("-").map(Number);
  const midnightUtc = Date.UTC(y, m - 1, d);
  // The zone's offset (minutes) near that midnight, read again at the first guess in case daylight saving changes overnight.
  const offsetAt = (at: number) => suiTzShifted(timeZone, new Date(at)) - 840;
  const guess = midnightUtc - offsetAt(midnightUtc) * 60_000;
  return new Date(midnightUtc - offsetAt(guess) * 60_000 + 60_000);
}

/**
 * 1Click's status of a payment the vault made to its deposit address (docs.near-intents.org check-swap-execution-status):
 * SUCCESS is delivered; REFUNDED and INCOMPLETE_DEPOSIT (a short deposit, sent back) came back to the vault (refundTo;
 * shieldArrivals pulls it into the balance); FAILED is failed; PENDING_DEPOSIT, KNOWN_DEPOSIT_TX and PROCESSING are still
 * on their way. Where it delivers comes from 1Click's copy of the original request, for lib/pay.ts to compare with the saved details.
 */
export function oneClickOutcome(s: StatusResponse): Outcome {
  const req = s.quoteResponse?.quoteRequest;
  const deliveredTo = req?.recipient && req.destinationAsset ? { deliveredTo: { recipient: req.recipient, asset: req.destinationAsset } } : {};
  switch (s.status) {
    case "SUCCESS": {
      const dest = s.swapDetails?.destinationChainTxHashes?.[0];
      const hash = dest?.hash;
      const url = hash ? httpsUrl(dest?.explorerUrl) : null;
      const out = s.swapDetails?.amountOut;
      return {
        state: "done",
        ...(hash ? { txHash: hash } : {}),
        ...(url ? { txUrl: url } : {}),
        ...(out !== undefined && /^\d+$/.test(out) ? { amountOut: BigInt(out) } : {}),
        ...deliveredTo,
      };
    }
    case "REFUNDED":
      return { state: "refunded", reason: "It didn't reach them, and the money came back to your Bursr wallet.", ...refundOf(s, "REFUNDED"), ...deliveredTo };
    case "FAILED":
      return { state: "failed", reason: "The exchange service couldn't deliver it. Any money it sends back goes straight into your Bursr wallet.", ...deliveredTo };
    // "Deposit below required amount": 1Click refunds it to refundTo, the vault.
    case "INCOMPLETE_DEPOSIT":
      return { state: "refunded", reason: "The exchange service got less than this payment needed, so it didn't go through. The money comes back to your Bursr wallet.", ...refundOf(s, "INCOMPLETE_DEPOSIT"), ...deliveredTo };
    default:
      return { state: "pending", reason: s.status, ...deliveredTo };
  }
}

/** What 1Click says it sent back (`swapDetails.refundedAmount`), only when it is a whole number above 0: the proof a re-pay needs. */
function refundOf(s: StatusResponse, status: "REFUNDED" | "INCOMPLETE_DEPOSIT"): { refund?: { status: typeof status; amount: bigint } } {
  const raw = s.swapDetails?.refundedAmount;
  return raw !== undefined && /^\d{1,30}$/.test(raw) && BigInt(raw) > 0n ? { refund: { status, amount: BigInt(raw) } } : {};
}

/** The link as given when it is a well-formed https URL (no other scheme, so never a `javascript:` link), else null. */
export function httpsUrl(raw: string | undefined | null): string | null {
  if (!raw || raw.length > 2048) return null;
  try {
    const u = new URL(raw);
    return u.protocol === "https:" && u.hostname ? u.href : null;
  } catch {
    return null;
  }
}

export class SuiVaultAccount implements AgentAccount {
  readonly backend = "sui" as const;

  constructor(private readonly cfg: SuiVaultConfig) {}

  async status(): Promise<AccountStatus> {
    const v = await readVault(this.cfg.vaultId);
    const usdc = suiUsdcToken();
    const windowStarted = v.windowStartMs > 0;
    const windowEndMs = v.windowStartMs + WEEK_MS;
    const expired = windowStarted && Date.now() >= windowEndMs;
    return {
      backend: this.backend,
      agentId: this.cfg.vaultId,
      frozen: v.frozen,
      policy: { ...this.cfg.policy, frozen: v.frozen },
      policyRevision: this.cfg.policyRevision,
      spentThisWeekUsd: expired ? 0n : rescale(v.spentInWindow, usdc.decimals, USD_DECIMALS),
      // An expired window has no reset date: the next one starts with the next payment.
      weekResetsAt: windowStarted && !expired ? new Date(windowEndMs) : null,
      balances: { [usdc.assetId]: v.balance },
    };
  }

  /** Why a request can't be a vault payment, before anything is built; null when it can be. */
  private unpayable(req: ActionRequest): ActionOutcome | null {
    if (req.kind !== "withdraw") return refused("policy_action_denied", "policy", ONLY_SENDS);
    if (req.chain !== "sui" || req.asset !== suiUsdcToken().assetId) return refused("policy_asset_denied", "policy", NOT_USDC_ON_SUI);
    if (!isValidSuiAddress(req.recipient)) return refused("policy_destination_denied", "policy", NOT_SUI_ADDRESS);
    if (req.amount <= 0n) return refused("policy_action_denied", "policy", refusalForSuiVaultError(SUI_VAULT_ERRORS.EBadAmount).reason);
    if (req.amount > U64_MAX) return refused("policy_transaction_limit_exceeded", "policy", refusalForSuiVaultError(SUI_VAULT_ERRORS.EOverPaymentCap).reason);
    if (req.order && (!req.order.person || !Number.isSafeInteger(req.order.period) || req.order.period < 0)) {
      return refused("policy_action_denied", "policy", NO_PERIOD);
    }
    return null;
  }

  /**
   * The vault call, in the contract's argument order (vault.move):
   *   pay<USDC>(vault, clock, key, to, amount)
   *   pay_order<USDC>(vault, clock, key, person, period, to, amount)
   */
  private transaction(req: Extract<ActionRequest, { kind: "withdraw" }>, key: Uint8Array): Transaction {
    const { packageId, usdcType } = suiNetwork();
    const tx = new Transaction();
    const head = [tx.object(this.cfg.vaultId), tx.object.clock(), tx.pure.vector("u8", Array.from(key))];
    const tail = [tx.pure.address(normalizeSuiAddress(req.recipient)), tx.pure.u64(req.amount)];
    if (req.order) {
      tx.moveCall({
        target: `${packageId}::vault::pay_order`,
        typeArguments: [usdcType],
        arguments: [...head, tx.pure.vector("u8", Array.from(suiPersonKey(req.order.person))), tx.pure.u64(req.order.period), ...tail],
      });
    } else {
      tx.moveCall({ target: `${packageId}::vault::pay`, typeArguments: [usdcType], arguments: [...head, ...tail] });
    }
    return tx;
  }

  /** The vault's refusal: an already-used key means an earlier try paid it. */
  private vaultRefused(e: SuiVaultRefusal, key: Uint8Array): ActionOutcome {
    if (e.code === SUI_VAULT_ERRORS.EAlreadyPaid) return accepted(`${ALREADY_PAID}${hex(key)}`);
    return { status: "refused", refusal: refusalForSuiVaultCode(e.code) };
  }

  /** The agent's key, or null if it can't be read. The SDK's error quotes the key (bech32 checksum), so it is dropped here, unread. */
  private agentKeypair(): Ed25519Keypair | null {
    try {
      return Ed25519Keypair.fromSecretKey(this.cfg.agentSecret);
    } catch {
      return null;
    }
  }

  /** Nothing was sent: the network, the sponsor or the key couldn't take it just now. Retried with backoff. */
  private notSent(e: unknown): ActionOutcome {
    return refused("network_error", "request", friendlyError(e, "Bursr couldn't reach the Sui network just now. Nothing was sent."));
  }

  /** Bursr's daily fee allowance is used up: nothing was sent; try again when the business's next day starts. */
  private async feeUsedUp(db: PrismaClient): Promise<ActionOutcome> {
    let retryAt: Date;
    try {
      const business = await getBusiness(db);
      retryAt = startOfTomorrow(new Date(), business?.rules.timeZone ?? "UTC");
    } catch {
      retryAt = new Date(Date.now() + 60 * 60 * 1000);
    }
    return refused("network_fee_allowance_used_up", "request", SUI_FEE_BUDGET_USED_UP, retryAt);
  }

  /**
   * Bursr's sponsor is past its daily ceiling across every business: nothing was sent. Tried again in 15-30 minutes
   * (spread, so businesses don't all come back at once), not tomorrow: what fills the ceiling may be approvals held
   * but never signed, which lapse within minutes.
   */
  private sponsorBusy(): ActionOutcome {
    return refused("network_fee_allowance_used_up", "request", SUI_SPONSOR_BUSY_AGENT, sponsorBusyRetryAt());
  }

  /** What sending cost the sponsor, counted against the business's allowance. Never throws: a lost count must not turn a payment into "not paid". */
  private async countFee(db: PrismaClient, mist: bigint, hold: SuiFeeHold): Promise<void> {
    try {
      await recordSponsorSpend(db, mist, { hold });
    } catch (e) {
      console.error("Bursr couldn't count a network fee it paid:", e instanceof Error ? e.message : String(e));
    }
  }

  /**
   * The agent's emergency stop: vault::freeze_payments<USDC>(vault), sent by the agent with Bursr's sponsor paying the
   * fee (the agent may freeze, never unfreeze: vault.move). Throws when it can't, or when the network didn't confirm it.
   * A safety action: never refused for the business's fee allowance or the sponsor's ceiling, but its spend is counted.
   * A wallet that is paused already isn't paused again (AlreadyPausedError): that would only spend Bursr's fee.
   */
  async freezePayments(): Promise<void> {
    const db = this.cfg.db;
    if (!db) throw new Error(NO_RECORDS);
    const agent = this.agentKeypair();
    if (!agent) throw new Error(KEY_UNUSABLE);
    if ((await readVault(this.cfg.vaultId, this.cfg.client ? { client: this.cfg.client } : {})).frozen) throw new AlreadyPausedError();
    const { packageId, usdcType } = suiNetwork();
    const tx = new Transaction();
    tx.moveCall({ target: `${packageId}::vault::freeze_payments`, typeArguments: [usdcType], arguments: [tx.object(this.cfg.vaultId)] });
    const built = await buildAgentFreezeSponsored(tx, agent.toSuiAddress(), db, { client: this.cfg.client, sponsor: this.cfg.sponsor });
    let sending = false;
    let result: unknown = undefined;
    try {
      // The node must be this build's network before the agent signs (a refusal here sends nothing).
      await verifySuiChain(this.cfg.client ?? suiClient());
      const { signature } = await agent.signTransaction(built.bytes);
      sending = true;
      result = await executeSigned(built.bytes, [signature, built.sponsorSignature], { client: this.cfg.client });
    } catch (e) {
      result = e;
      // A chain refusal (before signing, or executeSigned's backstop) sent nothing: no fee is counted.
      if (isChainRefusal(e)) sending = false;
      throw e;
    } finally {
      if (sending) await this.countFee(db, sponsorChargeOf(result, built.bytes), built.hold);
      else built.hold.release();
    }
  }

  async execute(req: ActionRequest, idempotencyKey: string): Promise<ActionOutcome> {
    const bad = this.unpayable(req);
    if (bad) return bad;
    if (req.kind !== "withdraw") return refused("policy_action_denied", "policy", ONLY_SENDS);
    const db = this.cfg.db;
    // Never sponsor outside the business's fee allowance.
    if (!db) return refused("policy_action_denied", "policy", NO_RECORDS);
    const key = suiPaymentKey(idempotencyKey);
    const agent = this.agentKeypair();
    if (!agent) return keyUnusable();

    let built: SuiSponsored & { hold: SuiFeeHold };
    try {
      built = await buildAgentSponsored(this.transaction(req, key), agent.toSuiAddress(), db, { client: this.cfg.client, sponsor: this.cfg.sponsor });
    } catch (e) {
      // Nothing was signed or held.
      if (e instanceof SuiVaultRefusal) return this.vaultRefused(e, key);
      if (e instanceof SuiSponsorBusy) return this.sponsorBusy();
      if (e instanceof SuiFeeBudgetUsedUp) return this.feeUsedUp(db);
      return this.notSent(e);
    }

    let maxEpoch: string | null = null;
    try {
      maxEpoch = maxEpochOf(built.bytes);
    } catch {
      // No readable expiry: outcome() keeps waiting rather than call it failed.
    }
    const ref = (digest: string) => (maxEpoch ? `${digest}@${maxEpoch}` : digest);

    let sending = false;
    let result: unknown = undefined;
    try {
      // The node must be this build's network before the agent signs: a refusal here is certainly not sent.
      await verifySuiChain(this.cfg.client ?? suiClient());
      const { signature } = await agent.signTransaction(built.bytes);
      sending = true;
      const executed = await executeSigned(built.bytes, [signature, built.sponsorSignature], { client: this.cfg.client });
      result = executed;
      return accepted(ref(executed.digest));
    } catch (e) {
      result = e;
      // A chain refusal (here or executeSigned's backstop) happens before anything reaches the network.
      if (!sending || isChainRefusal(e)) {
        sending = false;
        return this.notSent(e);
      }
      if (e instanceof SuiVaultRefusal) return this.vaultRefused(e, key);
      if (e instanceof SuiOutcomeUnknown) return accepted(ref(e.digest));
      // Certainly not paid: turned away unrun, or it ran and failed (the network then reports the fee it burned).
      if (isRejection((e as { cause?: unknown } | null)?.cause) || (e instanceof Error && Object.hasOwn(e, "gasUsed"))) return this.notSent(e);
      // Anything else after sending may have gone through: never "not paid"; outcome() finds out. Counted like an
      // unknown outcome: the most it can cost.
      result = new SuiOutcomeUnknown(built.digest, { cause: e });
      return accepted(ref(built.digest));
    } finally {
      if (sending) await this.countFee(db, sponsorChargeOf(result, built.bytes), built.hold);
      else built.hold.release();
    }
  }

  /** What the vault would say to this payment, by simulation: nothing signed, sent or charged. */
  async preview(req: ActionRequest): Promise<ActionOutcome> {
    const bad = this.unpayable(req);
    if (bad) return bad;
    if (req.kind !== "withdraw") return refused("policy_action_denied", "policy", ONLY_SENDS);
    const key = suiPaymentKey(`preview:${Date.now()}`);
    const agent = this.agentKeypair();
    if (!agent) return keyUnusable();
    try {
      await simulateSponsored(this.transaction(req, key), agent.toSuiAddress(), { client: this.cfg.client, sponsor: this.cfg.sponsor });
    } catch (e) {
      if (e instanceof SuiVaultRefusal) return this.vaultRefused(e, key);
      throw e;
    }
    return accepted("preview");
  }

  /**
   * Whether a payment already went out with this key (vault.move `used_keys`, read directly: no simulation, so a
   * paused vault or a changed limit can't hide the answer). `already-paid:<key hex>` when one did, which outcome()
   * reads as paid; null when none did. Throws when the vault's records can't be read.
   */
  async alreadyPaid(idempotencyKey: string): Promise<string | null> {
    const key = suiPaymentKey(idempotencyKey);
    const v = await readVault(this.cfg.vaultId, this.cfg.client ? { client: this.cfg.client } : {});
    if (!v.usedKeysTable) throw new Error("Bursr couldn't read your wallet's payment records just now.");
    const used = await vaultKeyUsed(v.usedKeysTable, key, this.cfg.client ? { client: this.cfg.client } : {});
    return used ? `${ALREADY_PAID}${hex(key)}` : null;
  }

  /** The person's standing order as the vault keeps it (vault.move StandingOrder): paid at all, and the latest period. */
  async standingOrder(person: string): Promise<{ paid: boolean; lastPeriod: number } | null> {
    const opts = this.cfg.client ? { client: this.cfg.client } : {};
    const v = await readVault(this.cfg.vaultId, opts);
    if (!v.ordersTable) throw new Error("Bursr couldn't read your wallet's standing orders.");
    const order = (await readVaultOrderRecords(v.ordersTable, [person], opts))[person];
    return order ? { paid: order.paid, lastPeriod: order.lastPeriod } : null;
  }

  /**
   * Checks a payment by digest, for the settle loop that polls this between
   * every attempt (lib/pay.ts settle()): one read, never a wait, so polling
   * never blocks for up to a minute at a time (checkOutcome, in lib/sui.ts,
   * is for the owner's submit path right after executing, not for polling).
   */
  async outcome(correlationId: string): Promise<Outcome> {
    // The vault had already paid this key: an earlier attempt went through.
    if (correlationId.startsWith(ALREADY_PAID)) return { state: "done" };
    // A payment to someone on another chain: 1Click's status for the deposit address the vault paid.
    if (correlationId.startsWith(ONECLICK_REF)) return oneClickOutcome(await getStatus(correlationId.slice(ONECLICK_REF.length)));
    // A naira payout (the vault paid Linq's deposit address): Linq's status says how the bank payout ended.
    if (correlationId.startsWith(LINQ_REF)) {
      const id = correlationId.slice(LINQ_REF.length);
      // A practice order on testnet (lib/sui-practice.ts): asked only once the vault's payment to it is confirmed.
      if (isSuiPracticeOrderId(id)) return practiceLinqOutcome(id);
      const status = this.cfg.linqStatus ?? ((orderId: string) => linqFromEnv().status(orderId));
      return linqOutcome((await status(id)).status);
    }
    // `<digest>@<maxEpoch>`: past its last epoch and unknown to the network, it can never run (failed, nothing sent).
    const [digest, maxEpoch] = correlationId.split("@");
    const options: { client?: SuiGrpcClient; maxEpoch?: string } = {};
    if (maxEpoch) options.maxEpoch = maxEpoch;
    if (this.cfg.client) options.client = this.cfg.client;
    const s = await transactionStatus(digest, options);
    if (s.state === "pending") return { state: "pending", reason: "NOT_FOUND" };
    if (s.state === "done") return { state: "done", txHash: digest };
    // This one failed because an earlier transaction with the same key already paid: the payment was made.
    if (s.abortCode === SUI_VAULT_ERRORS.EAlreadyPaid) return { state: "done" };
    const reason = s.abortCode !== undefined ? refusalForSuiVaultCode(s.abortCode).message : "The payment failed on Sui, so nothing was sent.";
    return { state: "failed", txHash: digest, reason };
  }

  /**
   * Pulls USDC sent to the vault's address (coins, and its address balance:
   * 1Click refunds and deliveries arrive that way) into its balance; the amount
   * reported counts both. Never throws into the engine: a sweep failure is
   * logged and treated as nothing swept, the same as the other live backends.
   */
  async shieldArrivals(): Promise<{ asset: string; amount: bigint }[]> {
    const usdc = suiUsdcToken();
    // Never sponsored outside the business's allowances: without its records there is no sweep.
    const db = this.cfg.db;
    if (!db) return [];
    try {
      const swept = await sweepIntoVault(this.cfg.vaultId, { db });
      if (swept.amount <= 0n) return [];
      // A refund from Linq for a naira payout or cash-out it hadn't confirmed (held): matched by exact amount.
      if (swept.arrivals?.length) {
        try {
          await matchLinqRefunds(db, swept.arrivals);
        } catch (e) {
          console.error("Bursr couldn't check money that came back from the naira service:", e instanceof Error ? e.message : String(e));
        }
      }
      return [{ asset: usdc.assetId, amount: swept.amount }];
    } catch (e) {
      // The message only: an error's cause chain could carry request details.
      console.error("Bursr couldn't pull money sent to your Sui wallet into its balance:", e instanceof Error ? e.message : String(e));
      return [];
    }
  }
}
