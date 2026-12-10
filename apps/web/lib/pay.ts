import { isLiveBackend } from "./agent-account/types";
import { hasUsdcTrustline } from "./stellar";
import { agentAccount, type ActionOutcome, type AgentAccount } from "./agent-account";
import { AlreadyPausedError, type Outcome } from "./agent-account/types";
import { explorerLink } from "./chains";
import { readEnv } from "./env";
import { isOnPayoutHold, samePayout, type Payee, type Payout, type Rules } from "./domain";
import type { PrismaClient } from "./generated/prisma/client";
import { canReceiveOnNear, notRegisteredText } from "./near-storage";
import { getPlan, type PlanItemView } from "./plans";
import { liveQuoteFromSui, ONECLICK_REF, type LiveSuiQuote } from "./oneclick";
import { amountOutFor, quotePayout, type PayoutQuote } from "./quotes";
import { getAccountRecord, getBusiness, getPayee, listPayees } from "./store";
import { formatUsd, rescale, USD_DECIMALS } from "./money";
import { chainName } from "./tokens";
import { friendlyError } from "./errors";
import { isNairaPayout } from "./naira-payee";
import { suiNetwork, suiUsdcToken } from "./sui-network";
import {
  checkSuiCrossQuote,
  effectiveSuiRoute,
  isSuiOwnerCode,
  isSuiOwnerPayingCode,
  SUI_NOT_YET,
  SUI_OWNER_CODE,
  SUI_OWNER_PAYING,
  sameAddressOn,
  suiOwnerCode,
  suiPastReason,
  suiRoute,
  provenCrossRefund,
  REFUND_REF,
  refundRef,
  type SuiOwnerKind,
  type SuiRoute,
} from "./sui-route";
import { ownerPayKey, savedOwnerLive } from "./sui-owner-pay";
import { maybeSignedSuiState, signedSuiState, suiPayees } from "./sui-state";
import { isRateLimited, LinqError } from "./linq";
import { formatNaira, nairaRateCardText, nairaToUsdMicros } from "./naira-pay";
import { isSuiPracticeOrderId, RampError, type OffRampOrder, type RampProvider } from "./ramp";
import { rampProvider } from "./ramp-orders";
import {
  LINQ_REF,
  LINQ_UNCLEAR,
  markLinqUnclear,
  LINQ_WINDOW_MS,
  claimSuiSetupFee,
  creditSuiPayoutFee,
  FEE_CREDITED,
  returnSuiFeeCredit,
  settleSuiFeeCredit,
  suiFeeCredit,
  suiFeeWords,
  takeSuiFeeCredit,
  linqOrderFresh,
  linqOrderKey,
  nairaBankFor,
  orderPays,
  releaseSuiSetupFee,
  savedLinqOrder,
  suiEarningsAddress,
  suiNairaFees,
  withLinqSlot,
  type LinqOrderSaved,
  type SavedLinqOrder,
} from "./sui-naira";

// Pays an approved plan, item by item, through the agent account
// (lib/agent-account.ts). Bursr re-checks each item against the payee record
// as it is now; the account then applies the owner's signed rules and has the
// final say. Every request carries an idempotency key derived from the item,
// so retrying never pays twice. Agent-side code: it cannot change payees.

const MIN_SIM_DELIVERY_MS = 8_000;
const SETTLE_TIMEOUT_MS = 5 * 60_000;
const POLL_MS = 5_000;

/** Waits for an accepted action to reach a final state (live swaps take seconds to a minute). */
export async function settle(account: AgentAccount, correlationId: string, timeoutMs = SETTLE_TIMEOUT_MS) {
  const until = Date.now() + timeoutMs;
  for (;;) {
    const o = await account.outcome(correlationId);
    if (o.state !== "pending" || Date.now() > until) return o;
    await new Promise((r) => setTimeout(r, POLL_MS));
  }
}

function refusedText(o: ActionOutcome): string | null {
  if (o.status !== "refused") return null;
  return o.refusal.layer === "request"
    ? `The payment service didn't accept this request, so nothing was sent. Details: ${o.refusal.message}`
    : `Blocked by your spending rules: ${o.refusal.message}`;
}

/**
 * Self-repair: why a payment didn't go out decides whether the agent waits and tries again, or hands it to the owner.
 * `keepKey`: the refusal can't prove the key was never used (Refusal.keepKey), so the try isn't counted and the key stays.
 */
type Problem = { keepKey?: true } & (
  | { kind: "funds"; message: string } // not enough money in the Bursr wallet: retry when it arrives
  | { kind: "budget"; message: string; until: Date | null } // weekly limit used up: retry when it refills
  | { kind: "paused"; message: string } // owner paused payments: retry when they're back on
  | { kind: "payee"; message: string } // their NEAR account can't hold the token yet: check again daily
  | { kind: "transient"; message: string; definite: boolean; soon?: boolean; until?: Date } // network or service trouble: retry with backoff (or at `until`)
  | { kind: "final"; message: string } // needs the owner (removed payee, changed details, rule refusal)
);

const QUOTE_FAILED = "I couldn't get a price for this payment from the exchange service, so nothing was sent. I'll try again shortly.";
const MINUTE = 60_000;
const BACKOFF_MIN = [1, 5, 15, 60, 180];
export const MAX_ATTEMPTS = BACKOFF_MIN.length + 1;

function problemFromRefusal(o: ActionOutcome & { status: "refused" }, weekResetsAt: Date | null): Problem {
  const p = problemOf(o, weekResetsAt);
  return o.refusal.keepKey ? { ...p, keepKey: true } : p;
}

function problemOf(o: ActionOutcome & { status: "refused" }, weekResetsAt: Date | null): Problem {
  const text = refusedText(o)!;
  // The account says when it can go through (Sui's daily fee allowance): wait until then. Nothing was sent, and it
  // isn't counted as a try, so the same keys are replayed and it never gives up for this.
  if (o.refusal.retryAt) return { kind: "transient", message: o.refusal.message, definite: false, until: o.refusal.retryAt };
  switch (o.refusal.code) {
    case "insufficient_balance":
      return { kind: "funds", message: "Not enough money in your Bursr wallet for this payment yet. I'll pay it as soon as you add money." };
    case "spend_budget_exceeded":
      return { kind: "budget", message: "Your weekly limit is used up. I'll pay it when the limit refills.", until: weekResetsAt };
    case "wallet_frozen":
      return { kind: "paused", message: "Payments are paused. I'll pay it when you turn them back on." };
    default:
      return o.refusal.layer === "request" ? { kind: "transient", message: text, definite: true } : { kind: "final", message: text };
  }
}

type RoutePayee = { id?: string; payout: Payout; recurring?: Payee["recurring"] };

/** The route the agent takes now (lib/sui-route.ts effectiveSuiRoute: other chains are the agent's on mainnet only). */
async function routeFor(db: PrismaClient, item: PlanItemView, payee: RoutePayee, rules: Rules, now: Date): Promise<SuiRoute> {
  const [record, state, maybeSigned] = await Promise.all([getAccountRecord(db), signedSuiState(db), maybeSignedSuiState(db)]);
  const network = suiNetwork().network;
  return effectiveSuiRoute(suiRoute({
    item,
    payee,
    // What the owner last signed into the vault: the vault enforces that, not what they want next.
    signed: { payees: record ? suiPayees(record.policy) : [], state },
    maybeSigned,
    today: now,
    timeZone: rules.timeZone,
    network,
    usdc: suiUsdcToken(),
  }), network);
}

/**
 * Sui edition: the way the agent may pay this item now, from what the owner last signed. Null when the item's payee
 * or details changed since it was planned (payItem says why). The engine asks this before trying an item, so one the
 * owner pays is never tried, and one whose week hasn't come yet just waits for it.
 */
export async function suiAgentRoute(db: PrismaClient, item: PlanItemView, now = new Date()): Promise<SuiRoute | null> {
  const business = await getBusiness(db);
  if (!business || !item.payout) return null;
  const payee: RoutePayee | null = item.kind === "fee" ? business.rules.fee && { payout: business.rules.fee.payout } : await getPayee(db, item.payeeId);
  if (!payee || !samePayout(payee.payout, item.payout)) return null;
  return routeFor(db, item, payee, business.rules, now);
}

type ItemWords = Pick<PlanItemView, "id" | "payeeName" | "amountUsd" | "forWhat">;

/**
 * The agent may change an item only while it is "planned" or "waiting" and not one the owner is paying ("Pay it
 * yourself" claims it as "paying", "owner_paying:…", lib/sui-owner-pay.ts). Every agent write that could cross the
 * owner's claim is conditional on this, so a stale copy of an item can't overwrite it.
 */
export const AGENT_MAY_CHANGE = {
  payStatus: { in: ["planned", "waiting"] },
  OR: [{ payCode: null }, { NOT: { payCode: { startsWith: SUI_OWNER_PAYING } } }],
};

/** The agent's own try ("paying" with no owner claim) may also be handed to the owner, e.g. after the vault refused it. */
export const AGENT_MAY_HAND_OVER = { ...AGENT_MAY_CHANGE, payStatus: { in: ["planned", "waiting", "paying"] } };

async function statusNow(db: PrismaClient, id: string): Promise<PlanItemView["payStatus"]> {
  const row = await db.planItem.findUnique({ where: { id }, select: { payStatus: true } });
  return (row?.payStatus ?? "planned") as PlanItemView["payStatus"];
}

/**
 * Hands a payment to the owner in plain words (Sui: lib/sui-route.ts), parked as `owner:<kind>`: not failed, never
 * tried or routed again by the agent, so it can't pay what the owner may have paid another way. Said once.
 */
export async function waitForOwner(db: PrismaClient, item: ItemWords, kind: SuiOwnerKind, reason: string): Promise<PlanItemView["payStatus"]> {
  const code = suiOwnerCode(kind);
  const row = await db.planItem.findUnique({ where: { id: item.id }, select: { payStatus: true, payCode: true, payReason: true } });
  if (row?.payStatus === "waiting" && row.payCode === code && row.payReason === reason) return "waiting";
  // Never over the owner's claim (or anything past waiting): then it stays as it is.
  const { count } = await db.planItem.updateMany({ where: { id: item.id, ...AGENT_MAY_HAND_OVER }, data: { payStatus: "waiting", payCode: code, payReason: reason, retryAt: null, neededUsd: null } });
  if (count === 0) return statusNow(db, item.id);
  await db.auditEvent.create({
    data: {
      kind: "needs_owner",
      actor: "agent",
      message: `I can't pay ${item.payeeName} ${formatUsd(item.amountUsd)} (${item.forWhat}) from your Bursr wallet. ${reason}`,
      data: JSON.stringify({ itemId: item.id }),
    },
  });
  return "waiting";
}

/** Regular pay for a week or month that hasn't come yet: not the owner's, nothing to say; the agent checks each run. */
async function waitForItsPeriod(db: PrismaClient, item: ItemWords, reason: string): Promise<PlanItemView["payStatus"]> {
  const { count } = await db.planItem.updateMany({ where: { id: item.id, ...AGENT_MAY_CHANGE }, data: { payStatus: "waiting", payCode: SUI_NOT_YET, payReason: reason, retryAt: null, neededUsd: null } });
  return count === 0 ? statusNow(db, item.id) : "waiting";
}

/** The idempotency key of a payment step: it changes only after a try that certainly sent nothing (payItem). */
export const stepKey = (itemId: string, attempts: number, step: string) => (attempts === 0 ? `${itemId}:${step}` : `${itemId}:${step}:${attempts}`);

/** Sui: the step that pays 1Click's deposit address for someone on another chain (mainnet only). */
export const CROSS_CHAIN_STEP = "oneclick";

/**
 * Sui, other chains: the live 1Click quote a try is about to pay, saved on the item (PlanItem.quote, `live`) BEFORE the
 * vault pays it, with the key it is paid under. A try under the same key reuses it and never asks for a new one: if the
 * earlier try's payment went through, its money is at THIS deposit address, and following any other would lose track of
 * it (the vault's used key already stops a second payment). A new key (after a try that certainly paid nothing) gets a
 * new quote.
 */
interface SavedLiveQuote {
  key: string;
  depositAddress: string;
  depositMemo: string | null;
  amountIn: string;
  minAmountIn: string;
  amountOut: string;
  deadline: string;
  echo: LiveSuiQuote["echo"];
  correlationId: string | null;
  /** 1Click's signed quote, kept whole ("Must be saved on the client side ... to resolve any disputes"). */
  signature: string | null;
  timestamp: string | null;
  raw: LiveSuiQuote["raw"];
  timeEstimateSec: number;
}

function savedLiveQuote(quoteJson: string | null | undefined, key: string): LiveSuiQuote | null {
  if (!quoteJson) return null;
  let saved: SavedLiveQuote | undefined;
  try {
    saved = (JSON.parse(quoteJson) as { live?: SavedLiveQuote }).live;
  } catch {
    return null;
  }
  if (!saved || saved.key !== key) return null;
  return { ...saved, amountIn: BigInt(saved.amountIn), minAmountIn: BigInt(saved.minAmountIn), amountOut: BigInt(saved.amountOut) };
}

function withLiveQuote(quoteJson: string | null | undefined, q: LiveSuiQuote, key: string, now: Date): string {
  let shown: Partial<PayoutQuote> = {};
  try {
    shown = quoteJson ? (JSON.parse(quoteJson) as PayoutQuote) : {};
  } catch {
    /* the plan's price is only for show */
  }
  const live: SavedLiveQuote = { ...q, key, amountIn: q.amountIn.toString(), minAmountIn: q.minAmountIn.toString(), amountOut: q.amountOut.toString() };
  return JSON.stringify({
    ...shown,
    amountIn: live.amountIn,
    minAmountIn: live.minAmountIn,
    amountOut: live.amountOut,
    withdrawFee: shown.withdrawFee ?? "0",
    timeEstimateSec: q.timeEstimateSec,
    at: now.toISOString(),
    live,
  });
}

/** What a payment through 1Click cost: the Sui USDC the vault paid, and the fee on top in the payee's token. */
function crossChainAmounts(q: Pick<LiveSuiQuote, "amountIn">, token: Payout["token"], amountOut: bigint) {
  const fee = rescale(q.amountIn, suiUsdcToken().decimals, token.decimals) - amountOut;
  return { amountSent: q.amountIn.toString(), networkFee: (fee > 0n ? fee : 0n).toString() };
}

const UNSURE = "I couldn't check with your Bursr wallet whether my last try went through, so I'm waiting before doing anything else. I'll check again shortly.";

/**
 * Sui: did the item's last try go through after all? Asked when its result may have been unclear: it waits for
 * something other than money, the owner or its week (or `always`, for the owner's "Try again"). The vault is asked
 * whether the CURRENT key was used; if it was, the item is marked sent (already paid) under that key. "unsure" when
 * the vault can't say; null when the key wasn't used or there is nothing to ask.
 */
export async function settleLandedTry(
  db: PrismaClient,
  account: AgentAccount,
  item: ItemWords & Pick<PlanItemView, "payout">,
  now = new Date(),
  { always = false }: { always?: boolean } = {},
): Promise<"sent" | "unsure" | null> {
  if (!account.alreadyPaid) return null;
  const row = await db.planItem.findUnique({ where: { id: item.id }, select: { payStatus: true, payCode: true, attempts: true, quote: true } });
  if (!row) return null;
  const mayHaveLanded = always || (row.payStatus === "waiting" && row.payCode !== null && row.payCode !== "funds" && row.payCode !== SUI_NOT_YET && !isSuiOwnerCode(row.payCode));
  if (!mayHaveLanded) return null;
  // Every step that pays from the vault: the payment itself, and, for someone on another chain, the payment to 1Click's
  // deposit address. That key can only have been used if its quote was saved first (payItem saves before paying).
  const crossKey = stepKey(item.id, row.attempts, CROSS_CHAIN_STEP);
  const live = savedLiveQuote(row.quote, crossKey);
  const steps: { key: string; live: PaidQuote | null; naira?: LinqOrderSaved | null }[] = [{ key: stepKey(item.id, row.attempts, "withdraw"), live: null }];
  if (live) steps.push({ key: crossKey, live });
  // The owner's own payment of it ("Pay it yourself", lib/sui-owner.ts), asked when the owner presses "Try again": a
  // payment the owner paid (and that later failed on its way) is never paid a second time by the agent.
  if (always) {
    const ownerKey = ownerPayKey(item.id, row.attempts);
    const ownerLive = savedOwnerLive(row.quote, ownerKey);
    steps.push({ key: ownerKey, live: ownerLive ? { amountIn: BigInt(ownerLive.amountIn), raw: ownerLive.raw as LiveSuiQuote["raw"], depositAddress: ownerLive.depositAddress } : null });
  }
  // Regular naira pay: the payment to the naira order's deposit address. Its key can only have been used if its order
  // was saved first (payNaira saves before paying).
  const nairaKey = stepKey(item.id, row.attempts, NAIRA_STEP);
  const naira = savedLinqOrder(row.quote, "linq", nairaKey);
  if (naira) steps.push({ key: nairaKey, live: null, naira: naira.order ?? null });
  for (const step of steps) {
    let paid: string | null;
    try {
      paid = await account.alreadyPaid(step.key);
    } catch {
      return "unsure";
    }
    if (!paid) continue;
    if (step.naira !== undefined) {
      await markPaidEarlier(db, item, step.naira?.id ? [paid, `${LINQ_REF}${step.naira.id}`] : [paid], now, null, step.naira, account);
      return "sent";
    }
    await markPaidEarlier(db, item, step.live ? [paid, `${ONECLICK_REF}${step.live.depositAddress}`] : [paid], now, step.live);
    return "sent";
  }
  return null;
}

/**
 * Sui: a payment the agent won't pay now, because the owner pays it or its week hasn't come. If its last try's result
 * was unclear (it waits for something other than money, the owner or its week), the vault is asked first whether that
 * try's key was used: if it was, it went through, and the payment is marked sent, not handed over. If the vault can't
 * say, it keeps waiting and is asked again later: never handed to the owner while it may have been paid.
 */
export async function holdSuiItem(
  db: PrismaClient,
  account: AgentAccount,
  item: ItemWords & Pick<PlanItemView, "payout">,
  route: Extract<SuiRoute, { via: "owner" | "not-yet" }>,
  now = new Date(),
): Promise<PlanItemView["payStatus"]> {
  const landed = await settleLandedTry(db, account, item, now);
  if (landed === "sent") return "sent";
  if (landed === "unsure") {
    await db.planItem.update({ where: { id: item.id }, data: { retryAt: new Date(now.getTime() + 5 * MINUTE) } });
    return "waiting";
  }
  return route.via === "owner" ? waitForOwner(db, item, route.kind, route.reason) : waitForItsPeriod(db, item, route.reason);
}

/**
 * An earlier try that looked unclear went through: recorded as sent, and followed like any other (refreshLivePayments).
 * Through 1Click, `references` ends with its deposit address, so the delivery is followed, not just the vault's payment.
 */
/** What markPaidEarlier needs of a quote that was paid: its price, the whole answer, and where it was paid. */
type PaidQuote = Pick<LiveSuiQuote, "amountIn" | "raw" | "depositAddress">;

async function markPaidEarlier(
  db: PrismaClient,
  item: ItemWords & Pick<PlanItemView, "payout">,
  references: string[],
  now: Date,
  live: PaidQuote | null = null,
  naira: (Pick<LinqOrderSaved, "id" | "ngnKobo"> & { usdcUnits: string | null }) | null = null,
  account: AgentAccount | null = null,
): Promise<"sent"> {
  const amountOut = item.payout ? amountOutFor(item.amountUsd, item.payout.token) : null;
  const amounts = naira
    ? { amountSent: naira.usdcUnits, amountReceived: naira.ngnKobo, networkFee: "0" }
    : amountOut === null
      ? {}
      : live && item.payout
        ? { ...crossChainAmounts(live, item.payout.token, amountOut), amountReceived: amountOut.toString() }
        : { amountSent: amountOut.toString(), amountReceived: amountOut.toString(), networkFee: "0" };
  await db.planItem.update({
    where: { id: item.id },
    data: {
      payStatus: "sent",
      payReason: null,
      payCode: null,
      retryAt: null,
      neededUsd: null,
      sentAt: now,
      ...amounts,
      references: JSON.stringify(references),
    },
  });
  await db.auditEvent.create({
    data: {
      kind: "payment_sent",
      actor: "agent",
      message: `Sent ${item.payeeName} ${formatUsd(item.amountUsd)} (${item.forWhat}): my earlier try had gone through.`,
      data: JSON.stringify({ itemId: item.id, references, ...(live ? { quote: live.raw } : {}) }),
    },
  });
  // A naira payout whose fee may not have been taken yet: its own key (`<id>:fee`) pays it at most once.
  if (naira?.usdcUnits && account) await payNairaFee(db, account, item, BigInt(naira.usdcUnits));
  return "sent";
}

/** Sui: the step that pays a naira order's deposit address, for regular pay to someone paid in naira (lib/sui-naira.ts). */
export const NAIRA_STEP = "linq";
/** The agent pays a naira order only while it has at least 3 minutes of its 10-minute window left. */
const AGENT_LINQ_MAX_AGE_MS = LINQ_WINDOW_MS - 3 * MINUTE;
const NAIRA_UNAVAILABLE = "Paying people in naira isn't available here yet, so nothing was sent.";
const NAIRA_BUSY = "The naira service is busy just now (it takes a few orders a minute), so nothing was sent. I'll try again in a minute.";
const NAIRA_EXPIRED = "The naira order ran out of time before it was paid, so nothing was sent. I'll make a new one and try again.";
const NAIRA_WRONG_BANK = "The naira service's order wasn't for their saved bank account, so nothing was sent.";
const NAIRA_CHANGED = "Their pay in naira changed after this payment was set up, so it wasn't paid. It comes back at their new pay.";
const NAIRA_DETAILS_CHANGED = "Their bank details or pay changed since the naira order was made, so nothing was sent. I'll make a new order for their details as they are now.";
/** The agent pays people in naira only their regular pay (lib/sui-route.ts SUI_NAIRA_OWNER). */
const NAIRA_OWNER_ONLY = "The agent only pays regular pay in naira. Pay this one yourself.";

/**
 * Bursr's fee on a naira payout the agent made (owner decision 2, M5 plan): 0.5% of what the vault sent plus, once per
 * business, the $0.50 setup fee, paid with vault::pay to Bursr's Sui earnings address under the key `<id>:fee`, so it
 * is paid at most once. Only to an address on the owner's signed list; when there is none, or it isn't on the list,
 * the fee is skipped (logged). Never throws: the fee never holds up or undoes the payout.
 */
export async function payNairaFee(db: PrismaClient, account: AgentAccount, item: Pick<PlanItemView, "id" | "payeeName" | "forWhat">, paidUnits: bigint): Promise<void> {
  try {
    const to = suiEarningsAddress();
    if (!to) {
      console.warn(`[bursar] no Bursr fee on the naira payout ${item.id}: BURSR_SUI_EARNINGS_ADDRESS isn't set.`);
      return;
    }
    const record = await getAccountRecord(db);
    if (!record || !suiPayees(record.policy).includes(to)) {
      console.warn(`[bursar] no Bursr fee on the naira payout ${item.id}: Bursr's fee address isn't on the wallet's signed list yet.`);
      return;
    }
    // Once per payment: a fee already taken (or waived) is never taken again.
    const itemRef = `"itemId":${JSON.stringify(item.id)}`;
    if (await db.auditEvent.findFirst({ where: { kind: { in: ["bursr_fee", "bursr_fee_waived"] }, data: { contains: itemRef } }, select: { id: true } })) return;
    // The week's limit counts the fee too: if it would go over, the payout stands and Bursr waives its fee on it (never the other way round).
    let fees = await suiNairaFees(db, item.id, paidUnits, { claim: false });
    if (fees.totalMicros <= 0n) return;
    const business = await getBusiness(db);
    const businessId = business?.id ?? "main";
    // What would leave the wallet: the fee less the business's fee credit (a fee paid on a payment that came back).
    const available = await suiFeeCredit(db, businessId);
    const leaves = fees.totalMicros > available ? fees.totalMicros - available : 0n;
    const usage = leaves > 0n ? await account.status() : null;
    if (business && usage && usage.spentThisWeekUsd + leaves > BigInt(business.rules.weeklyCapUsd)) {
      await db.auditEvent.create({
        data: {
          kind: "bursr_fee_waived",
          actor: "agent",
          message: `Bursr didn't take its fee on paying ${item.payeeName} in naira (${item.forWhat}) because it would have gone over your weekly limit.`,
          data: JSON.stringify({ itemId: item.id, feeMicros: fees.feeMicros.toString(), setupMicros: fees.setupMicros.toString() }),
        },
      });
      return;
    }
    // The setup fee goes with this payment only if it can claim it now (one claim per business).
    if (fees.setupMicros > 0n && !(await claimSuiSetupFee(db, item.id))) fees = await suiNairaFees(db, item.id, paidUnits, { claim: false });
    if (fees.totalMicros <= 0n) return;
    // The credit is taken (compare-and-set, held under this payment) before the fee is paid: never used twice.
    const credit = (await takeSuiFeeCredit(db, businessId, item.id, fees.totalMicros)) ?? 0n;
    let correlationId: string | null = null;
    if (fees.totalMicros > credit) {
      const usdc = suiUsdcToken();
      const amount = rescale(fees.totalMicros - credit, USD_DECIMALS, usdc.decimals);
      const r = await account.execute({ kind: "withdraw", asset: usdc.assetId, amount, chain: "sui", recipient: to, memo: null }, `${item.id}:fee`);
      // A refusal sent nothing. Only a keepKey refusal (the vault checks a pause, say, before the used key) could be the
      // replay of an earlier fee that went out with this key: the vault's own record of the key decides.
      const earlier = r.status === "refused" && r.refusal.keepKey && account.alreadyPaid ? await account.alreadyPaid(`${item.id}:fee`).catch(() => null) : null;
      if (r.status === "refused" && !earlier) {
        // Not paid: the setup fee goes with a later payment instead, and the credit is owed again (the fee is tried once).
        if (fees.setupMicros > 0n) await releaseSuiSetupFee(db, item.id);
        await returnSuiFeeCredit(db, businessId, item.id);
        console.warn(`[bursar] Bursr's fee on the naira payout ${item.id} wasn't paid: ${r.refusal.message}`);
        return;
      }
      correlationId = r.status === "refused" ? earlier : r.correlationId;
    }
    await settleSuiFeeCredit(db, businessId, item.id);
    await db.auditEvent.create({
      data: {
        kind: "bursr_fee",
        actor: "agent",
        message: `${suiFeeWords(fees.totalMicros, credit, fees.setupMicros)}, for paying ${item.payeeName} in naira (${item.forWhat}).`,
        data: JSON.stringify({ itemId: item.id, correlationId, feeMicros: fees.feeMicros.toString(), setupMicros: fees.setupMicros.toString(), creditUsedMicros: credit.toString() }),
      },
    });
  } catch (e) {
    console.error(`[bursar] Bursr's fee on the naira payout ${item.id}:`, e instanceof Error ? e.message : String(e));
  }
}

/** payItem's options: the naira provider (tests pass their own) and the agent run it is part of. */
export interface PayOptions {
  /** The naira provider (lib/ramp-orders.ts rampProvider). */
  ramp?: () => RampProvider | null;
  /** One agent run (lib/agent/engine.ts): at most one new naira order per business per run (Linq takes 10 a minute per key). */
  run?: { linqOrders: number };
}

/** Sui: how long the agent's own "paying" claim on an item lasts before it counts as cut short (reclaimStuckPays). */
export const PAYING_LEASE_MS = 10 * MINUTE;
const payingLease = (now: Date) => new Date(now.getTime() + PAYING_LEASE_MS);

/** The agent's own "paying" claim (not the owner's "Pay it yourself", whose code starts with SUI_OWNER_PAYING). */
const AGENT_PAYING = { payStatus: "paying", OR: [{ payCode: null }, { NOT: { payCode: { startsWith: SUI_OWNER_PAYING } } }] };

const CUT_SHORT = "My last try to pay this stopped before I heard back, and your Bursr wallet shows it wasn't paid. I'll try again with the same payment, so it can't be paid twice.";

/**
 * Sui: the agent's own tries cut short. A try takes the item as "paying" with a lease (PAYING_LEASE_MS); if the process
 * stopped before writing "sent" or why it stopped, nothing else would ever pick it up. Once the lease has run out, the
 * vault is asked whether the try's key was used: if it was, the payment is marked sent; if not, it goes back to waiting
 * with the SAME key (a replay can't pay twice); if the vault can't say, the lease is extended and it is asked again.
 * (A claim with no lease at all predates the lease and counts as run out.) The owner's own claims are never touched.
 */
export async function reclaimStuckPays(db: PrismaClient, account: AgentAccount, now = new Date()): Promise<{ sent: number; back: number }> {
  const done = { sent: 0, back: 0 };
  if (account.backend !== "sui") return done;
  const expired = { OR: [{ retryAt: null }, { retryAt: { lte: now } }] };
  const stuck = await db.planItem.findMany({ where: { AND: [AGENT_PAYING, expired] }, select: { id: true, planId: true } });
  for (const row of stuck) {
    const item = (await getPlan(db, row.planId))?.items.find((i) => i.id === row.id);
    if (!item) continue;
    const landed = await settleLandedTry(db, account, item, now, { always: true });
    if (landed === "sent") {
      done.sent++;
      continue;
    }
    if (landed === "unsure") {
      await db.planItem.updateMany({ where: { id: row.id, AND: [AGENT_PAYING, expired] }, data: { retryAt: new Date(now.getTime() + 5 * MINUTE) } });
      continue;
    }
    // Same key (attempts unchanged): only a try that certainly sent nothing moves the key on.
    const { count } = await db.planItem.updateMany({
      where: { id: row.id, AND: [AGENT_PAYING, expired] },
      data: { payStatus: "waiting", payCode: "transient", payReason: CUT_SHORT, retryAt: now },
    });
    if (count === 0) continue;
    done.back++;
    await db.auditEvent.create({
      data: {
        kind: "payment_waiting",
        actor: "agent",
        message: `Waiting to pay ${item.payeeName} (${item.forWhat}). ${CUT_SHORT}`,
        data: JSON.stringify({ itemId: item.id, problem: "transient", retryAt: now }),
      },
    });
  }
  return done;
}

/** Where a payment stands after one try: paid, waiting for the agent's next try, or failed (the owner decides). */
export async function payItem(
  db: PrismaClient,
  account: AgentAccount,
  item: PlanItemView,
  quote: typeof quotePayout = quotePayout,
  now = new Date(),
  opts: PayOptions = {},
): Promise<PlanItemView["payStatus"]> {
  // People paid in naira to a bank: only the owner pays them, all at once (lib/ramp-orders.ts startNairaPayouts).
  // Sui: the agent pays their regular pay itself, through the naira provider (payNaira below); the rest is the owner's.
  if (isNairaPayout(item.payout) && account.backend !== "sui") return item.payStatus;
  const row = await db.planItem.findUnique({ where: { id: item.id }, select: { attempts: true, payCode: true, payStatus: true } });
  // The copy passed in may be stale: only a payment still planned or waiting, and not one the owner is paying, is tried.
  if (row && (!["planned", "waiting"].includes(row.payStatus) || isSuiOwnerPayingCode(row.payCode))) return row.payStatus as PlanItemView["payStatus"];
  const attempts = row?.attempts ?? 0;
  // Keys change only after a try that certainly sent nothing, so an unclear result is always replayed, never repeated.
  const key = (step: string) => stepKey(item.id, attempts, step);
  // Sui: handed to the owner, it stays theirs (lib/sui-route.ts SuiOwnerKind); only the owner's own action releases it.
  if (account.backend === "sui" && isSuiOwnerCode(row?.payCode)) return "waiting";

  // What the current step needs from the Bursr wallet (USD, 6 decimals), kept when it is refused for money so the
  // agent's "add money" figure is the real cost. Null when the step spends another currency (an exchange already ran).
  let needed: bigint | null = null;

  const stop = async (p: Problem) => {
    const definite = !p.keepKey && (p.kind !== "transient" || p.definite);
    const nextAttempts = definite ? attempts + 1 : attempts;
    const giveUp = p.kind === "final" || (p.kind === "transient" && !p.until && nextAttempts >= MAX_ATTEMPTS);
    const retryAt =
      p.kind === "budget"
        ? (p.until ?? new Date(now.getTime() + 60 * MINUTE))
        : p.kind === "payee"
          ? new Date(now.getTime() + 24 * 60 * MINUTE)
          : p.kind === "transient" && p.until
            ? p.until
          : p.kind === "transient" && p.soon && nextAttempts === 1
            ? new Date(now.getTime() + 30_000) // first missed price: try again on the agent's next tick
            : p.kind === "transient"
            ? new Date(now.getTime() + BACKOFF_MIN[Math.min(nextAttempts, BACKOFF_MIN.length - 1)] * MINUTE)
            : new Date(now.getTime() + (p.kind === "funds" ? 2 : 10) * MINUTE);
    const status = giveUp ? ("failed" as const) : ("waiting" as const);
    const message = giveUp && p.kind === "transient" ? `I tried ${nextAttempts} times and it still didn't go through. ${p.message}` : p.message;
    // The agent's own try (planned, waiting, or its own "paying"), never a claim the owner made meanwhile, nor a
    // payment parked with the owner (Sui: lib/sui-route.ts), which only the owner's own action releases.
    const { count } = await db.planItem.updateMany({
      where: { id: item.id, ...AGENT_MAY_HAND_OVER, AND: [{ OR: [{ payCode: null }, { NOT: { payCode: { startsWith: SUI_OWNER_CODE } } }] }] },
      data: { payStatus: status, payReason: message, payCode: p.kind, attempts: nextAttempts, retryAt: giveUp ? null : retryAt, neededUsd: p.kind === "funds" && needed !== null ? needed.toString() : null },
    });
    if (count === 0) return statusNow(db, item.id);
    await db.auditEvent.create({
      data: {
        kind: giveUp ? "payment_failed" : "payment_waiting",
        actor: "agent",
        message: giveUp
          ? `Couldn't pay ${item.payeeName} (${item.forWhat}). ${message} This one needs you.`
          : `Waiting to pay ${item.payeeName} (${item.forWhat}). ${message}`,
        data: JSON.stringify({ itemId: item.id, problem: p.kind, retryAt: giveUp ? null : retryAt }),
      },
    });
    return status;
  };

  // Each step of a payment shows in the owner's feed as it happens (only the live account has real steps).
  const step = async (kind: string, message: string) => {
    if (!isLiveBackend(account.backend)) return;
    await db.auditEvent.create({ data: { kind, actor: "agent", message, data: JSON.stringify({ itemId: item.id }) } });
  };

  /**
   * Sui, someone on another chain (mainnet only): a live 1Click quote, checked against their saved details, saved on
   * the item, then the vault pays its deposit address under their standing order (vault::pay_order). 1Click delivers
   * their stablecoin on their chain; refunds come back to the vault. refreshLivePayments follows the delivery.
   */
  const payAcrossChains = async (route: Extract<SuiRoute, { via: "cross-chain" }>): Promise<PlanItemView["payStatus"]> => {
    const rules = (await getBusiness(db))!.rules;
    const payout = route.payout;
    const token = payout.token;
    const usdc = suiUsdcToken();
    const amountOut = amountOutFor(item.amountUsd, token);
    const k = key(CROSS_CHAIN_STEP);
    const record = await getAccountRecord(db);
    if (!record?.agentId) return stop({ kind: "final", message: "There's no Bursr wallet to pay from." });
    const vaultId = record.agentId;

    // A quote saved under this key: an earlier try may have paid it. Ask the vault (whatever the item's last state),
    // and reuse that quote, never a new one, so the same key can only ever pay, and be followed at, one address.
    const saved = await db.planItem.findUnique({ where: { id: item.id }, select: { quote: true } });
    let live = savedLiveQuote(saved?.quote, k);
    const reused = live !== null;
    if (live) {
      let paid: string | null = null;
      try {
        paid = account.alreadyPaid ? await account.alreadyPaid(k) : null;
      } catch {
        return stop({ kind: "transient", message: UNSURE, definite: false, until: new Date(now.getTime() + 5 * MINUTE) });
      }
      if (paid) return markPaidEarlier(db, item, [paid, `${ONECLICK_REF}${live.depositAddress}`], now, live);
    } else {
      const q = await liveQuoteFromSui({ payout, amountOut, refundTo: vaultId }, now);
      if (!q.ok) return stop({ kind: "transient", message: QUOTE_FAILED, definite: true, soon: true });
      live = q.quote;
    }

    // Never pay a quote that doesn't match: their saved address and token, the full amount, refunds to the vault, and a
    // cost within their order and the largest single payment.
    const verdict = checkSuiCrossQuote({
      quote: live,
      payout,
      amountOut,
      max: route.max,
      capUnits: rescale(BigInt(rules.perPaymentCapUsd), USD_DECIMALS, usdc.decimals),
      refundTo: vaultId,
      now,
    });
    if (!verdict.ok) {
      // A price that ran out paid nothing (the vault just said its key is unused): the next try gets a new key and price.
      if (verdict.kind === "expired") return stop({ kind: "transient", message: `${verdict.reason} I'll get a new price and try again.`, definite: true, soon: !reused });
      // The exchange fee is more than their order's headroom (small payments to chains with a flat withdrawal fee, e.g.
      // USDT on Tron): the owner can pay it at a fresh price (lib/sui-owner.ts pay_crosschain_owner).
      if (verdict.kind === "over_max") return waitForOwner(db, item, "over_max", `${verdict.reason} Pay it yourself.`);
      return stop({ kind: "final", message: verdict.reason });
    }
    const costUsd = rescale(live.amountIn, usdc.decimals, USD_DECIMALS);
    const usage = await account.status();
    if (usage.spentThisWeekUsd + costUsd > BigInt(rules.weeklyCapUsd)) {
      return stop({ kind: "budget", message: "Your weekly limit is used up. I'll pay it when the limit refills.", until: usage.weekResetsAt });
    }

    // Taken for this try, and the quote saved with its key, in one step, before anything is paid. Only a payment still
    // "planned" or "waiting" can be taken (AGENT_MAY_CHANGE), so of two runs that both got a fresh quote for the same
    // key, only the first saves and pays its quote; the other finds it "paying" and stops. A saved quote is never
    // overwritten under its own key: a later try under that key reuses it (above), and only a new key saves another.
    const taken = await db.planItem.updateMany({
      where: { id: item.id, ...AGENT_MAY_CHANGE },
      data: { payStatus: "paying", retryAt: payingLease(now), ...(reused ? {} : { quote: withLiveQuote(saved?.quote, live, k, now) }) },
    });
    if (taken.count === 0) return statusNow(db, item.id);

    const feeUsd = costUsd > item.amountUsd ? costUsd - item.amountUsd : 0n;
    await step(
      "payment_sending",
      `Sending ${formatUsd(item.amountUsd)} to ${item.payeeName} in ${token.symbol} on ${chainName(token.chain)} through NEAR Intents${feeUsd > 0n ? `, plus up to ${formatUsd(feeUsd)} exchange fee from your wallet so they get the full amount` : ""}…`,
    );
    needed = costUsd;
    const paid = await account.execute(
      { kind: "withdraw", asset: usdc.assetId, amount: live.amountIn, chain: "sui", recipient: live.depositAddress, memo: null, order: { person: route.person, period: route.period } },
      k,
    );
    if (paid.status === "refused" && paid.refusal.code === "period_already_paid") return alreadyPaidForPeriod(db, account, item, { person: route.person, period: route.period });
    if (paid.status === "refused" && paid.refusal.code === "period_past") {
      return waitForOwner(db, item, "past", suiPastReason(item.payPeriod && /^\d{4}-\d{2}$/.test(item.payPeriod) ? "month" : "week"));
    }
    if (paid.status === "refused") return stop(problemFromRefusal(paid, usage.weekResetsAt));

    const references = [paid.correlationId, `${ONECLICK_REF}${live.depositAddress}`];
    await db.planItem.update({
      where: { id: item.id },
      data: {
        payStatus: "sent",
        payReason: null,
        payCode: null,
        retryAt: null,
        neededUsd: null,
        sentAt: now,
        ...crossChainAmounts(live, token, amountOut),
        amountReceived: amountOut.toString(),
        references: JSON.stringify(references),
      },
    });
    await db.auditEvent.create({
      data: {
        kind: "payment_sent",
        actor: "agent",
        message: `Sent ${item.payeeName} ${formatUsd(item.amountUsd)} (${item.forWhat}) in ${token.symbol} on ${chainName(token.chain)}, through NEAR Intents.`,
        // 1Click's signed quote, whole, in the payment's record: it outlives the item's own copy (a later try replaces that).
        data: JSON.stringify({ itemId: item.id, references, quote: live.raw }),
      },
    });
    return "sent";
  };

  /**
   * Sui, regular pay to someone paid in naira: a Linq order for exactly their naira (older dollar pay: exactly its
   * dollars), made right before paying with this payment's key as its idempotency key and saved on the item before the
   * vault pays it; then the vault pays its deposit address under their standing order (vault::pay_order), and Bursr's
   * fee goes to its earnings address. Linq's status follows the bank payout (refreshLivePayments).
   */
  const payNaira = async (route: Extract<SuiRoute, { via: "naira" }>, recurring: Payee["recurring"] | undefined): Promise<PlanItemView["payStatus"]> => {
    const business = (await getBusiness(db))!;
    const rules = business.rules;
    const usdc = suiUsdcToken();
    const k = key(NAIRA_STEP);
    const record = await getAccountRecord(db);
    if (!record?.agentId) return stop({ kind: "final", keepKey: true, message: "There's no Bursr wallet to pay from." });
    const vaultId = record.agentId;
    const provider = (opts.ramp ?? rampProvider)();
    if (!provider || provider.chain !== "sui") return stop({ kind: "final", keepKey: true, message: NAIRA_UNAVAILABLE });
    const bank = nairaBankFor(route.payout, provider);
    if (!bank) return stop({ kind: "final", keepKey: true, message: `${item.payeeName}'s bank isn't one Bursr can pay yet, so nothing was sent.` });

    // What they're owed: pay fixed in naira is exactly this payday's naira (the plan's price, or their signed naira pay if
    // the price was cleared); older dollar pay, its dollars.
    const ngn = item.quote?.ngnKobo ? BigInt(item.quote.ngnKobo) : recurring?.amountNgn ? BigInt(recurring.amountNgn) : null;
    if (recurring?.amountNgn && ngn?.toString() !== recurring.amountNgn) return stop({ kind: "final", keepKey: true, message: NAIRA_CHANGED });
    const units = rescale(item.amountUsd, USD_DECIMALS, usdc.decimals);
    if (ngn === null && units % 10_000n !== 0n) return stop({ kind: "final", keepKey: true, message: "This pay isn't in whole cents, which the naira service needs, so nothing was sent." });

    // Linq's key is this payment's key bound to what the order pays: their bank details or amount changing always gets a
    // new order, never Linq's replay of the original one (lib/sui-naira.ts linqOrderKey).
    const linqKey = linqOrderKey(k, bank, ngn !== null ? { ngnKobo: ngn } : { usdcUnits: units });
    const raw = (await db.planItem.findUnique({ where: { id: item.id }, select: { quote: true } }))?.quote ?? null;
    let saved: SavedLinqOrder | null = savedLinqOrder(raw, "linq", k);
    let order: LinqOrderSaved | null = saved?.order ?? null;
    const vaultSays = async (): Promise<string | null | "unsure"> => {
      try {
        return account.alreadyPaid ? await account.alreadyPaid(k) : null;
      } catch {
        return "unsure";
      }
    };
    const unsure = () => stop({ kind: "transient", message: UNSURE, definite: false, until: new Date(now.getTime() + 5 * MINUTE) });
    if (saved) {
      // An order saved under this key: an earlier try may have paid it. Ask the vault first, whatever the item's state.
      const paid = await vaultSays();
      if (paid === "unsure") return unsure();
      if (paid) return markPaidEarlier(db, item, order?.id ? [paid, `${LINQ_REF}${order.id}`] : [paid], now, null, order, account);
      // Its window has (nearly) run out: never paid late. The vault just said nothing went out under this key, so the
      // next try moves to a new key and a new order.
      if (!linqOrderFresh(saved, now, AGENT_LINQ_MAX_AGE_MS)) return stop({ kind: "transient", message: NAIRA_EXPIRED, definite: true, soon: true });
      // Made for other bank details or another amount than they're owed now: never paid. The vault just said nothing
      // went out under this key, so it moves on, and the next try orders afresh for their details as they are.
      if (order && !orderPays(order, bank, ngn, units)) return stop({ kind: "transient", message: NAIRA_DETAILS_CHANGED, definite: true, soon: true });
    }

    if (!order) {
      // Linq takes "10 orders per minute per API key": one new order per business per agent run; the rest wait a minute.
      if (opts.run && opts.run.linqOrders >= 1) {
        await db.planItem.updateMany({ where: { id: item.id, ...AGENT_MAY_CHANGE }, data: { retryAt: new Date(now.getTime() + MINUTE) } });
        return statusNow(db, item.id);
      }
      if (!saved) {
        // When Bursr asked, written first: the order (made now or on a retry) can never be older than this.
        saved = { key: k, requestedAt: now.toISOString() };
        const { count } = await db.planItem.updateMany({ where: { id: item.id, ...AGENT_MAY_CHANGE }, data: { quote: withLinqSlot(raw, "linq", saved) } });
        if (count === 0) return statusNow(db, item.id);
      }
      if (opts.run) opts.run.linqOrders++;
      let placed: OffRampOrder;
      try {
        placed = await provider.startOffRamp({
          orderId: linqKey,
          chain: "sui",
          exactNgn: ngn !== null,
          ngnKobo: ngn ?? 0n,
          usdMicros: ngn === null ? units : 0n,
          bank,
          customerRef: business.id,
          refundAddress: vaultId,
        });
      } catch (e) {
        // Too many orders this minute: wait, with the same key (Linq gives back the same order for it).
        if (isRateLimited(e)) return stop({ kind: "transient", keepKey: true, definite: false, until: new Date(now.getTime() + MINUTE), message: NAIRA_BUSY });
        if (e instanceof LinqError && e.status === 409) {
          // Linq's order under this key ran out or moved on, so it is never paid. The key moves on only once the vault
          // says it was never used.
          const paid = await vaultSays();
          if (paid === "unsure") return unsure();
          // Paid after all (an order saved under this key earlier, perhaps by another try meanwhile): recorded with the
          // order as saved now, so its Linq order is followed and its amounts kept.
          if (paid) {
            const savedNow = (await db.planItem.findUnique({ where: { id: item.id }, select: { quote: true } }))?.quote ?? null;
            const paidOrder = savedLinqOrder(savedNow, "linq", k)?.order ?? null;
            if (paidOrder) return markPaidEarlier(db, item, paidOrder.id ? [paid, `${LINQ_REF}${paidOrder.id}`] : [paid], now, null, paidOrder, account);
            return markPaidEarlier(db, item, [paid], now, null, { id: null, usdcUnits: null, ngnKobo: (ngn ?? 0n).toString() });
          }
          return stop({ kind: "transient", message: NAIRA_EXPIRED, definite: true, soon: true });
        }
        if (e instanceof RampError) return stop({ kind: "final", keepKey: true, message: `${e.message} Nothing was sent.` });
        // Linq answered, but not with an order Bursr can pay: nothing went out under this key (a saved key was just
        // checked; an unsaved one can't have been used), so the next try may ask afresh.
        if (e instanceof LinqError) return stop({ kind: "transient", message: e.message, definite: true });
        // No clear answer (a timeout): the same key again brings back the same order.
        throw e;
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
        linqKey,
      };
      if (placed.bank && (placed.bank.bankCode !== bank.bankCode || placed.bank.accountNumber !== bank.accountNumber)) {
        return stop({ kind: "final", keepKey: true, message: NAIRA_WRONG_BANK });
      }
      // Saved with its key BEFORE anything is paid: a later try under this key follows this order and no other.
      const { count } = await db.planItem.updateMany({ where: { id: item.id, ...AGENT_MAY_CHANGE }, data: { quote: withLinqSlot(raw, "linq", { ...saved, order }) } });
      if (count === 0) return statusNow(db, item.id);
    }

    // Checked before any money moves: their saved bank account, the naira asked for, the ceiling the owner signed, the
    // largest single payment and the week's limit.
    if (order.bankCode !== bank.bankCode || order.accountNumber !== bank.accountNumber) return stop({ kind: "final", keepKey: true, message: NAIRA_WRONG_BANK });
    if (!orderPays(order, bank, ngn, units)) return stop({ kind: "final", keepKey: true, message: NAIRA_CHANGED });
    const cost = BigInt(order.usdcUnits);
    if (cost <= 0n || (ngn === null && cost !== units)) return stop({ kind: "final", keepKey: true, message: "The naira service's order was for another amount, so nothing was sent." });
    const costUsd = rescale(cost, usdc.decimals, USD_DECIMALS);
    if (cost > route.max) {
      // Today's naira costs more than the ceiling the owner signed: it waits for their "Pay it", with nothing paid.
      if (ngn === null) return waitForOwner(db, item, "over_max", `This costs ${formatUsd(costUsd)} today, more than your wallet lets the agent pay them. Pay it yourself.`);
      const signedRate = (await signedSuiState(db))?.orders[route.person]?.koboPerUsd;
      const then = signedRate ? nairaToUsdMicros(ngn, BigInt(signedRate)) : rescale(route.max, usdc.decimals, USD_DECIMALS);
      return waitForOwner(db, item, "rate", nairaRateCardText(ngn, costUsd, then));
    }
    if (costUsd > BigInt(rules.perPaymentCapUsd)) {
      return stop({
        kind: "final",
        message: `This costs ${formatUsd(costUsd)} today, more than your largest single payment (${formatUsd(BigInt(rules.perPaymentCapUsd))}), so nothing was sent. Raise the limit on the Limits page.`,
      });
    }
    const usage = await account.status();
    if (usage.spentThisWeekUsd + costUsd > BigInt(rules.weeklyCapUsd)) {
      return stop({ kind: "budget", message: "Your weekly limit is used up. I'll pay it when the limit refills.", until: usage.weekResetsAt });
    }

    const taken = await db.planItem.updateMany({ where: { id: item.id, ...AGENT_MAY_CHANGE }, data: { payStatus: "paying", retryAt: payingLease(now) } });
    if (taken.count === 0) return statusNow(db, item.id);
    const naira = formatNaira(BigInt(order.ngnKobo));
    await step("payment_sending", `Sending ${naira} to ${item.payeeName}'s bank (${formatUsd(costUsd)} from your Bursr wallet)…`);
    needed = costUsd;
    const paid = await account.execute(
      { kind: "withdraw", asset: usdc.assetId, amount: cost, chain: "sui", recipient: order.depositAddress, memo: null, order: { person: route.person, period: route.period } },
      k,
    );
    if (paid.status === "refused" && paid.refusal.code === "period_already_paid") return alreadyPaidForPeriod(db, account, item, { person: route.person, period: route.period });
    if (paid.status === "refused" && paid.refusal.code === "period_past") {
      return waitForOwner(db, item, "past", suiPastReason(item.payPeriod && /^\d{4}-\d{2}$/.test(item.payPeriod) ? "month" : "week"));
    }
    if (paid.status === "refused") return stop(problemFromRefusal(paid, usage.weekResetsAt));

    const references = [paid.correlationId, ...(order.id ? [`${LINQ_REF}${order.id}`] : [])];
    await db.planItem.update({
      where: { id: item.id },
      data: {
        payStatus: "sent",
        payReason: null,
        payCode: null,
        retryAt: null,
        neededUsd: null,
        sentAt: now,
        amountSent: order.usdcUnits,
        amountReceived: order.ngnKobo,
        networkFee: "0",
        references: JSON.stringify(references),
      },
    });
    await db.auditEvent.create({
      data: {
        kind: "payment_sent",
        actor: "agent",
        message: `Sent ${item.payeeName} ${naira} (${item.forWhat}) to their bank: ${formatUsd(costUsd)} from your Bursr wallet${isSuiPracticeOrderId(order.id) ? " (practice)" : ""}.`,
        data: JSON.stringify({ itemId: item.id, references }),
      },
    });
    await payNairaFee(db, account, item, cost);
    return "sent";
  };

  try {
    // Sui: an unclear last try may have gone through. Ask the vault about the CURRENT key before anything else, even
    // the checks on the person below: a payment that landed is marked sent, never failed (which would let a later
    // "Try again" or new details move to a new key and pay it twice), and never handed to the owner.
    const isSui = account.backend === "sui";
    if (isSui) {
      const landed = await settleLandedTry(db, account, item, now);
      if (landed === "sent") return "sent";
      if (landed === "unsure") {
        const until = new Date(now.getTime() + 5 * MINUTE);
        // Parked with the owner meanwhile (another run): it stays theirs, never made "transient" (that would hand it
        // back to the agent). Only when to ask again moves.
        const parked = await db.planItem.updateMany({ where: { id: item.id, payStatus: "waiting", payCode: { startsWith: SUI_OWNER_CODE } }, data: { retryAt: until } });
        if (parked.count > 0) return "waiting";
        return stop({ kind: "transient", message: UNSURE, definite: false, until });
      }
    }
    // Sui keeps the key even on these: the vault was just asked about it, and only the owner's own action moves it on.
    const suiKeep = isSui ? ({ keepKey: true } as const) : {};
    const business = (await getBusiness(db))!;
    const planned = item.payout;
    if (!planned) return stop({ kind: "final", message: "No payee to pay." });
    const payee =
      item.kind === "fee"
        ? business.rules.fee && { payout: business.rules.fee.payout, payoutChangedAt: null }
        : (await listPayees(db)).find((p) => p.id === item.payeeId);
    if (!payee) {
      return stop({ ...suiKeep, kind: "final", message: item.kind === "fee" ? "Bursr's fee was removed from your rules, so it wasn't paid." : "You removed this person, so they weren't paid." });
    }
    if (!samePayout(payee.payout, planned)) {
      return stop({ ...suiKeep, kind: "final", message: "Their payment details changed after this payment was set up, so it wasn't paid. It will come back with their new details." });
    }
    if (isOnPayoutHold(payee, now)) {
      return stop({ ...suiKeep, kind: "final", message: "Their payment details changed recently and are on a 48-hour safety hold, so they weren't paid." });
    }

    const rules = business.rules;
    const treasury = rules.treasury;
    const token = planned.token;
    const amountOut = amountOutFor(item.amountUsd, token);

    // Sui edition: each payment takes the route the vault allows (lib/sui-route.ts), always to the saved address.
    // USDC on Sui goes straight out of the vault, so there is no exchange and no quote.
    let sui: { recipient: string; order?: { person: string; period: number } } | null = null;
    if (account.backend === "sui") {
      const route = await routeFor(db, item, "id" in payee ? { id: payee.id, payout: payee.payout, recurring: payee.recurring } : { payout: payee.payout }, rules, now);
      // (The vault was asked above whether an unclear last try went through, so these are handed over or wait as they are.
      // Had it landed, its payment would already be in the vault's week, and Bursr's own limit checks below would refuse
      // it, count a try and move to a new key that pays again.)
      if (route.via === "owner") return waitForOwner(db, item, route.kind, route.reason);
      if (route.via === "not-yet") return waitForItsPeriod(db, item, route.reason);
      // Someone on another chain (mainnet only: effectiveSuiRoute): the vault pays 1Click's deposit address.
      if (route.via === "cross-chain") return await payAcrossChains(route);
      // Regular naira pay goes through the naira provider, never as a vault payment to the saved "address".
      if (route.via === "naira") return await payNaira(route, "recurring" in payee ? payee.recurring : undefined);
      // Anyone else paid in naira is the owner's (lib/sui-route.ts "naira"): never a vault payment below.
      if (isNairaPayout(planned)) return waitForOwner(db, item, "naira", NAIRA_OWNER_ONLY);
      sui = route.via === "order" ? { recipient: route.to, order: { person: route.person, period: route.period } } : { recipient: route.to };
    }

    // The business pays the network fee, so they receive the full amount: send what they're owed plus
    // the fee 1Click's quote estimates for their network (its withdrawFee is "already accounted for in
    // the final amountOut", so the quote's amountIn buys both). NEAR payments in the treasury token
    // need no quote and carry no bridge fee.
    let q: Awaited<ReturnType<typeof quote>> | null = null;
    if (!sui && token.assetId !== treasury.assetId) {
      q = await quote(treasury, planned, item.amountUsd);
      // A price request can fail once (e.g. the first one after start-up): ask again before waiting.
      if (!q.ok) {
        await new Promise((r) => setTimeout(r, quote === quotePayout ? 2000 : 0));
        q = await quote(treasury, planned, item.amountUsd);
      }
      if (!q.ok) return stop({ kind: "transient", message: QUOTE_FAILED, definite: true, soon: true });
    }
    const networkFee = q?.ok ? BigInt(q.quote.withdrawFee) : 0n;
    const gross = amountOut + networkFee;
    const grossUsd = rescale(gross, token.decimals, USD_DECIMALS);
    const feeWords = networkFee > 0n ? ` With the network fee (${formatUsd(rescale(networkFee, token.decimals, USD_DECIMALS))}) it comes to ${formatUsd(grossUsd)}.` : "";

    // The owner's current limits apply at once, even before their wallet confirms a lower limit.
    // The wallet counts everything that leaves it, fee included.
    if (grossUsd > BigInt(rules.perPaymentCapUsd)) {
      return stop({ kind: "final", message: `This is more than your largest single payment (${formatUsd(BigInt(rules.perPaymentCapUsd))}).${feeWords} Raise the limit on the Limits page, or pay it in parts.` });
    }
    const usage = await account.status();
    if (usage.spentThisWeekUsd + grossUsd > BigInt(rules.weeklyCapUsd)) {
      return stop({ kind: "budget", message: "Your weekly limit is used up. I'll pay it when the limit refills.", until: usage.weekResetsAt });
    }

    // A NEAR account must be registered with the token before it can receive it; check before swapping anything.
    if (account.backend === "agent-api" && planned.token.chain === "near") {
      const ok = await canReceiveOnNear(planned.token.assetId, planned.address);
      if (ok === false) return stop({ kind: "payee", message: `${notRegisteredText(planned.address, planned.token.symbol)} I'll check again every day.` });
    }

    // A Stellar wallet must hold a USDC trustline before it can receive USDC.
    if (account.backend === "stellar" && planned.token.chain === "stellar" && !(await hasUsdcTrustline(planned.address))) {
      return stop({ kind: "payee", message: `${item.payeeName}'s Stellar wallet can't receive USDC yet. Ask them to add USDC to it (in Freighter: Manage assets, then add USDC by Circle). I'll check again every day.` });
    }

    // Taken for this try only if nothing else took it since (the owner's own payment above all). Sui: with a lease, so a
    // try cut short (the process stopped) is picked up again (reclaimStuckPays), never left "paying" for ever.
    const taken = await db.planItem.updateMany({ where: { id: item.id, ...AGENT_MAY_CHANGE }, data: { payStatus: "paying", ...(isSui ? { retryAt: payingLease(now) } : {}) } });
    if (taken.count === 0) return statusNow(db, item.id);
    const references: string[] = [];
    let amountSent = amountOut;
    const status = account.backend === "agent-api" ? await account.status() : null;

    // Already holding enough of their currency (e.g. an earlier exchange whose send was refused):
    // send it without exchanging again, so a retry never buys twice or spends the weekly limit twice.
    const alreadyHeld = token.assetId !== treasury.assetId && status !== null && (status.balances[token.assetId] ?? 0n) >= gross;
    if (q?.ok && !alreadyHeld) {
      // Different token: swap inside the account first, sized by the fresh quote (amount owed + network fee).
      amountSent = BigInt(q.quote.amountIn);
      needed = rescale(amountSent, treasury.decimals, USD_DECIMALS);
      await step("payment_exchanging", `Exchanging ${formatUsd(rescale(amountSent, treasury.decimals, USD_DECIMALS))} of ${treasury.symbol} on ${chainName(treasury.chain)} into ${token.symbol} on ${chainName(token.chain)} for ${item.payeeName}…`);
      const swap = await account.execute({ kind: "swap", asset: treasury.assetId, amount: amountSent, destinationAsset: token.assetId }, key("swap"));
      if (swap.status === "refused") return stop(problemFromRefusal(swap, status?.weekResetsAt ?? null));
      references.push(swap.correlationId);
      // "Only one money action runs per agent wallet at a time": wait for the swap before withdrawing.
      const o = await settle(account, swap.correlationId);
      if (o.state === "pending") return stop({ kind: "transient", message: "The currency exchange is still running.", definite: false });
      if (o.state !== "done") {
        return stop({ kind: "transient", message: "The currency exchange for this payment didn't complete. Nothing was sent to them, and I'll try again.", definite: true });
      }
      await step("payment_exchanged", `Exchange done. ${item.payeeName}'s ${token.symbol} on ${chainName(token.chain)} is ready to send.`);
    }

    await step(
      "payment_sending",
      `Sending ${formatUsd(item.amountUsd)} of ${token.symbol} to ${item.payeeName}'s wallet on ${chainName(token.chain)}${networkFee > 0n ? `, plus about ${formatUsd(rescale(networkFee, token.decimals, USD_DECIMALS))} network fee from your wallet so they get the full amount` : ""}…`,
    );

    // An exchange can land a hair under the quote: never ask the wallet for more than it holds.
    let withdrawAmount = gross;
    if (account.backend === "agent-api" && networkFee > 0n) {
      const held = (await account.status()).balances[token.assetId] ?? gross;
      if (held < gross && held >= amountOut) withdrawAmount = held;
    }
    needed = token.assetId === treasury.assetId ? rescale(withdrawAmount, token.decimals, USD_DECIMALS) : null;
    const withdraw = await account.execute(
      sui
        ? { kind: "withdraw", asset: token.assetId, amount: withdrawAmount, chain: token.chain, recipient: sui.recipient, memo: null, ...(sui.order ? { order: sui.order } : {}) }
        : { kind: "withdraw", asset: token.assetId, amount: withdrawAmount, chain: token.chain, recipient: planned.address, memo: planned.memo },
      key("withdraw"),
    );
    if (withdraw.status === "refused" && sui?.order && withdraw.refusal.code === "period_already_paid") return alreadyPaidForPeriod(db, account, item, sui.order);
    // The week or month ended between the route and the payment (a boundary): the owner pays it, like any past period.
    if (withdraw.status === "refused" && sui?.order && withdraw.refusal.code === "period_past") {
      return waitForOwner(db, item, "past", suiPastReason(item.payPeriod && /^\d{4}-\d{2}$/.test(item.payPeriod) ? "month" : "week"));
    }
    if (withdraw.status === "refused") return stop(problemFromRefusal(withdraw, status?.weekResetsAt ?? null));
    references.push(withdraw.correlationId);

    await db.planItem.update({
      where: { id: item.id },
      data: {
        payStatus: "sent",
        payReason: null,
        payCode: null,
        retryAt: null,
        neededUsd: null,
        sentAt: now,
        amountSent: amountSent.toString(),
        amountReceived: amountOut.toString(),
        networkFee: (withdrawAmount - amountOut).toString(),
        references: JSON.stringify(references),
      },
    });
    await db.auditEvent.create({
      data: {
        kind: "payment_sent",
        actor: "agent",
        message: `Sent ${item.payeeName} ${formatUsd(item.amountUsd)} (${item.forWhat}) in ${token.symbol} on ${chainName(token.chain)}.`,
        data: JSON.stringify({ itemId: item.id, references }),
      },
    });
    return "sent";
  } catch (e) {
    // Network or service trouble: the result is unclear, so the next try replays the same keys.
    return stop({ kind: "transient", message: `I couldn't finish this payment just now (${friendlyError(e)}) I'll try again shortly.`, definite: false });
  }
}

/**
 * Sui: the vault refused with EPeriodPaid (code 14). Nothing was sent. Its record only moves up, so this means THIS
 * week or month OR A LATER ONE was paid (this item's own earlier try would have come back as paid,
 * lib/agent-account/sui.ts). Only when Bursr has this period's payment for them (sent or delivered) is the item set
 * aside as done, like a twin for the same payday (lib/agent/engine.ts). Otherwise it goes to the owner, told which from
 * the wallet's record of the order: a later period paid first (owner_pay_order can still pay this one), or exactly this
 * period paid with no record in Bursr (check with the person, then mark it paid another way).
 */
async function alreadyPaidForPeriod(
  db: PrismaClient,
  account: AgentAccount,
  item: PlanItemView,
  order: { person: string; period: number },
): Promise<PlanItemView["payStatus"]> {
  const period = item.payPeriod && /^\d{4}-\d{2}$/.test(item.payPeriod) ? "month" : "week";
  const paid = item.payPeriod
    ? await db.planItem.findFirst({ where: { id: { not: item.id }, payeeId: item.payeeId, payPeriod: item.payPeriod, payStatus: { in: ["sent", "delivered"] } }, select: { id: true } })
    : null;
  if (!paid) {
    // Through 1Click, this week's payment went out and came back (refunded, or this item's own earlier try): the vault
    // counts that week as paid, so the agent can't pay it again. The owner can: "Pay it yourself" gets a fresh, checked
    // quote and pays it with owner_pay_order, which takes a marked period from the owner (lib/sui-owner.ts
    // pay_crosschain_owner; for naira, pay_naira_owner).
    // Through 1Click, only a proven refund counts (lib/sui-route.ts provenCrossRefund: REFUNDED, or INCOMPLETE_DEPOSIT with
    // what it sent back); FAILED, or a 1Click payment with no word of a refund, never does.
    const tried = item.payPeriod
      ? await db.planItem.findMany({
          where: { payeeId: item.payeeId, payPeriod: item.payPeriod, OR: [{ payStatus: "refunded" }, { id: item.id }] },
          select: { id: true, payStatus: true, references: true },
        })
      : [];
    const refsOf = (r: { references: string }) => JSON.parse(r.references) as string[];
    const crossBack = tried.some((r) => provenCrossRefund(refsOf(r)));
    const nairaBack = tried.some((r) => (r.payStatus === "refunded" || r.id === item.id) && refsOf(r).some((x) => x.startsWith(LINQ_REF)));
    const crossUnproven = !crossBack && tried.some((r) => refsOf(r).some((x) => x.startsWith(ONECLICK_REF)));
    if (crossUnproven) {
      return waitForOwner(
        db,
        item,
        "past",
        `This ${period}'s payment went to the exchange service, and it hasn't confirmed the money came back, so it isn't paid again. Check with the person, or mark it paid another way.`,
      );
    }
    if (crossBack || nairaBack) {
      // Through Linq the money comes back when their bank payout fails; through 1Click, when it couldn't deliver.
      const why = crossBack ? "the exchange service couldn't deliver it" : "their bank payout failed";
      return waitForOwner(db, item, "past", `The money for this ${period} came back because ${why}. The agent can't pay this ${period} again. Pay it yourself.`);
    }
    // Which: the wallet's own record of their order says whether exactly this period, or a later one, was paid.
    let last: number | null = null;
    try {
      const record = account.standingOrder ? await account.standingOrder(order.person) : null;
      last = record?.paid ? record.lastPeriod : null;
    } catch {
      /* unreadable: say it without guessing which */
    }
    if (last === order.period) {
      return waitForOwner(db, item, "past", `The wallet shows this ${period} already paid, but Bursr has no record of it. Check with the person, then mark it paid another way.`);
    }
    if (last !== null && last > order.period) {
      return waitForOwner(db, item, "past", `The agent can't pay this ${period} any more because a later ${period} was already paid. Pay it yourself.`);
    }
    return waitForOwner(
      db,
      item,
      "past",
      `The agent can't pay this ${period}: the wallet shows this ${period} or a later one already paid. Check with the person, then pay it yourself or mark it paid another way.`,
    );
  }
  const reason = `Already paid for that ${period}.`;
  await db.planItem.update({ where: { id: item.id }, data: { placement: "held", reason, payStatus: "planned", payReason: null, payCode: null, retryAt: null, neededUsd: null } });
  await db.auditEvent.create({
    data: {
      kind: "payment_skipped",
      actor: "agent",
      message: `${item.payeeName} was already paid for that ${period} (${item.forWhat}), so I didn't pay again.`,
      data: JSON.stringify({ itemId: item.id }),
    },
  });
  return "planned";
}

/** Pays every item of an approved plan that has not been paid yet, one at a time. */
export async function payApprovedPlan(db: PrismaClient, account: AgentAccount, planId: string, quote: typeof quotePayout = quotePayout) {
  const plan = await getPlan(db, planId);
  if (!plan || plan.status === "draft") throw new Error("Only an approved plan can be paid.");
  const results: Record<string, string> = {};
  for (const item of plan.items) {
    if (item.placement !== "in" || item.payStatus !== "planned") continue;
    results[item.id] = await payItem(db, account, item, quote);
  }
  return results;
}

/**
 * Live mode: asks the account how each sent payment ended and records the
 * delivered amount and the payee-side transaction for the statement.
 */
export async function refreshLivePayments(db: PrismaClient, account: AgentAccount, now = new Date()) {
  const sent = await db.planItem.findMany({ where: { payStatus: "sent" } });
  for (const i of sent) {
    // A naira payout Linq hasn't confirmed (LINQ_UNCLEAR) is asked about again hourly, not on every run.
    if (i.payCode === LINQ_UNCLEAR && i.retryAt && i.retryAt > now) continue;
    try {
      await refreshOne(db, account, i, now);
    } catch (e) {
      // One status that can't be read (a 404, a timeout) leaves that payment "sent" for the next check; the rest go on.
      console.error(`[bursar] couldn't check payment ${i.id}:`, e instanceof Error ? e.message : String(e));
    }
  }
  await closeFinishedPlans(db);
}

/** Where one sent payment stands now, recorded on it (refreshLivePayments). Throws when the account can't be read. */
async function refreshOne(db: PrismaClient, account: AgentAccount, i: Awaited<ReturnType<PrismaClient["planItem"]["findMany"]>>[number], now = new Date()) {
  const refs = JSON.parse(i.references) as string[];
  const ids = refs.filter((r) => !r.startsWith("sim_") && !r.startsWith(TX_REF) && !r.startsWith(TX_URL_REF) && !r.startsWith(REFUND_REF));
  const last = ids.at(-1);
  if (!last) return;
  let o: Outcome;
  if (last.startsWith(ONECLICK_REF) || last.startsWith(LINQ_REF)) {
    // Through 1Click (Sui, other chains) or Linq (Sui, naira to a bank): the vault's payment to the deposit address
    // first (if it failed, nothing was sent), then the delivery.
    const vaultPaid = ids.length > 1 ? await account.outcome(ids[ids.length - 2]) : null;
    if (vaultPaid?.state === "pending") return;
    o = vaultPaid && vaultPaid.state !== "done" ? vaultPaid : await account.outcome(last);
    // Linq says the bank payout failed or timed out, but the vault's payment to it went out and no refund has been
    // seen: never "failed" or "refunded" (either would let it be paid again). Held, asked again hourly (LINQ_UNCLEAR).
    if (last.startsWith(LINQ_REF) && o !== vaultPaid && (o.state === "failed" || o.state === "refunded")) {
      await markLinqUnclear(db, i, last.slice(LINQ_REF.length), o.reason ?? o.state, now);
      return;
    }
    // Spec §5: a delivery that doesn't match the saved details freezes the agent and tells the owner.
    const payout = JSON.parse(i.payout) as Payout;
    if (last.startsWith(ONECLICK_REF) && o.deliveredTo && !(sameAddressOn(payout.token.chain, o.deliveredTo.recipient, payout.address) && o.deliveredTo.asset === payout.token.assetId)) {
      await stopForDeliveryMismatch(db, account, i, refs, o);
      return;
    }
  } else {
    o = await account.outcome(last);
  }
  if (o.state === "pending") return;
  const next = o.state === "done" ? "delivered" : o.state === "refunded" ? "refunded" : "failed";
  // What actually arrived settles the real network fee; if the estimate was low, say so plainly.
  let payReason = o.state === "done" ? null : (o.reason ?? null);
  let networkFee = i.networkFee;
  if (o.state === "done" && o.amountOut !== undefined && i.networkFee !== null) {
    const token = (JSON.parse(i.payout) as Payout).token;
    const owed = amountOutFor(BigInt(i.amountUsd), token);
    const withdrawn = BigInt(i.amountReceived ?? owed.toString()) + BigInt(i.networkFee);
    networkFee = (withdrawn - o.amountOut).toString();
    if (o.amountOut < owed) {
      const got = formatUsd(rescale(o.amountOut, token.decimals, USD_DECIMALS));
      payReason = `They received ${got} of ${formatUsd(BigInt(i.amountUsd))}: the network fee was a little higher than estimated.`;
    }
  }
  // A naira payout that came back: Bursr's fee on it becomes credit on the next payout (once).
  if (next === "refunded" && last.startsWith(LINQ_REF) && (await creditSuiPayoutFee(db, i))) payReason = `${payReason ?? ""} ${FEE_CREDITED}`.trim();
  // Through 1Click, what it says it sent back is kept as the proof a re-pay of this week needs (lib/sui-route.ts
  // provenCrossRefund). Only REFUNDED, or INCOMPLETE_DEPOSIT with an amount sent back: FAILED never is.
  const chain = (JSON.parse(i.payout) as Payout | null)?.token.chain;
  const proof = next === "refunded" && last.startsWith(ONECLICK_REF) && o.refund ? [refundRef(o.refund.status, o.refund.amount)] : [];
  await db.planItem.update({
    where: { id: i.id },
    data: {
      payStatus: next,
      payReason,
      ...(i.payCode === LINQ_UNCLEAR ? { payCode: null, retryAt: null } : {}),
      networkFee,
      amountReceived: o.amountOut !== undefined ? o.amountOut.toString() : i.amountReceived,
      references: JSON.stringify([...withTxRefs(refs, o, chain), ...proof]),
    },
  });
}

/**
 * The payee-side transaction as references: `tx:<hash>`, and its explorer link `txurl:<url>` when 1Click gave one that
 * is https on that chain's own explorer (lib/chains.ts CHAIN_EXPLORERS): never an arbitrary host.
 */
const TX_REF = "tx:";
export const TX_URL_REF = "txurl:";
function withTxRefs(refs: string[], o: Pick<Outcome, "txHash" | "txUrl">, chain: string | undefined): string[] {
  if (!o.txHash) return refs;
  const url = chain ? explorerLink(o.txUrl, chain) : null;
  return [...refs, `${TX_REF}${o.txHash}`, ...(url ? [`${TX_URL_REF}${url}`] : [])];
}

/** PlanItem.payCode of a payment 1Click delivered somewhere other than the saved details (lib/agent/engine.ts says it its own way). */
export const DELIVERY_MISMATCH = "delivery_mismatch";

/**
 * Spec §5, "A delivery doesn't match the saved details": the agent freezes the wallet (vault::freeze_payments; only the
 * owner can unfreeze), Bursr's own rules are paused too (so nothing more is tried even if the wallet couldn't be
 * reached), the payment is marked failed and never retried, and the owner is told plainly.
 */
async function stopForDeliveryMismatch(
  db: PrismaClient,
  account: AgentAccount,
  item: { id: string; payeeName: string; forWhat: string; payout: string },
  refs: string[],
  o: Outcome,
): Promise<void> {
  await db.planItem.update({
    where: { id: item.id },
    data: {
      payStatus: "failed",
      payCode: DELIVERY_MISMATCH,
      payReason: `The exchange service sent this to different details than the ones saved for ${item.payeeName}. I paused all payments.`,
      retryAt: null,
      references: JSON.stringify(withTxRefs(refs, o, (JSON.parse(item.payout) as Payout | null)?.token.chain)),
    },
  });
  let walletFrozen = false;
  if (account.freezePayments) {
    try {
      await account.freezePayments();
      walletFrozen = true;
    } catch (e) {
      // Paused already (the owner, or an earlier stop): nothing more to do on the wallet.
      if (e instanceof AlreadyPausedError) walletFrozen = true;
      else console.error("[bursar] the agent couldn't pause the wallet:", e instanceof Error ? e.message : String(e));
    }
  }
  const business = await getBusiness(db);
  if (business && !business.rules.frozen) {
    await db.business.update({ where: { id: "main" }, data: { rules: JSON.stringify({ ...business.rules, frozen: true }) } });
  }
  // The wallet is paused now: its signed record says so too, so the owner isn't asked to confirm a pause.
  const record = walletFrozen ? await getAccountRecord(db) : null;
  if (record && !record.policy.frozen) {
    await db.agentAccount.update({ where: { id: "main" }, data: { policy: JSON.stringify({ ...record.policy, frozen: true }) } });
  }
  await db.auditEvent.create({
    data: {
      kind: "account_frozen",
      actor: "agent",
      message:
        `I paused all payments: the payment to ${item.payeeName} (${item.forWhat}) went to different details than the ones you saved for them. ` +
        (walletFrozen ? "" : "I couldn't pause your Bursr wallet itself just now, but I won't pay anyone. ") +
        `Check ${item.payeeName}'s details, then turn payments back on on the Limits page.`,
      data: JSON.stringify({ itemId: item.id, deliveredTo: o.deliveredTo ?? null }),
    },
  });
}

export async function closeFinishedPlans(db: PrismaClient) {
  const open = await db.plan.findMany({ where: { status: "approved" }, include: { items: true } });
  for (const p of open) {
    const done = p.items.filter((i) => i.placement === "in").every((i) => ["delivered", "failed", "refunded"].includes(i.payStatus));
    if (done) await db.plan.update({ where: { id: p.id }, data: { status: "done" } });
  }
}

/**
 * Practice mode: simulated payments move from "sent" to "delivered" after the
 * quote's time estimate (at least a few seconds), so the page shows the same
 * progression a live payment has. Live mode reads the real status (M4).
 */
export async function advanceSimulatedPayments(db: PrismaClient, now = new Date()) {
  const sent = await db.planItem.findMany({ where: { payStatus: "sent" } });
  for (const i of sent) {
    const refs = JSON.parse(i.references) as string[];
    if (!refs.every((r) => r.startsWith("sim_"))) continue;
    const est = i.quote ? Math.min((JSON.parse(i.quote) as { timeEstimateSec: number }).timeEstimateSec * 1000, 30_000) : 15_000;
    if (i.sentAt && now.getTime() - i.sentAt.getTime() >= Math.max(est, MIN_SIM_DELIVERY_MS)) {
      await db.planItem.update({ where: { id: i.id }, data: { payStatus: "delivered" } });
    }
  }
  await closeFinishedPlans(db);
}


/** Brings payment statuses up to date: simulated progress in practice mode, the account's real status in live mode. */
export async function refreshPayments(db: PrismaClient) {
  if (readEnv().BURSAR_MODE === "dry-run") return advanceSimulatedPayments(db);
  const pending = await db.planItem.count({ where: { payStatus: "sent" } });
  if (pending === 0) return;
  try {
    await refreshLivePayments(db, await agentAccount(db));
  } catch {
    // The page still renders with the last known status; the next visit tries again.
  }
}
