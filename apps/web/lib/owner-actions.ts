import { isLiveBackend } from "./agent-account/types";
import type { Policy } from "@near-intents-agent-api/sdk";
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { memoAllowed, NO_MEMO_ON_SUI, normaliseAddress, PayoutSchema, PriceItemSchema, RulesSchema, type Payee, type Payout, type PriceItem, type Rules } from "./domain";
import { isNairaPayout } from "./naira-payee";
import { formatNaira, nairaPayProblem, nairaQuote, nairaToUsdMicros, paysInNaira, suiNairaRate } from "./naira-pay";
import { addressProblem } from "./address";
import type { PrismaClient } from "./generated/prisma/client";
import { isOwnerSession, type OwnerSession } from "./owner";
import { formatUsd, rescale, USD_DECIMALS } from "./money";
import { buildPolicy } from "./policy";
import { MIN_FEE_USD } from "./plan";
import { ownerHome } from "./home";
import { dueKeyTaken, handledDueKeys } from "./plans";
import { paySwitchDates, paySwitchMessage } from "./pay-switch";
import { addDays, localDay, mayPayOn, paidDatesByPayee, paydayOnOrAfter, payPeriodOf } from "./schedule";
import { getAccountRecord, getBusiness, getPayee, listPayees } from "./store";
import { isSuiBackend, maybeSignedSuiState, signedSuiState, suiStateChanges, suiStateNow } from "./sui-state";
import { suiTzShifted } from "./sui-vault";
import { isSuiOwnerCode, isSuiOwnerPayingCode, SUI_OWNER_OUTSIDE, SUI_OWNER_SKIPPED, suiOwnerCode } from "./sui-route";
import type { AgentAccount } from "./agent-account/types";
import { keptNairaQuote, LINQ_UNCLEAR, withSuiFeeDestination } from "./sui-naira";
import { bursrOwnSuiAddressProblem } from "./sui-practice";

// Everything that changes the owner's rules or payees. Each function needs an
// OwnerSession (lib/owner.ts), and the session must belong to the business's
// owner. The agent side of Bursr has no way to call these (see
// lib/boundaries.test.ts), and in live mode nothing here takes effect on the
// account until the owner signs the new policy with their wallet.

export class NotOwnerError extends Error {
  constructor(message = "Only the owner can do this.") {
    super(message);
    this.name = "NotOwnerError";
  }
}

async function assertOwner(db: PrismaClient, owner: OwnerSession) {
  if (!isOwnerSession(owner)) throw new NotOwnerError();
  const business = await getBusiness(db);
  if (!business) throw new Error("Set up the business first.");
  if (business.ownerAccountId !== owner.accountId) throw new NotOwnerError();
  return business;
}

async function audit(db: PrismaClient, owner: OwnerSession, kind: string, message: string, data?: unknown) {
  await db.auditEvent.create({
    data: { kind, actor: owner.accountId, message, data: data === undefined ? null : JSON.stringify(data) },
  });
}

/** The policy the owner's current rules and payees call for. */
export async function desiredPolicy(db: PrismaClient): Promise<Policy | null> {
  const business = await getBusiness(db);
  if (!business) return null;
  const payees = await listPayees(db);
  // Sui, once someone is paid in naira: Bursr's earnings address goes on the wallet's approved list (lib/sui-naira.ts).
  return withSuiFeeDestination(buildPolicy(business.rules, payees, await ownerHome(business.rules, business.ownerAccountId)), business.rules, payees);
}

/** Live mode: true when rules or payees changed since the owner last signed (Sui: standing orders and the time zone too). */
export async function policyNeedsSigning(db: PrismaClient, rate: () => Promise<bigint> = () => suiNairaRate(db)): Promise<boolean> {
  const [want, have] = await Promise.all([desiredPolicy(db), getAccountRecord(db)]);
  if (!want || !have) return false;
  if (!isDeepStrictEqual(want, have.policy)) return true;
  if (!isSuiBackend(have.backend)) return false;
  const business = (await getBusiness(db))!;
  const names = { person: (id: string) => id, address: (a: string) => a };
  // Naira pay with no signed ceiling needs today's rate; without one there is certainly something to confirm, and the
  // screens that ask (onboarding, welcome, spending rules) must never break over it.
  const now = await suiStateNow(db, business.rules, await listPayees(db), new Date(), rate).catch(() => null);
  if (!now) return true;
  // People whose naira pay waits for a proper rate aren't something to confirm yet (they keep their signed order).
  return suiStateChanges({ policy: want, state: now.state }, { policy: have.policy, state: await signedSuiState(db) }, await maybeSignedSuiState(db), names).lines.length > 0;
}

/**
 * Dry-run only: the demo owner's change is applied to the simulated account at
 * once. Live mode never calls this; the signed policy comes back from the
 * Agent API (lib/agent-account/owner-intents.ts).
 */
async function applyToSimulatedAccount(db: PrismaClient) {
  const account = await getAccountRecord(db);
  const policy = await desiredPolicy(db);
  if (!account || account.backend !== "simulated" || !policy) return;
  if (isDeepStrictEqual(policy, account.policy)) return;
  await db.agentAccount.update({
    where: { id: "main" },
    data: { policy: JSON.stringify(policy), policyRevision: { increment: 1 }, signedAt: new Date() },
  });
}

export interface SetupInput {
  name: string;
  rules: Rules;
  /** Dry-run only: demo funds placed in the simulated account, per asset id. */
  demoBalances?: Record<string, bigint>;
}

/** First run: the signed-in owner becomes the owner of this business. */
export async function setupBusiness(db: PrismaClient, owner: OwnerSession, input: SetupInput) {
  if (!isOwnerSession(owner)) throw new NotOwnerError();
  const rules = RulesSchema.parse(input.rules);
  const existing = await getBusiness(db);
  if (existing && existing.ownerAccountId !== owner.accountId) throw new NotOwnerError("This business already has an owner.");
  await db.business.upsert({
    where: { id: "main" },
    create: { name: input.name, ownerAccountId: owner.accountId, rules: JSON.stringify(rules) },
    update: { name: input.name, rules: JSON.stringify(rules) },
  });
  if (owner.demo) {
    const policy = buildPolicy(rules, await listPayees(db), await ownerHome(rules, owner.accountId));
    const balances = Object.fromEntries(Object.entries(input.demoBalances ?? {}).map(([k, v]) => [k, v.toString()]));
    await db.agentAccount.upsert({
      where: { id: "main" },
      create: { backend: "simulated", agentId: "dry-run", policy: JSON.stringify(policy), simBalances: JSON.stringify(balances) },
      update: {},
    });
  }
  await audit(db, owner, "business_setup", `Welcome to Bursr, ${input.name}`, rules);
}

export async function updateRules(db: PrismaClient, owner: OwnerSession, rules: Rules) {
  await assertOwner(db, owner);
  const parsed = RulesSchema.parse(rules);
  await db.business.update({ where: { id: "main" }, data: { rules: JSON.stringify(parsed) } });
  await audit(db, owner, "rules_changed", "You updated your spending rules", parsed);
  await applyToSimulatedAccount(db);
}

export async function setFrozen(db: PrismaClient, owner: OwnerSession, frozen: boolean) {
  const business = await assertOwner(db, owner);
  await updateRules(db, owner, { ...business.rules, frozen });
  await audit(db, owner, frozen ? "account_frozen" : "account_unfrozen", frozen ? "You paused all payments" : "You turned payments back on");
}

export interface PayeeInput {
  name: string;
  category: Payee["category"];
  payout: Payout;
  prices: PriceItem[];
  recurring: Payee["recurring"];
  oneTime?: boolean;
}

function cleanPayout(rules: Rules, payout: Payout): Payout {
  const p = PayoutSchema.parse(payout);
  if (!rules.payoutTokens.some((t) => t.assetId === p.token.assetId) && !isNairaPayout(p)) {
    throw new Error(`${p.token.symbol} on ${p.token.chain} is not one of the tokens the rules allow.`);
  }
  const problem = addressProblem(p.token.chain, p.address) ?? bursrOwnSuiAddressProblem(p.token.chain, p.address);
  if (problem) throw new Error(problem);
  if (p.memo?.trim() && !isNairaPayout(p) && !memoAllowed(rules.treasury)) throw new Error(NO_MEMO_ON_SUI);
  return { ...p, address: normaliseAddress(p.address), memo: p.memo?.trim() || null };
}

/**
 * Pay fixed in naira (Sui edition, lib/naira-pay.ts): checked both ways round, and its dollar figure worked out at
 * today's rate (an estimate for totals: each payday is priced at that day's rate). `before`: their pay as it was; if
 * the naira didn't change, its dollar figure stays as it was.
 */
async function withNairaPay(db: PrismaClient, rules: Rules, payout: Payout, recurring: Payee["recurring"], before?: Payee["recurring"]): Promise<Payee["recurring"]> {
  // An older record of someone paid in naira with dollar pay: an edit that leaves the pay as it is (name, prices) keeps
  // it working. Only setting or changing the pay asks for it in naira.
  const samePay = before !== undefined && before !== null && recurring !== null && !before.amountNgn && !recurring.amountNgn &&
    before.amountUsd === recurring.amountUsd && before.every === recurring.every && before.day === recurring.day;
  if (samePay) return recurring;
  const problem = nairaPayProblem(rules, payout, recurring);
  if (problem) throw new Error(problem);
  if (!recurring?.amountNgn) return recurring;
  if (before?.amountNgn === recurring.amountNgn) return { ...recurring, amountUsd: before.amountUsd };
  return { ...recurring, amountUsd: nairaToUsdMicros(BigInt(recurring.amountNgn), await suiNairaRate(db)).toString() };
}

/** The agent's wallet holds at most 256 payout addresses ("The list holds up to 256 entries": Agent API policies-and-limits). */
export const MAX_ADDRESSES = 256;

/** How many different payout addresses the wallet's list would hold with these people added (shared addresses count once). */
export async function addressesWith(db: PrismaClient, rules: Rules, extra: Payout[]): Promise<number> {
  const payees = await listPayees(db);
  const added = extra.map((payout, i) => ({ ...payees[0], id: `new-${i}`, payout }) as Payee);
  return buildPolicy(rules, [...payees, ...added], await ownerHome(rules, (await getBusiness(db))?.ownerAccountId)).destinations.list.length;
}

function tooManyText(count: number) {
  return `Your agent's wallet can hold up to ${MAX_ADDRESSES} different payout addresses, and this would make ${count}. Remove people you no longer pay first.`;
}

export async function addPayee(db: PrismaClient, owner: OwnerSession, input: PayeeInput): Promise<string> {
  if (input.oneTime && input.recurring) throw new Error("A one-time person has no regular pay. Choose one-time or a schedule.");
  const business = await assertOwner(db, owner);
  const payout = cleanPayout(business.rules, input.payout);
  const recurring = await withNairaPay(db, business.rules, payout, input.recurring);
  const count = await addressesWith(db, business.rules, [payout]);
  if (count > MAX_ADDRESSES) throw new Error(tooManyText(count));
  const row = await db.payee.create({
    data: {
      name: input.name.trim(),
      category: input.category,
      payout: JSON.stringify(payout),
      prices: JSON.stringify(input.prices.map((p) => PriceItemSchema.parse(p))),
      recurring: JSON.stringify(recurring),
      oneTime: input.oneTime ?? false,
    },
  });
  await audit(db, owner, "payee_added", `You added ${input.name}`, { id: row.id, payout });
  await applyToSimulatedAccount(db);
  return row.id;
}

/** A list checked row by row (e.g. a spreadsheet): all are added, or none if any row has a problem. */
export async function addPayees(db: PrismaClient, owner: OwnerSession, inputs: PayeeInput[]): Promise<string[]> {
  const business = await assertOwner(db, owner);
  if (inputs.length === 0) throw new Error("There's nobody to add.");
  const clean: PayeeInput[] = [];
  for (const input of inputs) {
    const payout = cleanPayout(business.rules, input.payout);
    clean.push({ ...input, name: input.name.trim(), payout, recurring: await withNairaPay(db, business.rules, payout, input.recurring) });
  }
  const count = await addressesWith(db, business.rules, clean.map((c) => c.payout));
  if (count > MAX_ADDRESSES) throw new Error(tooManyText(count));
  const ids: string[] = [];
  await db.$transaction(async (tx) => {
    for (const c of clean) {
      const row = await tx.payee.create({
        data: {
          name: c.name,
          category: c.category,
          payout: JSON.stringify(c.payout),
          prices: JSON.stringify(c.prices.map((p) => PriceItemSchema.parse(p))),
          recurring: JSON.stringify(c.recurring),
          oneTime: c.oneTime ?? false,
        },
      });
      ids.push(row.id);
    }
  });
  await audit(db, owner, "payees_added", `You added ${ids.length} people at once`, { ids });
  await applyToSimulatedAccount(db);
  return ids;
}

/**
 * Name, category, prices and recurring pay. Does not touch payout details.
 * Returns the plain-English last/next pay dates (lib/pay-switch.ts) when the
 * edit switches someone between weekly and monthly pay; null otherwise.
 */
export async function updatePayeeDetails(
  db: PrismaClient,
  owner: OwnerSession,
  id: string,
  input: Omit<PayeeInput, "payout">,
  now = new Date(),
): Promise<string | null> {
  if (input.oneTime && input.recurring) throw new Error("A one-time person has no regular pay. Choose one-time or a schedule.");
  const business = await assertOwner(db, owner);
  const existing = await getPayee(db, id);
  if (existing) input = { ...input, recurring: await withNairaPay(db, business.rules, existing.payout, input.recurring, existing.recurring) };
  // Pay fixed in naira (Sui): waiting pay is priced again only when the naira changed, at today's rate.
  const naira = existing && input.recurring && paysInNaira(business.rules, { payout: existing.payout, recurring: input.recurring }) ? BigInt(input.recurring.amountNgn!) : null;
  const nairaChanged = naira !== null && existing?.recurring?.amountNgn !== input.recurring?.amountNgn;
  const nairaRate = nairaChanged ? await suiNairaRate(db) : null;
  await db.payee.update({
    where: { id },
    data: {
      name: input.name.trim(),
      category: input.category,
      prices: JSON.stringify(input.prices.map((p) => PriceItemSchema.parse(p))),
      recurring: JSON.stringify(input.recurring),
      oneTime: input.oneTime ?? (input.recurring ? false : (existing?.oneTime ?? false)),
    },
  });
  await audit(db, owner, "payee_updated", `You updated ${input.name}'s details`, { id });

  // Regular pay that is due but not sent yet follows the new amount (or goes, if the regular pay was removed).
  // A try with an unclear result (network trouble) keeps its amount, so its replay can never pay twice.
  const unsent = await db.planItem.findMany({
    where: { payeeId: id, kind: "wages", placement: "in", payStatus: { in: ["planned", "waiting"] }, OR: [{ payCode: null }, { NOT: { payCode: "transient" } }], plan: { status: { in: ["draft", "approved"] } } },
  });
  for (const item of unsent) {
    if (!input.recurring) {
      await db.planItem.update({ where: { id: item.id }, data: { placement: "removed", reason: "You removed their regular pay." } });
    } else if (naira !== null && !nairaChanged) {
      // The same naira: its price stays the one it was planned at; only the name follows.
      if (item.payeeName !== input.name.trim()) await db.planItem.update({ where: { id: item.id }, data: { payeeName: input.name.trim() } });
    } else if (naira !== null && nairaRate !== null) {
      const quote = nairaQuote(naira, nairaRate, business.rules.treasury.decimals, now);
      const amountUsd = rescale(BigInt(quote.amountIn), business.rules.treasury.decimals, USD_DECIMALS);
      // Its key stays, and so do the naira orders saved under it: an order for the old naira is never paid, and the key
      // moves on only after the wallet says it is unused (lib/pay.ts payNaira, lib/sui-owner.ts moveOwnerKey).
      const slots = JSON.parse(keptNairaQuote(item.quote, { keepOrders: true, keepNaira: false }) ?? "{}") as Record<string, unknown>;
      await db.planItem.update({
        where: { id: item.id },
        data: { amountUsd: amountUsd.toString(), payeeName: input.name.trim(), quote: JSON.stringify({ ...quote, ...slots }), neededUsd: null, quoteError: null, retryAt: null },
      });
      await audit(db, owner, "plan_item_updated", `${input.name}'s waiting ${item.forWhat.toLowerCase()} is now ${formatNaira(naira)} (${formatUsd(amountUsd)} at today's rate)`, { itemId: item.id });
    } else if (item.amountUsd !== input.recurring.amountUsd || item.payeeName !== input.name.trim()) {
      await db.planItem.update({
        where: { id: item.id },
        data: {
          amountUsd: input.recurring.amountUsd,
          payeeName: input.name.trim(),
          quote: null, neededUsd: null,
          quoteError: null,
          retryAt: null,
          // New request bodies get new idempotency keys (nothing was sent under the old ones).
          attempts: { increment: 1 },
        },
      });
      await audit(db, owner, "plan_item_updated", `${input.name}'s waiting ${item.forWhat.toLowerCase()} is now ${formatUsd(BigInt(input.recurring.amountUsd))}`, { itemId: item.id });
    }
    await recomputeFee(db, item.planId);
  }

  let switchMessage: string | null = null;
  if (existing && existing.recurring && input.recurring && existing.recurring.every !== input.recurring.every) {
    const addedOn = localDay(new Date(existing.addedAt), business.rules.timeZone);
    const today = localDay(now, business.rules.timeZone);
    const paid = paidDatesByPayee(await handledDueKeys(db)).get(id);
    const dates = paySwitchDates(existing.recurring, input.recurring, business.rules, addedOn, today, paid);
    if (dates) switchMessage = paySwitchMessage(input.name.trim(), existing.recurring, input.recurring, dates);
  }
  return switchMessage;
}

/** Changing where a payee is paid starts a 48-hour hold on that payee. */
export async function changePayout(db: PrismaClient, owner: OwnerSession, id: string, payout: Payout, now = new Date(), opts: { account?: AgentAccount } = {}) {
  const business = await assertOwner(db, owner);
  const clean = cleanPayout(business.rules, payout);
  const before = await db.payee.findUniqueOrThrow({ where: { id } });
  // Pay fixed in naira is only for people paid in naira: moving them off naira keeps their pay's dollar figure (the
  // owner confirms that new standing order before the agent pays it). Older dollar pay moving onto naira keeps working.
  const pay = (JSON.parse(before.recurring) as Payee["recurring"]) ?? null;
  if (pay?.amountNgn && !isNairaPayout(clean)) {
    const { amountNgn: _ngn, ...dollars } = pay;
    void _ngn;
    await db.payee.update({ where: { id }, data: { recurring: JSON.stringify(dollars) } });
  }
  // The 48-hour hold guards against a fake "our details changed" message about someone you've paid before.
  // For someone who has never been paid there is nothing to divert, so their change applies at once.
  const paidBefore = Boolean(before.trustedAt) && (await db.planItem.count({ where: { payeeId: id, payStatus: "delivered" } })) > 0;
  await db.payee.update({ where: { id }, data: { payout: JSON.stringify(clean), payoutChangedAt: paidBefore ? now : null } });
  if (!paidBefore) {
    // Their payments not sent yet go to the new address.
    // Their key doesn't move here, so the naira orders saved under it stay (lib/sui-naira.ts: an order for the old bank
    // is never paid, and the key moves on only after the wallet says it is unused); so does the naira they're owed.
    const unsent = await db.planItem.findMany({ where: { payeeId: id, placement: "in", payStatus: { in: ["planned", "waiting"] } }, select: { id: true, quote: true } });
    for (const u of unsent) {
      await db.planItem.updateMany({
        where: { id: u.id, payStatus: { in: ["planned", "waiting"] } },
        data: { payout: JSON.stringify(clean), quote: keptNairaQuote(u.quote, { keepOrders: true, keepNaira: isNairaPayout(clean) }), neededUsd: null, quoteError: null },
      });
    }
    // A payment that failed is tried again at the new address: changing where they're paid is the owner's fix.
    // New request bodies get new idempotency keys (nothing went out under the old ones). Never one delivered to the
    // wrong details (lib/pay.ts DELIVERY_MISMATCH): that money left, and the owner handles it.
    const failed = await db.planItem.findMany({
      where: { payeeId: id, placement: "in", payStatus: { in: ["failed", "refunded"] }, OR: [{ payCode: null }, { NOT: { payCode: "delivery_mismatch" } }] },
    });
    const reset = await notPaidAfterAll(db, failed, now, opts);
    for (const f of reset) {
      // A new key (the wallet was just asked about the old one): its old orders go, the naira they're owed stays.
      await db.planItem.updateMany({
        where: { id: f.id, payStatus: { in: ["failed", "refunded"] } },
        data: {
          payout: JSON.stringify(clean),
          payStatus: "planned",
          payReason: null,
          payCode: null,
          retryAt: null,
          attempts: { increment: 1 },
          quote: keptNairaQuote(f.quote, { keepOrders: false, keepNaira: isNairaPayout(clean) }),
          neededUsd: null,
          quoteError: null,
        },
      });
    }
    const reopened = [...new Set(failed.map((f) => f.planId))];
    if (reopened.length) await db.plan.updateMany({ where: { id: { in: reopened }, status: "done" }, data: { status: "approved" } });
    // Live: the new address isn't payable until the owner's wallet confirms it, so the agent waits for that
    // (confirming trusts them again: lib/trust.ts) instead of being refused by the account.
    if (isLiveBackend((await getAccountRecord(db))?.backend)) await db.payee.update({ where: { id }, data: { trustedAt: null } });
  }
  await audit(
    db,
    owner,
    "payout_changed",
    paidBefore
      ? `You changed where ${before.name} gets paid. Payments to them are on a 48-hour safety hold.`
      : `You changed where ${before.name} gets paid (${clean.token.symbol} on ${clean.token.chain}).`,
    { id, before: JSON.parse(before.payout), after: clean },
  );
  await applyToSimulatedAccount(db);
  return { hold: paidBefore };
}

/**
 * Sui: of these failed (or refunded) payments, the ones that may be moved to a new key. A failed one's CURRENT key is
 * asked of the vault first (an unclear try may have gone through after all): used, it is marked sent (lib/pay.ts
 * settleLandedTry); unreadable, it stays failed, to be tried again by the owner later. A refunded one's money came
 * back, so it may be. Other editions: all of them, as before. `account` is for tests.
 */
async function notPaidAfterAll<T extends { id: string; payStatus: string; payeeName: string; forWhat: string; amountUsd: string; payout: string }>(
  db: PrismaClient,
  items: T[],
  now: Date,
  opts: { account?: AgentAccount },
): Promise<T[]> {
  // Only a set-up vault ("sui", not "sui-pending") can have paid anything.
  if (!items.some((i) => i.payStatus === "failed") || (await getAccountRecord(db))?.backend !== "sui") return items;
  // Loaded here: lib/pay.ts and the account reach back into this file through lib/plans.ts and lib/store.ts.
  const [{ settleLandedTry }, { agentAccount }] = await Promise.all([import("./pay"), import("./agent-account")]);
  const account = opts.account ?? (await agentAccount(db));
  const out: T[] = [];
  for (const i of items) {
    if (i.payStatus !== "failed") {
      out.push(i);
      continue;
    }
    const words = { id: i.id, payeeName: i.payeeName, forWhat: i.forWhat, amountUsd: BigInt(i.amountUsd), payout: PayoutSchema.nullable().parse(JSON.parse(i.payout)) };
    const landed = await settleLandedTry(db, account, words, now, { always: true });
    if (landed === null) out.push(i);
  }
  return out;
}

/**
 * Try a payment that didn't go through again, optionally with a new amount, to the person's current details.
 * Sui: a payment handed to the owner isn't released here; and before moving to a new key, the vault is asked whether
 * the current one was used (an unclear last try that went through), so it is never paid twice. `account` is for tests.
 */
export async function retryPayment(db: PrismaClient, owner: OwnerSession, itemId: string, amountUsd?: bigint, opts: { account?: AgentAccount } = {}) {
  const business = await assertOwner(db, owner);
  const item = await db.planItem.findUnique({ where: { id: itemId }, include: { plan: true } });
  if (!item || item.placement !== "in" || !["failed", "refunded", "waiting"].includes(item.payStatus)) throw new Error("This payment can't be tried again.");
  if (isSuiOwnerCode(item.payCode)) throw new Error("Use 'Pay it yourself' for this one.");
  // Delivered to details other than the saved ones (lib/pay.ts DELIVERY_MISMATCH): never tried again.
  if (item.payCode === "delivery_mismatch") throw new Error("This payment went to different details than the ones you saved, so it can't be tried again. Check this person's details, then add a new payment.");
  if (amountUsd !== undefined && amountUsd <= 0n) throw new Error("The amount must be more than zero.");
  // Sui: someone paid in naira is owed naira, so a new dollar amount would be a guess at their pay.
  if (amountUsd !== undefined && business.rules.treasury.chain === "sui" && isNairaPayout(PayoutSchema.nullable().parse(JSON.parse(item.payout)))) {
    throw new Error("They're paid in naira, so a new amount in dollars can't be used here. Change their naira pay instead.");
  }
  // Only a set-up vault ("sui", not "sui-pending") can have paid anything.
  if (item.payStatus !== "refunded" && (await getAccountRecord(db))?.backend === "sui") {
    // Loaded here: lib/pay.ts and the account reach back into this file through lib/plans.ts and lib/store.ts.
    const [{ settleLandedTry }, { agentAccount }] = await Promise.all([import("./pay"), import("./agent-account")]);
    const account = opts.account ?? (await agentAccount(db));
    const words = { id: item.id, payeeName: item.payeeName, forWhat: item.forWhat, amountUsd: BigInt(item.amountUsd), payout: PayoutSchema.nullable().parse(JSON.parse(item.payout)) };
    const landed = await settleLandedTry(db, account, words, new Date(), { always: true });
    if (landed === "sent") {
      if (item.plan.status === "done") await db.plan.update({ where: { id: item.planId }, data: { status: "approved" } });
      return;
    }
    if (landed === "unsure") throw new Error("Bursr couldn't check with your wallet whether the last try went through, so it wasn't tried again. Try again in a moment.");
  }
  const payee = item.payeeId ? await getPayee(db, item.payeeId) : null;
  if (item.kind !== "fee" && !payee) throw new Error("This person isn't on your list any more. Add them again to pay them.");
  // Only as it was read: if the agent took it, or anything else changed it meanwhile, the key isn't moved on.
  const { count } = await db.planItem.updateMany({
    where: { id: itemId, payStatus: item.payStatus, payCode: item.payCode, attempts: item.attempts },
    data: {
      payStatus: "planned",
      payReason: null,
      payCode: null,
      retryAt: null,
      // A new try sends new requests (new idempotency keys): nothing went out under the old ones.
      attempts: { increment: 1 },
      ...(amountUsd !== undefined ? { amountUsd: amountUsd.toString() } : {}),
      ...(payee ? { payout: JSON.stringify(payee.payout), payeeName: payee.name } : {}),
      // The naira they're owed stays (a retry pays the same naira; a one-off never turns into dollars), unless the owner
      // gave a new amount. Orders saved under the old key go with it: the wallet was just asked about that key.
      quote: keptNairaQuote(item.quote, { keepOrders: false, keepNaira: amountUsd === undefined && isNairaPayout(payee?.payout ?? PayoutSchema.nullable().parse(JSON.parse(item.payout))) }),
      neededUsd: null,
      quoteError: null,
    },
  });
  if (count === 0) throw new Error("This payment changed while you were asking to try it again. Have a look at it again.");
  if (item.plan.status === "done") await db.plan.update({ where: { id: item.planId }, data: { status: "approved" } });
  await audit(db, owner, "plan_item_approved", `You asked the agent to try paying ${item.payeeName} again${amountUsd !== undefined ? ` (${formatUsd(amountUsd)})` : ""}`, { itemId });
}

/** Drop a payment that didn't go through. A one-time person with nothing else owed comes off the list too. */
export async function cancelPayment(db: PrismaClient, owner: OwnerSession, itemId: string) {
  await assertOwner(db, owner);
  const item = await db.planItem.findUnique({ where: { id: itemId } });
  if (!item || item.placement !== "in" || ["sent", "delivered", "paying"].includes(item.payStatus)) throw new Error("This payment can't be cancelled.");
  await db.planItem.update({ where: { id: itemId }, data: { placement: "removed", reason: "You cancelled it." } });
  await audit(db, owner, "plan_item_removed", `You cancelled the payment to ${item.payeeName} (${item.forWhat})`, { itemId });
  const payee = item.payeeId ? await db.payee.findFirst({ where: { id: item.payeeId, removedAt: null, removeAfterPaid: true } }) : null;
  if (payee) {
    const owed = await db.planItem.count({ where: { payeeId: payee.id, placement: "in", payStatus: { in: ["planned", "waiting", "paying", "sent"] } } });
    if (owed === 0) {
      await db.payee.update({ where: { id: payee.id }, data: { removedAt: new Date() } });
      await audit(db, owner, "payee_removed", `${payee.name} came off your list (a one-time payment you cancelled)`, { id: payee.id });
    }
  }
}

// --- Sui: a payment the agent handed to the owner (lib/sui-route.ts "owner:<kind>") -------------
// Besides "Pay it yourself" (lib/sui-owner.ts), the owner can close it or hand it back. Each change is conditional
// on the item still being parked as it was read, so it can't race the owner's own payment or the agent.

const NOT_PARKED = "This payment isn't waiting for you any more.";

async function parkedForOwner(db: PrismaClient, owner: OwnerSession, itemId: string) {
  await assertOwner(db, owner);
  if (!isSuiBackend((await getAccountRecord(db))?.backend)) throw new Error("This is part of Bursr on Sui.");
  const item = await db.planItem.findUnique({ where: { id: itemId }, include: { plan: true } });
  if (!item || item.placement !== "in") throw new Error(NOT_PARKED);
  if (isSuiOwnerPayingCode(item.payCode)) throw new Error("This payment is being paid from your Bursr wallet right now. Wait a moment, then refresh.");
  if (item.payStatus !== "waiting" || !isSuiOwnerCode(item.payCode)) throw new Error(NOT_PARKED);
  const still = { id: item.id, placement: "in", payStatus: "waiting", payCode: item.payCode };
  return { item, still };
}

/** "I paid this another way": recorded as paid outside Bursr, so neither the agent nor the owner's wallet pays it again. */
export async function markPaidOutside(db: PrismaClient, owner: OwnerSession, itemId: string, now = new Date()) {
  // A naira payout Linq hasn't confirmed (lib/sui-naira.ts LINQ_UNCLEAR): the vault's money went to Linq, so it is
  // never paid again from here; the owner may only say they sorted it out another way. Its references stay.
  const unclear = await db.planItem.findFirst({ where: { id: itemId, placement: "in", payStatus: "sent", payCode: LINQ_UNCLEAR } });
  if (unclear) {
    await assertOwner(db, owner);
    const { count } = await db.planItem.updateMany({
      where: { id: itemId, payStatus: "sent", payCode: LINQ_UNCLEAR },
      data: { payStatus: "delivered", payReason: "Paid outside Bursr", payCode: SUI_OWNER_OUTSIDE, retryAt: null },
    });
    if (count === 0) throw new Error(NOT_PARKED);
    await audit(db, owner, "owner_paid_outside", `You said ${unclear.payeeName} (${unclear.forWhat}) was paid outside Bursr while the naira service hadn't confirmed their bank payment.`, { itemId });
    return;
  }
  const { item, still } = await parkedForOwner(db, owner, itemId);
  const { count } = await db.planItem.updateMany({
    where: still,
    data: { payStatus: "delivered", payReason: "Paid outside Bursr", payCode: SUI_OWNER_OUTSIDE, retryAt: null, neededUsd: null, sentAt: now, references: "[]" },
  });
  if (count === 0) throw new Error(NOT_PARKED);
  await audit(db, owner, "owner_paid_outside", `You paid ${item.payeeName} ${formatUsd(BigInt(item.amountUsd))} (${item.forWhat}) outside Bursr.`, { itemId });
}

/**
 * "Not this time".
 * - Regular pay for a week or month: that period is skipped for good (its pay date counts as handled, lib/plans.ts).
 * - An invoice: taken out of this run but left unpaid; from the next payday the plan picks it up again (handledItemWhere).
 * - A one-off (no plan brings it back): it stays with the owner, out of "Needs you" until the next payday.
 */
export async function skipOwnerPayment(db: PrismaClient, owner: OwnerSession, itemId: string, now = new Date()): Promise<"week" | "month" | "invoice" | "one_off"> {
  const { item, still } = await parkedForOwner(db, owner, itemId);
  const rules = (await getBusiness(db))!.rules;
  const payday = paydayOnOrAfter(addDays(localDay(now, rules.timeZone), 1), rules.paydayWeekday);
  const nextPayday = startOfLocalDay(payday, rules.timeZone);
  const regular = item.kind === "wages";
  const data = regular
    ? { placement: "removed", reason: "You chose not to pay this one.", payCode: SUI_OWNER_SKIPPED, payReason: null, retryAt: null, neededUsd: null }
    : item.invoiceId
      ? { placement: "removed", reason: "You chose not to pay this one now. It comes back on the next payday.", payCode: SUI_OWNER_SKIPPED, payReason: null, retryAt: nextPayday, neededUsd: null }
      : { retryAt: nextPayday };
  const { count } = await db.planItem.updateMany({ where: still, data });
  if (count === 0) throw new Error(NOT_PARKED);
  await audit(
    db,
    owner,
    "plan_item_removed",
    regular ? `You chose not to pay ${item.payeeName} (${item.forWhat}) this time.` : `You chose not to pay ${item.payeeName} (${item.forWhat}) now. It comes back on the next payday.`,
    { itemId },
  );
  if (regular) return item.payPeriod && /^\d{4}-\d{2}$/.test(item.payPeriod) ? "month" : "week";
  return item.invoiceId ? "invoice" : "one_off";
}

/** The moment `day` (YYYY-MM-DD) starts in `timeZone`: the business's own midnight. */
function startOfLocalDay(day: string, timeZone: string): Date {
  const [y, m, d] = day.split("-").map(Number);
  const midnightUtc = Date.UTC(y, m - 1, d);
  // The zone's offset near that midnight, read again at the first guess in case summer time changes overnight.
  const offsetMin = (at: number) => suiTzShifted(timeZone, new Date(at)) - 840;
  const guess = midnightUtc - offsetMin(midnightUtc) * 60_000;
  return new Date(midnightUtc - offsetMin(guess) * 60_000);
}

/**
 * "Let the agent try again": only when the wallet now lets the agent pay it (e.g. the person was confirmed onto the
 * approved list, or the change it waited for was confirmed). Never a week or month that has passed: only the owner
 * can pay that. Otherwise refused with the reason the agent still can't.
 */
export async function letAgentTryAgain(db: PrismaClient, owner: OwnerSession, itemId: string, now = new Date()) {
  const { item, still } = await parkedForOwner(db, owner, itemId);
  const every = item.payPeriod && /^\d{4}-\d{2}$/.test(item.payPeriod) ? "month" : "week";
  const passed = `This ${every} has passed, so only you can pay it. Pay it yourself, or tell Bursr you paid it another way.`;
  if (item.payCode === suiOwnerCode("past")) throw new Error(passed);
  // Loaded here: lib/pay.ts reaches back into this file through lib/plans.ts and lib/store.ts.
  const [{ suiAgentRoute }, { getPlan }] = await Promise.all([import("./pay"), import("./plans")]);
  const view = (await getPlan(db, item.planId))?.items.find((i) => i.id === item.id);
  const route = view ? await suiAgentRoute(db, view, now) : null;
  if (!route) throw new Error("Their details changed since this payment was set up, so the agent can't pay it as it is.");
  if (route.via === "owner") throw new Error(route.kind === "past" ? passed : `The agent still can't pay this. ${route.reason}`);
  const { count } = await db.planItem.updateMany({ where: still, data: { payStatus: "planned", payCode: null, payReason: null, retryAt: null, neededUsd: null } });
  if (count === 0) throw new Error(NOT_PARKED);
  if (item.plan.status === "done") await db.plan.update({ where: { id: item.planId }, data: { status: "approved" } });
  await audit(db, owner, "plan_item_approved", `You asked the agent to pay ${item.payeeName} (${item.forWhat})`, { itemId });
}

export async function removePayee(db: PrismaClient, owner: OwnerSession, id: string) {
  await assertOwner(db, owner);
  const row = await db.payee.update({ where: { id }, data: { removedAt: new Date() } });
  await audit(db, owner, "payee_removed", `You removed ${row.name}`, { id });
  // Take them out of any list still waiting for the owner's OK, so it matches who can be paid.
  const waiting = await db.planItem.findMany({ where: { payeeId: id, placement: "in", plan: { status: "draft" } }, select: { id: true, planId: true } });
  if (waiting.length) {
    await db.planItem.updateMany({ where: { id: { in: waiting.map((i) => i.id) } }, data: { placement: "removed", reason: "You removed this person." } });
    for (const planId of new Set(waiting.map((i) => i.planId))) await recomputeFee(db, planId);
  }
  await applyToSimulatedAccount(db);
}

// --- The weekly plan: only the owner approves or removes -------------------

/** The owner approved a payment to them: from now on their routine payments need no extra OK. */
async function trust(db: PrismaClient, payeeIds: string[]) {
  const ids = payeeIds.filter(Boolean);
  if (ids.length) await db.payee.updateMany({ where: { id: { in: ids }, trustedAt: null }, data: { trustedAt: new Date() } });
}

async function draftItem(db: PrismaClient, itemId: string) {
  const item = await db.planItem.findUnique({ where: { id: itemId }, include: { plan: true } });
  if (!item) throw new Error("That payment isn't in this week's list any more.");
  if (item.plan.status !== "draft") throw new Error("You've already approved this week's payments.");
  return item;
}

/** The owner's own tap for a payment that needs it (above the threshold or a new payee). */
export async function approvePlanItem(db: PrismaClient, owner: OwnerSession, itemId: string) {
  await assertOwner(db, owner);
  // Works on the owner's draft list and on the agent's own runs (an exception waiting for the owner).
  const item = await db.planItem.findUnique({ where: { id: itemId }, include: { plan: true } });
  if (!item) throw new Error("That payment isn't in the list any more.");
  if (item.plan.status === "done" || item.payStatus !== "planned") throw new Error("This payment has already been handled.");
  if (item.ownTapAt) throw new Error("You've already OK'd this payment.");
  if (item.placement !== "in" || !item.needsOwnTap) throw new Error("This payment doesn't need its own OK.");
  await db.planItem.update({ where: { id: itemId }, data: { ownTapAt: new Date() } });
  await trust(db, [item.payeeId]);
  await audit(db, owner, "plan_item_approved", `You OK'd ${item.payeeName}: ${item.forWhat}`, { itemId });
}

export async function removePlanItem(db: PrismaClient, owner: OwnerSession, itemId: string) {
  await assertOwner(db, owner);
  const item = await draftItem(db, itemId);
  if (item.placement !== "in") throw new Error("Only payments in this week's list can be taken out.");
  if (item.kind === "fee") throw new Error("Bursr's fee is part of your spending rules.");
  await db.planItem.update({ where: { id: itemId }, data: { placement: "removed", reason: "Removed by the owner." } });
  await audit(db, owner, "plan_item_removed", `You took ${item.payeeName} (${item.forWhat}) out of this week's payments`, { itemId });
  await recomputeFee(db, item.planId);
}

/** Bursr's fee is a share of the payments in the plan; after a removal it shrinks with them. */
async function recomputeFee(db: PrismaClient, planId: string) {
  const business = await getBusiness(db);
  const items = await db.planItem.findMany({ where: { planId } });
  const fee = items.find((i) => i.kind === "fee" && i.placement === "in");
  if (!fee || !business?.rules.fee) return;
  const base = items.filter((i) => i.kind !== "fee" && i.placement === "in").reduce((a, i) => a + BigInt(i.amountUsd), 0n);
  const amount = (base * BigInt(business.rules.fee.bps)) / 10_000n;
  const pct = (business.rules.fee.bps / 100).toFixed(2).replace(/\.?0+$/, "");
  const forWhat = `Bursr fee (${pct}% of ${formatUsd(base)})`;
  if (amount < MIN_FEE_USD) await db.planItem.update({ where: { id: fee.id }, data: { placement: "removed", reason: "Nothing left to charge a fee on." } });
  else await db.planItem.update({ where: { id: fee.id }, data: { amountUsd: amount.toString(), forWhat, quote: null, neededUsd: null } });
}

/** One tap for the whole plan. Items that need their own tap must have it first. */
export async function approvePlan(db: PrismaClient, owner: OwnerSession, planId: string) {
  await assertOwner(db, owner);
  const plan = await db.plan.findUnique({ where: { id: planId }, include: { items: true } });
  if (!plan) throw new Error("Plan not found.");
  if (plan.status !== "draft") throw new Error("You've already approved this week's payments.");
  const inPlan = plan.items.filter((i) => i.placement === "in");
  if (inPlan.length === 0) throw new Error("There's nothing to pay this week.");
  const waiting = inPlan.filter((i) => i.needsOwnTap && !i.ownTapAt);
  if (waiting.length) {
    throw new Error(`First give your own OK to (or take out): ${waiting.map((i) => `${i.payeeName}, ${i.forWhat}`).join("; ")}.`);
  }
  await db.plan.update({ where: { id: planId }, data: { status: "approved", approvedAt: new Date(), approvedBy: owner.accountId } });
  await trust(db, inPlan.map((i) => i.payeeId));
  await audit(db, owner, "plan_approved", `You approved this week's payments (${inPlan.length})`, { planId });
}

/**
 * "Pay Bisi $20 now": a one-off payment the owner asked for (from chat or a
 * button) to someone already on their list. The owner's own confirmation is
 * the approval; the agent pays it at once, and the account's limits still apply.
 */
export async function requestOneOffPayment(
  db: PrismaClient,
  owner: OwnerSession,
  input: {
    payeeId: string;
    amountUsd: bigint;
    note: string;
    early?: { dueKey: string; dueOn: string; forWhat: string };
    /** Sui edition, someone paid in naira: the owner asked in naira ("₦50,000"), priced at `koboPerUsd` as amountUsd. */
    naira?: { ngnKobo: bigint; koboPerUsd: bigint };
  },
): Promise<{ planId: string; itemId: string }> {
  const business = await assertOwner(db, owner);
  const payee = await getPayee(db, input.payeeId);
  if (!payee) throw new Error("That person isn't on your list. Only you can add someone, on the People page.");
  if (input.amountUsd <= 0n) throw new Error("The amount must be more than zero.");
  let quote: string | null = null;
  if (input.naira) {
    if (business.rules.treasury.chain !== "sui" || !isNairaPayout(payee.payout)) throw new Error(`${payee.name} isn't paid in naira, so the amount must be in dollars.`);
    const q = nairaQuote(input.naira.ngnKobo, input.naira.koboPerUsd, business.rules.treasury.decimals);
    // The dollars are the naira at that rate, worked out here, never taken on trust.
    if (rescale(BigInt(q.amountIn), business.rules.treasury.decimals, USD_DECIMALS) !== input.amountUsd) throw new Error("The amount changed. Ask again.");
    // Asked in naira: it is only ever paid as this naira, never as dollars (lib/sui-owner.ts pay_naira_owner).
    quote = JSON.stringify({ ...q, askedIn: "ngn" });
  }
  const forWhat = input.early?.forWhat ?? (input.note.trim().slice(0, 80) || "One-off payment");
  const now = new Date();
  if (input.early && (await dueKeyTaken(db, input.early.dueKey))) {
    throw new Error(`${payee.name}'s pay for that payday is already paid or on its way.`);
  }
  // Pay early is that payday's pay: save the week or month it is for, under the payday rule of this moment.
  const rules = input.early && payee.recurring ? (await getBusiness(db))?.rules : undefined;
  const payPeriod = input.early && payee.recurring && rules ? payPeriodOf(payee.recurring, rules, input.early.dueOn) : null;
  if (input.early && payee.recurring && rules) {
    // Checked again now, as the plan does: the payday may have changed since the card was made, and that week or month been paid.
    const paid = paidDatesByPayee(await handledDueKeys(db)).get(payee.id);
    if (!mayPayOn(payee.recurring, rules, paid, input.early.dueOn, localDay(now, rules.timeZone))) {
      throw new Error(`${payee.name}'s pay for that ${payee.recurring.every === "week" ? "week" : "month"} is already paid or on its way.`);
    }
  }
  const plan = await db.plan.create({
    data: {
      status: "approved",
      approvedAt: now,
      approvedBy: owner.accountId,
      capLeftUsd: "0",
      items: {
        create: [
          {
            kind: input.early ? "wages" : "one_off",
            payeeId: payee.id,
            payeeName: payee.name,
            forWhat,
            amountUsd: input.amountUsd.toString(),
            payout: JSON.stringify(payee.payout),
            placement: "in",
            needsOwnTap: false,
            dueKey: input.early?.dueKey ?? `oneoff:${randomUUID()}`,
            dueOn: input.early?.dueOn ?? now.toISOString().slice(0, 10),
            payPeriod,
            quote,
          },
        ],
      },
    },
    include: { items: true },
  });
  // Practice mode: the owner's request is the approval. Live: the owner's wallet must have signed them in first
  // (the agent waits for that, and confirming in the wallet trusts them: lib/trust.ts).
  if (!isLiveBackend((await getAccountRecord(db))?.backend)) await trust(db, [payee.id]);
  const what = input.naira ? `${formatNaira(input.naira.ngnKobo)} (${formatUsd(input.amountUsd)} at today's rate)` : formatUsd(input.amountUsd);
  await audit(db, owner, "plan_item_approved", `You asked the agent to pay ${payee.name} ${what} (${forWhat})`, { planId: plan.id });
  return { planId: plan.id, itemId: plan.items[0].id };
}

/**
 * "Pay someone once": adds them as a one-time person and asks the agent to pay them.
 * Live, the payment waits until the owner's wallet confirms them.
 */
export async function payOnce(
  db: PrismaClient,
  owner: OwnerSession,
  input: { name: string; amountUsd: bigint; note: string; payout: Payout },
): Promise<string> {
  if (input.amountUsd <= 0n) throw new Error("The amount must be more than zero.");
  const payeeId = await addPayee(db, owner, { name: input.name, category: "supplier", payout: input.payout, prices: [], recurring: null, oneTime: true });
  await requestOneOffPayment(db, owner, { payeeId, amountUsd: input.amountUsd, note: input.note });
  return payeeId;
}
