import { normalizeSuiAddress } from "@mysten/sui/utils";
import { StrKey } from "@stellar/stellar-sdk";
import { feeTerms, rampFees, vaultAmountFor } from "./bursr-fees";
import { readEnv } from "./env";
import type { PrismaClient } from "./generated/prisma/client";
import { linqFromEnv } from "./linq";
import { formatNaira } from "./naira-pay";
import {
  getStatus,
  ONECLICK_REF,
  onSuiMainnet,
  quoteStellarToSui,
  STELLAR_USDC_ONECLICK,
  SUI_USDC_ONECLICK,
  type QuoteResponse,
  type StatusResponse,
  type StellarToSuiQuote,
  type SwapStatus,
} from "./oneclick";
import { formatNgn, RampError, type RampProvider } from "./ramp";
import { linqOnrampStatusToOrder, rampProvider, type RampOrderView } from "./ramp-orders";
import { ensureFeeUsdcTrustline, feeKeypair, prepareFeeUsdcPayment, StellarRefusedError, stellarTxState, submit, usdcBalance } from "./stellar";
import { stellarNetwork } from "./stellar-network";
import { readVault } from "./sui";
import { claimSuiSetupFee, SUI_NAIRA_IN, suiSetupFeeFree } from "./sui-naira";
import { sameAddressOn } from "./sui-route";
import { getAccountRecord, getBusiness } from "./store";
import { scoped } from "./tenant";

// Sui edition: naira in for the business's Sui wallet (owner decision 1, M5 plan, 7 Dec 2026). Linq's naira-in is
// Stellar only, so:
//   1. Linq delivers USDC on Stellar to Bursr's Stellar fee account (as in the Stellar edition);
//   2. Bursr swaps it with NEAR Intents 1Click, Stellar USDC to Sui USDC, delivered to the business's vault, with
//      refunds back to the fee account.
// Bursr holds no float: the fee account only ever sends what this order brought in, less Bursr's fee (kept on Stellar,
// as the Stellar edition does). The owner sees the conversion fee (from a dry quote) before paying. Mainnet only
// (suiNairaInLive); practice on Sui testnet is a simulated top-up (practiceSuiNairaIn, built in Task 6).
//
//   placeSuiNairaIn: KYC'd person, a dry quote, the vault's room, Linq's order    -> "awaiting_payment"
//     -> Linq: naira received / processing                                          -> "paying"
//     -> Linq: completed (webhook or status check): claimed, once                   -> "delivering"
//          (advanceSuiNairaIn, one step at a time, every step a compare-and-set on the order's status and swap JSON:)
//          a live quote is fetched, checked and saved (with 1Click's signature) before anything is sent;
//          the fee account's payment to its deposit address is signed and its `<hash>@<maxTime>` saved, then sent;
//          Stellar confirms it                                                     -> "swapping"
//          (refused when sent, failed, or never landed by its last valid time: sent again to the SAME saved quote)
//     -> 1Click SUCCESS                                                             -> "done"
//     -> 1Click REFUNDED / INCOMPLETE_DEPOSIT / FAILED with the money reported back: once more with a fresh checked
//        quote ("delivering"); after that, or when 1Click doesn't say the money came back           -> "refund_pending"
//        (Bursr is holding the owner's money: the owner is told plainly, and the admin page lists it)
//     -> Linq: failed / expired / fiat refunded                                     -> "failed"
// The Stellar edition's order code takes only kinds "on" and "off", so it never touches these.
// Amounts are integers: micro-dollars (6 decimals, the same as Sui USDC units), Stellar USDC units (7 decimals), kobo.

export { SUI_NAIRA_IN };

/** micro-dollars (6) → Stellar USDC units (7), as lib/ramp-orders.ts. */
const USD_TO_STELLAR_UNITS = 10n;
/** Sent tries per order: the first, and one more after 1Click refunds it. */
const MAX_TRIES = 2;
/** Quotes refused by the checks in a row (nothing sent) before Bursr stops and holds the money for the owner. */
const MAX_REFUSALS = 3;
/** How long Bursr keeps asking 1Click for a price before it holds the money for the owner. */
const NO_QUOTE_HOLD_MS = 60 * 60_000;
/** The most the conversion may cost, in basis points of what is sent (the owner saw the estimate first). */
export const MAX_CONVERSION_BPS = 500n;
/** Horizon can lag: a payment is "never landed" only this long after its last valid time. */
const LANDING_GRACE_S = 120;
/**
 * A quote is paid only while its deposit address has at least this long left: the fee account's payment is valid for
 * 5 minutes (lib/stellar.ts), and a deposit after the quote's deadline "may be lost" (OpenAPI Quote.deadline).
 */
export const STELLAR_SEND_MARGIN_MS = 7 * 60_000;
/** Memo.text takes at most 28 bytes. */
const MAX_MEMO_BYTES = 28;

export const NAIRA_IN_NOT_HERE = "Adding money from naira isn't available here yet.";
export const NAIRA_IN_MAINNET_ONLY = "Adding naira to your Sui wallet starts when Bursr on Sui goes live.";
export const NAIRA_IN_PRACTICE_SOON = "Practice top-ups from naira on Sui are coming soon.";
const NO_PRICE = "Bursr couldn't get a price to move it to your Sui wallet just now, so nothing was ordered. Please try again in a few minutes.";

/** A checked live quote as saved before anything is sent to it, with 1Click's signature and its whole answer. */
export interface SavedSwapQuote {
  depositAddress: string;
  depositMemo: string;
  amountIn: string;
  amountOut: string;
  minAmountOut: string;
  deadline: string;
  correlationId: string | null;
  signature: string;
  timestamp: string | null;
  raw: QuoteResponse;
}

/** One send of the order's USDC to 1Click. */
export interface SwapTry {
  /** Stellar USDC units the fee account sends for this try. */
  amountIn: string;
  quote?: SavedSwapQuote;
  /** The fee account's payment: "<hash>@<maxTime, unix s>" from before it was sent, the bare hash once it landed. */
  tx?: string;
  /** 1Click's final word on it. */
  end?: { status: SwapStatus; refundedAmount?: string; amountOut?: string; destinationTx?: string; destinationUrl?: string };
}

/** RampOrder.swap for a sui_on order. */
export interface SuiSwapState {
  /** The business's Sui vault: where the swap delivers. */
  vault: string;
  /** Bursr's Stellar fee account: where Linq delivers and 1Click refunds. */
  refundTo: string;
  /** The dry quote shown before the owner paid: about what lands, and the conversion fee (micro-dollars). */
  estimate: { amountOut: string; feeMicros: string };
  /** What the fee account sends first (Stellar units): set once, when the order is claimed after Linq delivered. */
  sendUnits?: string;
  tries: SwapTry[];
  /** Quotes refused by the checks in a row; the last refusal's words. */
  refusals?: number;
  lastRefusal?: string;
  /** Since when 1Click has given no price at all (ISO). */
  noQuoteSince?: string;
  /** Why Bursr is holding it (refund_pending). */
  held?: string;
  /** The last send's references once it landed: `[<Stellar tx hash>, "1click:<deposit address>"]` (as lib/pay.ts keeps a payment's). */
  refs?: string[];
}

type Order = NonNullable<Awaited<ReturnType<PrismaClient["rampOrder"]["findFirst"]>>>;

export function readSwap(o: { swap: string | null }): SuiSwapState | null {
  if (!o.swap) return null;
  try {
    const s = JSON.parse(o.swap) as SuiSwapState;
    return s && typeof s.vault === "string" && Array.isArray(s.tries) ? s : null;
  } catch {
    return null;
  }
}

/** Micro-dollars as "$12.34" (cents, rounded down, as the Stellar view does). */
function usdText(micros: bigint): string {
  return `$${(micros / 1_000_000n).toString()}.${(micros % 1_000_000n).toString().padStart(6, "0").slice(0, 2)}`;
}

const stellarToMicros = (units: bigint) => units / USD_TO_STELLAR_UNITS;

// --- Where it runs ---------------------------------------------------------------------------------------------------

/**
 * True only where naira in for a Sui wallet may move real money: Linq live, Stellar mainnet (Linq's onramp, the fee
 * account), Sui mainnet (the vault; 1Click has no testnet) and 1Click over https. suiNetwork() refuses mainnet until
 * the mainnet switch (M5 Task 7), so this is false on every network this build runs on today.
 */
export function suiNairaInLive(): boolean {
  const env = readEnv();
  if (env.LINQ_MODE !== "live" || env.STELLAR_NETWORK !== "mainnet" || stellarNetwork().name !== "mainnet") return false;
  try {
    if (new URL(env.ONECLICK_BASE_URL).protocol !== "https:") return false;
  } catch {
    return false;
  }
  return onSuiMainnet();
}

// --- The screens' view ------------------------------------------------------------------------------------------------

/** A Sui naira-in as the screens show it: the Stellar view's shape, plus what lands and the conversion fee. */
export type SuiNairaInView = RampOrderView & {
  /** About what lands in the Bursr wallet (the dry quote), or what did (1Click's word once done). */
  arrives: string | null;
  /** The exchange service's conversion fee (the dry quote's), shown before paying. */
  conversionFee: string | null;
  /** Bursr's fee and setup together. */
  feeTotal: string | null;
  /** "₦50,000 → about $30.95 added (conversion fee $0.05, Bursr's fee $0.65)". */
  words: string;
  /** Bursr is holding the money for the owner (refund_pending): the plain words. */
  held: string | null;
};

export function suiNairaInView(o: Order): SuiNairaInView {
  const s = readSwap(o);
  const usd = BigInt(o.usdMicros);
  const fees = BigInt(o.bursrFeeMicros) + BigInt(o.setupFeeMicros);
  const landed = s?.tries.find((t) => t.end?.status === "SUCCESS")?.end?.amountOut;
  const arrives = landed !== undefined ? BigInt(landed) : s ? BigInt(s.estimate.amountOut) : null;
  const conversion = s ? BigInt(s.estimate.feeMicros) : null;
  const ngn = formatNaira(BigInt(o.ngnKobo));
  const parts = [conversion !== null ? `conversion fee ${usdText(conversion)}` : null, fees > 0n ? `Bursr's fee ${usdText(fees)}` : null].filter(Boolean);
  const words =
    o.status === "done" && landed !== undefined
      ? `${ngn} → ${usdText(BigInt(landed))} added`
      : `${ngn} → about ${arrives !== null ? usdText(arrives) : usdText(usd)} added${parts.length ? ` (${parts.join(", ")})` : ""}`;
  return {
    id: o.id,
    kind: "on",
    status: o.status,
    practice: o.provider === "practice",
    usd: usdText(usd),
    ngn: formatNgn(BigInt(o.ngnKobo)),
    rate: `${formatNgn(BigInt(o.koboPerUsd))} per $1`,
    bankName: o.bankName,
    accountNumber: o.accountNumber,
    accountName: o.accountName,
    reference: o.reference,
    fee: o.feeKobo && o.feeKobo !== "0" ? formatNgn(BigInt(o.feeKobo)) : null,
    bursrFee: BigInt(o.bursrFeeMicros) > 0n ? usdText(BigInt(o.bursrFeeMicros)) : null,
    setupFee: BigInt(o.setupFeeMicros) > 0n ? usdText(BigInt(o.setupFeeMicros)) : null,
    total: usdText(usd + fees),
    expiresAt: o.expiresAt.toISOString(),
    txHash: o.txHash,
    arrives: arrives !== null ? usdText(arrives) : null,
    conversionFee: conversion !== null ? usdText(conversion) : null,
    feeTotal: fees > 0n ? usdText(fees) : null,
    words,
    held: o.status === "refund_pending" ? heldWords(o, s) : null,
  };
}

function heldWords(o: Order, s: SuiSwapState | null): string {
  const last = s?.tries.at(-1);
  const back = last?.end?.refundedAmount && /^\d+$/.test(last.end.refundedAmount) ? BigInt(last.end.refundedAmount) : last ? BigInt(last.amountIn) : BigInt(o.usdMicros) * USD_TO_STELLAR_UNITS;
  return `Your ${formatNaira(BigInt(o.ngnKobo))} couldn't be moved into your Bursr wallet on Sui. Bursr is holding about ${usdText(stellarToMicros(back))} of it for you and will sort it out with you. Nothing more is needed from you now.`;
}

// --- Step 1: the owner's order -----------------------------------------------------------------------------------------

/**
 * Practice on Sui testnet: a simulated top-up. The hook for M5 Task 6 (the Sui practice provider deposits the sponsor's
 * test USDC); until then it says it's coming.
 */
export type SuiPracticeNairaIn = (db: PrismaClient, vaultId: string, amount: { usdMicros: bigint } | { ngnKobo: bigint }) => Promise<SuiNairaInView>;
export const practiceSuiNairaIn: SuiPracticeNairaIn = async () => {
  throw new RampError(NAIRA_IN_PRACTICE_SOON);
};

/**
 * The owner's naira in, step 1 (lib/sui-owner.ts startSuiNairaIn checked it's the owner): the person is verified with
 * Linq, a dry 1Click quote prices the move to the vault (the conversion fee the owner sees before paying), the vault's
 * room under its max covers it, and Linq makes its Stellar onramp order delivering to Bursr's fee account. The owner
 * gives the naira they send (Bursr works out the dollars once its fees are taken) or the dollars to move.
 */
export async function placeSuiNairaIn(db: PrismaClient, amount: { usdMicros: bigint } | { ngnKobo: bigint }): Promise<SuiNairaInView> {
  const record = await getAccountRecord(db);
  if (!record || record.backend !== "sui") throw new RampError("Set up your Bursr wallet first.");
  const vaultId = normalizeSuiAddress(record.agentId);
  const provider: RampProvider | null = rampProvider();
  if (!provider || provider.chain !== "sui") throw new RampError(NAIRA_IN_NOT_HERE);
  if (provider.name === "practice") return practiceSuiNairaIn(db, vaultId, amount);
  if (!suiNairaInLive()) throw new RampError(NAIRA_IN_MAINNET_ONLY);
  const person = await db.rampCustomer.findFirst({});
  if (!person?.verified) throw new RampError("Verify your details first, so we can take naira from you.");

  const terms = feeTerms(readEnv());
  // The setup fee is only looked at here; the order that delivers first claims it (advanceSuiNairaIn).
  const setupDue = terms.setupUsdMicros > 0n && (await suiSetupFeeFree(db, ""));
  let usdMicros: bigint;
  if ("ngnKobo" in amount) {
    if (amount.ngnKobo <= 0n) throw new RampError("Enter an amount more than zero.");
    const { koboPerUsd } = await provider.quote("on", 1_000_000n);
    usdMicros = vaultAmountFor((amount.ngnKobo * 1_000_000n) / koboPerUsd, terms, setupDue);
    if (usdMicros <= 0n) throw new RampError("That's too little to cover the fees. Send a little more.");
  } else {
    usdMicros = amount.usdMicros;
    if (usdMicros <= 0n) throw new RampError("Enter an amount more than zero.");
    if (usdMicros % 10_000n !== 0n) throw new RampError("Enter the amount in dollars and cents, like 25.50.");
  }

  // The vault holds at most its max: refuse an order that would go over it.
  const v = await readVault(vaultId);
  const room = v.maxBalance > v.balance ? v.maxBalance - v.balance : 0n;
  if (usdMicros > room) throw new RampError(`Your Bursr wallet can take up to ${usdText(room)} more right now.`);

  const feeAccount = await ensureFeeUsdcTrustline();
  // A dry quote: what the conversion costs, shown before the owner pays. No order is made without one.
  const dry = await quoteStellarToSui({ dry: true, amountIn: usdMicros * USD_TO_STELLAR_UNITS, recipient: vaultId, refundTo: feeAccount });
  if (!dry.ok || dry.quote.amountOut <= 0n) throw new RampError(NO_PRICE);
  const conversion = usdMicros > dry.quote.amountOut ? usdMicros - dry.quote.amountOut : 0n;
  if (conversion * 10_000n > usdMicros * MAX_CONVERSION_BPS) throw new RampError("Moving this to your Sui wallet costs too much right now, so nothing was ordered. Try a larger amount, or try again later.");

  const fees = rampFees(usdMicros, terms, setupDue);
  const payFor = usdMicros + fees.totalMicros;
  const q = await provider.quote("on", payFor);
  const swap: SuiSwapState = { vault: vaultId, refundTo: feeAccount, estimate: { amountOut: dry.quote.amountOut.toString(), feeMicros: conversion.toString() }, tries: [] };
  const order = await db.rampOrder.create({
    data: {
      kind: SUI_NAIRA_IN,
      provider: provider.name,
      status: "awaiting_payment",
      usdMicros: usdMicros.toString(),
      bursrFeeMicros: fees.feeMicros.toString(),
      setupFeeMicros: fees.setupMicros.toString(),
      ngnKobo: q.ngnKobo.toString(),
      koboPerUsd: q.koboPerUsd.toString(),
      expiresAt: q.expiresAt,
      deliverTo: feeAccount,
      swap: JSON.stringify(swap),
    },
  });
  try {
    // Linq's onramp is Stellar only (`coin:{stellar:true}`): it delivers usd + Bursr's fees to the fee account.
    const bank = await provider.startOnRamp({ orderId: order.id, usdMicros: payFor, ngnKobo: q.ngnKobo, deliverTo: feeAccount, customerRef: (await getBusiness(db))?.id ?? "main" });
    return suiNairaInView(
      await db.rampOrder.update({
        where: { id: order.id },
        data: {
          bankName: bank.bankName,
          accountNumber: bank.accountNumber,
          accountName: bank.accountName,
          reference: bank.reference,
          providerOrderId: bank.providerOrderId,
          ngnKobo: bank.ngnKobo.toString(),
          feeKobo: bank.feeKobo.toString(),
          ...(bank.expiresAt ? { expiresAt: bank.expiresAt } : {}),
        },
      }),
    );
  } catch (e) {
    await db.rampOrder.updateMany({ where: { id: order.id, status: "awaiting_payment" }, data: { status: "failed" } });
    throw e;
  }
}

// --- Checking a live quote -------------------------------------------------------------------------------------------

export type StellarToSuiVerdict = { ok: true } | { ok: false; reason: string };

/**
 * Checks a live 1Click quote before Bursr's fee account pays its deposit address. Nothing is sent unless 1Click's own
 * echo of the request delivers USDC on Sui to the business's vault, takes USDC on Stellar deposited on Stellar, refunds
 * to Bursr's fee account on Stellar, takes exactly what Bursr will send, costs no more than MAX_CONVERSION_BPS, gives a
 * Stellar deposit address with its memo, is signed, and has at least STELLAR_SEND_MARGIN_MS left.
 */
export function checkStellarToSuiQuote(input: { quote: StellarToSuiQuote; vault: string; refundTo: string; amountIn: bigint; now: Date }): StellarToSuiVerdict {
  const { quote, vault, refundTo, amountIn, now } = input;
  const no = (reason: string): StellarToSuiVerdict => ({ ok: false, reason });
  const echo = quote.echo;
  if (!echo?.recipient || !echo.destinationAsset || !echo.originAsset || !echo.refundTo) return no("The exchange service didn't confirm where the money goes.");
  if ((echo.recipientType ?? "DESTINATION_CHAIN") !== "DESTINATION_CHAIN" || !sameAddressOn("sui", echo.recipient, vault)) return no("The exchange service's price wasn't for your Bursr wallet.");
  if (echo.destinationAsset !== SUI_USDC_ONECLICK) return no("The exchange service's price wasn't for USDC on Sui.");
  if (echo.originAsset !== STELLAR_USDC_ONECLICK || (echo.depositType ?? "ORIGIN_CHAIN") !== "ORIGIN_CHAIN") return no("The exchange service's price wasn't for USDC on Stellar.");
  if ((echo.refundType ?? "ORIGIN_CHAIN") !== "ORIGIN_CHAIN" || echo.refundTo !== refundTo) return no("The exchange service wouldn't send a refund back to Bursr.");
  if ((echo.swapType !== undefined && echo.swapType !== "EXACT_INPUT") || (echo.amount !== undefined && echo.amount !== amountIn.toString())) return no("The exchange service's price was for another amount.");
  if (echo.depositMode !== undefined && echo.depositMode !== "MEMO") return no("The exchange service's price had no memo for Stellar.");
  if (quote.amountIn !== amountIn) return no("The exchange service's price was for another amount.");
  if (quote.amountOut <= 0n || quote.minAmountOut <= 0n) return no("The exchange service's price would deliver nothing.");
  // Stellar units (7) against Sui units (6): the least that lands, against what is sent.
  const sentMicros = stellarToMicros(amountIn);
  if ((sentMicros - quote.minAmountOut) * 10_000n > sentMicros * MAX_CONVERSION_BPS) return no("The exchange service's price would lose too much on the way.");
  if (!quote.depositAddress || !StrKey.isValidEd25519PublicKey(quote.depositAddress) || quote.depositAddress === refundTo) return no("The exchange service gave a payment address Bursr can't pay.");
  // Stellar deposits need their memo ("MEMO … some chains will REQUIRE the memo together with depositAddress").
  if (!quote.depositMemo || Buffer.byteLength(quote.depositMemo, "utf8") > MAX_MEMO_BYTES) return no("The exchange service's payment address came without a memo Bursr can send.");
  if (!quote.signature) return no("The exchange service didn't sign its price.");
  const deadline = Date.parse(quote.deadline ?? "");
  if (!Number.isFinite(deadline) || deadline - now.getTime() < STELLAR_SEND_MARGIN_MS) return no("The exchange service's price ran out before it was paid.");
  return { ok: true };
}

// --- Step 2: Linq delivered; moving it to the vault ---------------------------------------------------------------------

/** One compare-and-set: from the order exactly as read (status and swap) to the next. True when this call made it. */
async function move(db: PrismaClient, o: Order, status: string, swap: SuiSwapState, extra: Record<string, string | null> = {}): Promise<boolean> {
  const { count } = await db.rampOrder.updateMany({ where: { id: o.id, kind: SUI_NAIRA_IN, status: o.status, swap: o.swap }, data: { status, swap: JSON.stringify(swap), ...extra } });
  return count === 1;
}

const withLast = (s: SuiSwapState, last: SwapTry): SuiSwapState => ({ ...s, tries: [...s.tries.slice(0, -1), last] });

async function audit(db: PrismaClient, o: Order, kind: string, message: string, data: Record<string, unknown> = {}) {
  await db.auditEvent.create({ data: { businessId: o.businessId, kind, actor: "bursr", message, data: JSON.stringify({ orderId: o.id, ...data }) } });
}

/** Bursr holds the money for the owner (refund_pending): told plainly, and listed on the admin page. Never silent. */
async function hold(db: PrismaClient, o: Order, s: SuiSwapState, why: string): Promise<boolean> {
  const next = { ...s, held: why };
  if (!(await move(db, o, "refund_pending", next))) return false;
  await audit(db, o, "sui_naira_in_held", heldWords(o, next), { why });
  return true;
}

type Step = "moved" | "wait";

/** The networks, for tests. */
export interface NairaInNetwork {
  live: () => boolean;
  feeAccount: () => string;
  usdcBalance: (address: string) => Promise<bigint>;
  liveQuote: (p: { amountIn: bigint; recipient: string; refundTo: string }, now: Date) => ReturnType<typeof quoteStellarToSui>;
  preparePayment: (to: string, amount: bigint, memo: string) => Promise<{ hash: string; maxTime: number; send: () => Promise<"sent" | "refused"> }>;
  txState: (hash: string) => Promise<"done" | "failed" | "notFound">;
  swapStatus: (depositAddress: string, memo: string) => Promise<StatusResponse>;
}

export const realNetwork: NairaInNetwork = {
  live: suiNairaInLive,
  feeAccount: () => feeKeypair().publicKey(),
  usdcBalance,
  liveQuote: (p, now) => quoteStellarToSui({ dry: false, ...p }, now),
  preparePayment: async (to, amount, memo) => {
    const { tx, hash, maxTime } = await prepareFeeUsdcPayment(to, amount, memo);
    return {
      hash,
      maxTime,
      send: async () => {
        try {
          await submit(tx);
          return "sent";
        } catch (e) {
          if (e instanceof StellarRefusedError) return "refused";
          throw e; // unclear: checked by its hash
        }
      },
    };
  },
  txState: stellarTxState,
  swapStatus: getStatus,
};

/**
 * Moves a delivered naira-in on, one step at a time, until it waits (for Stellar, for 1Click, for the money) or ends.
 * Safe to call any number of times, from the webhook and the status checks at once: every step is a compare-and-set on
 * the order as read, so each send is made once; a send is saved (`<hash>@<maxTime>`) before it goes out, and a second
 * send is only made to the same checked quote after the first certainly never landed. A new quote is fetched only
 * before anything was sent to the last one, or after 1Click said the last one was refunded.
 */
export async function advanceSuiNairaIn(anyDb: PrismaClient, orderId: string, { now = new Date(), net = realNetwork }: { now?: Date; net?: NairaInNetwork } = {}): Promise<void> {
  for (let i = 0; i < 8; i++) {
    const found = await anyDb.rampOrder.findFirst({ where: { id: orderId, kind: SUI_NAIRA_IN } });
    if (!found || !["delivering", "swapping"].includes(found.status)) return;
    // The business's own client: its settings (the setup fee claim) are kept per business.
    const db = scoped(anyDb, found.businessId);
    let step: Step;
    try {
      step = found.status === "delivering" ? await deliverStep(db, found, net, now) : await swapStep(db, found, net);
    } catch (e) {
      console.error("[bursar] Sui naira in", e instanceof Error ? e.message : String(e));
      return; // checked again next time
    }
    if (step === "wait") return;
  }
}

async function deliverStep(db: PrismaClient, o: Order, net: NairaInNetwork, now: Date): Promise<Step> {
  if (!net.live()) return "wait";
  const s = readSwap(o);
  if (!s) return (await hold(db, o, { vault: "", refundTo: o.deliverTo ?? "", estimate: { amountOut: "0", feeMicros: "0" }, tries: [] }, "Bursr's record of this order is unreadable.")) ? "moved" : "wait";
  const record = await getAccountRecord(db);
  if (!record || record.backend !== "sui" || normalizeSuiAddress(record.agentId) !== s.vault) return (await hold(db, o, s, "Your Bursr wallet changed since this order was made.")) ? "moved" : "wait";
  if (net.feeAccount() !== s.refundTo || o.deliverTo !== s.refundTo) return (await hold(db, o, s, "Bursr's Stellar account changed since this order was made.")) ? "moved" : "wait";

  // First, once: what the fee account sends. Bursr's fee stays on Stellar; a setup fee another payment already took
  // goes to the vault too, so it's only ever taken once.
  if (s.sendUnits === undefined) {
    let usd = BigInt(o.usdMicros);
    const extra: Record<string, string> = {};
    if (BigInt(o.setupFeeMicros) > 0n && !(await claimSuiSetupFee(db, `ramp:${o.id}`))) {
      usd += BigInt(o.setupFeeMicros);
      extra.setupFeeMicros = "0";
    }
    const units = (usd * USD_TO_STELLAR_UNITS).toString();
    return (await move(db, o, "delivering", { ...s, sendUnits: units, tries: [{ amountIn: units }] }, extra)) ? "moved" : "wait";
  }
  const t = s.tries.at(-1);
  if (!t || t.end) return (await hold(db, o, s, "Bursr's record of this order is unreadable.")) ? "moved" : "wait";
  const amountIn = BigInt(t.amountIn);

  // A payment saved but not yet known to have landed: Stellar says, by its hash.
  if (t.tx?.includes("@")) {
    const [hash, maxTime] = t.tx.split("@");
    const state = await net.txState(hash);
    if (state === "done") return (await move(db, o, "swapping", { ...withLast(s, { ...t, tx: hash }), refs: refsOf(hash, t) }, { txHash: hash })) ? "moved" : "wait";
    // It failed on Stellar, or never landed and now never can: nothing was sent; the same quote is paid again.
    const lastValid = Number(maxTime);
    if (state === "failed" || (Number.isFinite(lastValid) && lastValid > 0 && now.getTime() / 1000 > lastValid + LANDING_GRACE_S)) {
      return (await move(db, o, "delivering", withLast(s, { ...t, tx: undefined }))) ? "moved" : "wait";
    }
    return "wait";
  }
  if (t.tx) return (await move(db, o, "swapping", { ...s, refs: refsOf(t.tx, t) }, { txHash: t.tx })) ? "moved" : "wait";

  // Only the order's own money: Linq's USDC must be on the fee account before anything is sent.
  if ((await net.usdcBalance(s.refundTo)) < amountIn) return "wait";

  if (!t.quote || Date.parse(t.quote.deadline) - now.getTime() < STELLAR_SEND_MARGIN_MS) {
    // No quote yet, or one nothing was ever sent to has run out: a fresh one, checked before it is saved.
    const r = await net.liveQuote({ amountIn, recipient: s.vault, refundTo: s.refundTo }, now);
    if (!r.ok) {
      // No price (the service is down, or won't quote the pair just now): asked again on the next check, for up to an hour.
      const since = s.noQuoteSince ?? now.toISOString();
      if (now.getTime() - Date.parse(since) > NO_QUOTE_HOLD_MS) return (await hold(db, o, { ...s, lastRefusal: r.reason }, "The exchange service couldn't price the move for an hour.")) ? "moved" : "wait";
      if (s.noQuoteSince === undefined || t.quote) await move(db, o, "delivering", { ...withLast(s, { amountIn: t.amountIn }), noQuoteSince: since, lastRefusal: r.reason });
      return "wait";
    }
    const verdict = checkStellarToSuiQuote({ quote: r.quote, vault: s.vault, refundTo: s.refundTo, amountIn, now });
    if (!verdict.ok) {
      // A price that fails the checks: nothing is sent to it. A few of those in a row, and Bursr stops and holds it.
      const refusals = (s.refusals ?? 0) + 1;
      if (refusals >= MAX_REFUSALS) return (await hold(db, o, { ...s, refusals, lastRefusal: verdict.reason }, verdict.reason)) ? "moved" : "wait";
      await move(db, o, "delivering", { ...withLast(s, { amountIn: t.amountIn }), refusals, lastRefusal: verdict.reason });
      return "wait"; // asked again on the next check
    }
    const q = r.quote;
    const saved: SavedSwapQuote = {
      depositAddress: q.depositAddress!,
      depositMemo: q.depositMemo!,
      amountIn: q.amountIn.toString(),
      amountOut: q.amountOut.toString(),
      minAmountOut: q.minAmountOut.toString(),
      deadline: q.deadline!,
      correlationId: q.correlationId,
      signature: q.signature!,
      timestamp: q.timestamp,
      raw: q.raw,
    };
    return (await move(db, o, "delivering", { ...withLast(s, { amountIn: t.amountIn, quote: saved }), refusals: 0, lastRefusal: undefined, noQuoteSince: undefined })) ? "moved" : "wait";
  }

  // Pay the saved, checked quote: its hash goes on the order first, so only Stellar decides from here.
  const p = await net.preparePayment(t.quote.depositAddress, amountIn, t.quote.depositMemo);
  const sending = withLast(s, { ...t, tx: `${p.hash}@${p.maxTime}` });
  if (!(await move(db, o, "delivering", sending))) return "wait";
  const sentFrom = { ...o, swap: JSON.stringify(sending) };
  let result: "sent" | "refused";
  try {
    result = await p.send();
  } catch {
    return "wait"; // unclear: its hash is checked next time
  }
  if (result === "refused") {
    await move(db, sentFrom, "delivering", withLast(s, { ...t, tx: undefined }));
    return "wait";
  }
  return "moved";
}

const refsOf = (hash: string, t: SwapTry) => [hash, `${ONECLICK_REF}${t.quote?.depositAddress ?? ""}`];

const REFUND_STATES: ReadonlySet<string> = new Set(["REFUNDED", "INCOMPLETE_DEPOSIT", "FAILED"]);

async function swapStep(db: PrismaClient, o: Order, net: NairaInNetwork): Promise<Step> {
  const s = readSwap(o);
  const t = s?.tries.at(-1);
  if (!s || !t?.quote) return s ? ((await hold(db, o, s, "Bursr's record of this order is unreadable.")) ? "moved" : "wait") : "wait";
  const st = await net.swapStatus(t.quote.depositAddress, t.quote.depositMemo);
  const details = st.swapDetails;
  const int = (v: string | undefined) => (v !== undefined && /^\d+$/.test(v) ? v : undefined);
  if (st.status === "SUCCESS") {
    const dest = details?.destinationChainTxHashes?.[0];
    const end: SwapTry["end"] = { status: "SUCCESS", amountOut: int(details?.amountOut) ?? t.quote.amountOut, ...(dest ? { destinationTx: dest.hash, ...(dest.explorerUrl ? { destinationUrl: dest.explorerUrl } : {}) } : {}) };
    if (!(await move(db, o, "done", withLast(s, { ...t, end })))) return "wait";
    await audit(db, o, "ramp_on", `${formatNaira(BigInt(o.ngnKobo))} → ${usdText(BigInt(end.amountOut!))} added to your Bursr wallet.`, { destinationTx: end.destinationTx ?? null });
    return "moved";
  }
  if (!REFUND_STATES.has(st.status)) return "wait";
  // 1Click didn't deliver. It sends what it took back to Bursr's fee account (refundTo); once it says how much came
  // back, Bursr tries once more with that much and a fresh checked quote. Otherwise Bursr holds it for the owner.
  const refunded = int(details?.refundedAmount);
  const end: SwapTry["end"] = { status: st.status, ...(refunded ? { refundedAmount: refunded } : {}) };
  const done = withLast(s, { ...t, end });
  const back = refunded ? BigInt(refunded) : 0n;
  if (s.tries.length < MAX_TRIES && back > 0n) {
    const again = back < BigInt(t.amountIn) ? back : BigInt(t.amountIn);
    if (!(await move(db, o, "delivering", { ...done, tries: [...done.tries, { amountIn: again.toString() }] }))) return "wait";
    await audit(db, o, "sui_naira_in_retry", "Moving your naira-in to your Bursr wallet on Sui didn't go through the first time. The money came back, and Bursr is trying once more.", { status: st.status });
    return "moved";
  }
  const why =
    st.status === "FAILED" && back === 0n
      ? "The exchange service couldn't move it, and hasn't said yet that the money came back."
      : back === 0n
        ? "The exchange service hasn't said yet how much came back."
        : "The exchange service sent it back twice.";
  return (await hold(db, o, done, why)) ? "moved" : "wait";
}

// --- Linq's word, and the status checks ---------------------------------------------------------------------------------

/** True when this Linq order is a Sui naira-in (found across all businesses: `db` unscoped). */
export async function isSuiNairaInOrder(db: PrismaClient, linqOrderId: string): Promise<boolean> {
  return (await db.rampOrder.count({ where: { providerOrderId: linqOrderId, kind: SUI_NAIRA_IN } })) > 0;
}

/**
 * Linq's word on a Sui naira-in (its webhook, `db` unscoped, or the status check), mapped as the Stellar edition maps
 * naira in (linqOnrampStatusToOrder): completed → claimed once ("delivering") and moved on to the vault; failed,
 * expired or refunded to the bank → "failed"; received or processing → "paying". An order already moving is moved on.
 */
export async function applySuiNairaInUpdate(anyDb: PrismaClient, linqOrderId: string, status: string, event?: string, opts: Parameters<typeof advanceSuiNairaIn>[2] = {}): Promise<void> {
  const o = await anyDb.rampOrder.findFirst({ where: { providerOrderId: linqOrderId, kind: SUI_NAIRA_IN } });
  if (!o) return;
  const db = scoped(anyDb, o.businessId);
  const next = linqOnrampStatusToOrder(status, event);
  const open = { id: o.id, kind: SUI_NAIRA_IN, status: { in: ["awaiting_payment", "paying"] } };
  if (next === "done") {
    // Claimed once: only one update moves it to the vault.
    const { count } = await db.rampOrder.updateMany({ where: open, data: { status: "delivering" } });
    if (count === 1) await audit(db, o, "sui_naira_in_received", `Your ${formatNaira(BigInt(o.ngnKobo))} arrived. Bursr is moving it into your Bursr wallet on Sui.`);
  } else if (next === "failed") {
    const { count } = await db.rampOrder.updateMany({ where: open, data: { status: "failed" } });
    if (count === 1) await audit(db, o, "ramp_on_update", "Your naira deposit didn't complete. If you sent the naira, it goes back to your bank.", { linqOrderId, status });
    return;
  } else if (next === "paying") {
    await db.rampOrder.updateMany({ where: { id: o.id, kind: SUI_NAIRA_IN, status: "awaiting_payment" }, data: { status: "paying" } });
    return;
  }
  await advanceSuiNairaIn(anyDb, o.id, opts);
}

/**
 * The status check (Linq tries each webhook once; 1Click has no webhook): asks Linq about the business's orders still
 * waiting for naira, and moves on every order on its way to the vault. One failing check never stops the rest.
 */
export async function refreshSuiNairaIns(
  db: PrismaClient,
  { linqStatus, ...opts }: Parameters<typeof advanceSuiNairaIn>[2] & { linqStatus?: (customerRef: string, orderId: string) => Promise<{ status: string }> } = {},
): Promise<void> {
  const rows = await db.rampOrder.findMany({ where: { kind: SUI_NAIRA_IN, status: { in: ["awaiting_payment", "paying", "delivering", "swapping"] } } });
  for (const o of rows) {
    try {
      if (["awaiting_payment", "paying"].includes(o.status)) {
        if (o.provider !== "linq" || !o.providerOrderId) continue;
        const ask = linqStatus ?? ((ref: string, id: string) => linqFromEnv().onrampStatus(ref, id));
        const st = await ask(o.businessId, o.providerOrderId);
        await applySuiNairaInUpdate(db, o.providerOrderId, st.status, undefined, opts);
      } else await advanceSuiNairaIn(db, o.id, opts);
    } catch (e) {
      console.error("[bursar] Sui naira-in check", e instanceof Error ? e.message : String(e));
    }
  }
}

/** One naira-in for the screens, checked first. Null when it isn't this business's. */
export async function suiNairaInStatus(db: PrismaClient, orderId: string, opts: Parameters<typeof refreshSuiNairaIns>[1] = {}): Promise<SuiNairaInView | null> {
  await refreshSuiNairaIns(db, opts).catch((e) => console.error("[bursar] Sui naira-in refresh", e));
  const o = await db.rampOrder.findFirst({ where: { id: orderId, kind: SUI_NAIRA_IN } });
  return o ? suiNairaInView(o) : null;
}

/** Naira-in orders Bursr is holding for owners (`db` unscoped: the admin page). */
export async function heldSuiNairaIns(db: PrismaClient): Promise<{ orderId: string; businessId: string; ngnKobo: bigint; usdMicros: bigint; since: Date; why: string }[]> {
  const rows = await db.rampOrder.findMany({ where: { kind: SUI_NAIRA_IN, status: "refund_pending" }, orderBy: { updatedAt: "asc" } });
  return rows.map((o) => ({ orderId: o.id, businessId: o.businessId, ngnKobo: BigInt(o.ngnKobo), usdMicros: BigInt(o.usdMicros), since: o.updatedAt, why: readSwap(o)?.held ?? "" }));
}
