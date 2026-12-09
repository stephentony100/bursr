import { isLiveBackend } from "../agent-account/types";
import type { Payout } from "../domain";
import { isNairaPayout } from "../naira-payee";
import type { PrismaClient } from "../generated/prisma/client";
import { listInvoices } from "../invoices";
import { addDays, invoiceDueOn, lastDueOn, localDay, mayPayOn, nextDueOn, paidDatesByPayee, paydayOnOrAfter, payWords } from "../schedule";
import { getAccountRecord, getBusiness, listPayees } from "../store";
import { isSuiBackend } from "../sui-state";
import { isSuiOwnerCode, SUI_OWNER_CODE, suiOwnerCode } from "../sui-route";
import { handledItemWhere } from "../plans";
import { suiUsdcToken } from "../sui-network";
import { onSuiMainnet } from "../oneclick";
import { ownerPayKindFor, type SuiOwnerPayKind } from "../sui-owner-pay";

// What the owner sees of the agent: what it's doing, what it needs from them,
// and what it will pay next. Read-only.

export interface FeedEntry {
  id: string;
  itemId: string | null;
  at: Date;
  by: "agent" | "owner";
  kind: string;
  message: string;
}

export interface NeedsYou {
  itemId: string;
  /** The person the payment is for ("" for an invite or Bursr's fee). */
  payeeId: string;
  /** owner: only the owner can pay it (Sui: the wallet won't let the agent; lib/sui-route.ts). */
  kind: "approve" | "failed" | "funds" | "payee" | "invite" | "wallet" | "naira" | "owner";
  payeeName: string;
  forWhat: string;
  amountUsd: bigint;
  reason: string;
  /** Sui, kind "owner": which "Pay it yourself" approval pays it (null: the wallet can't, e.g. paid on another chain), and whether "Let the agent try again" may help. */
  ownerPay?: SuiParkedChoices;
}

export interface Upcoming {
  dueOn: string;
  payeeName: string;
  forWhat: string;
  amountUsd: bigint;
  payout: Payout | null;
}

const OWNER_KINDS_SHOWN = new Set([
  "plan_approved",
  "plan_item_approved",
  "plan_item_removed",
  "plan_item_updated",
  "payee_added",
  "payee_removed",
  "payout_changed",
  "rules_changed",
  "account_frozen",
  "account_unfrozen",
  "business_setup",
]);

export async function agentFeed(db: PrismaClient, take = 30): Promise<FeedEntry[]> {
  const rows = await db.auditEvent.findMany({ orderBy: { at: "desc" }, take: take * 3 });
  const entries: FeedEntry[] = rows
    .filter((r) => r.actor === "agent" || OWNER_KINDS_SHOWN.has(r.kind) || r.kind.startsWith("owner_"))
    .map((r) => {
      let itemId: string | null = null;
      try {
        itemId = (JSON.parse(r.data ?? "null") as { itemId?: string } | null)?.itemId ?? null;
      } catch {
        itemId = null;
      }
      const message = r.kind === "account_refused" ? `Your spending rules blocked a payment: ${r.message}` : r.message;
      return { id: r.id, itemId, at: r.at, by: r.actor === "agent" ? "agent" : "owner", kind: r.kind, message };
    });
  // Every step stays visible: started, exchanging, sending, sent, received.
  return entries.slice(0, take);
}

export async function needsYou(db: PrismaClient, now = new Date()): Promise<NeedsYou[]> {
  const since = new Date(now.getTime() - 14 * 24 * 60 * 60_000);
  const rows = await db.planItem.findMany({
    where: {
      placement: "in",
      plan: { status: { in: ["approved", "done"] }, createdAt: { gte: since } },
      OR: [
        { needsOwnTap: true, ownTapAt: null, payStatus: "planned" },
        { payStatus: "failed" },
        { payStatus: "waiting", payCode: { in: ["funds", "payee", "transient"] } },
        // Sui: handed to the owner, "owner:<why>" (lib/sui-route.ts); the reason is in payReason.
        // A one-off the owner chose not to pay this time waits until its retryAt (the next payday), then comes back.
        { payStatus: "waiting", payCode: { startsWith: SUI_OWNER_CODE }, OR: [{ retryAt: null }, { retryAt: { lte: now } }] },
      ],
    },
    orderBy: { id: "asc" },
  });
  const invites = await db.payeeInvite.findMany({ where: { status: "submitted" }, orderBy: { submittedAt: "asc" } });
  const fromInvites: NeedsYou[] = invites.map((i) => ({
    itemId: i.id,
    payeeId: "",
    kind: "invite",
    payeeName: i.name,
    forWhat: "New person",
    amountUsd: 0n,
    reason: "Sent how they want to be paid. Check it with them, then approve on People.",
  }));
  // Live: payments to people the owner's wallet hasn't confirmed yet wait for that confirmation (which also approves them).
  const record = await getAccountRecord(db);
  const live = isLiveBackend(record?.backend);
  const unconfirmed = live ? new Set((await db.payee.findMany({ where: { trustedAt: null, removedAt: null }, select: { id: true } })).map((p) => p.id)) : new Set<string>();
  const forWallet = live
    ? await db.planItem.findMany({
        where: { placement: "in", payStatus: "planned", needsOwnTap: false, payeeId: { in: [...unconfirmed] }, plan: { status: "approved", createdAt: { gte: since } } },
        orderBy: { id: "asc" },
      })
    : [];
  const sui = isSuiBackend(record?.backend);
  const walletWords = (name: string) => waitingForConfirmWords(name, sui);
  const nairaWords = "Paid in naira to their bank. Pay them on Payments with one tap of your passkey.";
  const isNaira = (r: { payout: string }) => isNairaPayout(JSON.parse(r.payout) as Payout);
  const seen = new Set<string>();
  return fromInvites.concat(
    [...rows, ...forWallet]
      .filter((r) => (seen.has(r.id) ? false : (seen.add(r.id), true)))
      // Only people paid in naira wait as "transient": the agent never pays them itself.
      .filter((r) => r.payStatus !== "waiting" || r.payCode !== "transient" || (isNaira(r) && !sui))
      .map((r) => {
      // Sui: a payment parked with the owner (a naira rate that moved too far, say) shows its own card first.
      // (Sui: the agent pays their regular pay itself, so these show like anyone else's.)
      if (!sui && isNaira(r) && r.payStatus !== "failed") {
        return { itemId: r.id, payeeId: r.payeeId, kind: "naira" as const, payeeName: r.payeeName, forWhat: r.forWhat, amountUsd: BigInt(r.amountUsd), reason: nairaWords };
      }
      const waitsForWallet = r.payStatus === "planned" && unconfirmed.has(r.payeeId);
      const owner = sui && r.payStatus === "waiting" && isSuiOwnerCode(r.payCode);
      return {
        ...(owner ? { ownerPay: ownerPayFor(r) } : {}),
        itemId: r.id,
        payeeId: r.payeeId,
        kind: waitsForWallet ? "wallet" : r.payStatus === "failed" ? "failed" : r.payStatus === "waiting" ? (isSuiOwnerCode(r.payCode) ? "owner" : (r.payCode as "funds" | "payee")) : "approve",
        payeeName: r.payeeName,
        forWhat: r.forWhat,
        amountUsd: BigInt(r.amountUsd),
        reason: waitsForWallet ? walletWords(r.payeeName) : r.payStatus === "planned" ? (r.ownTapReason ?? "Needs your OK.") : (r.payReason ?? ""),
      };
    }),
  );
}

/**
 * Sui, a payment parked with the owner: which approval pays it ("Pay it yourself" for USDC to a Sui address; "Pay it"
 * for naira pay whose rate moved past the ceiling, which signs a new ceiling at today's rate and lets the agent pay;
 * null when the wallet can't), and whether "Let the agent try again" may help.
 */
export interface SuiParkedChoices {
  payKind: SuiOwnerPayKind | "rate_update" | null;
  canRelease: boolean;
}

/** Sui: the agent may be let try again unless the week or month has passed, the person is paid on another chain off mainnet, or the naira rate needs a new ceiling. */
export function suiParkedChoices(r: { kind: string; payPeriod: string | null; payout: Payout | null; payCode: string | null }): SuiParkedChoices {
  const token = r.payout?.token;
  if (r.payCode === suiOwnerCode("rate")) return { payKind: "rate_update", canRelease: false };
  // Someone paid in naira: the owner pays through the naira provider. The agent may take back only their regular pay
  // (never a one-off, an invoice or a week that has passed).
  if (isNairaPayout(r.payout)) return { payKind: "pay_naira_owner", canRelease: r.payCode !== suiOwnerCode("naira") && r.payCode !== suiOwnerCode("past") };
  const usdcOnSui = token?.chain === "sui" && token.assetId === suiUsdcToken().assetId;
  const stuck = r.payCode === suiOwnerCode("past") || r.payCode === suiOwnerCode("cross_chain_testnet") || r.payCode === suiOwnerCode("memo");
  // Regular pay to someone on another chain (a week that came back through 1Click, a week that passed): the owner pays it
  // through NEAR Intents at a fresh, checked price. Mainnet only; never a payout that needs a memo.
  const crossChain = !!token && token.chain !== "sui" && !r.payout?.memo?.trim() && r.payCode !== suiOwnerCode("memo") && onSuiMainnet() && ownerPayKindFor(r) === "pay_crosschain_owner";
  return { payKind: usdcOnSui ? ownerPayKindFor(r) : crossChain ? "pay_crosschain_owner" : null, canRelease: !stuck };
}

function ownerPayFor(r: { kind: string; payPeriod: string | null; payout: string; payCode: string | null }): SuiParkedChoices {
  return suiParkedChoices({ ...r, payout: JSON.parse(r.payout) as Payout | null });
}

/** The next payments the agent will make by itself, over the coming two weeks. */
export async function comingUp(db: PrismaClient, now = new Date(), days = 14): Promise<Upcoming[]> {
  const business = await getBusiness(db);
  if (!business) return [];
  const rules = business.rules;
  const today = localDay(now, rules.timeZone);
  const until = addDays(today, days);
  const [payees, invoices, handled] = await Promise.all([
    listPayees(db),
    listInvoices(db),
    db.planItem.findMany({
      where: { dueKey: { not: null }, ...handledItemWhere(now) },
      select: { dueKey: true, payPeriod: true },
    }),
  ]);
  const done = new Set(handled.map((h) => h.dueKey!));
  // As the plan does (lib/plan.ts): after a payday change, nothing on or before the last pay, and once per week or month.
  const paidDates = paidDatesByPayee(handled.map((h) => [h.dueKey!, h.payPeriod] as const));
  const out: Upcoming[] = [];
  for (const p of payees) {
    if (!p.recurring) continue;
    const addedOn = localDay(new Date(p.addedAt), rules.timeZone);
    let from = today;
    const missed = lastDueOn(p.recurring, rules, addedOn, addDays(today, -1));
    if (missed && !done.has(`${p.id}@${missed}`)) from = missed;
    for (let d = nextDueOn(p.recurring, rules, addedOn, from); d && d <= until; d = nextDueOn(p.recurring, rules, addedOn, addDays(d, 1))) {
      if (done.has(`${p.id}@${d}`) || !mayPayOn(p.recurring, rules, paidDates.get(p.id), d, today)) continue;
      const forWhat = payWords(p.recurring);
      out.push({ dueOn: d, payeeName: p.name, forWhat, amountUsd: BigInt(p.recurring.amountUsd), payout: p.payout });
    }
  }
  const byId = new Map(payees.map((p) => [p.id, p]));
  for (const inv of invoices) {
    if (!["ready", "flag"].includes(inv.status) || !inv.payeeId || done.has(`inv:${inv.id}`)) continue;
    const d = invoiceDueOn({ receivedOn: localDay(inv.receivedAt, rules.timeZone), dueDate: inv.extracted?.dueDate ?? null }, rules);
    if (d > until) continue;
    out.push({ dueOn: d < today ? today : d, payeeName: byId.get(inv.payeeId)?.name ?? inv.supplierName, forWhat: `Invoice #${inv.invoiceNumber || "?"}`, amountUsd: inv.totalUsd, payout: byId.get(inv.payeeId)?.payout ?? null });
  }
  return out.sort((a, b) => a.dueOn.localeCompare(b.dueOn) || a.payeeName.localeCompare(b.payeeName));
}

export function nextPayday(now: Date, timeZone: string, paydayWeekday: number): string {
  return paydayOnOrAfter(localDay(now, timeZone), paydayWeekday);
}


/** Due, not sent yet: waiting for money, or for the owner's OK (USD, 6 decimals), and the latest of their due dates. */
async function heldUsd(db: PrismaClient): Promise<{ usd: bigint; lastDue: string | null }> {
  const held = await db.planItem.findMany({ where: { placement: "in", payStatus: { in: ["planned", "waiting"] }, plan: { status: "approved" } }, select: { amountUsd: true, dueOn: true } });
  const usd = held.reduce((a, i) => a + BigInt(i.amountUsd), 0n);
  const lastDue = held.reduce<string | null>((a, i) => (i.dueOn && (a === null || i.dueOn > a) ? i.dueOn : a), null);
  return { usd, lastDue };
}

/** What the coming weekly payday needs against what the Bursr wallet holds (USD, 6 decimals). The Wallet page shows this. */
export async function paydayNeed(db: PrismaClient, balanceUsd: bigint, now = new Date()) {
  const business = await getBusiness(db);
  if (!business) return null;
  const payday = nextPayday(now, business.rules.timeZone, business.rules.paydayWeekday);
  const upcoming = (await comingUp(db, now)).filter((u) => u.dueOn <= payday).reduce((a, u) => a + u.amountUsd, 0n);
  // Plus what the agent is already holding.
  const due = upcoming + (await heldUsd(db)).usd;
  return { payday, due, short: due > balanceUsd ? due - balanceUsd : 0n };
}

/**
 * What the next 2 days need against what the Bursr wallet holds (USD, 6 decimals), for the agent's warning.
 * `payday` is the first of those days and `lastDue` the last, never earlier than today (a missed day is due today).
 * Null when nothing is due or held.
 */
export async function soonNeed(db: PrismaClient, balanceUsd: bigint, now = new Date()) {
  const business = await getBusiness(db);
  if (!business) return null;
  const today = localDay(now, business.rules.timeZone);
  const soon = await comingUp(db, now, 2);
  const held = await heldUsd(db);
  if (soon.length === 0 && held.usd === 0n) return null;
  const notPast = (d: string) => (d < today ? today : d);
  const payday = notPast(soon[0]?.dueOn ?? today);
  const last = [soon.at(-1)?.dueOn, held.lastDue].filter((d): d is string => !!d).sort().at(-1) ?? today;
  const due = soon.reduce((a, u) => a + u.amountUsd, 0n) + held.usd;
  return { payday, lastDue: notPast(last), due, short: due > balanceUsd ? due - balanceUsd : 0n };
}

/** The agent's line for a person waiting for the owner's confirmation: it names the bar's button (the passkey's in the Sui edition). */
export function waitingForConfirmWords(name: string, sui: boolean): string {
  const by = sui ? "passkey" : "wallet";
  return `Waiting for your ${by} to confirm ${name}. Use "Confirm with my ${by}" at the top of the page, and the agent pays straight after.`;
}
