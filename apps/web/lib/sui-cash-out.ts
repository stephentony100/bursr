import { isValidSuiAddress, normalizeSuiAddress } from "@mysten/sui/utils";
import { NO_FEES, type RampFees } from "./bursr-fees";
import type { PrismaClient } from "./generated/prisma/client";
import { linqFromEnv } from "./linq";
import { formatUsd } from "./money";
import { formatNaira } from "./naira-pay";
import { formatNgn, NIGERIAN_BANKS, ngnFor, PRACTICE_BANK, RampError, type BankAccount, type OffRampOrder } from "./ramp";
import { rampProvider, type RampOrderView } from "./ramp-orders";
import { readVault, transactionStatus, type SuiTxStatus } from "./sui";
import {
  cashOutSetupClaim,
  LINQ_RECHECK_MS,
  LINQ_UNCLEAR_WORDS,
  LINQ_WINDOW_MS,
  linqOrderKey,
  linqOutcome,
  releaseSuiSetupFee,
  returnSuiFeeCredit,
  settleSuiFeeCredit,
  SUI_CASH_OUT,
  suiEarningsAddress,
  suiNairaFees,
  suiSetupFeeFree,
} from "./sui-naira";
import { SUI_VAULT_ERRORS } from "./sui-vault";
import { getAccountRecord, getBusiness } from "./store";
import { scoped } from "./tenant";

// Sui edition: the owner cashes out from the Bursr wallet to their own Nigerian
// bank account through the naira provider (Linq). No owner-only imports: the
// owner's side (the session check and the approval) is lib/sui-owner.ts.
//
//   placeSuiCashOut: the bank names the account, Linq makes the order (exact
//   naira, or exact dollars) with the vault as its refund address, and Bursr
//   works out its fee and checks the wallet covers both          -> "quoted"
//     -> claimSuiCashOut: an approval was prepared                 -> "approving"
//          -> cancelled, or lapsed unsent: back                    -> "quoted" (or "expired")
//          -> markSuiCashOutSending: about to send; `<digest>@<maxEpoch>` goes on it first -> "paying"
//               -> confirmed: its digest (no "@") replaces it; Linq is followed from here
//               -> the network can't say: stays "paying" with "@"; settleSuiCashOuts asks again
//               -> refused or never ran: back                      -> "quoted" (or "expired")
//     -> Linq: the naira reached the bank -> "done"; the payout failed or timed out after the vault's payment went
//        out -> "held" (LINQ_UNCLEAR_WORDS: Bursr can't tell yet whether the naira reached the bank or the USDC is
//        coming back; Linq is asked again hourly) -> a refund seen in the vault (lib/sui-linq-unclear.ts) ->
//        "refunded", Bursr's fee on it becomes credit; or Linq later says done -> "done"
//        (applySuiCashOutUpdate; a send not yet confirmed is settled first)
//     -> too old to send (Linq's 10-minute window less a minute)   -> "expired"
//
// One approval sends the cash-out (owner_pay to Linq's deposit address, key "ramp:<order id>") and Bursr's fee
// (owner_pay to BURSR_SUI_EARNINGS_ADDRESS, key "ramp-fee:<order id>"): each key pays once on the vault, so neither
// can be paid twice. Bursr's one-time setup fee is the same claim as on naira payouts (lib/sui-naira.ts), held as
// "ramp:<order id>", so it is taken once across cash-outs and payouts; so is the fee credit it uses (lib/sui-naira.ts),
// given back whenever the cash-out certainly wasn't sent. Every change is conditional on the state before it. Amounts
// are integers: Sui USDC units (6 decimals, the same as micro-dollars) and kobo.

/** Linq's order is sent to only while younger than this: its 10-minute deposit window less a minute. */
export const CASH_OUT_SEND_BY_MS = LINQ_WINDOW_MS - 60_000;
/** An approval is prepared only while the order has at least this long left. */
const MIN_LEFT_MS = 60_000;

/** The vault keys of a cash-out and of Bursr's fee on it (like the Stellar edition's rampPaymentKey and rampFeeKey). */
export const cashOutKey = (orderId: string) => `ramp:${orderId}`;
export const cashOutFeeKey = (orderId: string) => `ramp-fee:${orderId}`;
export { cashOutSetupClaim };
/** The reference of a cash-out whose key the vault shows used: an earlier approval of it went through. */
export const CASH_OUT_ALREADY_PAID = "already-paid";

export const CASH_OUT_NOT_HERE = "Cashing out to a bank isn't available here yet.";
export const CASH_OUT_EXPIRED = "This cash-out's quote ran out of time, so nothing was sent. Start again for a fresh one.";
const NOT_FOUND = "That cash-out wasn't found. Start again.";

/**
 * A Sui cash-out as the screens show it: the Stellar view's shape, plus Bursr's fees together, the fee credit used,
 * when the owner can still confirm it, and whether its sending is still being checked.
 */
export type SuiCashOutView = RampOrderView & { feeTotal: string | null; creditUsed: string | null; confirmBy: string; checking: boolean };

type Order = NonNullable<Awaited<ReturnType<PrismaClient["rampOrder"]["findFirst"]>>>;

/** Micro-dollars as "$12.34" (cents, rounded down, as the Stellar view does). */
function usdText(micros: bigint): string {
  return `$${(micros / 1_000_000n).toString()}.${(micros % 1_000_000n).toString().padStart(6, "0").slice(0, 2)}`;
}

export function suiCashOutView(o: Order): SuiCashOutView {
  const usd = BigInt(o.usdMicros);
  const fees = BigInt(o.bursrFeeMicros) + BigInt(o.setupFeeMicros);
  const credit = BigInt(o.creditUsedMicros);
  return {
    id: o.id,
    kind: "off",
    status: o.status,
    practice: o.provider === "practice",
    usd: usdText(usd),
    ngn: formatNaira(BigInt(o.ngnKobo)),
    rate: `${formatNgn(BigInt(o.koboPerUsd))} per $1`,
    bankName: o.bankName,
    accountNumber: o.accountNumber,
    accountName: o.accountName,
    reference: null,
    fee: null,
    bursrFee: BigInt(o.bursrFeeMicros) > 0n ? usdText(BigInt(o.bursrFeeMicros)) : null,
    setupFee: BigInt(o.setupFeeMicros) > 0n ? usdText(BigInt(o.setupFeeMicros)) : null,
    total: usdText(usd + fees - credit),
    feeTotal: fees > 0n ? usdText(fees) : null,
    creditUsed: credit > 0n ? usdText(credit) : null,
    expiresAt: o.expiresAt.toISOString(),
    // An approval is prepared only until a minute before Linq's order can no longer take the money.
    confirmBy: new Date(o.createdAt.getTime() + CASH_OUT_SEND_BY_MS - MIN_LEFT_MS).toISOString(),
    checking: o.status === "paying" && Boolean(o.txHash?.includes("@")),
    txHash: o.txHash && !o.txHash.includes("@") && o.txHash !== CASH_OUT_ALREADY_PAID ? o.txHash : null,
  };
}

/** A cash-out's receipt for people: its transaction's digest, or "already paid" (an earlier send went through); never the raw reference. */
export function cashOutReceipt(txHash: string | null): string | null {
  if (!txHash) return null;
  if (txHash === CASH_OUT_ALREADY_PAID) return "already paid";
  return txHash.split("@")[0];
}

/** Bursr's fees on a cash-out of `units` (none when its earnings address isn't set); the setup fee only looked at, never claimed. */
async function feesFor(db: PrismaClient, orderId: string, units: bigint): Promise<RampFees> {
  return suiEarningsAddress() ? suiNairaFees(db, cashOutSetupClaim(orderId), units, { claim: false }) : NO_FEES;
}

function shortWords(balance: bigint): string {
  return `Your Bursr wallet holds ${formatUsd(balance)}, less than this cash-out and Bursr's fee. Cash out less, or add money first.`;
}

/**
 * The owner's cash-out, step 1 (after lib/sui-owner.ts startSuiNairaOut checked it's the owner): the bank confirms
 * whose account it is, Linq makes the order (exact naira, or exact dollars in whole cents) with the vault as its refund
 * address and its key bound to the bank, the account and the amount, Bursr works out its fee, and the wallet must
 * cover the cash-out and the fee. Nothing moves yet: the owner approves next (kind "cash_out").
 */
export async function placeSuiCashOut(db: PrismaClient, amount: { usdMicros: bigint } | { ngnKobo: bigint }, bankCode: string, accountNumber: string): Promise<SuiCashOutView> {
  const record = await getAccountRecord(db);
  if (!record || record.backend !== "sui") throw new RampError("Set up your Bursr wallet first.");
  const vaultId = record.agentId;
  const provider = rampProvider();
  if (!provider || provider.chain !== "sui") throw new RampError(CASH_OUT_NOT_HERE);
  const entry = [...NIGERIAN_BANKS, ...(provider.name === "practice" ? [PRACTICE_BANK] : [])].find((b) => b.code === bankCode);
  if (!entry) throw new RampError("Pick your bank.");
  const exactNgn = "ngnKobo" in amount;
  if (exactNgn ? amount.ngnKobo <= 0n : amount.usdMicros <= 0n) throw new RampError("Enter an amount more than zero.");
  if (!exactNgn && amount.usdMicros % 10_000n !== 0n) throw new RampError("Enter the amount in dollars and cents, like 25.50.");

  // The bank says whose account it is before anything else.
  const accountName = await provider.accountName(entry.code, accountNumber);
  const bank: BankAccount = { bankCode: entry.code, bankName: entry.name, accountNumber, accountName };
  const { balance } = await readVault(vaultId);
  // About what it costs at today's rate (for show only: Linq locks its own on the order), so no order is made that
  // the wallet plainly can't pay.
  const { koboPerUsd } = await provider.quote("off", 1_000_000n);
  const estimate = exactNgn ? roundUpToCents((amount.ngnKobo * 1_000_000n + koboPerUsd - 1n) / koboPerUsd) : amount.usdMicros;
  const order = await db.rampOrder.create({
    data: {
      kind: SUI_CASH_OUT,
      provider: provider.name,
      status: "quoted",
      usdMicros: estimate.toString(),
      ngnKobo: (exactNgn ? amount.ngnKobo : ngnFor(amount.usdMicros, koboPerUsd, "off")).toString(),
      koboPerUsd: koboPerUsd.toString(),
      // Written before Linq is asked, so Linq's order is never older than this.
      expiresAt: new Date(Date.now() + CASH_OUT_SEND_BY_MS),
      // Where a failed payout comes back: the vault itself.
      deliverTo: vaultId,
      ...bank,
    },
  });
  const fail = async (e: unknown): Promise<never> => {
    await db.rampOrder.updateMany({ where: { id: order.id, status: "quoted" }, data: { status: "failed" } });
    throw e;
  };
  if (estimate + (await feesFor(db, order.id, estimate)).totalMicros > balance) return fail(new RampError(shortWords(balance)));

  let placed: OffRampOrder;
  try {
    placed = await provider.startOffRamp({
      orderId: linqOrderKey(cashOutKey(order.id), bank, exactNgn ? { ngnKobo: amount.ngnKobo } : { usdcUnits: amount.usdMicros }),
      chain: "sui",
      exactNgn,
      ngnKobo: exactNgn ? amount.ngnKobo : 0n,
      usdMicros: exactNgn ? 0n : amount.usdMicros,
      bank,
      customerRef: (await getBusiness(db))?.id ?? "main",
      refundAddress: vaultId,
    });
  } catch (e) {
    return fail(e);
  }
  // Checked before it's shown: the owner's bank account, a Sui deposit address, and the amount asked for.
  if (placed.bank && (placed.bank.bankCode !== bank.bankCode || placed.bank.accountNumber !== bank.accountNumber)) {
    return fail(new RampError("The naira service's order wasn't for your bank account, so nothing was sent. Please try again."));
  }
  if (!isValidSuiAddress(placed.depositAddress) || placed.usdMicros <= 0n || (exactNgn ? placed.ngnKobo !== amount.ngnKobo : placed.usdMicros !== amount.usdMicros)) {
    return fail(new RampError("The naira service's order can't be paid as it is, so nothing was sent. Please try again."));
  }
  const fees = await feesFor(db, order.id, placed.usdMicros);
  if (placed.usdMicros + fees.totalMicros > balance) return fail(new RampError(shortWords(balance)));
  const saved = await db.rampOrder.update({
    where: { id: order.id },
    data: {
      depositAddress: normalizeSuiAddress(placed.depositAddress),
      providerOrderId: placed.providerOrderId,
      usdMicros: placed.usdMicros.toString(),
      ngnKobo: placed.ngnKobo.toString(),
      koboPerUsd: placed.koboPerUsd.toString(),
      bursrFeeMicros: fees.feeMicros.toString(),
      setupFeeMicros: fees.setupMicros.toString(),
    },
  });
  return suiCashOutView(saved);
}

function roundUpToCents(micros: bigint): bigint {
  return ((micros + 9_999n) / 10_000n) * 10_000n;
}

const tooOld = (o: { createdAt: Date }, now: Date, leftMs = 0) => now.getTime() >= o.createdAt.getTime() + CASH_OUT_SEND_BY_MS - leftMs;

/** What an approval of this cash-out sends: Linq's deposit address and amount, and Bursr's fee to its earnings address. */
export interface CashOutToApprove {
  order: Order;
  to: string;
  units: bigint;
  /** Bursr's earnings address, or null: then no fee is taken on it. */
  earnings: string | null;
  fees: RampFees;
  /** When the order must be sent by (ms). */
  sendBy: number;
}

/**
 * A cash-out the owner may approve now: still only quoted (settled first), with at least a minute of Linq's window
 * left. Bursr's fee is the one shown, or less: none when its earnings address isn't set, and no setup fee once another
 * payment holds that claim (the order is updated to match). Refused in plain words otherwise.
 */
export async function cashOutToApprove(db: PrismaClient, orderId: string, now = new Date()): Promise<CashOutToApprove> {
  await settleSuiCashOuts(db, { orderId, now });
  const order = await db.rampOrder.findFirst({ where: { id: orderId, kind: SUI_CASH_OUT } });
  if (!order || !order.depositAddress) throw new RampError(NOT_FOUND);
  if (order.status === "approving") throw new RampError("This cash-out is already waiting for your approval. Finish or cancel that one first, or wait a moment.");
  if (order.status === "paying") throw new RampError("This cash-out is already on its way.");
  if (order.status === "done") throw new RampError("This cash-out is already paid.");
  if (order.status !== "quoted") throw new RampError(CASH_OUT_EXPIRED);
  if (tooOld(order, now, MIN_LEFT_MS)) {
    await db.rampOrder.updateMany({ where: { id: order.id, status: "quoted" }, data: { status: "expired" } });
    throw new RampError(CASH_OUT_EXPIRED);
  }
  if (!isValidSuiAddress(order.depositAddress)) throw new RampError("The naira service's order can't be paid as it is, so nothing was sent. Start again.");
  const units = BigInt(order.usdMicros);
  const earnings = suiEarningsAddress();
  const feeMicros = earnings ? BigInt(order.bursrFeeMicros) : 0n;
  let setupMicros = earnings ? BigInt(order.setupFeeMicros) : 0n;
  if (setupMicros > 0n && !(await suiSetupFeeFree(db, cashOutSetupClaim(order.id)))) setupMicros = 0n;
  let current = order;
  if (feeMicros.toString() !== order.bursrFeeMicros || setupMicros.toString() !== order.setupFeeMicros) {
    current = await db.rampOrder.update({ where: { id: order.id }, data: { bursrFeeMicros: feeMicros.toString(), setupFeeMicros: setupMicros.toString() } });
  }
  return {
    order: current,
    to: normalizeSuiAddress(order.depositAddress),
    units,
    earnings,
    fees: { feeMicros, setupMicros, totalMicros: feeMicros + setupMicros },
    sendBy: order.createdAt.getTime() + CASH_OUT_SEND_BY_MS,
  };
}

/** The claim's reference on the order while an approval holds it: "<correlation id>|<lapses at, ms>". */
const claimRefOf = (claim: string, until: Date) => `${claim}|${until.getTime()}`;
const lapsesAt = (claimRef: string | null) => {
  const ms = claimRef?.split("|")[1];
  return ms && /^\d+$/.test(ms) ? Number(ms) : 0;
};

/** An approval (`claim`: its correlation id) holds the cash-out until `until`. Only from quoted: the claim's reference, or null when it was taken. */
export async function claimSuiCashOut(db: PrismaClient, orderId: string, claim: string, until: Date): Promise<string | null> {
  const claimRef = claimRefOf(claim, until);
  const { count } = await db.rampOrder.updateMany({ where: { id: orderId, kind: SUI_CASH_OUT, status: "quoted", reference: null }, data: { status: "approving", reference: claimRef } });
  return count === 1 ? claimRef : null;
}

/** Back to quoted (or expired, when too old to send now): the approval was cancelled, lapsed or refused before sending. Its setup fee claim is freed. */
export async function releaseSuiCashOut(db: PrismaClient, orderId: string, claimRef: string, now = new Date()): Promise<boolean> {
  const order = await db.rampOrder.findFirst({ where: { id: orderId, kind: SUI_CASH_OUT } });
  if (!order) return false;
  const { count } = await db.rampOrder.updateMany({
    where: { id: orderId, kind: SUI_CASH_OUT, status: "approving", reference: claimRef },
    data: { status: tooOld(order, now, MIN_LEFT_MS) ? "expired" : "quoted", reference: null, creditUsedMicros: "0" },
  });
  if (count === 1) await giveBack(db, order);
  return count === 1;
}

/** Certainly not sent: its setup fee claim and the fee credit it held are free again. */
async function giveBack(db: PrismaClient, order: Order) {
  await releaseSuiSetupFee(db, cashOutSetupClaim(order.id));
  await returnSuiFeeCredit(db, order.businessId, cashOutSetupClaim(order.id));
}

/** The naira service's order is no longer open (not "initiated"): it can't take this money; nothing is sent, and it's over. */
async function closeSuiCashOut(db: PrismaClient, order: Order, claimRef: string) {
  const { count } = await db.rampOrder.updateMany({ where: { id: order.id, kind: SUI_CASH_OUT, status: "approving", reference: claimRef }, data: { status: "expired", reference: null, creditUsedMicros: "0" } });
  if (count === 1) await giveBack(db, order);
}

export const LINQ_NO_ANSWER = "Linq didn't answer. Try again.";
export const CASH_OUT_CLOSED = "The naira service's order isn't open any more, so nothing was sent. Start again for a fresh one.";

/**
 * Right before sending: the approval still holds the cash-out, Linq's order is still young enough to take the money
 * (less than 9 minutes old), and Linq itself, asked once, says the order is still "initiated" (waiting for the money).
 * Its transaction's `<digest>@<maxEpoch>` goes on the order first, so from now on only the network decides. True, or
 * the error to show (the cash-out is then released: back to the owner if Linq didn't answer, over if its order isn't
 * open any more).
 */
export async function markSuiCashOutSending(db: PrismaClient, orderId: string, claimRef: string, txRef: string, now = new Date()): Promise<true | Error> {
  const order = await db.rampOrder.findFirst({ where: { id: orderId, kind: SUI_CASH_OUT } });
  if (!order || order.status !== "approving" || order.reference !== claimRef) return new RampError("This confirmation ran out of time. Please press the button again.");
  if (tooOld(order, now)) {
    await releaseSuiCashOut(db, orderId, claimRef, now);
    return new RampError(CASH_OUT_EXPIRED);
  }
  if (order.provider === "linq" && order.providerOrderId) {
    let status: string;
    try {
      const provider = rampProvider();
      if (!provider?.orderStatus) throw new Error("no status check");
      status = (await provider.orderStatus(order.providerOrderId)).trim();
    } catch {
      await releaseSuiCashOut(db, orderId, claimRef, now);
      return new RampError(LINQ_NO_ANSWER);
    }
    if (status !== "initiated") {
      await closeSuiCashOut(db, order, claimRef);
      return new RampError(CASH_OUT_CLOSED);
    }
  }
  const { count } = await db.rampOrder.updateMany({ where: { id: orderId, kind: SUI_CASH_OUT, status: "approving", reference: claimRef }, data: { status: "paying", reference: null, txHash: txRef } });
  return count === 1 ? true : new RampError("This confirmation ran out of time. Please press the button again.");
}

/**
 * The cash-out's transaction went through (`digest`, or CASH_OUT_ALREADY_PAID when the vault shows its key used by an
 * earlier send): recorded once, with one audit row. Only from the send it was (`txRef`), or, for an earlier send found
 * while preparing another approval, from quoted. Linq is followed from here (practice: done at once).
 */
export async function recordSuiCashOutSent(db: PrismaClient, orderId: string, from: { txRef: string } | "quoted", digest: string, actor: string): Promise<boolean> {
  const order = await db.rampOrder.findFirst({ where: { id: orderId, kind: SUI_CASH_OUT } });
  if (!order) return false;
  const where = from === "quoted" ? { status: "quoted", reference: null } : { status: "paying", txHash: from.txRef };
  const { count } = await db.rampOrder.updateMany({
    where: { id: orderId, kind: SUI_CASH_OUT, ...where },
    data: { status: order.provider === "practice" ? "done" : "paying", txHash: digest, reference: null },
  });
  if (count === 0) return false;
  await settleSuiFeeCredit(db, order.businessId, cashOutSetupClaim(order.id));
  const fees = BigInt(order.bursrFeeMicros) + BigInt(order.setupFeeMicros);
  const credit = BigInt(order.creditUsedMicros);
  await db.auditEvent.create({
    data: {
      businessId: order.businessId,
      kind: "owner_cash_out",
      actor,
      message:
        `You cashed out ${formatNaira(BigInt(order.ngnKobo))} (${formatUsd(BigInt(order.usdMicros))}) to your ${order.bankName ?? "bank"} account` +
        `${order.accountName ? ` (${order.accountName})` : ""}${fees > 0n ? `, with Bursr's fee of ${formatUsd(fees)}${credit > 0n ? ` (${formatUsd(credit)} credit used)` : ""}` : ""}` +
        `${order.provider === "practice" ? " (practice)" : ""}.`,
      data: JSON.stringify({ orderId, digest }),
    },
  });
  return true;
}

/** The cash-out's transaction certainly didn't go through (refused, failed, or can never run): back to quoted (or expired), its setup fee claim freed. */
export async function suiCashOutNotSent(db: PrismaClient, orderId: string, txRef: string, now = new Date()): Promise<boolean> {
  const order = await db.rampOrder.findFirst({ where: { id: orderId, kind: SUI_CASH_OUT } });
  if (!order) return false;
  const { count } = await db.rampOrder.updateMany({
    where: { id: orderId, kind: SUI_CASH_OUT, status: "paying", txHash: txRef },
    data: { status: tooOld(order, now, MIN_LEFT_MS) ? "expired" : "quoted", txHash: null, creditUsedMicros: "0" },
  });
  if (count === 1) await giveBack(db, order);
  return count === 1;
}

/**
 * Settles the business's cash-outs that aren't finished (all, or one): a quoted order too old to send expires; a
 * claim that lapsed unsent is released; a sent transaction the network hadn't confirmed is asked again (never
 * blocking): through, or refused because its key was already used, is recorded as sent; failed, or past its last epoch
 * and unknown to the network, goes back; anything less certain waits for the next check.
 */
export async function settleSuiCashOuts(
  db: PrismaClient,
  { orderId, now = new Date(), status = transactionStatus }: { orderId?: string; now?: Date; status?: typeof transactionStatus } = {},
): Promise<void> {
  const rows = await db.rampOrder.findMany({ where: { kind: SUI_CASH_OUT, status: { in: ["quoted", "approving", "paying"] }, ...(orderId ? { id: orderId } : {}) } });
  for (const o of rows) {
    const actor = (await db.business.findFirst({ where: { id: o.businessId }, select: { ownerAccountId: true } }))?.ownerAccountId ?? "owner";
    if (o.status === "quoted") {
      if (tooOld(o, now)) await db.rampOrder.updateMany({ where: { id: o.id, status: "quoted" }, data: { status: "expired" } });
      continue;
    }
    if (o.status === "approving") {
      if (o.reference && lapsesAt(o.reference) < now.getTime()) await releaseSuiCashOut(db, o.id, o.reference, now);
      continue;
    }
    if (!o.txHash?.includes("@")) continue; // confirmed: Linq says the rest
    const [digest, maxEpoch] = o.txHash.split("@");
    let s: SuiTxStatus;
    try {
      s = await status(digest, maxEpoch ? { maxEpoch } : {});
    } catch {
      continue; // the network can't say now: asked again on the next check
    }
    if (s.state === "pending") continue;
    if (s.state === "done") await recordSuiCashOutSent(db, o.id, { txRef: o.txHash }, digest, actor);
    else if (s.abortCode === SUI_VAULT_ERRORS.EAlreadyPaid) await recordSuiCashOutSent(db, o.id, { txRef: o.txHash }, CASH_OUT_ALREADY_PAID, actor);
    else if (await suiCashOutNotSent(db, o.id, o.txHash, now)) {
      await db.auditEvent.create({
        data: { businessId: o.businessId, kind: "owner_cash_out_failed", actor, message: `Your cash-out of ${formatNaira(BigInt(o.ngnKobo))} didn't go through, so nothing left your Bursr wallet.`, data: JSON.stringify({ orderId: o.id, digest }) },
      });
    }
  }
}

/**
 * The status check (Linq tries each webhook once): settles the business's cash-outs, then asks Linq about each one on
 * its way and applies its answer (lib/sui-naira.ts applySuiCashOutUpdate). One failing check never stops the rest.
 */
export async function refreshSuiCashOuts(
  db: PrismaClient,
  { now = new Date(), status = transactionStatus, linqStatus }: { now?: Date; status?: typeof transactionStatus; linqStatus?: (orderId: string) => Promise<{ status: string }> } = {},
): Promise<void> {
  await settleSuiCashOuts(db, { now, status });
  const open = await db.rampOrder.findMany({ where: { kind: SUI_CASH_OUT, provider: "linq", status: { in: ["paying", "held"] }, providerOrderId: { not: null } } });
  if (open.length === 0) return;
  const ask = linqStatus ?? ((id: string) => linqFromEnv().status(id));
  for (const o of open) {
    // Held (Linq hasn't confirmed the bank payment): asked again hourly, not on every check.
    if (o.status === "held" && heldRecheckAt(o) > now.getTime()) continue;
    try {
      const st = await ask(o.providerOrderId!);
      await applySuiCashOutUpdate(db, o.providerOrderId!, st.status, undefined, { status, now });
    } catch (e) {
      console.error("[bursar] Linq cash-out status check", e);
    }
  }
}

/** A held cash-out's `reference`: when Linq is asked about it again ("recheck:<ms>"). */
const RECHECK = "recheck:";
function heldRecheckAt(o: Pick<Order, "reference">): number {
  const at = o.reference?.startsWith(RECHECK) ? Number(o.reference.slice(RECHECK.length)) : 0;
  return Number.isFinite(at) ? at : 0;
}

/** One cash-out for the screens, settled and checked first. Null when it isn't this business's. */
export async function suiCashOutStatus(db: PrismaClient, orderId: string, opts: Parameters<typeof refreshSuiCashOuts>[1] = {}): Promise<SuiCashOutView | null> {
  await refreshSuiCashOuts(db, opts).catch((e) => console.error("[bursar] Sui cash-out refresh", e));
  const o = await db.rampOrder.findFirst({ where: { id: orderId, kind: SUI_CASH_OUT } });
  return o ? suiCashOutView(o) : null;
}

/**
 * Linq's word on the owner's cash-out (its webhook, `db` unscoped, or the status check): the naira reached their bank
 * (done); or the bank payout failed or timed out after the vault's payment went out, with no refund seen (held:
 * LINQ_UNCLEAR_WORDS, asked again hourly; a refund seen in the vault makes it refunded, lib/sui-linq-unclear.ts). Only
 * an order "paying" (or "held", which only "done" moves on) changes, once. A send the network hadn't confirmed is
 * settled first (lib/sui.ts transactionStatus): if it never happened, the order goes back (its setup fee claim and
 * credit freed) and Linq's word isn't applied; while the network can't say, nothing moves.
 */
export async function applySuiCashOutUpdate(
  anyDb: PrismaClient,
  linqOrderId: string,
  status: string,
  event?: string,
  { status: txStatus = transactionStatus, now = new Date() }: { status?: typeof transactionStatus; now?: Date } = {},
): Promise<void> {
  const o = linqOutcome(status, event);
  if (o.state === "pending") return;
  const found = await anyDb.rampOrder.findFirst({ where: { providerOrderId: linqOrderId, kind: SUI_CASH_OUT } });
  if (!found) return;
  if (found.status === "held") {
    const db = scoped(anyDb, found.businessId);
    if (o.state !== "done") {
      await db.rampOrder.updateMany({ where: { id: found.id, status: "held" }, data: { reference: `${RECHECK}${now.getTime() + LINQ_RECHECK_MS}` } });
      return;
    }
    const { count } = await db.rampOrder.updateMany({ where: { id: found.id, status: "held" }, data: { status: "done", reference: null } });
    if (count === 1) {
      await db.auditEvent.create({
        data: { businessId: found.businessId, kind: "sui_cash_out_update", actor: "linq", message: `${formatNaira(BigInt(found.ngnKobo))} reached your ${found.bankName ? `${found.bankName} account` : "bank"}.`, data: JSON.stringify({ orderId: found.id, linqOrderId, status }) },
      });
    }
    return;
  }
  if (found.status !== "paying") return;
  // The business's own client from here: its settings (the setup fee claim) are kept per business.
  const db = scoped(anyDb, found.businessId);
  let order: Order | null = found;
  if (order.txHash?.includes("@")) {
    await settleSuiCashOuts(db, { orderId: order.id, status: txStatus });
    order = await db.rampOrder.findFirst({ where: { id: order.id } });
    if (!order || order.status !== "paying" || order.txHash?.includes("@")) return;
  }
  // The vault's payment went out (confirmed above): a failure or timeout from Linq, with no refund seen, is unclear.
  const next = o.state === "done" ? "done" : "held";
  const { count } = await db.rampOrder.updateMany({
    where: { id: order.id, kind: SUI_CASH_OUT, status: "paying" },
    data: { status: next, ...(next === "held" ? { reference: `${RECHECK}${now.getTime() + LINQ_RECHECK_MS}` } : {}) },
  });
  if (count === 0) return;
  const ngn = formatNaira(BigInt(order.ngnKobo));
  const message =
    next === "done"
      ? `${ngn} reached your ${order.bankName ? `${order.bankName} account` : "bank"}${order.accountName ? ` (${order.accountName})` : ""}.`
      : `Cashing out ${ngn}: ${LINQ_UNCLEAR_WORDS}`;
  await db.auditEvent.create({
    data: { businessId: order.businessId, kind: "sui_cash_out_update", actor: "linq", message, data: JSON.stringify({ orderId: order.id, linqOrderId, status }) },
  });
}
