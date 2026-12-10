import { randomBytes } from "node:crypto";
import type { Policy } from "@near-intents-agent-api/sdk";
import { Ed25519Keypair } from "@mysten/sui/keypairs/ed25519";
import { Transaction, TransactionDataBuilder, type TransactionArgument } from "@mysten/sui/transactions";
import { isValidSuiAddress, normalizeStructTag, normalizeSuiAddress, toBase64 } from "@mysten/sui/utils";
import { verifyTransactionSignature } from "@mysten/sui/verify";
import type { PrismaClient } from "./generated/prisma/client";
import { isOnPayoutHold, PayoutSchema, samePayout, type Payout } from "./domain";
import { dataKey, openGrant, sealGrant } from "./grant-store";
import { formatUsd, rescale, USD_DECIMALS } from "./money";
import { isOwnerSession, type OwnerSession } from "./owner";
import { desiredPolicy, NotOwnerError, setFrozen } from "./owner-actions";
import { ownerAddress, ownerChain } from "./owner-id";
import { passkeyConfig } from "./passkey";
import { payeeDiff } from "./stellar-vault";
import { getAccountRecord, getBusiness, getPayee, listPayees } from "./store";
import {
  buildOwnerFreezeSponsored,
  buildSponsored,
  checkOutcome,
  claimWalletCreation,
  executeSigned,
  maxEpochOf,
  neverHappened,
  readVault,
  readVaultOrderRecords,
  readVaultOrders,
  recordSponsorSpend,
  sponsorChargeOf,
  releaseWalletCreation,
  SUI_ONE_WALLET_A_DAY,
  SUI_OWNER_FEE_USED_UP,
  SUI_SPONSOR_BUSY,
  SuiFeeBudgetUsedUp,
  SuiFeeTooHigh,
  SuiOutcomeUnknown,
  SuiSponsorBusy,
  SuiVaultRefusal,
  vaultKeyUsed,
  walletCreatedToday,
  type SuiExecuted,
  type SuiFeeHold,
  type SuiVaultState,
} from "./sui";
import { isRateLimited, LinqError } from "./linq";
import { rampProvider, verifyRampPerson, type RampPersonInput, type RampPersonView } from "./ramp-orders";
import { finishPracticeSuiNairaIn, placeSuiNairaIn, type SuiNairaInView } from "./sui-naira-in";
import type { OffRampOrder } from "./ramp";
import {
  CASH_OUT_ALREADY_PAID,
  cashOutFeeKey,
  cashOutKey,
  cashOutSetupClaim,
  cashOutToApprove,
  claimSuiCashOut,
  markSuiCashOutSending,
  placeSuiCashOut,
  recordSuiCashOutSent,
  releaseSuiCashOut,
  suiCashOutNotSent,
  type SuiCashOutView,
} from "./sui-cash-out";
import { LINQ_NO_ANSWER } from "./sui-cash-out";
import { suiFeeCredit, suiFeeWords, takeSuiFeeCredit } from "./sui-naira";
import type { SuiFeeRecord } from "./sui-naira";
import { BURSR_FEE_ADDRESS, claimSuiSetupFee, keptNairaQuote, LINQ_WINDOW_MS, linqOrderFresh, linqOrderKey, orderPays, nairaBankFor, savedLinqOrder, suiEarningsAddress, suiNairaFees, withLinqSlot, type LinqOrderSaved } from "./sui-naira";
import { isNairaPayout, parseNairaAddress } from "./naira-payee";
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
  suiHeldWords,
  suiOrderWords,
  suiStateNow,
  type SuiHeld,
  updateSignedSuiState,
  type SuiChainState,
} from "./sui-state";
import {
  crossCameBackMarked,
  claimOwnerPay,
  markOwnerPaySending,
  savedOwnerLive,
  withCrossCameBack,
  withOwnerLive,
  type OwnerLiveQuote,
  OWNER_CLAIM_GRACE_MS,
  ownerAlreadyPaidRef,
  ownerPayKey,
  ownerPayKindFor,
  recordOwnerPaid,
  releaseOwnerPay,
  settleOwnerPays,
  type SuiOwnerPayKind,
} from "./sui-owner-pay";
import { ALREADY_PAUSED } from "./agent-account/types";
import { checkSuiCrossQuote, isSuiOwnerCode, isSuiOwnerPayingCode, provenCrossRefund, sameAddressOn, SUI_NEEDS_MEMO, SUI_QUOTE_MARGIN_MS, suiOwnerCode } from "./sui-route";
import { liveQuoteFromSui, ONECLICK_MAINNET_ONLY, onSuiMainnet } from "./oneclick";
import { amountOutFor } from "./quotes";
import { chainName } from "./tokens";
import { checkNairaRate, formatNaira, nairaCeilingUnits, nairaQuote, nairaToUsdMicros, paysInNaira, rateWords, suiNairaRate } from "./naira-pay";
import { SUI_VAULT_ERRORS, suiPaymentKey, suiPeriodFor, suiPeriodIndex, suiPersonKey, suiVaultLimits } from "./sui-vault";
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
// - Bursr pays each approval's network fee, from the business's own daily
//   allowance for owner approvals (0.5 SUI, SUI_DAILY_OWNER_FEE_BUDGET) and
//   within the sponsor's ceiling across every business (lib/sui.ts): held when
//   the approval is prepared, recorded when it is sent, released when it never
//   is. Past the allowance the owner is told to try again tomorrow, past the
//   owners' share of the ceiling (60%, the rest kept for agent payments) that
//   Bursr is busy. Pausing payments (agent_freeze) is never refused for the
//   allowance (the first 3 a UTC day skip the ceiling too), but still counted.
// - At most MAX_PENDING_APPROVALS (3) approvals wait for the passkey per
//   business, one per kind: a new one of a kind replaces the older one and
//   frees what it held (withApprovalSlot).
// - A sign-in (passkey address) creates at most one wallet a UTC day: checked
//   when setup is prepared, claimed with a compare-and-set right before it is
//   sent, and given back if it certainly created nothing.

export type SuiOwnerKind = "vault_create" | "rules_update" | "agent_freeze" | "agent_unfreeze" | "withdraw" | SuiOwnerPayKind | "rate_update" | "cash_out";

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
  pay_order_owner: "You paid a week or month yourself",
  pay_owner: "You paid someone yourself",
  pay_naira_owner: "You paid someone in naira yourself",
  pay_crosschain_owner: "You paid a week or month yourself, on another chain",
  rate_update: "You let the agent pay someone's naira pay at today's rate",
  cash_out: "You cashed out to your bank",
};

const FEE_WORDS = "Bursr pays the network fee.";
const TIMED_OUT = "This confirmation ran out of time. Please press the button again.";
const UNRECORDED = SUI_UNRECORDED;
const SETUP_FAILED = "Setting up your Bursr wallet didn't go through, so nothing changed. Please try again.";
const TOO_MANY_PEOPLE = "That's a lot of people for one approval. Set up with fewer, then add the rest.";
const TOO_MANY_CHANGES = "That's a lot of changes for one approval. Make some now and the rest after.";
const WRONG_APPROVAL = "This payment needs a different approval. Refresh the page and try again.";
const NOT_WAITING = "This payment isn't waiting for you any more.";
const BEING_PAID = "This payment is already being paid from your Bursr wallet. Finish or cancel that approval first, or wait a moment.";
const ALREADY_PAID_NOW = "This payment was already paid.";
const ONLY_SUI_USDC = "Your Bursr wallet only pays USDC to a Sui address, so it can't pay this one.";
const CONFIRM_CHANGES = "Their regular pay has changes you haven't confirmed yet. Confirm your changes first, then the agent pays it.";
const NAIRA_NOT_HERE = "Paying people in naira isn't available here yet.";
const NAIRA_BUSY = "The naira service is busy just now. Try again in a minute.";
const NAIRA_EXPIRED = "This naira payment's order ran out of time, so nothing was sent. Press Pay it yourself again for a fresh one.";
const NAIRA_CLOSED = "The naira service's order isn't open any more, so nothing was sent. Press Pay it yourself again for a fresh one.";
const CREDIT_CHANGED = "Your Bursr fee credit just changed. Press the button again to see the new amount.";
/**
 * The owner's naira order is reused only while young enough to outlast the approval card (4 minutes), its grace
 * (1 minute) and a margin: Linq's deposit window is 10 minutes, and a late deposit is never sent.
 */
const OWNER_LINQ_MAX_AGE_MS = LINQ_WINDOW_MS - APPROVAL_MS - OWNER_CLAIM_GRACE_MS - 2 * 60_000;
/** Right before sending, the order must still have this long left. */
const OWNER_LINQ_SEND_BY_MS = LINQ_WINDOW_MS - 60_000;

/** "Pay it yourself": the payment it pays, from the plan item and the payee record (never from the browser). */
interface OwnerPay {
  itemId: string;
  /** "owner_paying:<kind>": the item's claim while this approval lives (lib/sui-owner-pay.ts). */
  payingCode: string;
  /** `<digest>@<maxEpoch>`, written on the item right before sending. */
  ref: string;
  /** The saved Sui address the transaction pays, normalized. */
  to: string;
  /** The item's tries when prepared: its key is `<id>:owner:<attempts>`. */
  attempts: number;
  /** pay_naira_owner: the naira order it pays (`to` is its deposit address), checked again right before sending (Linq is asked too). */
  naira?: { requestedAt: string; bankCode: string; accountNumber: string; linqOrderId: string | null };
  /**
   * pay_crosschain_owner: 1Click's quote it pays (`to` is its deposit address): its deadline, who and what it delivers to,
   * the week or month it marks, and whether the vault's mark on that period was proven to have come back.
   */
  cross?: { deadline: string; recipient: string; assetId: string; period: number; every: "week" | "month"; cameBack: boolean };
  /** pay_order_owner: the week or month it marks on their standing order, checked again right before sending. */
  order?: { period: number; every: "week" | "month" };
}

interface Pending {
  kind: SuiOwnerKind;
  ownerId: string;
  /** The business it is for: at most MAX_PENDING_APPROVALS wait per business (withApprovalSlot). */
  businessId: string;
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
  pay?: OwnerPay;
  /** rate_update: the person's new standing order (with the rate it was signed at), and their price at that rate. */
  rate?: RateChange;
  /** cash_out: the order this approval holds (its claim on the order), and its `<digest>@<maxEpoch>`. */
  cashOut?: { orderId: string; claimRef: string; ref: string };
  /** rules_update: Bursr's record of what was signed, as it was when this was prepared (JSON; null = none). */
  signedBefore?: string | null;
  /** Sent, but the network couldn't confirm: a second submit checks instead of sending again. */
  sent?: boolean;
  /** Claimed by a submit that hasn't finished: no other submit may use it. */
  inFlight?: boolean;
  /** The owner's fee allowance (and the sponsor's ceiling) held for this approval until it is sent or dropped. */
  hold?: SuiFeeHold;
}

// Prepared approvals, by correlation id, for the few minutes they are valid.
const pending = new Map<string, Pending>();
// Owners with a setup being prepared right now (one at a time per owner, in this process).
const preparingSetup = new Set<string>();
// A settle running for an owner: a second caller joins it instead of settling again.
const settling = new Map<string, Promise<"none" | "done" | "failed" | "unknown">>();

/** Forgets an approval, freeing the fee allowance it held (a no-op once its spend was recorded). */
function dropPending(id: string) {
  pending.get(id)?.hold?.release();
  pending.delete(id);
}

let sweeper: ReturnType<typeof setInterval> | null = null;
function forgetExpired(now = Date.now()) {
  for (const [id, e] of pending) if (e.expiresAt < now && !e.inFlight) dropPending(id);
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
export async function desiredSuiState(db: PrismaClient): Promise<{ policy: Policy; state: SuiChainState; held: SuiHeld[] } | null> {
  const business = await getBusiness(db);
  const policy = await desiredPolicy(db);
  if (!business || !policy) return null;
  const payees = await listPayees(db);
  for (const d of (policy.destinations?.list ?? []) as { chain?: string; address: string }[]) {
    if (d.chain !== "sui" || isValidSuiAddress(d.address)) continue;
    const who = payees.find((p) => p.payout.token.chain === "sui" && p.payout.address === d.address)?.name;
    throw new Error(`${who ? `${who}'s` : "A"} Sui address isn't valid. Fix it on the People page, then try again.`);
  }
  // Someone whose naira pay waits for a proper rate keeps their signed order (held): it never blocks other changes.
  return { policy, ...(await suiStateNow(db, business.rules, payees)) };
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
  // Bursr's own address for its naira fees, named plainly on the approval card.
  const fee = suiEarningsAddress();
  if (fee) byAddress.set(fee, BURSR_FEE_ADDRESS);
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
    lines.push(suiOrderWords(names.person(id), o));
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

/**
 * A confirmed rules_update into Bursr's record of what was signed. If the record is still the one this change was
 * worked out from, it is the change's state. If something was written meanwhile (a "Pay it" for someone's naira
 * pay), each order this change didn't set keeps the newer record's entry when the vault's own max for that person
 * matches it; everything this change set is the change's. Written with a compare-and-set, so nothing is lost.
 */
async function saveRulesState(db: PrismaClient, entry: Pending) {
  const want = entry.state!;
  const set = new Set(entry.adds?.orders ?? []);
  const before = entry.signedBefore ?? null;
  const current = await signedSuiState(db);
  if (JSON.stringify(current) === before || !current) {
    const written = await updateSignedSuiState(db, (now) => (JSON.stringify(now) === before || !now ? want : null));
    if (JSON.stringify(written) === JSON.stringify(want)) return;
  }
  // The record moved on: ask the vault which of the newer entries it really holds.
  // If the vault can't be read, nothing newer is kept: the change's own state is written (Bursr's record is then at
  // most tighter than the vault, never looser), and the confirmed change is never reported as failed.
  const ids = Object.keys(want.orders).filter((id) => !set.has(id));
  let live: Awaited<ReturnType<typeof readVaultOrders>> = {};
  try {
    const record = await getAccountRecord(db);
    const chain = record ? await readVault(record.agentId) : null;
    live = chain?.ordersTable ? await readVaultOrders(chain.ordersTable, ids) : {};
  } catch {
    live = {};
  }
  await updateSignedSuiState(db, (now) => {
    const orders: SuiChainState["orders"] = {};
    for (const [id, o] of Object.entries(want.orders)) {
      const newer = now?.orders[id];
      const keep = !set.has(id) && newer && newer.kind === o.kind && live[id] && live[id].max === BigInt(newer.max) && live[id].kind === newer.kind;
      orders[id] = keep ? newer : o;
    }
    return { ...want, orders };
  });
}

/**
 * Builds and sponsors from the business's own daily allowance for owner approvals (pausing payments from none: it is
 * never refused); a fee over the ceiling, or an allowance used up, becomes plain words for this kind of approval.
 * `keepPaid`: a key already used stays a SuiVaultRefusal.
 */
async function sponsor(db: PrismaClient, kind: SuiOwnerKind, tx: Transaction, sender: string, tooBig: string, { keepPaid = false }: { keepPaid?: boolean } = {}) {
  try {
    return kind === "agent_freeze" ? await buildOwnerFreezeSponsored(tx, sender, db) : await buildSponsored(tx, sender, db);
  } catch (e) {
    if (e instanceof SuiSponsorBusy) throw new Error(SUI_SPONSOR_BUSY);
    if (e instanceof SuiFeeBudgetUsedUp) throw new Error(SUI_OWNER_FEE_USED_UP);
    if (e instanceof SuiFeeTooHigh) throw new Error(tooBig);
    if (e instanceof SuiVaultRefusal && keepPaid && e.code === SUI_VAULT_ERRORS.EAlreadyPaid) throw e;
    if (e instanceof SuiVaultRefusal) throw new Error(e.message);
    throw e;
  }
}

// --- "Pay it yourself" ------------------------------------------------------------------

/** "the week of 30 Nov", or "November 2026". */
function periodWords(every: "week" | "month", payPeriod: string): string {
  if (every === "week") return `the week of ${new Date(`${payPeriod}T12:00:00Z`).toLocaleDateString("en-GB", { day: "numeric", month: "short", timeZone: "UTC" })}`;
  return new Date(`${payPeriod}-15T12:00:00Z`).toLocaleDateString("en-GB", { month: "long", year: "numeric", timeZone: "UTC" });
}

/**
 * The person as they are now: not removed, still the details the payment was set up with, not on the 48-hour
 * hold, and paid in USDC on Sui. Their saved Sui address, normalized. Asked when preparing and again before sending.
 */
async function payeeNow(db: PrismaClient, item: { kind: string; payeeId: string; payout: string }, now = new Date()): Promise<string> {
  const payout = await payoutNow(db, item, now);
  const usdc = suiUsdcToken();
  if (payout.token.chain !== "sui" || payout.token.assetId !== usdc.assetId || !isValidSuiAddress(payout.address)) throw new Error(ONLY_SUI_USDC);
  return normalizeSuiAddress(payout.address);
}

/** The person as they are now (as payeeNow), paid in naira to a bank: their saved payout. */
async function nairaPayeeNow(db: PrismaClient, item: { kind: string; payeeId: string; payout: string }, now = new Date()): Promise<Payout> {
  const payout = await payoutNow(db, item, now);
  if (!isNairaPayout(payout)) throw new Error("They aren't paid in naira any more, so this can't be paid as it is.");
  return payout;
}

/** Not removed, still the details the payment was set up with, not on the 48-hour hold: their saved payout. */
async function payoutNow(db: PrismaClient, item: { kind: string; payeeId: string; payout: string }, now: Date): Promise<Payout> {
  const planned = PayoutSchema.nullable().parse(JSON.parse(item.payout));
  let payee: { payout: Payout; payoutChangedAt: string | null } | null;
  if (item.kind === "fee") {
    const fee = (await getBusiness(db))?.rules.fee;
    if (!fee) throw new Error("Bursr's fee was removed from your rules, so it isn't paid.");
    payee = { payout: fee.payout, payoutChangedAt: null };
  } else {
    payee = await getPayee(db, item.payeeId);
    if (!payee) throw new Error("You removed this person, so they can't be paid.");
  }
  if (!planned || !samePayout(payee.payout, planned)) throw new Error("Their payment details changed after this payment was set up, so it can't be paid as it is.");
  if (isOnPayoutHold(payee, now)) throw new Error("Their payment details changed recently and are on a 48-hour safety hold, so they can't be paid yet.");
  return payee.payout;
}

type ItemRow = NonNullable<Awaited<ReturnType<PrismaClient["planItem"]["findUnique"]>>>;

/** The parked item "Pay it yourself" pays: settled first, then still parked with the owner and of this approval's kind. */
async function parkedItem(db: PrismaClient, kind: SuiOwnerPayKind, itemId: string | undefined): Promise<ItemRow> {
  if (!itemId) throw new Error(WRONG_APPROVAL);
  // A claim that lapsed goes back to the owner, and one that was sent is asked of the network, first.
  await settleOwnerPays(db, { itemId });
  const item = await db.planItem.findUnique({ where: { id: itemId } });
  if (!item || item.placement !== "in") throw new Error(NOT_WAITING);
  if (item.payStatus === "sent" || item.payStatus === "delivered") throw new Error(ALREADY_PAID_NOW);
  if (item.payStatus === "paying" && isSuiOwnerPayingCode(item.payCode)) throw new Error(BEING_PAID);
  if (item.payStatus !== "waiting" || !isSuiOwnerCode(item.payCode)) throw new Error(NOT_WAITING);
  if (ownerPayKindFor(item) !== kind) throw new Error(WRONG_APPROVAL);
  return item;
}

/**
 * Bursr's own record: this payment, or this person's pay for that week or month, paid or on its way (being paid, or
 * tried with a reference that may have gone through). Refused in plain words when there is one.
 */
async function assertNoTwin(db: PrismaClient, item: ItemRow, byPeriod: boolean) {
  const every: "week" | "month" = item.payPeriod && /^\d{4}-\d{2}$/.test(item.payPeriod) ? "month" : "week";
  const same = [
    ...(item.kind === "wages" && item.payPeriod ? [{ payeeId: item.payeeId, kind: "wages", payPeriod: item.payPeriod }] : []),
    ...(item.invoiceId ? [{ invoiceId: item.invoiceId }] : []),
    ...(item.dueKey && !item.dueKey.startsWith("oneoff:") ? [{ dueKey: item.dueKey }] : []),
  ];
  const onItsWay = { OR: [{ payStatus: { in: ["sent", "delivered", "paying"] } }, { payStatus: "waiting", references: { not: "[]" } }] };
  const twins = same.length ? await db.planItem.findMany({ where: { id: { not: item.id }, OR: same, AND: [onItsWay] }, select: { payStatus: true } }) : [];
  if (twins.some((x) => x.payStatus === "sent" || x.payStatus === "delivered")) throw new Error(byPeriod ? `Already paid for that ${every}.` : ALREADY_PAID_NOW);
  if (twins.length) throw new Error(byPeriod ? `The agent is already paying this ${every}. Check back in a few minutes.` : "The agent is already paying this. Check back in a few minutes.");
}

/**
 * The owner's own payment of a parked item (lib/sui-route.ts "owner:<kind>"), built from the plan item and the
 * payee record only: owner_pay_order for regular pay (its week or month marked on the standing order, so the agent
 * can't pay it again), owner_pay for anything else. Refused in plain words when it can't or shouldn't be paid.
 */
async function payCalls(db: PrismaClient, tx: Transaction, vault: TransactionArgument, vaultId: string, kind: SuiOwnerPayKind, itemId: string | undefined) {
  const item = await parkedItem(db, kind, itemId);
  const to = await payeeNow(db, item);
  const every: "week" | "month" = item.payPeriod && /^\d{4}-\d{2}$/.test(item.payPeriod) ? "month" : "week";
  await assertNoTwin(db, item, kind === "pay_order_owner");

  const amount = rescale(BigInt(item.amountUsd), USD_DECIMALS, suiUsdcToken().decimals);
  if (amount <= 0n) throw new Error("This payment has no amount, so there's nothing to pay.");
  const chain = await readVault(vaultId);
  if (amount > chain.balance) throw new Error(`Your Bursr wallet holds ${usdText(chain.balance)}, less than this payment. Add money first.`);
  const key = tx.pure.vector("u8", Array.from(suiPaymentKey(ownerPayKey(item.id, item.attempts))));
  const base = { itemId: item.id, parkedCode: item.payCode!, parkedRetryAt: item.retryAt, attempts: item.attempts, to };
  const what = `Pay ${item.payeeName} ${formatUsd(BigInt(item.amountUsd))}`;

  if (kind === "pay_owner") {
    // owner_pay<USDC>(vault, key, to, amount): marks no week or month.
    vaultCall(tx, "owner_pay", [vault, key, tx.pure.address(to), tx.pure.u64(amount)]);
    return { ...base, summary: `${what} (${item.forWhat}) from your Bursr wallet. ${FEE_WORDS}` };
  }

  let period: number;
  try {
    period = suiPeriodIndex(every, item.payPeriod!);
  } catch {
    throw new Error("Bursr can't tell which week or month this pays for, so it can't be paid this way.");
  }
  // Only a period that has started, in the vault's own time zone. The vault would take the next one too, but an owner
  // paying ahead moves the order's last period past this one, and the agent could no longer pay the current period.
  if (period > suiPeriodFor(every, Date.now(), chain.tzShifted)) throw new Error(`That ${every} hasn't started yet. You can pay it once it starts.`);
  if (!chain.ordersTable) throw new Error("Bursr couldn't read your wallet's standing orders. Try again in a moment.");
  const order = (await readVaultOrderRecords(chain.ordersTable, [item.payeeId]))[item.payeeId];
  if (!order) throw new Error(`Your wallet doesn't have ${item.payeeName}'s regular pay yet. Confirm your changes first, then pay it.`);
  if (order.kind !== (every === "week" ? 0 : 1)) throw new Error(`${item.payeeName}'s regular pay on your wallet isn't paid by the ${every} any more. Confirm your changes first.`);
  // owner_pay_order doesn't refuse a period already paid, so Bursr does: the wallet shows exactly this one paid.
  if (order.paid && order.lastPeriod === period) throw new Error(`Already paid for that ${every}.`);
  // owner_pay_order<USDC>(vault, clock, key, person, period, to, amount).
  vaultCall(tx, "owner_pay_order", [vault, tx.object.clock(), key, person(tx, item.payeeId), tx.pure.u64(period), tx.pure.address(to), tx.pure.u64(amount)]);
  // A later period paid (the agent paid on, this one was missed): the owner may still pay this one.
  const note = order.paid && order.lastPeriod > period ? ` The wallet already shows a later ${every} paid; this pays this ${every} too.` : "";
  return { ...base, order: { period, every }, summary: `${what} for ${periodWords(every, item.payPeriod!)} from your Bursr wallet.${note} ${FEE_WORDS}` };
}

/**
 * The owner's key moves on (the item's tries + 1) when its naira order is too old to pay: only once the vault says it
 * was never used, nor the agent's current keys for this item. A used key means it was paid: recorded once, and refused.
 */
async function moveOwnerKey(db: PrismaClient, item: ItemRow, vaultId: string, owner: OwnerSession): Promise<ItemRow> {
  const chain = await readVault(vaultId);
  if (!chain.usedKeysTable) throw new Error("Bursr couldn't read your wallet's payment records just now. Try again in a moment.");
  const ownerKey = ownerPayKey(item.id, item.attempts);
  const keys = [ownerKey, `${item.id}:linq${item.attempts ? `:${item.attempts}` : ""}`, `${item.id}:withdraw${item.attempts ? `:${item.attempts}` : ""}`];
  for (const k of keys) {
    if (!(await vaultKeyUsed(chain.usedKeysTable, suiPaymentKey(k)))) continue;
    if (k === ownerKey) {
      const code = await claimOwnerPay(db, item.id, { code: item.payCode!, retryAt: item.retryAt }, randomBytes(16).toString("hex"), new Date());
      if (code) await recordOwnerPaid(db, item.id, code, ownerAlreadyPaidRef(item.id, item.attempts), { actor: owner.accountId, digest: "" });
      throw new Error(ALREADY_PAID_NOW);
    }
    throw new Error("Your wallet shows an earlier try of this payment may have gone out. Bursr is checking; look again in a few minutes.");
  }
  const { count } = await db.planItem.updateMany({
    where: { id: item.id, placement: "in", payStatus: "waiting", payCode: item.payCode, retryAt: item.retryAt, attempts: item.attempts },
    data: { attempts: { increment: 1 } },
  });
  const next = count === 1 ? await db.planItem.findUnique({ where: { id: item.id } }) : null;
  if (!next) throw new Error(NOT_WAITING);
  return next;
}

/**
 * "Pay it yourself" for someone paid in naira to a bank (lib/sui-route.ts "naira": one-offs, invoices, past weeks; or
 * anything else parked for them). Bursr makes the Linq order itself, for their saved bank account and the amount on its
 * own record (exactly the naira, or for dollar amounts exactly the dollars), with the owner's key as its idempotency
 * key, and saves it on the item first. The approval is one transaction: owner_pay of Linq's amount to its deposit
 * address and, when Bursr's earnings address is set, owner_pay of Bursr's fee to it (decision 2, M5 plan).
 */
async function nairaPayCalls(db: PrismaClient, tx: Transaction, vault: TransactionArgument, vaultId: string, itemId: string | undefined, owner: OwnerSession) {
  let item = await parkedItem(db, "pay_naira_owner", itemId);
  const payout = await nairaPayeeNow(db, item);
  await assertNoTwin(db, item, false);
  const provider = rampProvider();
  if (!provider || provider.chain !== "sui") throw new Error(NAIRA_NOT_HERE);
  const bank = nairaBankFor(payout, provider);
  if (!bank) throw new Error(`${item.payeeName}'s bank isn't one Bursr can pay yet.`);
  const usdc = suiUsdcToken();
  let shown: { ngnKobo?: string; askedIn?: string } = {};
  try {
    shown = item.quote ? (JSON.parse(item.quote) as { ngnKobo?: string; askedIn?: string }) : {};
  } catch {
    /* no naira on record: the dollars are paid */
  }
  // The naira on its record; regular pay set in naira, if the price was cleared, is their signed naira pay. A one-off is
  // always paid in naira: never as dollars (its naira is what the owner asked for).
  const payee = await getPayee(db, item.payeeId);
  const ngn =
    shown.ngnKobo && /^\d+$/.test(shown.ngnKobo)
      ? BigInt(shown.ngnKobo)
      : item.kind === "wages" && payee?.recurring?.amountNgn
        ? BigInt(payee.recurring.amountNgn)
        : null;
  // Asked for in naira: only ever paid as that naira. (A one-off or invoice asked in dollars is paid as exactly those dollars.)
  if (ngn === null && shown.askedIn === "ngn") throw new Error("This payment's naira amount isn't on record, so it can't be paid as it is. Ask for it again in naira.");
  const units = rescale(BigInt(item.amountUsd), USD_DECIMALS, usdc.decimals);
  if (ngn === null && (units <= 0n || units % 10_000n !== 0n)) throw new Error("This payment isn't in whole cents, which the naira service needs.");
  if (ngn !== null && ngn <= 0n) throw new Error("This payment has no amount, so there's nothing to pay.");

  const now = new Date();
  let saved = savedLinqOrder(item.quote, "ownerLinq", ownerPayKey(item.id, item.attempts));
  // Too old to outlast the approval, or made for other bank details or another amount: never paid. The key moves on
  // (only once the vault says it is unused), and a new order is made for their details as they are now.
  if (saved && (!linqOrderFresh(saved, now, OWNER_LINQ_MAX_AGE_MS) || (saved.order && !orderPays(saved.order, bank, ngn, units)))) {
    item = await moveOwnerKey(db, item, vaultId, owner);
    saved = null;
  }
  let order: LinqOrderSaved | null = saved?.order ?? null;
  for (let tries = 0; !order; tries++) {
    const k = ownerPayKey(item.id, item.attempts);
    const parked = { id: item.id, placement: "in", payStatus: "waiting", payCode: item.payCode, retryAt: item.retryAt, attempts: item.attempts };
    if (!saved) {
      // When Bursr asked, written first: the order can never be older than this.
      saved = { key: k, requestedAt: now.toISOString() };
      const { count } = await db.planItem.updateMany({ where: parked, data: { quote: withLinqSlot(item.quote, "ownerLinq", saved) } });
      if (count === 0) throw new Error(NOT_WAITING);
    }
    let placed: OffRampOrder;
    try {
      placed = await provider.startOffRamp({
        // Bound to what it pays: another bank or amount never brings back Linq's original order.
        orderId: linqOrderKey(k, bank, ngn !== null ? { ngnKobo: ngn } : { usdcUnits: units }),
        chain: "sui",
        exactNgn: ngn !== null,
        ngnKobo: ngn ?? 0n,
        usdMicros: ngn === null ? units : 0n,
        bank,
        customerRef: (await getBusiness(db))?.id ?? "main",
        refundAddress: vaultId,
      });
    } catch (e) {
      if (isRateLimited(e)) throw new Error(NAIRA_BUSY);
      // Linq's order under this key ran out or moved on: a new key (once the vault says it is unused), once.
      if (e instanceof LinqError && e.status === 409 && tries === 0) {
        item = await moveOwnerKey(db, (await db.planItem.findUnique({ where: { id: item.id } }))!, vaultId, owner);
        saved = null;
        continue;
      }
      throw e;
    }
    if (placed.bank && (placed.bank.bankCode !== bank.bankCode || placed.bank.accountNumber !== bank.accountNumber)) {
      throw new Error("The naira service's order wasn't for their saved bank account, so nothing was sent.");
    }
    order = {
      id: placed.providerOrderId,
      depositAddress: placed.depositAddress,
      usdcUnits: placed.usdMicros.toString(),
      ngnKobo: placed.ngnKobo.toString(),
      koboPerUsd: placed.koboPerUsd.toString(),
      bankCode: bank.bankCode,
      accountNumber: bank.accountNumber,
      exactNgn: ngn !== null,
      linqKey: linqOrderKey(k, bank, ngn !== null ? { ngnKobo: ngn } : { usdcUnits: units }),
    };
    const fresh = await db.planItem.findUnique({ where: { id: item.id } });
    const { count } = await db.planItem.updateMany({ where: parked, data: { quote: withLinqSlot(fresh?.quote, "ownerLinq", { ...saved, order }) } });
    if (count === 0) throw new Error(NOT_WAITING);
    item = (await db.planItem.findUnique({ where: { id: item.id } }))!;
  }

  // Checked before anything is built: their saved bank account, the naira asked for, a Sui deposit address, the amount.
  if (order.bankCode !== bank.bankCode || order.accountNumber !== bank.accountNumber) throw new Error("Their bank details changed since this naira order was made. Press Pay it yourself again.");
  if (!orderPays(order, bank, ngn, units)) throw new Error("The naira service's order is for another amount than this payment.");
  const cost = BigInt(order.usdcUnits);
  if (cost <= 0n || (ngn === null && cost !== units) || !isValidSuiAddress(order.depositAddress)) throw new Error("The naira service's order can't be paid as it is, so nothing was sent.");
  const to = normalizeSuiAddress(order.depositAddress);

  // Bursr's fee in the same approval, to its own earnings address (none when it isn't set).
  const earnings = suiEarningsAddress();
  // Only looked at here: the one-time setup fee is claimed with the payment itself, when the approval claims it.
  const fees = earnings ? await suiNairaFees(db, item.id, cost, { claim: false }) : { feeMicros: 0n, setupMicros: 0n, totalMicros: 0n };
  // Less the business's fee credit (a fee paid on a payment that came back), down to 0; taken with the approval's claim.
  const available = fees.totalMicros > 0n ? await suiFeeCredit(db, item.businessId) : 0n;
  const credit = available < fees.totalMicros ? available : fees.totalMicros;
  const feeUnits = rescale(fees.totalMicros - credit, USD_DECIMALS, usdc.decimals);
  const chain = await readVault(vaultId);
  if (cost + feeUnits > chain.balance) throw new Error(`Your Bursr wallet holds ${usdText(chain.balance)}, less than this payment. Add money first.`);

  const ownerKey = ownerPayKey(item.id, item.attempts);
  vaultCall(tx, "owner_pay", [vault, tx.pure.vector("u8", Array.from(suiPaymentKey(ownerKey))), tx.pure.address(to), tx.pure.u64(cost)]);
  if (earnings && feeUnits > 0n) {
    vaultCall(tx, "owner_pay", [vault, tx.pure.vector("u8", Array.from(suiPaymentKey(`${ownerKey}:fee`))), tx.pure.address(earnings), tx.pure.u64(feeUnits)]);
  }
  const naira = formatNaira(BigInt(order.ngnKobo));
  const feeWords =
    credit > 0n
      ? `. ${suiFeeWords(fees.totalMicros, credit, fees.setupMicros)}`
      : feeUnits > 0n
        ? `, plus Bursr's fee ${usdText(feeUnits)}${fees.setupMicros > 0n ? ` (with the one-time ${formatUsd(fees.setupMicros)} setup)` : ""} to ${BURSR_FEE_ADDRESS}`
        : "";
  return {
    itemId: item.id,
    parkedCode: item.payCode!,
    parkedRetryAt: item.retryAt,
    attempts: item.attempts,
    to,
    naira: { requestedAt: saved!.requestedAt, bankCode: bank.bankCode, accountNumber: bank.accountNumber, linqOrderId: order.id },
    setup: fees.setupMicros > 0n,
    businessId: item.businessId,
    credit,
    fee: { feeMicros: fees.feeMicros.toString(), setupMicros: fees.setupMicros.toString(), creditMicros: credit.toString() },
    summary: `Pay ${item.payeeName} ${naira} (${item.forWhat}) to ${bank.accountName} at ${bank.bankName}: ${usdText(cost)} from your Bursr wallet${feeWords}. ${FEE_WORDS}`,
  };
}

// --- "Pay it yourself" on another chain, through NEAR Intents (mainnet only) ------------------

/**
 * The most the owner's approval pays 1Click on top of the person's pay: 10%. The owner isn't bound by the standing
 * order's 3% headroom (owner_pay_order takes any amount), but a quote far above the pay is never signed.
 */
const OWNER_CROSS_MAX_PCT = 10n;

/**
 * Proof that this period's earlier payment to them through 1Click came back (lib/sui-route.ts provenCrossRefund: 1Click
 * said REFUNDED, or INCOMPLETE_DEPOSIT with what it sent back, recorded by lib/pay.ts refreshOne): on a refunded
 * payment for that person and period, on this item's own references after its last 1Click payment, or the mark an
 * earlier approval of this item left once it held the payment (a claim clears the item's references). FAILED, or a
 * 1Click payment with no word of a refund, is never proof. Read only: the mark is written with the claim.
 */
async function crossCameBack(db: PrismaClient, item: ItemRow): Promise<boolean> {
  if (crossCameBackMarked(item.quote)) return true;
  if (provenCrossRefund(JSON.parse(item.references) as string[])) return true;
  if (!item.payPeriod) return false;
  const refunded = await db.planItem.findMany({
    where: { id: { not: item.id }, payeeId: item.payeeId, payPeriod: item.payPeriod, payStatus: "refunded" },
    select: { references: true },
  });
  return refunded.some((r) => provenCrossRefund(JSON.parse(r.references) as string[]));
}

/**
 * "Pay it yourself" for regular pay to someone on another chain (lib/sui-owner-pay.ts pay_crosschain_owner): a fresh,
 * live 1Click quote for exactly their pay in their token to their saved address, checked like the agent's (1Click's
 * echo names their saved address and token, delivers the full amount, refunds to the vault on Sui, deposits on Sui to a
 * valid address with no memo, over https, and still has time), then owner_pay_order of its price to the deposit
 * address. That marks the week or month on their standing order, and the vault takes it even when the period is already
 * marked: Bursr allows that only when its own record says the earlier payment came back. Mainnet only.
 */
async function crossPayCalls(db: PrismaClient, tx: Transaction, vault: TransactionArgument, vaultId: string, itemId: string | undefined) {
  // 1Click has no testnet, and a live quote hands out a real deposit address.
  if (!onSuiMainnet()) throw new Error(ONECLICK_MAINNET_ONLY);
  const item = await parkedItem(db, "pay_crosschain_owner", itemId);
  const payout = await payoutNow(db, item, new Date());
  if (payout.token.chain === "sui" || isNairaPayout(payout)) throw new Error(WRONG_APPROVAL);
  if (payout.memo?.trim()) throw new Error(SUI_NEEDS_MEMO);
  const every: "week" | "month" = item.payPeriod && /^\d{4}-\d{2}$/.test(item.payPeriod) ? "month" : "week";
  // A refunded twin isn't "on its way" (sent, delivered, paying or tried), so it never blocks this.
  await assertNoTwin(db, item, true);

  let period: number;
  try {
    period = suiPeriodIndex(every, item.payPeriod!);
  } catch {
    throw new Error("Bursr can't tell which week or month this pays for, so it can't be paid this way.");
  }
  const chain = await readVault(vaultId);
  if (period > suiPeriodFor(every, Date.now(), chain.tzShifted)) throw new Error(`That ${every} hasn't started yet. You can pay it once it starts.`);
  if (!chain.ordersTable) throw new Error("Bursr couldn't read your wallet's standing orders. Try again in a moment.");
  const order = (await readVaultOrderRecords(chain.ordersTable, [item.payeeId]))[item.payeeId];
  if (!order) throw new Error(`Your wallet doesn't have ${item.payeeName}'s regular pay yet. Confirm your changes first, then pay it.`);
  if (order.kind !== (every === "week" ? 0 : 1)) throw new Error(`${item.payeeName}'s regular pay on your wallet isn't paid by the ${every} any more. Confirm your changes first.`);
  // The vault shows exactly this period paid: only when that payment came back (refunded through 1Click) is it paid again.
  const cameBack = order.paid && order.lastPeriod === period ? await crossCameBack(db, item) : false;
  if (order.paid && order.lastPeriod === period && !cameBack) throw new Error(`Already paid for that ${every}.`);

  const usdc = suiUsdcToken();
  const amountOut = amountOutFor(BigInt(item.amountUsd), payout.token);
  const pay = rescale(BigInt(item.amountUsd), USD_DECIMALS, usdc.decimals);
  if (amountOut <= 0n || pay <= 0n) throw new Error("This payment has no amount, so there's nothing to pay.");
  const now = new Date();
  const q = await liveQuoteFromSui({ payout, amountOut, refundTo: vaultId }, now);
  if (!q.ok) throw new Error(q.reason === ONECLICK_MAINNET_ONLY ? q.reason : "The exchange service couldn't give a price just now, so nothing was sent. Try again in a minute.");
  const quote = q.quote;
  const bound = (pay * (100n + OWNER_CROSS_MAX_PCT) + 99n) / 100n;
  const verdict = checkSuiCrossQuote({ quote, payout, amountOut, max: bound, capUnits: bound, refundTo: vaultId, now });
  if (!verdict.ok) {
    if (verdict.kind === "over_max" || verdict.kind === "over_cap") {
      // Plainly not possible here (no "pay anyway"): Bursr never signs a price this far over their pay.
      const pct = ((quote.amountIn - pay) * 100n + pay - 1n) / pay;
      throw new Error(
        `Paying them on their chain now costs ${usdText(quote.amountIn)}, ${pct}% more than their pay, because of the network's fee. ` +
          `Bursr pays at most ${OWNER_CROSS_MAX_PCT}% more, so nothing was sent. Pay them another way, then mark it paid.`,
      );
    }
    throw new Error(verdict.kind === "expired" ? "The exchange service's price ran out before it could be paid. Press Pay it yourself again." : verdict.reason);
  }
  if (quote.amountIn > chain.balance) throw new Error(`Your Bursr wallet holds ${usdText(chain.balance)}, less than this payment with the exchange fee (${usdText(quote.amountIn)}). Add money first.`);

  const key = ownerPayKey(item.id, item.attempts);
  const to = normalizeSuiAddress(quote.depositAddress);
  // owner_pay_order<USDC>(vault, clock, key, person, period, to, amount): to 1Click's deposit address, its price.
  vaultCall(tx, "owner_pay_order", [
    vault,
    tx.object.clock(),
    tx.pure.vector("u8", Array.from(suiPaymentKey(key))),
    person(tx, item.payeeId),
    tx.pure.u64(period),
    tx.pure.address(to),
    tx.pure.u64(quote.amountIn),
  ]);
  const live: OwnerLiveQuote = {
    key,
    depositAddress: to,
    amountIn: quote.amountIn.toString(),
    amountOut: quote.amountOut.toString(),
    deadline: quote.deadline,
    recipient: quote.echo!.recipient!,
    assetId: quote.echo!.destinationAsset!,
    correlationId: quote.correlationId,
    signature: quote.signature,
    timestamp: quote.timestamp,
    raw: quote.raw,
  };
  const fee = quote.amountIn > pay ? quote.amountIn - pay : 0n;
  const where = `${payout.token.symbol} on ${chainName(payout.token.chain)}`;
  return {
    itemId: item.id,
    parkedCode: item.payCode!,
    parkedRetryAt: item.retryAt,
    attempts: item.attempts,
    to,
    cross: { deadline: quote.deadline, recipient: live.recipient, assetId: live.assetId, period, every, cameBack },
    live,
    summary:
      `Pay ${item.payeeName} ${formatUsd(BigInt(item.amountUsd))} in ${where} for ${periodWords(every, item.payPeriod!)}, through NEAR Intents: ` +
      `${usdText(quote.amountIn)} from your Bursr wallet${fee > 0n ? `, including up to ${usdText(fee)} exchange fee so they get the full amount` : ""}. ` +
      `Anything not needed comes back to your wallet. ${FEE_WORDS}`,
  };
}

// --- "Pay it": naira pay at today's rate ----------------------------------------------------

/** A "Pay it" approval: the new order, and everything that must still be as it was when it is sent (readyForRate). */
interface RateChange {
  itemId: string;
  payeeId: string;
  payeeName: string;
  /** The item's payout as prepared (JSON), and the person's naira and schedule. */
  payout: string;
  ngn: string;
  kind: 0 | 1;
  /** The order Bursr's record said was signed for them, and the wallet's rules revision, when it was prepared. */
  signedOrder: SuiChainState["orders"][string];
  policyRevision: number;
  order: SuiChainState["orders"][string];
  priceUsd: bigint;
}

/**
 * A payment of pay fixed in naira that now costs more than the ceiling the owner signed (lib/sui-route.ts
 * "owner:rate"): "Pay it" signs that person's standing order again with a new ceiling at today's rate, and nothing
 * else (set_order for them only; any other change the owner made still waits for "Confirm"). Once confirmed, their
 * payments parked for the rate go back to the agent at today's price (applyNewRate).
 */
async function rateCalls(db: PrismaClient, tx: Transaction, vault: TransactionArgument, vaultId: string, itemId: string | undefined) {
  if (!itemId) throw new Error(WRONG_APPROVAL);
  const item = await db.planItem.findUnique({ where: { id: itemId } });
  if (!item || item.placement !== "in" || item.payStatus !== "waiting" || item.payCode !== suiOwnerCode("rate")) throw new Error(NOT_WAITING);
  const payee = await getPayee(db, item.payeeId);
  if (!payee) throw new Error("You removed this person, so they can't be paid.");
  const planned = PayoutSchema.nullable().parse(JSON.parse(item.payout));
  if (!planned || !samePayout(payee.payout, planned)) throw new Error("Their payment details changed after this payment was set up, so it can't be paid as it is.");
  const business = (await getBusiness(db))!;
  if (!payee.recurring?.amountNgn || !paysInNaira(business.rules, payee)) throw new Error("Their pay isn't set in naira any more. Confirm your changes first.");
  const kind = payee.recurring.every === "week" ? 0 : 1;
  const ngn = BigInt(payee.recurring.amountNgn);
  // Only a ceiling for the naira the owner already signed: a new amount is confirmed with the rest of their changes.
  const [signed, maybe] = await Promise.all([signedSuiState(db), maybeSignedSuiState(db)]);
  const old = signed?.orders[payee.id];
  if (!old || old.kind !== kind || old.ngn !== ngn.toString() || maybe.orders.includes(payee.id)) throw new Error(CONFIRM_CHANGES);
  const chain = await readVault(vaultId);
  if (!chain.ordersTable) throw new Error("Bursr couldn't read your wallet's standing orders. Try again in a moment.");
  const live = (await readVaultOrders(chain.ordersTable, [payee.id]))[payee.id];
  if (!live || live.max === 0n || live.kind !== kind) throw new Error(CONFIRM_CHANGES);

  const usdc = suiUsdcToken();
  // A rate outside the sane band, or far from the last good one this week, signs nothing (lib/naira-pay.ts).
  const koboPerUsd = await suiNairaRate(db);
  checkNairaRate(koboPerUsd);
  const max = nairaCeilingUnits(ngn, koboPerUsd, usdc.decimals);
  const priceUsd = nairaToUsdMicros(ngn, koboPerUsd);
  vaultCall(tx, "set_order", [vault, person(tx, payee.id), tx.pure.u8(kind), tx.pure.u64(max)]);
  const every = kind === 0 ? "week" : "month";
  const order: SuiChainState["orders"][string] = { kind, max: max.toString(), ngn: ngn.toString(), koboPerUsd: koboPerUsd.toString() };
  return {
    summary:
      `Pay ${payee.name} ${formatNaira(ngn)} at today's rate (${rateWords(koboPerUsd)}): ${formatUsd(priceUsd)} now. ` +
      `The agent may pay them up to ${usdText(max)} a ${every} from now on. ${FEE_WORDS}`,
    rate: {
      itemId: item.id,
      payeeId: payee.id,
      payeeName: payee.name,
      payout: item.payout,
      ngn: ngn.toString(),
      kind,
      signedOrder: { ...old },
      policyRevision: (await getAccountRecord(db))?.policyRevision ?? -1,
      order,
      priceUsd,
    } satisfies RateChange,
  };
}

const RATE_STALE = "Something changed since you pressed Pay it (their details, their pay, or your wallet's rules), so nothing was sent. Look again, then try again.";

/**
 * "Pay it", right before sending: everything it was prepared from must still hold, or nothing is sent. The payment is
 * still parked for the rate with nothing sent for it; the person is still on the list with the same payout, naira and
 * schedule; Bursr's record of their signed order, and the wallet's rules revision, are unchanged; and no unconfirmed
 * change may have touched their order. So a stale approval can never put back the order of someone removed since.
 */
async function readyForRate(db: PrismaClient, rate: RateChange): Promise<true | Error> {
  const item = await db.planItem.findUnique({ where: { id: rate.itemId } });
  if (!item || item.placement !== "in" || item.payStatus !== "waiting" || item.payCode !== suiOwnerCode("rate") || item.references !== "[]") return new Error(NOT_WAITING);
  const payee = await getPayee(db, rate.payeeId);
  if (!payee) return new Error("You removed this person, so nothing was sent.");
  const prepared = PayoutSchema.nullable().parse(JSON.parse(rate.payout));
  if (!prepared || item.payout !== rate.payout || !samePayout(payee.payout, prepared)) return new Error(RATE_STALE);
  if (payee.recurring?.amountNgn !== rate.ngn || (payee.recurring.every === "week" ? 0 : 1) !== rate.kind || payee.oneTime) return new Error(RATE_STALE);
  const [signed, maybe, record] = await Promise.all([signedSuiState(db), maybeSignedSuiState(db), getAccountRecord(db)]);
  const now = signed?.orders[rate.payeeId];
  if (!now || now.kind !== rate.signedOrder.kind || now.max !== rate.signedOrder.max || (now.ngn ?? null) !== (rate.signedOrder.ngn ?? null)) return new Error(RATE_STALE);
  if (maybe.orders.includes(rate.payeeId) || record?.policyRevision !== rate.policyRevision) return new Error(RATE_STALE);
  return true;
}

/**
 * The new ceiling is on the vault: it goes into Bursr's record of what the owner signed (that person's order only),
 * and their payments parked for the rate go back to the agent, priced at the rate just signed. Only payments nothing
 * was sent for, and only while still parked as they were.
 */
async function applyNewRate(db: PrismaClient, rate: RateChange) {
  // Only over the order it replaced (compare-and-set): if Bursr's record of them moved on meanwhile, the order the vault
  // now holds can't be relied on, so it is remembered as maybe signed and the owner confirms their changes again.
  let applied = false;
  await updateSignedSuiState(db, (now) => {
    const was = now?.orders[rate.payeeId];
    applied = Boolean(now && was && was.kind === rate.signedOrder.kind && was.max === rate.signedOrder.max && (was.ngn ?? null) === (rate.signedOrder.ngn ?? null));
    return applied && now ? { ...now, orders: { ...now.orders, [rate.payeeId]: rate.order } } : null;
  });
  if (!applied) {
    await addMaybeSigned(db, { payees: [], orders: [rate.payeeId] });
    return;
  }
  const where = { payeeId: rate.payeeId, kind: "wages", placement: "in", payStatus: "waiting", payCode: suiOwnerCode("rate"), references: "[]" };
  const parked = await db.planItem.findMany({ where, select: { id: true, planId: true, payout: true, quote: true } });
  const priced = nairaQuote(BigInt(rate.order.ngn!), BigInt(rate.order.koboPerUsd!), suiUsdcToken().decimals);
  // Each payment on its own: only one still for their saved details, and not on the 48-hour hold, goes back to the
  // agent; any other stays parked with the owner.
  const payee = await getPayee(db, rate.payeeId);
  for (const p of parked) {
    const planned = PayoutSchema.nullable().safeParse(JSON.parse(p.payout));
    if (!payee || !planned.success || !planned.data || !samePayout(payee.payout, planned.data) || isOnPayoutHold(payee, new Date())) continue;
    // The naira orders saved for it (the agent's and the owner's) stay with it: their keys move on only after the vault
    // says they are unused (lib/pay.ts payNaira, moveOwnerKey). Only the price is new.
    const slots = JSON.parse(keptNairaQuote(p.quote, { keepOrders: true, keepNaira: false }) ?? "{}") as Record<string, unknown>;
    const quote = JSON.stringify({ ...priced, ...slots });
    const { count } = await db.planItem.updateMany({
      where: { ...where, id: p.id, payout: p.payout },
      data: { payStatus: "planned", payCode: null, payReason: null, retryAt: null, neededUsd: null, amountUsd: rate.priceUsd.toString(), quote },
    });
    if (count > 0) await db.plan.updateMany({ where: { id: p.planId, status: "done" }, data: { status: "approved" } });
  }
}

// --- Cash out to the owner's bank ----------------------------------------------------------

/**
 * The owner's cash-out from the Sui wallet to their own bank, step 1 (lib/sui-cash-out.ts placeSuiCashOut): the bank
 * names the account, Linq makes the order, Bursr works out its fee and checks the wallet covers both. Only the
 * business's owner. Nothing moves until they approve it (kind "cash_out").
 */
/**
 * The owner's naira in for the Sui wallet, step 1 (lib/sui-naira-in.ts placeSuiNairaIn): the price of moving it to the
 * vault, Bursr's fee, and where to send the naira. Linq delivers on Stellar; Bursr moves it on to the vault once it lands.
 */
export async function startSuiNairaIn(db: PrismaClient, owner: OwnerSession, amount: { usdMicros: bigint } | { ngnKobo: bigint }): Promise<SuiNairaInView> {
  await assertSuiOwner(db, owner);
  return placeSuiNairaIn(db, amount);
}

/** Practice on Sui testnet: the owner says they sent the naira, and Bursr adds the order's test USDC to the vault (lib/sui-naira-in.ts). */
export async function finishSuiPracticeNairaIn(db: PrismaClient, owner: OwnerSession, orderId: string): Promise<SuiNairaInView> {
  await assertSuiOwner(db, owner);
  return finishPracticeSuiNairaIn(db, orderId);
}

/** The business's person, verified once with Linq before naira can come in (the Stellar edition's check, for the Sui owner). */
export async function verifySuiForNaira(db: PrismaClient, owner: OwnerSession, p: RampPersonInput): Promise<RampPersonView> {
  await assertSuiOwner(db, owner);
  return verifyRampPerson(db, owner, p);
}

export async function startSuiNairaOut(db: PrismaClient, owner: OwnerSession, amount: { usdMicros: bigint } | { ngnKobo: bigint }, bankCode: string, accountNumber: string): Promise<SuiCashOutView> {
  await assertSuiOwner(db, owner);
  return placeSuiCashOut(db, amount, bankCode, accountNumber);
}

/**
 * The owner's approval of a cash-out, built from Bursr's record of the order only (the browser sends its id): one
 * transaction with owner_pay of Linq's amount to its deposit address (key "ramp:<id>") and, when Bursr's earnings
 * address is set, owner_pay of Bursr's fee to it (key "ramp-fee:<id>"). Without that address no fee is taken, and the
 * summary says so.
 */
async function cashOutCalls(db: PrismaClient, tx: Transaction, vault: TransactionArgument, vaultId: string, orderId: string | undefined) {
  if (!orderId) throw new Error(WRONG_APPROVAL);
  const c = await cashOutToApprove(db, orderId);
  const usdc = suiUsdcToken();
  // Bursr's fee less the business's fee credit (a fee paid on a payment that came back), down to 0.
  const gross = c.earnings ? c.fees.totalMicros : 0n;
  const available = gross > 0n ? await suiFeeCredit(db, c.order.businessId) : 0n;
  const credit = available < gross ? available : gross;
  const feeUnits = rescale(gross - credit, USD_DECIMALS, usdc.decimals);
  const chain = await readVault(vaultId);
  if (c.units + feeUnits > chain.balance) throw new Error(`Your Bursr wallet holds ${usdText(chain.balance)}, less than this cash-out and Bursr's fee. Cash out less, or add money first.`);
  vaultCall(tx, "owner_pay", [vault, tx.pure.vector("u8", Array.from(suiPaymentKey(cashOutKey(c.order.id)))), tx.pure.address(c.to), tx.pure.u64(c.units)]);
  if (c.earnings && feeUnits > 0n) {
    vaultCall(tx, "owner_pay", [vault, tx.pure.vector("u8", Array.from(suiPaymentKey(cashOutFeeKey(c.order.id)))), tx.pure.address(c.earnings), tx.pure.u64(feeUnits)]);
  }
  const o = c.order;
  const account = `your ${o.bankName ?? "bank"} account${o.accountName ? ` (${o.accountName}, ${o.accountNumber})` : ""}`;
  const fee =
    credit > 0n
      ? `. ${suiFeeWords(gross, credit, c.fees.setupMicros)}.`
      : feeUnits > 0n
        ? `, including Bursr's fee of ${usdText(feeUnits)}${c.fees.setupMicros > 0n ? ` (with the one-time ${formatUsd(c.fees.setupMicros)} setup)` : ""}.`
        : ". No Bursr fee on this one.";
  return {
    orderId: o.id,
    businessId: o.businessId,
    sendBy: c.sendBy,
    setup: gross > 0n && c.fees.setupMicros > 0n,
    credit,
    summary: `Cash out ${formatNaira(BigInt(o.ngnKobo))} to ${account}. ${usdText(c.units + feeUnits)} leaves your Bursr wallet${fee} ${FEE_WORDS}`,
  };
}

// --- prepare --------------------------------------------------------------------------

/** Prepares an owner action for the owner's passkey. Nothing is signed or sent yet. */
export async function prepareSuiOwnerTx(
  db: PrismaClient,
  owner: OwnerSession,
  kind: SuiOwnerKind,
  opts: { amount?: bigint; itemId?: string; orderId?: string } = {},
): Promise<PreparedSuiTx> {
  const { business, address } = await assertSuiOwner(db, owner);
  forgetExpired();
  if (kind !== "vault_create") return withApprovalSlot(db, business.id, kind, () => prepareOwnerTx(db, owner, address, kind, opts, business.id));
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
    const prepared = await withApprovalSlot(db, business.id, kind, () => prepareOwnerTx(db, owner, address, kind, opts, business.id));
    // Only the newest setup approval stays usable, so two can never both be sent.
    for (const [id, e] of pending) if (e.kind === "vault_create" && e.ownerId === owner.accountId && id !== prepared.correlationId) dropPending(id);
    return prepared;
  } finally {
    preparingSetup.delete(owner.accountId);
  }
}

/** The most approvals a business can have waiting for the passkey at once, across kinds (and one of each kind). */
export const MAX_PENDING_APPROVALS = 3;
export const TOO_MANY_APPROVALS = "Finish or cancel your other approvals first.";
const ON_ITS_WAY = "An approval like this one is already on its way. Wait a moment, then try again.";
// Prepares running now, per business (counted with the approvals waiting, so prepares at once can't pass the limit).
const preparing = new Map<string, number>();

/**
 * Each approval waiting for the passkey holds its network fee against the owner's allowance and Bursr's ceiling across
 * every business (lib/sui.ts), so a business may have only MAX_PENDING_APPROVALS waiting, one per kind. A new prepare
 * of a kind replaces the older one of that kind: it is dropped (its fee hold freed, the payment or cash-out it claimed
 * given back) before the new one is built; of two of a kind prepared at once, the one finished last stays. One already on
 * its way can't be replaced. Past the limit: TOO_MANY_APPROVALS. The check and the count are made before any await, so
 * prepares at once can't pass it together.
 */
async function withApprovalSlot(db: PrismaClient, businessId: string, kind: SuiOwnerKind, prepare: () => Promise<PreparedSuiTx>): Promise<PreparedSuiTx> {
  const sameKind = () => [...pending].filter(([, e]) => e.businessId === businessId && !e.sent && e.kind === kind);
  const waiting = [...pending].filter(([, e]) => e.businessId === businessId && !e.sent);
  const same = sameKind();
  if (same.some(([, e]) => e.inFlight)) throw new Error(ON_ITS_WAY);
  if (waiting.length - same.length + (preparing.get(businessId) ?? 0) >= MAX_PENDING_APPROVALS) throw new Error(TOO_MANY_APPROVALS);
  preparing.set(businessId, (preparing.get(businessId) ?? 0) + 1);
  try {
    await replace(db, same);
    const prepared = await prepare();
    // Two of a kind prepared at once: the one finished last stays, the other is given up.
    await replace(db, sameKind().filter(([id, e]) => id !== prepared.correlationId && !e.inFlight));
    return prepared;
  } finally {
    const left = (preparing.get(businessId) ?? 1) - 1;
    if (left > 0) preparing.set(businessId, left);
    else preparing.delete(businessId);
  }
}

/** Drops these approvals at once (a submit from then on finds them timed out), then gives back what each held. */
async function replace(db: PrismaClient, entries: [string, Pending][]) {
  for (const [id] of entries) pending.delete(id);
  for (const [, e] of entries) await giveUpUnsent(db, e);
}

/** An approval that will never be sent (cancelled or replaced): its fee hold is freed, and the payment or cash-out it claimed goes back. */
async function giveUpUnsent(db: PrismaClient, entry: Pending) {
  entry.hold?.release();
  if (entry.pay) await releaseOwnerPay(db, entry.pay.itemId, entry.pay.payingCode, { unsentOnly: true });
  if (entry.cashOut) await releaseSuiCashOut(db, entry.cashOut.orderId, entry.cashOut.claimRef);
}

/** Tests only: forgets every prepared approval, freeing what each held. */
export function forgetApprovalsForTests(): void {
  for (const id of [...pending.keys()]) dropPending(id);
  preparing.clear();
}

async function prepareOwnerTx(
  db: PrismaClient,
  owner: OwnerSession,
  address: string,
  kind: SuiOwnerKind,
  opts: { amount?: bigint; itemId?: string; orderId?: string },
  businessId: string,
): Promise<PreparedSuiTx> {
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
  const entry: Omit<Pending, "bytes" | "digest" | "sponsorSignature" | "expiresAt"> = { kind, ownerId: owner.accountId, businessId };
  let summary: string;
  let tooBig = TOO_MANY_CHANGES;
  let pay:
    | (Omit<Awaited<ReturnType<typeof payCalls>>, "order"> & {
        order?: OwnerPay["order"];
        naira?: OwnerPay["naira"];
        cross?: OwnerPay["cross"];
        live?: OwnerLiveQuote;
        setup?: boolean;
        businessId?: string;
        credit?: bigint;
        fee?: SuiFeeRecord;
      })
    | null = null;
  let cash: Awaited<ReturnType<typeof cashOutCalls>> | null = null;

  if (kind === "vault_create") {
    if (record) throw new Error("This business already has a Bursr wallet.");
    // One new wallet a (UTC) day per sign-in: said before the owner signs anything (claimed right before sending).
    if (await walletCreatedToday(db, address)) throw new Error(SUI_ONE_WALLET_A_DAY);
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
    const feeAddress = suiEarningsAddress();
    const people = payees.filter((a) => a !== address && a !== feeAddress).length;
    const withFee = feeAddress && payees.includes(feeAddress) ? `, ${BURSR_FEE_ADDRESS} for its naira fees on your approved list` : "";
    summary =
      `Create your Bursr wallet: largest single payment ${usdText(limits.perPaymentCap)}, weekly limit ${usdText(limits.weeklyCap)}, ` +
      `${peopleWord(people)} paid on Sui, regular pay for ${peopleWord(orders.length)}${withFee}. ${FEE_WORDS}`;
    tooBig = TOO_MANY_PEOPLE;
    Object.assign(entry, { policy: want.policy, state: want.state, agentSecret: agent.getSecretKey() });
  } else {
    if (!record || record.backend !== "sui") throw new Error("Set up your Bursr wallet first.");
    const vaultId = record.agentId;
    const vault = tx.object(vaultId);
    if (kind === "rules_update") {
      const signedBefore = await signedSuiState(db);
      const want = (await desiredSuiState(db))!;
      const { lines, adds } = await rulesUpdateCalls(db, tx, vault, want, await readVault(vaultId), address);
      if (lines.length === 0 && want.held.length) {
        const names = await db.payee.findMany({ where: { id: { in: want.held.map((h) => h.id) } }, select: { id: true, name: true } });
        throw new Error(want.held.map((h) => suiHeldWords(names.find((n) => n.id === h.id)?.name ?? "Someone", h)).join(" "));
      }
      if (lines.length === 0) throw new Error("Nothing to confirm.");
      summary = `${lines.join(". ")}. ${FEE_WORDS}`;
      Object.assign(entry, { policy: want.policy, state: want.state, adds, signedBefore: JSON.stringify(signedBefore) });
    } else if (kind === "agent_freeze" || kind === "agent_unfreeze") {
      // Only the pause changes: the limits and people stay as last signed.
      const frozen = kind === "agent_freeze";
      // Pausing a wallet the network shows paused already would only spend Bursr's fee (a pause is never refused for
      // the allowance, so it must not be repeatable for nothing).
      if (frozen && (await readVault(vaultId)).frozen) throw new Error(ALREADY_PAUSED);
      vaultCall(tx, frozen ? "freeze_payments" : "unfreeze_payments", [vault]);
      summary = `${frozen ? "Pause all payments from your Bursr wallet" : "Turn payments from your Bursr wallet back on"}. ${FEE_WORDS}`;
      Object.assign(entry, { policy: { ...record.policy, frozen } });
    } else if (kind === "rate_update") {
      // Only the item's id comes from the browser: the person, their naira and today's rate are Bursr's own.
      const r = await rateCalls(db, tx, vault, vaultId, opts.itemId);
      summary = r.summary;
      Object.assign(entry, { rate: r.rate });
    } else if (kind === "pay_order_owner" || kind === "pay_owner") {
      // Only the item's id comes from the browser: what is paid, to whom and for which week, is Bursr's record.
      pay = await payCalls(db, tx, vault, vaultId, kind, opts.itemId);
      summary = pay.summary;
    } else if (kind === "pay_crosschain_owner") {
      // Only the item's id comes from the browser: the quote, its checks and the week are Bursr's own.
      pay = await crossPayCalls(db, tx, vault, vaultId, opts.itemId);
      summary = pay.summary;
    } else if (kind === "pay_naira_owner") {
      // Only the item's id comes from the browser: the naira order, its amount and Bursr's fee are made here.
      pay = await nairaPayCalls(db, tx, vault, vaultId, opts.itemId, owner);
      summary = pay.summary;
    } else if (kind === "cash_out") {
      // Only the order's id comes from the browser: where it goes, how much and Bursr's fee are Bursr's record.
      cash = await cashOutCalls(db, tx, vault, vaultId, opts.orderId);
      summary = cash.summary;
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

  let built: Awaited<ReturnType<typeof sponsor>>;
  try {
    built = await sponsor(db, kind, tx, address, tooBig, { keepPaid: pay !== null || cash !== null });
  } catch (e) {
    if (cash && e instanceof SuiVaultRefusal) {
      // The cash-out's key was used already: an earlier approval of it went through. Recorded once, never sent again.
      await recordSuiCashOutSent(db, cash.orderId, "quoted", CASH_OUT_ALREADY_PAID, owner.accountId);
      throw new Error("This cash-out was already sent.");
    }
    if (!(pay && e instanceof SuiVaultRefusal)) throw e;
    // The owner's key for this item was used already: an earlier approval of it went through. Record it, once.
    const code = await claimOwnerPay(db, pay.itemId, { code: pay.parkedCode, retryAt: pay.parkedRetryAt }, correlationId, new Date());
    if (code) await recordOwnerPaid(db, pay.itemId, code, ownerAlreadyPaidRef(pay.itemId, pay.attempts), { actor: owner.accountId, digest: e.digest });
    throw new Error(ALREADY_PAID_NOW);
  }
  // A cash-out's approval never outlives the time its naira order can still take the money, nor a cross-chain one its price.
  const expiresAt = cash
    ? Math.min(Date.now() + APPROVAL_MS, cash.sendBy)
    : pay?.cross
      ? Math.min(Date.now() + APPROVAL_MS, Date.parse(pay.cross.deadline) - SUI_QUOTE_MARGIN_MS)
      : Date.now() + APPROVAL_MS;
  // Until it is in `pending`, a refusal here frees the fee allowance this approval held.
  try {
    if (cash) {
      const maxEpoch = maxEpochOf(built.bytes);
      if (!maxEpoch) throw new Error("Couldn't prepare this. Try again.");
      // Claimed only now, by this approval: of two approvals prepared at once one holds it.
      const claimRef = await claimSuiCashOut(db, cash.orderId, correlationId, new Date(expiresAt + OWNER_CLAIM_GRACE_MS));
      if (!claimRef) throw new Error("This cash-out is already waiting for your approval. Finish or cancel that one first, or wait a moment.");
      // The one-time setup fee in this approval is claimed with it: if another payment took it meanwhile, this approval
      // would charge it twice, so it is given up and the owner presses again.
      if (cash.setup && !(await claimSuiSetupFee(db, cashOutSetupClaim(cash.orderId)))) {
        await releaseSuiCashOut(db, cash.orderId, claimRef);
        throw new Error("Bursr's one-time setup fee was just taken with another payment. Press Continue again.");
      }
      // The fee credit this approval was built with is taken with its claim (a compare-and-set): never used twice.
      if (cash.credit > 0n) {
        if ((await takeSuiFeeCredit(db, cash.businessId, cashOutSetupClaim(cash.orderId), cash.credit, { exact: true })) === null) {
          await releaseSuiCashOut(db, cash.orderId, claimRef);
          throw new Error(CREDIT_CHANGED);
        }
        await db.rampOrder.updateMany({ where: { id: cash.orderId, status: "approving", reference: claimRef }, data: { creditUsedMicros: cash.credit.toString() } });
      }
      entry.cashOut = { orderId: cash.orderId, claimRef, ref: `${built.digest}@${maxEpoch}` };
    }
    if (pay) {
      // Its reference must carry an expiry, so an unclear send can always be settled (neverHappened needs it).
      const maxEpoch = maxEpochOf(built.bytes);
      if (!maxEpoch) throw new Error("Couldn't prepare this. Try again.");
      // Claimed only now, from parked, by this approval (its correlation id is in the claim, lib/sui-owner-pay.ts): of
      // two approvals prepared at once one holds it, and the agent's loop skips it.
      const payingCode = await claimOwnerPay(db, pay.itemId, { code: pay.parkedCode, retryAt: pay.parkedRetryAt }, correlationId, new Date(expiresAt + OWNER_CLAIM_GRACE_MS));
      if (!payingCode) throw new Error(BEING_PAID);
      // The one-time setup fee in this approval is claimed with it: if another payment took it meanwhile, this approval
      // would charge it twice, so it is given up and the owner presses again.
      if (pay.setup && !(await claimSuiSetupFee(db, pay.itemId))) {
        await releaseOwnerPay(db, pay.itemId, payingCode, { unsentOnly: true });
        throw new Error("Bursr's one-time setup fee was just taken with another payment. Press Pay it yourself again.");
      }
      if (pay.credit && pay.credit > 0n && (await takeSuiFeeCredit(db, pay.businessId!, pay.itemId, pay.credit, { exact: true })) === null) {
        await releaseOwnerPay(db, pay.itemId, payingCode, { unsentOnly: true });
        throw new Error(CREDIT_CHANGED);
      }
      // Bursr's fee in this approval, kept with its naira order: recorded as paid (and credited back if it's refunded) once it goes out.
      if (pay.fee) await saveOwnerFee(db, pay.itemId, payingCode, pay.attempts, pay.fee);
      // The 1Click quote this approval pays, saved on the item under the owner's key before anything is sent.
      // The proven refund that allowed paying a marked week again goes with it (written only now, under this claim).
      if (pay.live && !(await saveOwnerLive(db, pay.itemId, payingCode, pay.live, pay.cross?.cameBack === true))) {
        await releaseOwnerPay(db, pay.itemId, payingCode, { unsentOnly: true });
        throw new Error(NOT_WAITING);
      }
      entry.pay = {
        itemId: pay.itemId,
        payingCode,
        ref: `${built.digest}@${maxEpoch}`,
        to: pay.to,
        attempts: pay.attempts,
        ...(pay.naira ? { naira: pay.naira } : {}),
        ...(pay.cross ? { cross: pay.cross } : {}),
        ...(pay.order ? { order: pay.order } : {}),
      };
    }
  } catch (e) {
    built.hold.release();
    throw e;
  }
  pending.set(correlationId, { ...entry, bytes: built.bytes, digest: built.digest, sponsorSignature: built.sponsorSignature, expiresAt, hold: built.hold });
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
    dropPending(p.correlationId);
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
        dropPending(p.correlationId);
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

    if (entry.rate) {
      const ready = await readyForRate(db, entry.rate);
      if (ready !== true) {
        // Nothing was sent, and this approval is gone; the payment stays with the owner.
        dropPending(p.correlationId);
        release = false;
        throw ready;
      }
    }

    if (entry.cashOut) {
      // Still held by this approval, and its naira order still young enough to take the money; its digest goes on first.
      const ready = await markSuiCashOutSending(db, entry.cashOut.orderId, entry.cashOut.claimRef, entry.cashOut.ref);
      if (ready !== true) {
        dropPending(p.correlationId);
        release = false;
        throw ready;
      }
    }

    if (entry.pay) {
      const ready = await readyToPay(db, entry.pay);
      if (ready !== true) {
        // Nothing was sent: the payment goes back to the owner, and this approval is gone.
        dropPending(p.correlationId);
        release = false;
        throw ready;
      }
    }

    // One new wallet a (UTC) day per sign-in: claimed right before sending, given back if it certainly made nothing.
    let walletClaimed = false;
    if (entry.kind === "vault_create") {
      if (!(await claimWalletCreation(db, address, p.correlationId))) {
        dropPending(p.correlationId);
        release = false;
        throw new Error(SUI_ONE_WALLET_A_DAY);
      }
      walletClaimed = true;
    }
    const notSent = walletClaimed ? () => releaseWalletCreation(db, address, p.correlationId) : undefined;
    const r = await finish(db, owner, p.correlationId, entry, () => executeSigned(entry.bytes, [p.signature, entry.sponsorSignature]), { charge: true, notSent });
    release = r.state === "unknown";
    return r;
  } finally {
    // A refusal or a bad signature leaves the approval usable (it was never sent); a finished one is gone.
    if (release) entry.inFlight = false;
  }
}

/**
 * Sends (or checks), then applies the database side. The entry is removed once
 * the outcome is known. With `charge`, what sending cost Bursr is recorded with
 * the approval's hold (the owner's daily allowance and the sponsor's ceiling).
 * `notSent` runs when the send certainly made nothing (anything but an unknown outcome).
 */
async function finish(
  db: PrismaClient,
  owner: OwnerSession,
  correlationId: string,
  entry: Pending,
  send: () => Promise<SuiExecuted>,
  { charge, notSent }: { charge: boolean; notSent?: () => Promise<void> },
): Promise<SuiSubmitResult> {
  let executed: SuiExecuted;
  try {
    executed = await send();
  } catch (e) {
    if (charge) await countFee(db, e, entry.bytes, entry.hold);
    if (!(e instanceof SuiOutcomeUnknown) && notSent) await notSent().catch(() => undefined);
    if (e instanceof SuiOutcomeUnknown) {
      // The digest of the bytes held here, the same one the network reports.
      await outcomeUnknown(db, owner, entry);
      return { state: "unknown", digest: entry.digest };
    }
    dropPending(correlationId);
    if (entry.cashOut) {
      // The cash-out's key was already used: an earlier send of it went through.
      if (e instanceof SuiVaultRefusal && e.code === SUI_VAULT_ERRORS.EAlreadyPaid) {
        await recordSuiCashOutSent(db, entry.cashOut.orderId, { txRef: entry.cashOut.ref }, CASH_OUT_ALREADY_PAID, owner.accountId);
        return { state: "done", digest: entry.digest };
      }
      // Refused, failed or turned away: certainly not sent. Back to the owner while its order still has time.
      await suiCashOutNotSent(db, entry.cashOut.orderId, entry.cashOut.ref);
    }
    if (entry.pay) {
      // The owner's key for this item was already used: an earlier send of it went through, so it is paid.
      if (e instanceof SuiVaultRefusal && e.code === SUI_VAULT_ERRORS.EAlreadyPaid) {
        await recordOwnerPaid(db, entry.pay.itemId, entry.pay.payingCode, ownerAlreadyPaidRef(entry.pay.itemId, entry.pay.attempts), { actor: owner.accountId, digest: entry.digest });
        return { state: "done", digest: entry.digest };
      }
      // Refused, failed or turned away: certainly not paid (only SuiOutcomeUnknown is unsure). Back with the owner.
      await releaseOwnerPay(db, entry.pay.itemId, entry.pay.payingCode);
    }
    if (e instanceof SuiVaultRefusal) throw new Error(e.message);
    throw e;
  }
  if (charge) await countFee(db, executed, entry.bytes, entry.hold);
  dropPending(correlationId);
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

/**
 * "Pay it yourself", right before sending: the person is checked again (removed, changed details or the hold since
 * preparing send nothing, and the payment goes back to the owner), then the transaction's digest goes on the item,
 * which only works while this approval still holds it. True, or the error to show.
 */
async function readyToPay(db: PrismaClient, pay: OwnerPay): Promise<true | Error> {
  const item = await db.planItem.findUnique({ where: { id: pay.itemId } });
  if (!item) return new Error(TIMED_OUT);
  let problem: Error | null = null;
  try {
    if (pay.naira) {
      // Naira: still their saved bank account, and the naira order still has time to take the money.
      const bank = parseNairaAddress((await nairaPayeeNow(db, item)).address);
      if (bank?.bankCode !== pay.naira.bankCode || bank.accountNumber !== pay.naira.accountNumber) problem = new Error("Their payment details changed after this payment was set up, so it can't be paid as it is.");
      else if (!linqOrderFresh(pay.naira, new Date(), OWNER_LINQ_SEND_BY_MS)) problem = new Error(NAIRA_EXPIRED);
      else problem = await linqStillOpen(db, item, pay);
    } else if (pay.cross) {
      // Another chain: still their saved address and token (1Click's echo of the quote), and the price still has time.
      const payout = await payoutNow(db, item, new Date());
      const saved = savedOwnerLive(item.quote, ownerPayKey(item.id, pay.attempts));
      if (!sameAddressOn(payout.token.chain, pay.cross.recipient, payout.address) || payout.token.assetId !== pay.cross.assetId) {
        problem = new Error("Their payment details changed after this payment was set up, so it can't be paid as it is.");
      } else if (!saved || normalizeSuiAddress(saved.depositAddress) !== pay.to) problem = new Error(TIMED_OUT);
      else if (Date.parse(pay.cross.deadline) - Date.now() < SUI_QUOTE_MARGIN_MS) problem = new Error("The exchange service's price ran out before it could be paid, so nothing was sent. Press Pay it yourself again.");
    } else if ((await payeeNow(db, item)) !== pay.to) problem = new Error("Their payment details changed after this payment was set up, so it can't be paid as it is.");
  } catch (e) {
    problem = e instanceof Error ? e : new Error(String(e));
  }
  // Again at sending: no twin paid or on its way meanwhile, and the week or month not marked on the vault since.
  if (!problem) problem = await stillUnpaid(db, item, pay);
  if (problem) {
    await releaseOwnerPay(db, pay.itemId, pay.payingCode, { unsentOnly: true });
    return problem;
  }
  return (await markOwnerPaySending(db, pay.itemId, pay.payingCode, pay.ref)) ? true : new Error(TIMED_OUT);
}

/**
 * Right before the owner's payment is sent: no other payment of it (a twin) was paid or set on its way meanwhile, and
 * for regular pay the vault doesn't show that week or month newly paid (a marked period is paid again only when it was
 * proven to have come back, as when prepared). The error to show, or null.
 */
async function stillUnpaid(db: PrismaClient, item: ItemRow, pay: OwnerPay): Promise<Error | null> {
  const marks = pay.cross ?? (pay.order ? { ...pay.order, cameBack: false } : null);
  try {
    await assertNoTwin(db, item, !!marks);
    if (!marks) return null;
    const record = await getAccountRecord(db);
    const chain = record ? await readVault(record.agentId) : null;
    if (!chain?.ordersTable) return new Error("Bursr couldn't read your wallet's standing orders, so nothing was sent. Try again in a moment.");
    const order = (await readVaultOrderRecords(chain.ordersTable, [item.payeeId]))[item.payeeId];
    if (order?.paid && order.lastPeriod === marks.period && !marks.cameBack) return new Error(`Already paid for that ${marks.every}.`);
    return null;
  } catch (e) {
    return e instanceof Error ? e : new Error(String(e));
  }
}

/**
 * The naira order, asked of Linq once right before the vault pays it: only "initiated" (waiting for the money) may be
 * paid. Not open any more: its saved order is marked too old, so the next "Pay it yourself" moves on to a fresh one
 * (after the vault check, moveOwnerKey). No answer: refused, to try again. Null when it's fine (or practice: no order).
 */
async function linqStillOpen(db: PrismaClient, item: ItemRow, pay: OwnerPay): Promise<Error | null> {
  const id = pay.naira?.linqOrderId;
  const provider = rampProvider();
  if (!id || provider?.name !== "linq") return null;
  let status: string;
  try {
    if (!provider.orderStatus) throw new Error("no status check");
    status = (await provider.orderStatus(id)).trim();
  } catch {
    return new Error(LINQ_NO_ANSWER);
  }
  if (status === "initiated") return null;
  const key = ownerPayKey(item.id, pay.attempts);
  const saved = savedLinqOrder(item.quote, "ownerLinq", key);
  if (saved) await db.planItem.updateMany({ where: { id: item.id, quote: item.quote }, data: { quote: withLinqSlot(item.quote, "ownerLinq", { ...saved, requestedAt: new Date(0).toISOString() }) } });
  return new Error(NAIRA_CLOSED);
}

/** The owner's 1Click quote on the item, only while this approval holds it (compare-and-set). False when it couldn't be saved. */
async function saveOwnerLive(db: PrismaClient, itemId: string, payingCode: string, live: OwnerLiveQuote, cameBack: boolean): Promise<boolean> {
  for (let i = 0; i < 5; i++) {
    const row = await db.planItem.findUnique({ where: { id: itemId } });
    if (!row || row.payStatus !== "paying" || row.payCode !== payingCode) return false;
    const quote = withOwnerLive(cameBack ? withCrossCameBack(row.quote) : row.quote, live);
    const { count } = await db.planItem.updateMany({ where: { id: itemId, payStatus: "paying", payCode: payingCode, quote: row.quote }, data: { quote } });
    if (count === 1) return true;
  }
  return false;
}

/** The owner's approval's Bursr fee, on its saved naira order (by key), for when it is recorded as paid. */
async function saveOwnerFee(db: PrismaClient, itemId: string, payingCode: string, attempts: number, fee: SuiFeeRecord) {
  const row = await db.planItem.findUnique({ where: { id: itemId } });
  const saved = row ? savedLinqOrder(row.quote, "ownerLinq", ownerPayKey(itemId, attempts)) : null;
  if (!row || !saved) return;
  await db.planItem.updateMany({ where: { id: itemId, payStatus: "paying", payCode: payingCode, quote: row.quote }, data: { quote: withLinqSlot(row.quote, "ownerLinq", { ...saved, fee }) } });
}

/** Counts what sending cost Bursr toward the day's fee allowances, with the approval's hold. Never fails the owner's action: a lost count is only logged. */
async function countFee(db: PrismaClient, result: unknown, bytes: Uint8Array, hold: SuiFeeHold | undefined) {
  try {
    await recordSponsorSpend(db, sponsorChargeOf(result, bytes), hold ? { hold } : { pot: "owner" });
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
      await saveRulesState(db, entry);
      await clearMaybeSigned(db);
      await trustSignedPayees(db);
      await releaseUnsignedWaits(db);
    }
    await audit(db, owner, entry.kind, { digest });
    return undefined;
  }
  if (entry.kind === "rate_update" && entry.rate) {
    await applyNewRate(db, entry.rate);
    await audit(db, owner, entry.kind, { digest, payeeId: entry.rate.payeeId, max: entry.rate.order.max, koboPerUsd: entry.rate.order.koboPerUsd });
    return undefined;
  }
  if (entry.cashOut) {
    // Recorded once: a check that settled it first (settleSuiCashOuts) has already.
    await recordSuiCashOutSent(db, entry.cashOut.orderId, { txRef: entry.cashOut.ref }, digest, owner.accountId);
    return undefined;
  }
  if (entry.pay) {
    // Recorded once: a check that settled it first (settleOwnerPays) has already.
    await recordOwnerPaid(db, entry.pay.itemId, entry.pay.payingCode, digest, { actor: owner.accountId, digest });
    return undefined;
  }
  await audit(db, owner, entry.kind, { digest, amount: entry.amount?.toString() });
  return undefined;
}

/**
 * The owner closed the approval card without approving. Its payment goes back to the owner at once (otherwise it
 * would when the claim lapses). One already on its way can't be cancelled.
 */
export async function cancelSuiOwnerTx(db: PrismaClient, owner: OwnerSession, correlationId: string): Promise<void> {
  await assertSuiOwner(db, owner);
  const entry = pending.get(correlationId);
  if (!entry || entry.ownerId !== owner.accountId) return;
  if (entry.inFlight || entry.sent) throw new Error("This confirmation is already on its way.");
  dropPending(correlationId);
  await giveUpUnsent(db, entry);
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
      // It made no wallet: this sign-in's one wallet a day is free again.
      await releaseWalletCreation(db, ownerAddress(owner.accountId)).catch(() => undefined);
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
