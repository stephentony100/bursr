import { agentAccount } from "./agent-account";
import { PayoutSchema, type Payout } from "./domain";
import type { PrismaClient } from "./generated/prisma/client";
import { listInvoices } from "./invoices";
import { buildPlan } from "./plan";
import { quotePayout, type PayoutQuote } from "./quotes";
import { nairaQuote, paysInNaira, suiNairaRate } from "./naira-pay";
import { getBusiness, listPayees } from "./store";
import { SUI_OWNER_SKIPPED } from "./sui-route";

// Plans in the database. The agent side builds a draft plan; only the owner
// approves it (lib/owner-actions.ts); lib/pay.ts pays approved items through
// the agent account.

export interface PlanItemView {
  id: string;
  kind: "invoice" | "wages" | "fee" | "one_off";
  invoiceId: string | null;
  payeeId: string;
  payeeName: string;
  forWhat: string;
  amountUsd: bigint;
  /** null for a held invoice whose supplier is not a payee. */
  payout: Payout | null;
  placement: "in" | "held" | "deferred" | "removed";
  reason: string | null;
  needsOwnTap: boolean;
  ownTapReason: string | null;
  ownTapAt: Date | null;
  quote: PayoutQuote | null;
  quoteError: string | null;
  /** waiting: the agent tries again at retryAt (self-repair); failed: the owner decides. */
  payStatus: "planned" | "paying" | "waiting" | "sent" | "delivered" | "failed" | "refunded";
  retryAt: Date | null;
  attempts: number;
  dueOn: string | null;
  /** The week ("YYYY-MM-DD" of its Monday) or month ("YYYY-MM") a regular pay is for (lib/schedule.ts payPeriodOf); null on invoices, one-offs and older rows. */
  payPeriod: string | null;
  payReason: string | null;
  /** Why it waits (lib/pay.ts Problem kinds); Sui: "owner:<why>" when it is handed to the owner, "not_yet" before its week (lib/sui-route.ts). */
  payCode: string | null;
  sentAt: Date | null;
  amountSent: bigint | null;
  amountReceived: bigint | null;
  /** Network fee the business paid on top (payee token units), once sent. */
  networkFee: bigint | null;
  references: string[];
}

export interface PlanView {
  id: string;
  createdAt: Date;
  status: "draft" | "approved" | "done";
  approvedAt: Date | null;
  approvedBy: string | null;
  capLeftUsd: bigint;
  items: PlanItemView[];
}

type PlanRow = NonNullable<Awaited<ReturnType<typeof loadPlanRow>>>;
function loadPlanRow(db: PrismaClient, where: { id?: string }) {
  return db.plan.findFirst({ where, orderBy: { createdAt: "desc" }, include: { items: { orderBy: { id: "asc" } } } });
}

function planFromRow(r: PlanRow): PlanView {
  return {
    id: r.id,
    createdAt: r.createdAt,
    status: r.status as PlanView["status"],
    approvedAt: r.approvedAt,
    approvedBy: r.approvedBy,
    capLeftUsd: BigInt(r.capLeftUsd),
    items: r.items.map((i) => ({
      id: i.id,
      kind: i.kind as PlanItemView["kind"],
      invoiceId: i.invoiceId,
      payeeId: i.payeeId,
      payeeName: i.payeeName,
      forWhat: i.forWhat,
      amountUsd: BigInt(i.amountUsd),
      payout: PayoutSchema.nullable().parse(JSON.parse(i.payout)),
      placement: i.placement as PlanItemView["placement"],
      reason: i.reason,
      needsOwnTap: i.needsOwnTap,
      ownTapReason: i.ownTapReason,
      ownTapAt: i.ownTapAt,
      quote: i.quote ? (JSON.parse(i.quote) as PayoutQuote) : null,
      quoteError: i.quoteError,
      payStatus: i.payStatus as PlanItemView["payStatus"],
      payReason: i.payReason,
      payCode: i.payCode,
      sentAt: i.sentAt,
      amountSent: i.amountSent ? BigInt(i.amountSent) : null,
      amountReceived: i.amountReceived ? BigInt(i.amountReceived) : null,
      networkFee: i.networkFee ? BigInt(i.networkFee) : null,
      references: JSON.parse(i.references) as string[],
      retryAt: i.retryAt,
      attempts: i.attempts,
      dueOn: i.dueOn,
      payPeriod: i.payPeriod,
    })),
  };
}

export async function getLatestPlan(db: PrismaClient): Promise<PlanView | null> {
  const r = await loadPlanRow(db, {});
  return r ? planFromRow(r) : null;
}

export async function getPlan(db: PrismaClient, id: string): Promise<PlanView | null> {
  const r = await loadPlanRow(db, { id });
  return r ? planFromRow(r) : null;
}

/**
 * dueKeys of payments already handled: in an approved plan and not failed (failed ones may be tried again),
 * each with the week or month it was for (PlanItem.payPeriod; null on older rows and on invoices and one-offs).
 */
/**
 * An item that settles its pay date or invoice: in a plan and not failed (failed ones may be tried again), or one the
 * owner chose not to pay this time (Sui, "Not this time": lib/owner-actions.ts skipOwnerPayment). A skipped week or
 * month is skipped for good (retryAt null); a skipped invoice only until its retryAt (the next payday), when the plan
 * picks it up again.
 */
export const handledItemWhere = (now: Date) => ({
  OR: [
    { placement: "in", payStatus: { notIn: ["failed", "refunded"] } },
    { placement: "removed", payCode: SUI_OWNER_SKIPPED, OR: [{ retryAt: null }, { retryAt: { gt: now } }] },
  ],
});

/** Invoices already paid, being paid, or skipped until a later payday (handledItemWhere). */
export async function handledInvoiceIds(db: PrismaClient, now = new Date()): Promise<Set<string>> {
  const rows = await db.planItem.findMany({ where: { invoiceId: { not: null }, plan: { status: { in: ["approved", "done"] } }, ...handledItemWhere(now) }, select: { invoiceId: true } });
  return new Set(rows.map((r) => r.invoiceId!));
}

export async function handledDueKeys(db: PrismaClient, now = new Date()): Promise<Map<string, string | null>> {
  const rows = await db.planItem.findMany({
    where: { dueKey: { not: null }, plan: { status: { in: ["approved", "done"] } }, ...handledItemWhere(now) },
    select: { dueKey: true, payPeriod: true },
  });
  return new Map(rows.map((r) => [r.dueKey!, r.payPeriod]));
}

/** True when a pay date (dueKey) already has a live item for it, in any plan (draft, approved or done): paid, on its way, or waiting to be. */
export async function dueKeyTaken(db: PrismaClient, dueKey: string, now = new Date()): Promise<boolean> {
  const row = await db.planItem.findFirst({ where: { dueKey, ...handledItemWhere(now) }, select: { id: true } });
  return Boolean(row);
}

export interface PlanOptions {
  /** Include payments due on or before this day (default: the next payday). */
  dueBy?: string;
  /** List held invoices as plan lines (the owner's view; the agent leaves them on the Invoices page). */
  listHeld?: boolean;
  /** Replace an earlier draft (the owner's list) or leave it alone (the agent's own runs). */
  replaceDraft?: boolean;
  /** The agent's run: only payments to make (no held lines), no pre-trim to the weekly limit, nothing saved if nothing is due. */
  agentRun?: boolean;
  /** Sui, pay fixed in naira: today's rate (lib/naira-pay.ts suiNairaRate; tests pass their own). */
  nairaRate?: () => Promise<bigint>;
}

/** Builds this week's plan as a draft (replacing any earlier draft) and prices each payment with a dry quote. */
export async function prepareWeeklyPlan(db: PrismaClient, now = new Date(), quote: typeof quotePayout = quotePayout, options: PlanOptions = {}): Promise<PlanView> {
  return (await buildAndSavePlan(db, now, quote, { ...options, agentRun: false }))!;
}

/** The agent's run for what is due by `dueBy`: saved only if something is due. */
export function prepareAgentRun(db: PrismaClient, now: Date, dueBy: string, quote: typeof quotePayout = quotePayout, options: Pick<PlanOptions, "nairaRate"> = {}): Promise<PlanView | null> {
  return buildAndSavePlan(db, now, quote, { ...options, dueBy, listHeld: false, replaceDraft: false, agentRun: true });
}

async function buildAndSavePlan(db: PrismaClient, now: Date, quote: typeof quotePayout, options: PlanOptions): Promise<PlanView | null> {
  const business = await getBusiness(db);
  if (!business) throw new Error("Set up the business first.");
  const account = await agentAccount(db);
  const [payees, invoices, status] = await Promise.all([listPayees(db), listInvoices(db), account.status()]);

  const handledInvoices = await handledInvoiceIds(db, now);
  const handledKeys = await handledDueKeys(db, now);
  // Today's naira rate, only when someone's pay is fixed in naira. A rate that can't be had leaves their pay waiting.
  const koboPerUsd = payees.some((p) => paysInNaira(business.rules, p)) ? await (options.nairaRate ?? (() => suiNairaRate(db, now)))().catch(() => null) : null;

  const draft = buildPlan({
    invoices: [...invoices].reverse(), // oldest first
    payees,
    rules: business.rules,
    spentThisWeekUsd: status.spentThisWeekUsd,
    handledInvoiceIds: handledInvoices,
    handledKeys,
    now,
    dueBy: options.dueBy,
    listHeld: options.listHeld,
    ignoreCap: options.agentRun,
    budgetCountsSwaps: account.backend === "agent-api",
    koboPerUsd,
  });

  if (options.agentRun) {
    draft.items = draft.items.filter((i) => i.placement === "in");
    if (draft.items.length === 0) return null;
  }

  // Price the payments that are in the plan (in parallel, a few at a time).
  const quotes = new Map<number, { quote: PayoutQuote | null; error: string | null }>();
  // Pay fixed in naira has no exchange quote: its price is the naira at today's rate, kept with the rate (quote.rate).
  draft.items.forEach((it, i) => {
    if (it.naira && it.placement === "in") quotes.set(i, { quote: nairaQuote(it.naira.ngnKobo, it.naira.koboPerUsd, business.rules.treasury.decimals, now), error: null });
  });
  const inPlan = draft.items.map((it, i) => ({ it, i })).filter(({ it }) => it.placement === "in" && !it.naira);
  for (let k = 0; k < inPlan.length; k += 3) {
    await Promise.all(
      inPlan.slice(k, k + 3).map(async ({ it, i }) => {
        let q = await quote(business.rules.treasury, it.payout!, it.amountUsd);
        if (!q.ok) {
          // One retry: 1Click sometimes fails a single request under load.
          await new Promise((r) => setTimeout(r, 1500));
          q = await quote(business.rules.treasury, it.payout!, it.amountUsd);
        }
        quotes.set(i, q.ok ? { quote: q.quote, error: null } : { quote: null, error: q.reason });
      }),
    );
  }

  const old = options.replaceDraft === false ? [] : await db.plan.findMany({ where: { status: "draft" }, select: { id: true } });
  const created = await db.$transaction(async (tx) => {
    await tx.planItem.deleteMany({ where: { planId: { in: old.map((p) => p.id) } } });
    await tx.plan.deleteMany({ where: { id: { in: old.map((p) => p.id) } } });
    return tx.plan.create({
      data: {
        createdAt: now,
        capLeftUsd: draft.capLeftUsd.toString(),
        items: {
          create: draft.items.map((it, i) => ({
            kind: it.kind,
            invoiceId: it.invoiceId,
            payeeId: it.payeeId,
            payeeName: it.payeeName,
            forWhat: it.forWhat,
            amountUsd: it.amountUsd.toString(),
            payout: JSON.stringify(it.payout),
            placement: it.placement,
            reason: it.reason,
            needsOwnTap: it.needsOwnTap,
            ownTapReason: it.ownTapReason,
            dueKey: it.dueKey ?? null,
            dueOn: it.dueOn ?? null,
            payPeriod: it.payPeriod ?? null,
            quote: quotes.get(i)?.quote ? JSON.stringify(quotes.get(i)!.quote) : null,
            quoteError: quotes.get(i)?.error ?? null,
          })),
        },
      },
    });
  });
  return (await getPlan(db, created.id))!;
}
