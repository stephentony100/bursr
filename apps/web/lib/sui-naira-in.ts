import { normalizeSuiAddress } from "@mysten/sui/utils";
import { StrKey } from "@stellar/stellar-sdk";
import { z } from "zod";
import { feeTerms, rampFees, vaultAmountFor } from "./bursr-fees";
import { db as rootDb } from "./db";
import { earnedOn } from "./earnings";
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
  type StatusResponse,
  type StellarToSuiQuote,
  SwapStatus,
} from "./oneclick";
import { formatNgn, RampError, type RampProvider } from "./ramp";
import { linqOnrampStatusToOrder, rampProvider, type RampOrderView } from "./ramp-orders";
import { ensureFeeUsdcTrustline, feeKeypair, prepareFeeUsdcPayment, StellarRefusedError, stellarTxLanding, submit, usdcBalance, usdcPaidIn, type StellarLanding } from "./stellar";
import { stellarNetwork } from "./stellar-network";
import {
  preparePracticeTopUp,
  readVault,
  SuiFeeBudgetUsedUp,
  SuiOutcomeUnknown,
  SuiPracticeLimit,
  SuiPracticeShort,
  practiceTopUpLimit,
  suiClient,
  releasePracticeTopUp,
  sweepIntoVault,
  transactionStatus,
  vaultAddressBalance,
  type SuiPracticeTopUp,
  type SuiSweep,
  type SuiTxStatus,
} from "./sui";
import { claimSuiSetupFee, releaseSuiSetupFee, SUI_NAIRA_IN, suiSetupFeeFree } from "./sui-naira";
import { verifySuiChain } from "./sui-network";
import { suiNairaPractice } from "./sui-practice";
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
// (suiNairaInLive); practice on Sui testnet adds the sponsor's test USDC instead (placePracticeSuiNairaIn, below).
//
//   placeSuiNairaIn: KYC'd person, a dry quote, the vault's room, Linq's order    -> "awaiting_payment"
//     -> Linq: naira received / processing                                          -> "paying"
//     -> Linq: completed (webhook or status check): claimed, once                   -> "delivering"
//          (advanceSuiNairaIn, one step at a time, every step a compare-and-set on the order's status and swap JSON:)
//          the order's own money is proven: Linq's payment (its tx hash, from the webhook or status check) is found on
//          Horizon paying at least what Linq was asked to deliver into the fee account, and claimed for this order
//          only (RampFunding, keyed by the hash); the fee account must also hold it on top of every other order's
//          proven-but-unsent money and Bursr's unwithdrawn earnings;
//          a live quote is fetched, checked and saved (with 1Click's signature) before anything is sent;
//          the fee account's payment to its deposit address is signed and its `<hash>@<maxTime>` and sequence saved,
//          then sent; Stellar confirms it                                          -> "swapping"
//          (refused when sent, failed, or certainly never landed: sent again to the SAME saved quote; a "not found"
//          from a Horizon that hasn't caught up is never taken as "never landed")
//     -> 1Click SUCCESS                                                             -> "done"
//     -> 1Click REFUNDED / INCOMPLETE_DEPOSIT / FAILED with the money reported back: once more with a fresh checked
//        quote ("delivering"), once its refund is proven the same way; after that, or when 1Click doesn't say the
//        money came back                                                            -> "refund_pending"
//        (Bursr is holding the owner's money: the owner is told plainly, and the admin page lists it; 1Click is still
//        asked, read-only, until a refund or a delivery shows)
//     -> time limits, each held with plain words: Linq's payment or 1Click's refund not proven within 6 hours; three
//        sends that didn't land; 1Click not finished 2 hours after the quote's deadline.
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
/** Sends that didn't land (refused, failed, or never landed) for one try before Bursr holds it for the owner. */
const MAX_SEND_FAILURES = 3;
/** How long Bursr waits to see the order's own money (Linq's payment, or 1Click's refund) before it holds the order. */
export const FUNDING_WAIT_MS = 6 * 60 * 60_000;
/** How long a send can stay "can't tell yet whether it landed" before Bursr holds the order (and keeps checking). */
export const LANDING_HOLD_MS = 2 * 60 * 60_000;
/** A held order is asked about at most this often. */
export const HELD_CHECK_EVERY_MS = 60 * 60_000;
/** The words for a send Bursr can't yet tell went through: the hold's reason and where the money is, said once. */
const CHECKING_SEND = "Bursr is checking whether its last send of it went through.";
/** How long after a quote's deadline Bursr waits for 1Click to finish before it holds the order. */
export const SWAP_HOLD_AFTER_DEADLINE_MS = 2 * 60 * 60_000;
/**
 * A quote is paid only while its deposit address has at least this long left: the fee account's payment is valid for
 * 5 minutes (lib/stellar.ts), and a deposit after the quote's deadline "may be lost" (OpenAPI Quote.deadline).
 */
export const STELLAR_SEND_MARGIN_MS = 7 * 60_000;
/** Memo.text takes at most 28 bytes. */
const MAX_MEMO_BYTES = 28;

export const NAIRA_IN_NOT_HERE = "Adding money from naira isn't available here yet.";
export const NAIRA_IN_MAINNET_ONLY = "Adding naira to your Sui wallet starts when Bursr on Sui goes live.";
const NO_PRICE = "Bursr couldn't get a price to move it to your Sui wallet just now, so nothing was ordered. Please try again in a few minutes.";

const Units = z.string().regex(/^\d+$/);

/** A checked live quote as saved before anything is sent to it, with 1Click's signature and its whole answer. */
const SavedSwapQuoteSchema = z.object({
  depositAddress: z.string(),
  depositMemo: z.string().min(1),
  amountIn: Units,
  amountOut: Units,
  minAmountOut: Units,
  deadline: z.string(),
  correlationId: z.string().nullable(),
  signature: z.string().min(1),
  timestamp: z.string().nullable(),
  raw: z.unknown(),
});
export type SavedSwapQuote = z.infer<typeof SavedSwapQuoteSchema>;

/** One send of the order's USDC to 1Click. */
const SwapTrySchema = z.object({
  /** Stellar USDC units the fee account sends for this try. */
  amountIn: Units,
  /** Since when this try waits for its money (Linq's "completed", or 1Click's refund), ISO. */
  since: z.string().optional(),
  /** The Stellar payment that brought this try's money in, proven on Horizon and claimed for this order only. */
  funding: z.object({ txHash: z.string(), units: Units }).optional(),
  quote: SavedSwapQuoteSchema.optional(),
  /** The fee account's payment: "<hash>@<maxTime, unix s>" from before it was sent, the bare hash once it landed. */
  tx: z.string().optional(),
  /** Its sequence number, to tell "landed or replaced" from "never landed". */
  seq: Units.optional(),
  /** When that send was saved (ISO): a landing check that stays unclear for hours is held. */
  sentAt: z.string().optional(),
  /** Sends of this try that didn't land. */
  sendFailures: z.number().int().optional(),
  /** 1Click's final word on it, with the origin-chain transactions it listed (a refund among them). */
  end: z
    .object({
      status: SwapStatus,
      refundedAmount: Units.optional(),
      amountOut: Units.optional(),
      destinationTx: z.string().optional(),
      destinationUrl: z.string().optional(),
      originTxs: z.array(z.string()).optional(),
    })
    .optional(),
});
export type SwapTry = z.infer<typeof SwapTrySchema>;

/** RampOrder.swap for a sui_on order. */
const SuiSwapStateSchema = z.object({
  /** The business's Sui vault: where the swap delivers. */
  vault: z.string(),
  /** Bursr's Stellar fee account: where Linq delivers and 1Click refunds. */
  refundTo: z.string(),
  /** What Linq was asked to deliver (Stellar units): the order and Bursr's fees. Its payment must bring at least this. */
  payUnits: Units.optional(),
  /** The dry quote shown before the owner paid: for what (Stellar units), about what lands, and the conversion fee (micro-dollars). */
  estimate: z.object({ amountIn: Units.optional(), amountOut: Units, feeMicros: Units }),
  /** Linq's "completed": when, and its payment's transaction and amount once Linq said them. */
  linq: z.object({ completedAt: z.string(), txHash: z.string().optional(), amount: z.string().optional() }).optional(),
  /** What the fee account sends first (Stellar units): set once, when the order is claimed after Linq delivered. */
  sendUnits: Units.optional(),
  tries: z.array(SwapTrySchema),
  /** Quotes refused by the checks in a row; the last refusal's words. */
  refusals: z.number().int().optional(),
  lastRefusal: z.string().optional(),
  /** Since when 1Click has given no usable price (ISO). */
  noQuoteSince: z.string().optional(),
  /** Why Bursr is holding it (refund_pending), in plain words. */
  held: z.string().optional(),
  /** When a held order was last asked about (ISO): at most hourly. */
  heldCheckedAt: z.string().optional(),
  /** The last send's references once it landed: `[<Stellar tx hash>, "1click:<deposit address>"]` (as lib/pay.ts keeps a payment's). */
  refs: z.array(z.string()).optional(),
});
export type SuiSwapState = z.infer<typeof SuiSwapStateSchema>;

type Order = NonNullable<Awaited<ReturnType<PrismaClient["rampOrder"]["findFirst"]>>>;

/** The order's swap state, checked; null when missing or unreadable. */
export function readSwap(o: { swap: string | null }): SuiSwapState | null {
  if (!o.swap) return null;
  try {
    const r = SuiSwapStateSchema.safeParse(JSON.parse(o.swap));
    return r.success ? r.data : null;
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
 * account), Sui mainnet (the vault; 1Click has no testnet; only with the mainnet switch, SUI_ALLOW_MAINNET=1) and 1Click
 * over https.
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
  const practice = o.provider === "practice" ? readPractice(o) : null;
  const words =
    o.provider === "practice"
      ? // Practice: exactly the dollars shown land (the owner "pays" Bursr's fees in naira); a setup fee another payment took lands too.
        o.status === "done"
        ? `${ngn} → ${usdText(BigInt(practice?.units ?? o.usdMicros))} added (practice)`
        : `${ngn} → ${usdText(usd)} added${parts.length ? ` (${parts.join(", ")})` : ""}`
      : o.status === "done" && landed !== undefined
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
    held: o.status === "refund_pending" ? heldText(o, s) : null,
  };
}

/** Why Bursr holds it and where the money is, each said once (a reason the money words already give isn't repeated). */
function heldText(o: Order, s: SuiSwapState | null): string {
  const words = heldWords(o, s);
  return s?.held && !words.includes(s.held) ? `${s.held} ${words}` : words;
}

/** Where the owner's money is while Bursr holds the order, as far as Bursr knows it: never more than that. */
function heldWords(o: Order, s: SuiSwapState | null): string {
  const t = s?.tries.at(-1);
  const start = `Your ${formatNaira(BigInt(o.ngnKobo))} couldn't be moved into your Bursr wallet on Sui.`;
  const end = "Bursr will sort it out with you. Nothing more is needed from you now.";
  if (!s) return `${start} Bursr is checking its record of it by hand. ${end}`;
  if (t?.end?.refundedAmount) return `${start} The exchange service sent about ${usdText(stellarToMicros(BigInt(t.end.refundedAmount)))} of it back, and Bursr is holding that for you. ${end}`;
  if (t?.tx?.includes("@")) return `${start} ${CHECKING_SEND} ${end}`;
  if (t?.tx) return `${start} It is with the exchange service, which hasn't delivered it or sent it back yet; Bursr is following it up. ${end}`;
  if (t?.funding) return `${start} Bursr is holding about ${usdText(stellarToMicros(BigInt(t.amountIn)))} of it for you. ${end}`;
  return `${start} Bursr hasn't seen the naira service's payment for it yet and is following it up. ${end}`;
}

// --- Step 1: the owner's order -----------------------------------------------------------------------------------------

/**
 * The owner's naira in, step 1 (lib/sui-owner.ts startSuiNairaIn checked it's the owner): the person is verified with
 * Linq, a dry 1Click quote prices the move to the vault (the conversion fee the owner sees before paying), the vault's
 * room under its max covers it, and Linq makes its Stellar onramp order delivering to Bursr's fee account. The owner
 * gives the naira they send (Bursr works out the dollars once its fees are taken) or the dollars to move.
 */
export async function placeSuiNairaIn(db: PrismaClient, amount: { usdMicros: bigint } | { ngnKobo: bigint }, opts: { practice?: PracticeNairaInNetwork } = {}): Promise<SuiNairaInView> {
  const record = await getAccountRecord(db);
  if (!record || record.backend !== "sui") throw new RampError("Set up your Bursr wallet first.");
  const vaultId = normalizeSuiAddress(record.agentId);
  const provider: RampProvider | null = rampProvider();
  if (!provider || provider.chain !== "sui") throw new RampError(NAIRA_IN_NOT_HERE);
  // Practice on Sui testnet: the sponsor's test USDC lands in the vault; no Linq, no 1Click.
  if (provider.name === "practice") return placePracticeSuiNairaIn(db, vaultId, provider, amount, opts.practice ?? realPracticeNetwork);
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
  const swap: SuiSwapState = {
    vault: vaultId,
    refundTo: feeAccount,
    payUnits: (payFor * USD_TO_STELLAR_UNITS).toString(),
    estimate: { amountIn: (usdMicros * USD_TO_STELLAR_UNITS).toString(), amountOut: dry.quote.amountOut.toString(), feeMicros: conversion.toString() },
    tries: [],
  };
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

// --- Practice on Sui testnet: naira in with test money ------------------------------------------------------------------
//
//   placePracticeSuiNairaIn: made-up bank details to "send" the naira to, the vault's room checked -> "awaiting_payment"
//     -> the owner says they sent it (finishPracticeSuiNairaIn): claimed once, Linq's arrival simulated -> "delivering"
//          (advancePracticeSuiNairaIn, every step a compare-and-set on the order's status and its practice record:)
//          Bursr's sponsor sends the order's test USDC into the vault's address balance with balance::send_funds
//          (lib/sui.ts preparePracticeTopUp; its digest saved before it is sent); confirmed, the vault pulls it in
//          with vault::receive_funds (the sweep, on its own fee limit, never the agent's)          -> "done"
//          (refused, failed or never ran: back to "awaiting_payment" with nothing added, to try again; the network
//          can't say yet: it stays "delivering" and is asked again)
// No 1Click hop (it has no testnet) and no naira anywhere: only the test USDC is real. The owner "pays" Bursr's fees in
// naira as in the Stellar practice, so exactly the dollars shown land; the one-time setup fee is claimed as on a live
// order, and if another payment holds it, its amount lands in the vault too.

/** RampOrder.swap of a practice naira-in: the vault it goes to and, once sending, what and how. */
const PracticeRecordSchema = z.object({
  practice: z.object({
    vault: z.string(),
    /** Test USDC (6 decimals) the sponsor sends: the order's dollars, plus a setup fee another payment already took. */
    units: Units.optional(),
    /** "<digest>@<maxEpoch>" from before it was sent; the bare digest once confirmed. */
    tx: z.string().optional(),
    /** When the send was confirmed (ISO). */
    landedAt: z.string().optional(),
  }),
});
type PracticeRecord = z.infer<typeof PracticeRecordSchema>["practice"];

function readPractice(o: { swap: string | null }): PracticeRecord | null {
  if (!o.swap) return null;
  try {
    const r = PracticeRecordSchema.safeParse(JSON.parse(o.swap));
    return r.success ? r.data.practice : null;
  } catch {
    return null;
  }
}

/** What practice naira in asks of the Sui test network (tests pass fakes). */
export interface PracticeNairaInNetwork {
  /** The signed top-up for this order (lib/sui.ts preparePracticeTopUp: the caps and checks are there). */
  prepare(vaultId: string, units: bigint, db: PrismaClient, orderId: string): Promise<SuiPracticeTopUp>;
  status(digest: string, maxEpoch: string | null): Promise<SuiTxStatus>;
  sweep(vaultId: string, db: PrismaClient): Promise<SuiSweep>;
  /** USDC settled in the vault's address balance, not yet pulled in. */
  waiting(vaultId: string): Promise<bigint>;
  vault(vaultId: string): Promise<{ balance: bigint; maxBalance: bigint }>;
  sleep(ms: number): Promise<void>;
}

const realPracticeNetwork: PracticeNairaInNetwork = {
  prepare: (vaultId, units, db, orderId) => preparePracticeTopUp(db, orderId, vaultId, units),
  status: (digest, maxEpoch) => transactionStatus(digest, maxEpoch ? { maxEpoch } : {}),
  sweep: (vaultId, db) => sweepIntoVault(vaultId, { db }),
  waiting: (vaultId) => vaultAddressBalance(vaultId),
  vault: (vaultId) => readVault(vaultId),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
};

/** How often, and how far apart, Bursr tries to pull a practice top-up in right after it landed (send_funds settles at a checkpoint). */
const PRACTICE_SWEEP_TRIES = 5;
const PRACTICE_SWEEP_GAP_MS = 2_000;
/**
 * After this long, a landed practice top-up no longer waiting in the vault's address balance was pulled in by another
 * sweep (the agent's): it's done. Before it, an empty address balance may only mean it hasn't settled yet.
 */
export const PRACTICE_SETTLED_MS = 30_000;

export const PRACTICE_NOT_ADDED = "The practice top-up didn't go through, so nothing was added. Please try again.";

/** Practice on Sui testnet, step 1: where to "send" the naira (made-up bank details), for the dollars that land. */
async function placePracticeSuiNairaIn(db: PrismaClient, vaultId: string, provider: RampProvider, amount: { usdMicros: bigint } | { ngnKobo: bigint }, net: PracticeNairaInNetwork): Promise<SuiNairaInView> {
  if (!suiNairaPractice()) throw new RampError(NAIRA_IN_NOT_HERE);
  const terms = feeTerms(readEnv());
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
  // The vault holds at most its max (receive_funds doesn't check it, so Bursr does): refuse an order that would go over it.
  const v = await net.vault(vaultId);
  const room = v.maxBalance > v.balance ? v.maxBalance - v.balance : 0n;
  if (usdMicros > room) throw new RampError(`Your Bursr wallet can take up to ${usdText(room)} more right now.`);
  // The practice caps (lib/sui.ts practiceTopUpLimit), told before the owner "sends" anything; checked again when sending.
  const limit = await practiceTopUpLimit(db, usdMicros);
  if (limit) throw new RampError(limit);
  const fees = rampFees(usdMicros, terms, setupDue);
  const payFor = usdMicros + fees.totalMicros;
  const q = await provider.quote("on", payFor); // up to $100 an order in practice
  const record: z.infer<typeof PracticeRecordSchema> = { practice: { vault: vaultId } };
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
      deliverTo: vaultId,
      swap: JSON.stringify(record),
    },
  });
  try {
    const bank = await provider.startOnRamp({ orderId: order.id, usdMicros: payFor, ngnKobo: q.ngnKobo, deliverTo: vaultId, customerRef: (await getBusiness(db))?.id ?? "main" });
    return suiNairaInView(
      await db.rampOrder.update({
        where: { id: order.id },
        data: { bankName: bank.bankName, accountNumber: bank.accountNumber, accountName: bank.accountName, reference: bank.reference, providerOrderId: bank.providerOrderId, ngnKobo: bank.ngnKobo.toString() },
      }),
    );
  } catch (e) {
    await db.rampOrder.updateMany({ where: { id: order.id, status: "awaiting_payment" }, data: { status: "failed" } });
    throw e;
  }
}

/**
 * Practice on Sui testnet, step 2 (lib/sui-owner.ts finishSuiPracticeNairaIn checked it's the owner): the owner says
 * they sent the naira. Linq's arrival is simulated, and Bursr's sponsor sends the order's test USDC into the vault
 * (advancePracticeSuiNairaIn). Claimed once, so a second tap never adds twice. A try that certainly added nothing goes
 * back to waiting, with the reason, so the owner can tap again.
 */
export async function finishPracticeSuiNairaIn(db: PrismaClient, orderId: string, opts: { now?: Date; practice?: PracticeNairaInNetwork } = {}): Promise<SuiNairaInView> {
  const now = opts.now ?? new Date();
  const order = await db.rampOrder.findFirst({ where: { id: orderId, kind: SUI_NAIRA_IN } });
  if (!order) throw new RampError("That order wasn't found. Start again.");
  if (order.status === "done") return suiNairaInView(order);
  if (order.provider !== "practice") throw new RampError("Your money arrives as soon as your bank transfer is received.");
  if (!suiNairaPractice()) throw new RampError(NAIRA_IN_NOT_HERE);
  if (order.status === "awaiting_payment") {
    if (order.expiresAt < now) {
      await db.rampOrder.updateMany({ where: { id: order.id, status: "awaiting_payment" }, data: { status: "expired" } });
      throw new RampError("This quote ran out of time. Start again for a fresh one.");
    }
    const { count } = await db.rampOrder.updateMany({ where: { id: order.id, kind: SUI_NAIRA_IN, status: "awaiting_payment" }, data: { status: "delivering" } });
    if (count === 1) await audit(db, order, "sui_naira_in_received", `Your ${formatNaira(BigInt(order.ngnKobo))} arrived (practice). Bursr is adding ${usdText(BigInt(order.usdMicros))} to your Bursr wallet.`);
  } else if (order.status !== "delivering") throw new RampError("This order is already being delivered.");
  const problem = await advancePracticeSuiNairaIn(db, order.id, { now, net: opts.practice });
  const after = await db.rampOrder.findFirst({ where: { id: order.id } });
  if (problem) throw new RampError(problem);
  return suiNairaInView(after ?? order);
}

/** The practice record changed only if it is still as read (and the order still delivering): true when this call changed it. */
async function movePractice(db: PrismaClient, o: Order, next: PracticeRecord, data: Record<string, unknown> = {}): Promise<boolean> {
  const { count } = await db.rampOrder.updateMany({ where: { id: o.id, kind: SUI_NAIRA_IN, status: "delivering", swap: o.swap }, data: { swap: JSON.stringify({ practice: next }), ...data } });
  return count === 1;
}

/** Back to waiting for the owner's tap, nothing added: its setup fee claim and its practice reservation freed. */
async function practiceNotAdded(db: PrismaClient, o: Order, p: PracticeRecord): Promise<void> {
  const { count } = await db.rampOrder.updateMany({
    where: { id: o.id, kind: SUI_NAIRA_IN, status: "delivering", swap: o.swap },
    data: { status: "awaiting_payment", swap: JSON.stringify({ practice: { vault: p.vault } }) },
  });
  if (count === 1) {
    await releaseSuiSetupFee(db, `ramp:${o.id}`);
    await releasePracticeTopUp(db, o.id);
  }
}

/**
 * Moves a practice naira-in on (from the owner's tap, the status checks and the wallet page): sends the sponsor's test
 * USDC once, confirms it, and pulls it into the vault. Safe to call any number of times: every step is a compare-and-set
 * on the order as read, and the send's digest is saved before it goes out. Returns the words to show when this try
 * certainly added nothing (the order is back to waiting), else null.
 */
export async function advancePracticeSuiNairaIn(anyDb: PrismaClient, orderId: string, { now = new Date(), net = realPracticeNetwork }: { now?: Date; net?: PracticeNairaInNetwork } = {}): Promise<string | null> {
  for (let i = 0; i < 4; i++) {
    const found = await anyDb.rampOrder.findFirst({ where: { id: orderId, kind: SUI_NAIRA_IN, provider: "practice" } });
    if (!found || found.status !== "delivering") return null;
    const db = scoped(anyDb, found.businessId);
    const o = found;
    const p = readPractice(o);
    if (!p) return null; // never guessed at
    if (!suiNairaPractice()) return null;

    if (!p.tx) {
      // Once per send: what the sponsor sends, the vault's room for it, then the signed transaction, saved before it goes out.
      const record = await getAccountRecord(db);
      if (!record || record.backend !== "sui" || normalizeSuiAddress(record.agentId) !== p.vault) {
        await practiceNotAdded(db, o, p);
        return "Your Bursr wallet changed since this order was made, so nothing was added. Start again.";
      }
      let units = BigInt(o.usdMicros);
      if (BigInt(o.setupFeeMicros) > 0n && !(await claimSuiSetupFee(db, `ramp:${o.id}`))) units += BigInt(o.setupFeeMicros);
      let top: SuiPracticeTopUp;
      try {
        const v = await net.vault(p.vault);
        const room = v.maxBalance > v.balance ? v.maxBalance - v.balance : 0n;
        if (units > room) throw new RampError(`Your Bursr wallet can take up to ${usdText(room)} more right now, so nothing was added.`);
        top = await net.prepare(p.vault, units, db, o.id);
      } catch (e) {
        await practiceNotAdded(db, o, p);
        if (e instanceof RampError || e instanceof SuiPracticeShort || e instanceof SuiPracticeLimit) return e.message;
        if (e instanceof SuiFeeBudgetUsedUp) return "Bursr's practice allowance for today is used up, so nothing was added. Try again tomorrow.";
        // The plain words hide the cause from the owner; the log keeps it (never keys or transaction bytes).
        console.error("[bursar] practice naira in: top-up not prepared:", e instanceof Error ? e.message : String(e), e instanceof Error && e.cause instanceof Error ? `(${e.cause.message})` : "");
        return PRACTICE_NOT_ADDED;
      }
      const sending = { ...p, units: units.toString(), tx: `${top.digest}@${top.maxEpoch ?? ""}` };
      if (!(await movePractice(db, o, sending))) {
        await top.discard(); // changed meanwhile: never sent; read it again
        continue;
      }
      try {
        await top.send();
      } catch (e) {
        if (e instanceof SuiOutcomeUnknown) return null; // asked again on the next check
        const now2 = await anyDb.rampOrder.findFirst({ where: { id: o.id } });
        if (now2) await practiceNotAdded(db, now2, sending);
        return PRACTICE_NOT_ADDED;
      }
      const landed = await anyDb.rampOrder.findFirst({ where: { id: o.id } });
      if (landed) await movePractice(db, landed, { ...sending, tx: top.digest, landedAt: now.toISOString() });
      continue;
    }

    if (p.tx.includes("@")) {
      // Sent, but not confirmed: the network decides.
      const [digest, maxEpoch] = p.tx.split("@");
      let s: SuiTxStatus;
      try {
        s = await net.status(digest, maxEpoch || null);
      } catch {
        return null;
      }
      if (s.state === "pending") return null;
      if (s.state === "done") {
        await movePractice(db, o, { ...p, tx: digest, landedAt: now.toISOString() });
        continue;
      }
      await practiceNotAdded(db, o, p);
      return PRACTICE_NOT_ADDED;
    }

    // Landed in the vault's address balance: pulled into its balance (vault::receive_funds), on the sweep's own fee limit.
    const units = BigInt(p.units ?? o.usdMicros);
    let pulled = false;
    for (let t = 0; t < PRACTICE_SWEEP_TRIES && !pulled; t++) {
      if (t > 0) await net.sleep(PRACTICE_SWEEP_GAP_MS);
      try {
        const r = await net.sweep(p.vault, db);
        pulled = r.fromBalance >= units;
        if (r.skippedBudget) break; // the sweep's limit is used up today: the agent's next sweep pulls it in
      } catch (e) {
        console.error("[bursar] practice naira in: sweep", e instanceof Error ? e.message : String(e));
        break;
      }
    }
    if (!pulled) {
      // Pulled in by another sweep (the agent's)? Only once it has surely settled: an empty address balance right after
      // it landed may just mean it hasn't settled yet.
      const since = Date.parse(p.landedAt ?? "");
      if (!Number.isFinite(since) || now.getTime() - since < PRACTICE_SETTLED_MS) return null;
      try {
        if ((await net.waiting(p.vault)) >= units) return null;
      } catch {
        return null;
      }
    }
    const setupKept = BigInt(p.units ?? o.usdMicros) > BigInt(o.usdMicros);
    const { count } = await db.rampOrder.updateMany({
      where: { id: o.id, kind: SUI_NAIRA_IN, status: "delivering", swap: o.swap },
      data: { status: "done", txHash: p.tx, ...(setupKept ? { setupFeeMicros: "0" } : {}) },
    });
    if (count === 1) {
      await audit(db, o, "ramp_on", `${formatNaira(BigInt(o.ngnKobo))} → ${usdText(units)} added to your Bursr wallet (practice).`, { digest: p.tx });
    }
    return null;
  }
  return null;
}

// --- Checking a live quote -------------------------------------------------------------------------------------------

/** `retry`: the price is only worse than the one shown, not wrong: asked again, never counted as a refusal. */
export type StellarToSuiVerdict = { ok: true } | { ok: false; reason: string; retry?: true };

/**
 * Checks a live 1Click quote before Bursr's fee account pays its deposit address. Nothing is sent unless 1Click's own
 * echo of the request (every field present: an absent one fails) delivers USDC on Sui to the business's vault, takes
 * USDC on Stellar deposited on Stellar, refunds to Bursr's fee account on Stellar, is EXACT_INPUT for exactly what Bursr
 * will send in MEMO mode, costs no more than MAX_CONVERSION_BPS, gives a Stellar deposit address with its memo, is
 * signed, and has at least STELLAR_SEND_MARGIN_MS left. With `expected` (the dry estimate shown to the owner, scaled to
 * this amount), the least it delivers (minAmountOut, which already has 1Click's slippage taken off once) must be within
 * one more slippage of it; otherwise it is asked again.
 */
export function checkStellarToSuiQuote(input: {
  quote: StellarToSuiQuote;
  vault: string;
  refundTo: string;
  amountIn: bigint;
  now: Date;
  expected?: { amountOut: bigint; slippageBps: number };
}): StellarToSuiVerdict {
  const { quote, vault, refundTo, amountIn, now, expected } = input;
  const no = (reason: string): StellarToSuiVerdict => ({ ok: false, reason });
  const e = quote.echo;
  if (!e?.recipient || !e.destinationAsset || !e.originAsset || !e.refundTo || !e.recipientType || !e.depositType || !e.refundType || !e.swapType || !e.amount || !e.depositMode) {
    return no("The exchange service didn't confirm where the money goes.");
  }
  if (e.recipientType !== "DESTINATION_CHAIN" || !sameAddressOn("sui", e.recipient, vault)) return no("The exchange service's price wasn't for your Bursr wallet.");
  if (e.destinationAsset !== SUI_USDC_ONECLICK) return no("The exchange service's price wasn't for USDC on Sui.");
  if (e.originAsset !== STELLAR_USDC_ONECLICK || e.depositType !== "ORIGIN_CHAIN") return no("The exchange service's price wasn't for USDC on Stellar.");
  if (e.refundType !== "ORIGIN_CHAIN" || e.refundTo !== refundTo) return no("The exchange service wouldn't send a refund back to Bursr.");
  if (e.swapType !== "EXACT_INPUT" || e.amount !== amountIn.toString()) return no("The exchange service's price was for another amount.");
  if (e.depositMode !== "MEMO") return no("The exchange service's price had no memo for Stellar.");
  if (quote.amountIn !== amountIn) return no("The exchange service's price was for another amount.");
  if (quote.amountOut <= 0n || quote.minAmountOut <= 0n) return no("The exchange service's price would deliver nothing.");
  // Stellar units (7) against Sui units (6): the least that lands, against what is sent.
  const sentMicros = stellarToMicros(amountIn);
  if ((sentMicros - quote.minAmountOut) * 10_000n > sentMicros * MAX_CONVERSION_BPS) return no("The exchange service's price would lose too much on the way.");
  if (!quote.depositAddress || !StrKey.isValidEd25519PublicKey(quote.depositAddress) || quote.depositAddress === refundTo) return no("The exchange service gave a payment address Bursr can't pay.");
  // Stellar deposits need their memo ("MEMO … some chains will REQUIRE the memo together with depositAddress").
  if (!quote.depositMemo?.trim() || Buffer.byteLength(quote.depositMemo, "utf8") > MAX_MEMO_BYTES) return no("The exchange service's payment address came without a memo Bursr can send.");
  if (!quote.signature) return no("The exchange service didn't sign its price.");
  const deadline = Date.parse(quote.deadline ?? "");
  if (!Number.isFinite(deadline) || deadline - now.getTime() < STELLAR_SEND_MARGIN_MS) return no("The exchange service's price ran out before it was paid.");
  if (expected && quote.minAmountOut * 10_000n < expected.amountOut * (10_000n - 2n * BigInt(expected.slippageBps))) {
    return { ok: false, reason: "The exchange service's price is worse than the one you were shown.", retry: true };
  }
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

/** Bursr holds the money for the owner (refund_pending): told plainly (why, and where the money is), and listed on the admin page. Never silent. */
async function hold(db: PrismaClient, o: Order, s: SuiSwapState, why: string): Promise<Step> {
  const next = { ...s, held: why };
  if (!(await move(db, o, "refund_pending", next))) return "wait";
  await audit(db, o, "sui_naira_in_held", heldText(o, next), { why });
  return "moved";
}

/** An order whose record can't be read is held as it is: only its status changes, so the record is kept for a person to read. */
async function holdUnreadable(db: PrismaClient, o: Order): Promise<Step> {
  const { count } = await db.rampOrder.updateMany({ where: { id: o.id, kind: SUI_NAIRA_IN, status: o.status, swap: o.swap }, data: { status: "refund_pending" } });
  if (count !== 1) return "wait";
  await audit(db, o, "sui_naira_in_held", heldWords(o, null), { why: "unreadable record" });
  return "moved";
}

type Step = "moved" | "wait";

/** The networks, for tests. */
export interface NairaInNetwork {
  live: () => boolean;
  feeAccount: () => string;
  /** The fee account's whole USDC (Stellar units): only ever used with every other order's money taken off. */
  usdcBalance: (address: string) => Promise<bigint>;
  /** How much more the vault may hold under its max (Sui units). */
  vaultRoom: (vault: string) => Promise<bigint>;
  liveQuote: (p: { amountIn: bigint; recipient: string; refundTo: string }, now: Date) => ReturnType<typeof quoteStellarToSui>;
  preparePayment: (to: string, amount: bigint, memo: string) => Promise<{ hash: string; maxTime: number; seq: string; send: () => Promise<"sent" | "refused"> }>;
  txLanding: (p: { hash: string; seq: string; maxTime: number; source: string }) => Promise<StellarLanding>;
  /** USDC a Stellar transaction paid into `to` (null: Horizon doesn't have it). */
  paidIn: (hash: string, to: string) => Promise<bigint | null>;
  swapStatus: (depositAddress: string, memo: string) => Promise<StatusResponse>;
}

export const realNetwork: NairaInNetwork = {
  live: suiNairaInLive,
  feeAccount: () => feeKeypair().publicKey(),
  usdcBalance,
  vaultRoom: async (vault) => {
    const v = await readVault(vault);
    return v.maxBalance > v.balance ? v.maxBalance - v.balance : 0n;
  },
  liveQuote: (p, now) => quoteStellarToSui({ dry: false, ...p }, now),
  preparePayment: async (to, amount, memo) => {
    // The money is for a vault on Sui mainnet: the Sui node must prove it is mainnet before anything is paid.
    await verifySuiChain(suiClient(), "mainnet");
    const { tx, hash, maxTime, seq } = await prepareFeeUsdcPayment(to, amount, memo);
    return {
      hash,
      maxTime,
      seq,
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
  txLanding: (p) => stellarTxLanding(p),
  paidIn: usdcPaidIn,
  swapStatus: getStatus,
};

/** Options for moving orders on. `poolDb`: the unscoped client, to see every order that shares the fee account. */
export interface AdvanceOptions {
  now?: Date;
  net?: NairaInNetwork;
  poolDb?: PrismaClient;
  /** Practice on Sui testnet: the network it asks (tests pass fakes). */
  practice?: PracticeNairaInNetwork;
}

/**
 * Moves a delivered naira-in on, one step at a time, until it waits (for Stellar, for 1Click, for the money) or ends.
 * Safe to call any number of times, from the status checks and the agent at once: every step is a compare-and-set on
 * the order as read, so each send is made once; a send is saved (`<hash>@<maxTime>` and its sequence) before it goes
 * out, and a second send is only made to the same checked quote after the first certainly never landed. A new quote
 * is fetched only before anything was sent to the last one, or after 1Click said the last one was refunded. A held
 * order is only asked about (read-only) until a refund or a delivery shows.
 */
export async function advanceSuiNairaIn(anyDb: PrismaClient, orderId: string, opts: AdvanceOptions = {}): Promise<void> {
  const now = opts.now ?? new Date();
  const net = opts.net ?? realNetwork;
  for (let i = 0; i < 10; i++) {
    const found = await anyDb.rampOrder.findFirst({ where: { id: orderId, kind: SUI_NAIRA_IN } });
    if (!found || !["delivering", "swapping", "refund_pending"].includes(found.status)) return;
    // A practice order (Sui testnet) never takes the live steps: its own (advancePracticeSuiNairaIn).
    if (found.provider === "practice") {
      await advancePracticeSuiNairaIn(anyDb, orderId, { now: opts.now, net: opts.practice });
      return;
    }
    // The business's own client: its settings (the setup fee claim) are kept per business.
    const db = scoped(anyDb, found.businessId);
    let step: Step;
    try {
      if (found.status === "delivering") step = await deliverStep(db, found, net, now, opts.poolDb ?? rootDb());
      else if (found.status === "swapping") step = await swapStep(db, found, net, now);
      else {
        await heldStep(db, found, net, now);
        return;
      }
    } catch (e) {
      console.error("[bursar] Sui naira in", e instanceof Error ? e.message : String(e));
      return; // checked again next time
    }
    if (step === "wait") return;
  }
}

/** A Stellar transaction hash, as Horizon writes it. */
const TX_HASH = /^[0-9a-f]{64}$/;

/**
 * Proves the try's money is the order's own: a successful Stellar transaction paying at least `need` USDC into the fee
 * account, claimed for this order only (RampFunding, keyed by its hash across every business). The first try's is
 * Linq's payment (its hash from Linq's webhook or status); a retry's is 1Click's refund, among the origin-chain
 * transactions its status listed (never one of Bursr's own sends). The proof, or why there is none yet.
 */
async function proveFunding(db: PrismaClient, o: Order, s: SuiSwapState, net: NairaInNetwork): Promise<{ txHash: string; units: bigint } | { why: string }> {
  const idx = s.tries.length - 1;
  const t = s.tries[idx];
  const own = new Set(s.tries.map((x) => x.tx?.split("@")[0]).filter(Boolean));
  const first = idx === 0;
  const candidates = first ? (s.linq?.txHash ? [s.linq.txHash] : []) : (s.tries[idx - 1].end?.originTxs ?? []).filter((h) => !own.has(h));
  const need = first ? BigInt(s.payUnits ?? (BigInt(o.usdMicros) + BigInt(o.bursrFeeMicros) + BigInt(o.setupFeeMicros)) * USD_TO_STELLAR_UNITS) : BigInt(t.amountIn);
  let why = first ? "The naira service hasn't said which payment brought this order's money yet." : "The exchange service's refund hasn't reached Bursr yet.";
  for (const raw of candidates) {
    const hash = raw.toLowerCase();
    if (!TX_HASH.test(hash)) continue;
    const units = await net.paidIn(hash, s.refundTo);
    if (units === null || units === 0n) {
      why = first ? "The naira service's payment for this order hasn't reached Bursr yet." : why;
      continue;
    }
    if (first && units < need) {
      why = "The naira service's payment for this order was less than it should have been.";
      continue;
    }
    // One payment funds one order: the hash is claimed once, across every business.
    const purpose = first ? "linq" : "refund";
    try {
      await db.rampFunding.create({ data: { txHash: hash, orderId: o.id, purpose, units: units.toString() } });
    } catch {
      // Claimed before: only ever by this order, for this same purpose (Linq's payment is never a refund, nor the reverse).
      const holder = await db.rampFunding.findUnique({ where: { txHash: hash } });
      if (holder?.orderId !== o.id || holder.purpose !== purpose) {
        why = first ? "The naira service's payment for this order was already used for another order." : "That refund was already used for another order.";
        continue;
      }
    }
    return { txHash: hash, units };
  }
  return { why };
}

/**
 * USDC (Stellar units) that is already on the fee account for another order, and only that: money still to come (an
 * order waiting for Linq's payment, or for a refund nobody has seen) is never set aside, so orders can't block each other.
 * - a Sui naira-in: its try's proven payment (Linq's, or 1Click's refund) not yet certainly sent on; or a refund 1Click
 *   says it sent back to a held order;
 * - the Stellar edition: naira in whose delivery landed and isn't deposited yet ("delivering"), and a cash-out refund
 *   received and being returned ("refunding").
 */
export function onAccountFor(o: { kind: string; status: string; swap: string | null; usdMicros: string; bursrFeeMicros: string; setupFeeMicros: string }): bigint {
  if (o.kind === SUI_NAIRA_IN) {
    if (!["delivering", "refund_pending"].includes(o.status)) return 0n;
    const t = readSwap(o)?.tries.at(-1);
    if (!t) return 0n;
    if (t.end?.refundedAmount) return BigInt(t.end.refundedAmount);
    const certainlySent = Boolean(t.tx && !t.tx.includes("@"));
    return t.funding && !certainlySent ? BigInt(t.funding.units) : 0n;
  }
  const whole = (BigInt(o.usdMicros) + BigInt(o.bursrFeeMicros) + BigInt(o.setupFeeMicros)) * USD_TO_STELLAR_UNITS;
  if (o.kind === "on" && o.status === "delivering") return whole;
  if (o.kind === "off" && o.status === "refunding") return whole;
  return 0n;
}

/**
 * What the fee account may spend on this order now (Stellar units): its USDC, less what is already on it for every
 * other order (onAccountFor), less Bursr's earned fees not yet withdrawn. Never the pooled balance on its own.
 */
async function spendable(poolDb: PrismaClient, net: NairaInNetwork, orderId: string, feeAccount: string): Promise<bigint> {
  const balance = await net.usdcBalance(feeAccount);
  const orders = await poolDb.rampOrder.findMany({ select: { id: true, kind: true, status: true, provider: true, swap: true, usdMicros: true, bursrFeeMicros: true, setupFeeMicros: true, deliverTo: true } });
  const reserved = orders.filter((x) => x.id !== orderId).reduce((sum, x) => sum + onAccountFor(x), 0n);
  const earned = orders.reduce((sum, x) => sum + earnedOn(x), 0n);
  const withdrawn = (await poolDb.earningsWithdrawal.findMany({ where: { status: { in: ["sending", "done"] } } })).reduce((sum, w) => sum + BigInt(w.usdMicros), 0n);
  const kept = earned > withdrawn ? (earned - withdrawn) * USD_TO_STELLAR_UNITS : 0n;
  return balance - reserved - kept;
}

const refsOf = (hash: string, t: SwapTry) => [hash, `${ONECLICK_REF}${t.quote?.depositAddress ?? ""}`];

const SEND_FAILED = "Bursr tried three times to move it on, and it didn't go through.";

async function deliverStep(db: PrismaClient, o: Order, net: NairaInNetwork, now: Date, poolDb: PrismaClient): Promise<Step> {
  if (!net.live()) return "wait";
  const s = readSwap(o);
  if (!s) return holdUnreadable(db, o);
  const record = await getAccountRecord(db);
  if (!record || record.backend !== "sui" || normalizeSuiAddress(record.agentId) !== s.vault) return hold(db, o, s, "Your Bursr wallet changed since this order was made.");
  if (net.feeAccount() !== s.refundTo || o.deliverTo !== s.refundTo) return hold(db, o, s, "Bursr's account that receives it changed since this order was made.");

  // First, once: what the fee account sends. Bursr's fee stays on Stellar; a setup fee another payment already took
  // goes to the vault too (if the vault has room for it), so it's only ever taken once.
  if (s.sendUnits === undefined) {
    let usd = BigInt(o.usdMicros);
    const extra: Record<string, string> = {};
    if (BigInt(o.setupFeeMicros) > 0n && !(await claimSuiSetupFee(db, `ramp:${o.id}`))) {
      usd += BigInt(o.setupFeeMicros);
      extra.setupFeeMicros = "0";
      if (usd > (await net.vaultRoom(s.vault))) return hold(db, o, s, "Your Bursr wallet is too full to take it right now.");
    }
    const units = (usd * USD_TO_STELLAR_UNITS).toString();
    return (await move(db, o, "delivering", { ...s, sendUnits: units, tries: [{ amountIn: units, since: s.linq?.completedAt ?? now.toISOString() }] }, extra)) ? "moved" : "wait";
  }
  const t = s.tries.at(-1);
  if (!t || t.end) return hold(db, o, s, "Bursr's record of this order is incomplete.");

  // A payment saved but not yet known to have landed: Stellar says (never a "not found" from a Horizon behind the network).
  if (t.tx?.includes("@")) {
    const [hash, maxTime] = t.tx.split("@");
    const landing = await net.txLanding({ hash, seq: t.seq ?? "0", maxTime: Number(maxTime), source: s.refundTo });
    if (landing === "done") return (await move(db, o, "swapping", { ...withLast(s, { ...t, tx: hash }), refs: refsOf(hash, t) }, { txHash: hash })) ? "moved" : "wait";
    if (landing === "pending") {
      // Still can't tell, hours on: held (the owner is told Bursr is checking), and checked again while held.
      const sentAt = Date.parse(t.sentAt ?? "");
      return Number.isFinite(sentAt) && now.getTime() - sentAt > LANDING_HOLD_MS ? hold(db, o, s, CHECKING_SEND) : "wait";
    }
    // It failed on Stellar, or certainly never landed: nothing was sent; the same quote is paid again, up to a limit.
    const failures = (t.sendFailures ?? 0) + 1;
    const cleared = withLast(s, { ...t, tx: undefined, seq: undefined, sentAt: undefined, sendFailures: failures });
    if (failures >= MAX_SEND_FAILURES) return hold(db, o, cleared, SEND_FAILED);
    return (await move(db, o, "delivering", cleared)) ? "moved" : "wait";
  }
  if (t.tx) return (await move(db, o, "swapping", { ...s, refs: refsOf(t.tx, t) }, { txHash: t.tx })) ? "moved" : "wait";

  // The try's own money, proven, within the time limit.
  const since = Date.parse(t.since ?? s.linq?.completedAt ?? o.updatedAt.toISOString());
  const late = now.getTime() - since > FUNDING_WAIT_MS;
  if (!t.funding) {
    const proof = await proveFunding(db, o, s, net);
    if ("why" in proof) return late ? hold(db, o, s, proof.why) : "wait";
    // A refund funds only what came back.
    const amountIn = BigInt(t.amountIn) < proof.units ? BigInt(t.amountIn) : proof.units;
    return (await move(db, o, "delivering", withLast(s, { ...t, amountIn: amountIn.toString(), funding: { txHash: proof.txHash, units: proof.units.toString() } }))) ? "moved" : "wait";
  }
  const amountIn = BigInt(t.amountIn);
  // And the fee account holds it, on top of every other order's money and Bursr's earnings.
  if ((await spendable(poolDb, net, o.id, s.refundTo)) < amountIn) return late ? hold(db, o, s, "Your money hasn't reached Bursr yet. We're checking.") : "wait";

  if (!t.quote || Date.parse(t.quote.deadline) - now.getTime() < STELLAR_SEND_MARGIN_MS) {
    // No quote yet, or one nothing was ever sent to has run out: a fresh one, checked before it is saved.
    const r = await net.liveQuote({ amountIn, recipient: s.vault, refundTo: s.refundTo }, now);
    const estIn = s.estimate.amountIn ? BigInt(s.estimate.amountIn) : 0n;
    const expected = estIn > 0n ? { amountOut: (BigInt(s.estimate.amountOut) * amountIn) / estIn, slippageBps: readEnv().ONECLICK_SLIPPAGE_BPS } : undefined;
    const verdict = r.ok ? checkStellarToSuiQuote({ quote: r.quote, vault: s.vault, refundTo: s.refundTo, amountIn, now, expected }) : ({ ok: false, reason: r.reason, retry: true } as const);
    if (!verdict.ok && verdict.retry) {
      // No price, or only a worse one than shown: asked again on the next check, for up to an hour.
      const since = s.noQuoteSince ?? now.toISOString();
      if (now.getTime() - Date.parse(since) > NO_QUOTE_HOLD_MS) return hold(db, o, { ...s, lastRefusal: verdict.reason }, "The exchange service couldn't give a fair price to move it for an hour.");
      if (s.noQuoteSince === undefined || t.quote || s.lastRefusal !== verdict.reason) await move(db, o, "delivering", { ...withLast(s, { ...t, quote: undefined }), noQuoteSince: since, lastRefusal: verdict.reason });
      return "wait";
    }
    if (!verdict.ok) {
      // A price that fails the checks: nothing is sent to it. A few of those in a row, and Bursr stops and holds it.
      const refusals = (s.refusals ?? 0) + 1;
      if (refusals >= MAX_REFUSALS) return hold(db, o, { ...s, refusals, lastRefusal: verdict.reason }, verdict.reason);
      await move(db, o, "delivering", { ...withLast(s, { ...t, quote: undefined }), refusals, lastRefusal: verdict.reason });
      return "wait"; // asked again on the next check
    }
    const q = r.ok ? r.quote : null;
    if (!q) return "wait";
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
    return (await move(db, o, "delivering", { ...withLast(s, { ...t, quote: saved }), refusals: undefined, lastRefusal: undefined, noQuoteSince: undefined })) ? "moved" : "wait";
  }

  // Pay the saved, checked quote: its hash and sequence go on the order first, so only Stellar decides from here.
  const p = await net.preparePayment(t.quote.depositAddress, amountIn, t.quote.depositMemo);
  const sending = withLast(s, { ...t, tx: `${p.hash}@${p.maxTime}`, seq: p.seq, sentAt: now.toISOString() });
  if (!(await move(db, o, "delivering", sending))) return "wait";
  const sentFrom = { ...o, swap: JSON.stringify(sending) };
  let result: "sent" | "refused";
  try {
    result = await p.send();
  } catch {
    return "wait"; // unclear: checked by its hash and sequence next time
  }
  if (result === "refused") {
    const failures = (t.sendFailures ?? 0) + 1;
    const cleared = withLast(s, { ...t, tx: undefined, seq: undefined, sentAt: undefined, sendFailures: failures });
    if (failures >= MAX_SEND_FAILURES) return hold(db, sentFrom, cleared, SEND_FAILED);
    await move(db, sentFrom, "delivering", cleared);
    return "wait";
  }
  return "moved";
}

const REFUND_STATES: ReadonlySet<string> = new Set(["REFUNDED", "INCOMPLETE_DEPOSIT", "FAILED"]);

const int = (v: string | undefined) => (v !== undefined && /^\d+$/.test(v) ? v : undefined);

function endOf(st: StatusResponse, t: SwapTry): NonNullable<SwapTry["end"]> {
  const d = st.swapDetails;
  const originTxs = (d?.originChainTxHashes ?? []).map((x) => x.hash);
  if (st.status === "SUCCESS") {
    const dest = d?.destinationChainTxHashes?.[0];
    return { status: "SUCCESS", amountOut: int(d?.amountOut) ?? t.quote?.amountOut, ...(dest ? { destinationTx: dest.hash, ...(dest.explorerUrl ? { destinationUrl: dest.explorerUrl } : {}) } : {}), ...(originTxs.length ? { originTxs } : {}) };
  }
  const refunded = int(d?.refundedAmount);
  return { status: st.status, ...(refunded && refunded !== "0" ? { refundedAmount: refunded } : {}), ...(originTxs.length ? { originTxs } : {}) };
}

async function delivered(db: PrismaClient, o: Order, s: SuiSwapState, t: SwapTry, end: NonNullable<SwapTry["end"]>): Promise<Step> {
  if (!(await move(db, o, "done", withLast(s, { ...t, end })))) return "wait";
  await audit(db, o, "ramp_on", `${formatNaira(BigInt(o.ngnKobo))} → ${usdText(BigInt(end.amountOut ?? "0"))} added to your Bursr wallet.`, { destinationTx: end.destinationTx ?? null });
  return "moved";
}

async function swapStep(db: PrismaClient, o: Order, net: NairaInNetwork, now: Date): Promise<Step> {
  const s = readSwap(o);
  const t = s?.tries.at(-1);
  if (!s) return holdUnreadable(db, o);
  if (!t?.quote) return hold(db, o, s, "Bursr's record of this order is incomplete.");
  const st = await net.swapStatus(t.quote.depositAddress, t.quote.depositMemo);
  if (st.status === "SUCCESS") return delivered(db, o, s, t, endOf(st, t));
  if (!REFUND_STATES.has(st.status)) {
    // Not finished hours after its deadline: held for the owner, and still asked about (read-only).
    if (now.getTime() > Date.parse(t.quote.deadline) + SWAP_HOLD_AFTER_DEADLINE_MS) return hold(db, o, s, "The exchange service still hadn't finished moving it hours after it was sent.");
    return "wait";
  }
  // 1Click didn't deliver. It sends what it took back to Bursr's fee account (refundTo); once it says how much came
  // back, Bursr tries once more with that much and a fresh checked quote, after proving the refund arrived.
  const end = endOf(st, t);
  const done = withLast(s, { ...t, end });
  const back = end.refundedAmount ? BigInt(end.refundedAmount) : 0n;
  if (s.tries.length < MAX_TRIES && back > 0n) {
    const again = back < BigInt(t.amountIn) ? back : BigInt(t.amountIn);
    if (!(await move(db, o, "delivering", { ...done, tries: [...done.tries, { amountIn: again.toString(), since: now.toISOString() }] }))) return "wait";
    await audit(db, o, "sui_naira_in_retry", "Moving your naira-in to your Bursr wallet on Sui didn't go through the first time. The money is coming back, and Bursr will try once more.", { status: st.status });
    return "moved";
  }
  const why =
    st.status === "FAILED" && back === 0n
      ? "The exchange service couldn't move it, and hasn't said yet that the money came back."
      : back === 0n
        ? "The exchange service hasn't said yet how much came back."
        : "The exchange service sent it back twice.";
  return hold(db, o, done, why);
}

/**
 * A held order, asked about read-only and at most hourly, until it is clear where the money is. Nothing is ever sent
 * from here.
 * - Its last send couldn't be confirmed: Stellar is asked again. It landed: followed with 1Click like any other
 *   ("swapping"). It certainly never landed: recorded (the money is with Bursr), still held.
 * - Its last send landed with 1Click: 1Click is asked until a refund or a delivery shows. A delivery finishes it (the
 *   money is in the vault); a refund is recorded so the owner and admin see what came back.
 */
async function heldStep(db: PrismaClient, o: Order, net: NairaInNetwork, now: Date): Promise<void> {
  const s = readSwap(o);
  const t = s?.tries.at(-1);
  if (!s || !t?.tx || t.end?.refundedAmount || t.end?.status === "SUCCESS") return;
  if (s.heldCheckedAt && now.getTime() - Date.parse(s.heldCheckedAt) < HELD_CHECK_EVERY_MS) return;
  const checked = { ...s, heldCheckedAt: now.toISOString() };
  if (t.tx.includes("@")) {
    const [hash, maxTime] = t.tx.split("@");
    const landing = await net.txLanding({ hash, seq: t.seq ?? "0", maxTime: Number(maxTime), source: s.refundTo });
    if (landing === "done") {
      if (await move(db, o, "swapping", { ...withLast(checked, { ...t, tx: hash }), held: undefined, refs: refsOf(hash, t) }, { txHash: hash })) {
        await audit(db, o, "sui_naira_in_resumed", `Bursr's last send of your ${formatNaira(BigInt(o.ngnKobo))} went through. It is on its way to your Bursr wallet on Sui.`);
      }
      return;
    }
    if (landing === "pending") {
      await move(db, o, "refund_pending", checked);
      return;
    }
    // Never landed: the money is still with Bursr (said so on the screens), and the order stays held.
    if (await move(db, o, "refund_pending", { ...withLast(checked, { ...t, tx: undefined, seq: undefined, sentAt: undefined }), held: "Bursr's last send of it didn't go through." })) {
      await audit(db, o, "sui_naira_in_held", heldText(o, { ...withLast(s, { ...t, tx: undefined }), held: "Bursr's last send of it didn't go through." }));
    }
    return;
  }
  if (!t.quote) return;
  const st = await net.swapStatus(t.quote.depositAddress, t.quote.depositMemo);
  if (st.status === "SUCCESS") {
    await delivered(db, o, checked, t, endOf(st, t));
    return;
  }
  const end = endOf(st, t);
  if (!REFUND_STATES.has(st.status) || !end.refundedAmount) {
    await move(db, o, "refund_pending", checked);
    return;
  }
  if (await move(db, o, "refund_pending", withLast(checked, { ...t, end }))) {
    await audit(db, o, "sui_naira_in_refund_seen", `The exchange service sent about ${usdText(stellarToMicros(BigInt(end.refundedAmount)))} of your ${formatNaira(BigInt(o.ngnKobo))} back to Bursr. Bursr is holding it for you and will sort it out with you.`);
  }
}

// --- Linq's word, and the status checks ---------------------------------------------------------------------------------

/** True when this Linq order is a Sui naira-in (found across all businesses: `db` unscoped). */
export async function isSuiNairaInOrder(db: PrismaClient, linqOrderId: string): Promise<boolean> {
  return (await db.rampOrder.count({ where: { providerOrderId: linqOrderId, kind: SUI_NAIRA_IN } })) > 0;
}

/** Linq's payment details for a completed order, as its webhook or status check gives them (each optional). */
export interface LinqPayment {
  txHash?: string | null;
  amount?: string | number | null;
}

/**
 * Linq's word on a Sui naira-in (its webhook, `db` unscoped, or the status check), mapped as the Stellar edition maps
 * naira in (linqOnrampStatusToOrder): completed → claimed once ("delivering"), with Linq's payment (its transaction
 * hash and amount) saved on the order as proof to check; failed, expired or refunded to the bank → "failed"; received
 * or processing → "paying". The webhook only records (`advance: false`): moving the money on happens on the next status
 * check or agent run, outside Linq's request.
 */
export async function applySuiNairaInUpdate(anyDb: PrismaClient, linqOrderId: string, status: string, event?: string, opts: AdvanceOptions & LinqPayment & { advance?: boolean } = {}): Promise<void> {
  const o = await anyDb.rampOrder.findFirst({ where: { providerOrderId: linqOrderId, kind: SUI_NAIRA_IN } });
  if (!o) return;
  const db = scoped(anyDb, o.businessId);
  const now = opts.now ?? new Date();
  const next = linqOnrampStatusToOrder(status, event);
  const open = ["awaiting_payment", "paying"];
  const hash = typeof opts.txHash === "string" && TX_HASH.test(opts.txHash.trim().toLowerCase()) ? opts.txHash.trim().toLowerCase() : undefined;
  const amount = opts.amount !== undefined && opts.amount !== null ? String(opts.amount) : undefined;
  const payment = { ...(hash ? { txHash: hash } : {}), ...(amount ? { amount } : {}) };
  if (next === "done") {
    const s = readSwap(o);
    if (open.includes(o.status)) {
      // Claimed once: only one update moves it to the vault.
      const claimed = s
        ? await move(db, o, "delivering", { ...s, linq: { completedAt: now.toISOString(), ...payment } })
        : (await db.rampOrder.updateMany({ where: { id: o.id, kind: SUI_NAIRA_IN, status: { in: open } }, data: { status: "delivering" } })).count === 1;
      if (claimed) await audit(db, o, "sui_naira_in_received", `Your ${formatNaira(BigInt(o.ngnKobo))} arrived. Bursr is moving it into your Bursr wallet on Sui.`, { linqTx: hash ?? null });
    } else if (s && hash && !s.linq?.txHash && ["delivering", "refund_pending"].includes(o.status)) {
      // Linq's payment said later (the status check after a webhook without it): saved, once.
      await move(db, o, o.status, { ...s, linq: { completedAt: s.linq?.completedAt ?? now.toISOString(), ...payment } });
    }
  } else if (next === "failed") {
    const { count } = await db.rampOrder.updateMany({ where: { id: o.id, kind: SUI_NAIRA_IN, status: { in: open } }, data: { status: "failed" } });
    if (count === 1) await audit(db, o, "ramp_on_update", "Your naira deposit didn't complete. If you sent the naira, it goes back to your bank.", { linqOrderId, status });
    return;
  } else if (next === "paying") {
    await db.rampOrder.updateMany({ where: { id: o.id, kind: SUI_NAIRA_IN, status: "awaiting_payment" }, data: { status: "paying" } });
    return;
  }
  if (opts.advance !== false) await advanceSuiNairaIn(anyDb, o.id, opts);
}

/** Linq's status check for an onramp order: its status and, when it says it, its payment. */
export type LinqOnrampCheck = (customerRef: string, orderId: string) => Promise<{ status: string; txHash?: string | null; amount?: string | number | null }>;

/**
 * The status check (Linq tries each webhook once; 1Click has no webhook): run from the wallet page, the order's status
 * poll and the agent. Asks Linq about the business's orders still waiting for naira (and about a delivered one whose
 * payment it hasn't named yet), and moves on every order on its way to the vault or held. One failing check never
 * stops the rest.
 */
export async function refreshSuiNairaIns(db: PrismaClient, { linqStatus, ...opts }: AdvanceOptions & { linqStatus?: LinqOnrampCheck } = {}): Promise<void> {
  const rows = await db.rampOrder.findMany({ where: { kind: SUI_NAIRA_IN, status: { in: ["awaiting_payment", "paying", "delivering", "swapping", "refund_pending"] } } });
  const ask = linqStatus ?? ((ref: string, id: string) => linqFromEnv().onrampStatus(ref, id));
  for (const o of rows) {
    try {
      const s = readSwap(o);
      const needsLinq = ["awaiting_payment", "paying"].includes(o.status) || (o.status === "delivering" && !s?.linq?.txHash && s?.tries.length === 1 && !s.tries[0].funding);
      if (needsLinq && o.provider === "linq" && o.providerOrderId) {
        const st = await ask(o.businessId, o.providerOrderId);
        await applySuiNairaInUpdate(db, o.providerOrderId, st.status, undefined, { ...opts, txHash: st.txHash, amount: st.amount });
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

/** Naira-in orders Bursr is holding for owners (`db` unscoped: the admin page), with why and where the money is. */
export async function heldSuiNairaIns(db: PrismaClient): Promise<{ orderId: string; businessId: string; ngnKobo: bigint; usdMicros: bigint; since: Date; why: string }[]> {
  const rows = await db.rampOrder.findMany({ where: { kind: SUI_NAIRA_IN, status: "refund_pending" }, orderBy: { updatedAt: "asc" } });
  return rows.map((o) => {
    const s = readSwap(o);
    return { orderId: o.id, businessId: o.businessId, ngnKobo: BigInt(o.ngnKobo), usdMicros: BigInt(o.usdMicros), since: o.updatedAt, why: heldText(o, s) };
  });
}
