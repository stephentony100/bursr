import { SUI_OWNER_OUTSIDE } from "./sui-route";
import type { PrismaClient } from "./generated/prisma/client";
import { readEnv } from "./env";
import { formatUnits } from "./money";
import type { OwnerSession } from "./owner";
import { feeKeypair, xlmBalance } from "./stellar";
import { cashOutReceipt } from "./sui-cash-out";
import { SUI_CASH_OUT, suiFeeCreditsOwed } from "./sui-naira";
import { heldSuiNairaIns, SUI_NAIRA_IN } from "./sui-naira-in";
import { heldLinqPayments } from "./sui-linq-unclear";

// Bursr's own admin view (/admin): what is happening across every business, for
// running Bursr and for showing traction. Only owner IDs in BURSR_ADMIN_IDS see
// it. `db` is the unscoped client. Read-only, except withdrawing earnings
// (lib/earnings.ts). Amounts are micro-dollars (6 decimals), naira in kobo.

export function isAdmin(owner: OwnerSession | null): boolean {
  if (!owner || owner.demo) return false;
  const ids = (readEnv().BURSR_ADMIN_IDS ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  return ids.includes(owner.accountId);
}

const DAY = 24 * 60 * 60 * 1000;

export interface Totals {
  count: number;
  usdMicros: bigint;
}

export interface WeekRow {
  /** Monday of the week (UTC), YYYY-MM-DD. */
  week: string;
  signups: number;
  payments: Totals;
  nairaIn: Totals;
  nairaOut: Totals;
  feesMicros: bigint;
}

export interface ActivityRow {
  at: Date;
  business: string;
  what: string;
  usdMicros: bigint;
  txHash: string | null;
}

export interface AdminStats {
  businesses: { total: number; withWallet: number; last7: number; last30: number; active30: number };
  people: { payees: number; paid: number };
  invoices: number;
  payments: { all: Totals; last7: Totals; last30: Totals };
  nairaIn: Totals & { ngnKobo: bigint };
  nairaOut: Totals & { ngnKobo: bigint };
  weeks: WeekRow[];
  recent: ActivityRow[];
  feeAccount: { address: string; xlmStroops: bigint } | null;
  /** Sui: Bursr's fees on refunded payments, owed back to businesses as credit on their next payout. */
  feeCreditsOwedMicros: bigint;
  /** Sui: naira-in Bursr is holding for owners (it couldn't reach their Sui wallet): each needs sorting out with the owner. */
  nairaInHeld: { orderId: string; business: string; ngnKobo: bigint; usdMicros: bigint; since: Date; why: string }[];
  /** Sui: naira payouts and cash-outs the vault paid to Linq, which said the bank payout failed or timed out, with no refund seen yet. */
  linqHeld: { kind: "payout" | "cash_out"; id: string; business: string; who: string; ngnKobo: bigint; usdMicros: bigint; since: Date }[];
}

/** Bursr's fees on an order, once taken. A Sui cash-out's fee stays taken when it's refunded (it becomes the business's credit); the credit it used was never paid. */
function feesTakenOn(o: { kind: string; status: string; provider: string; bursrFeeMicros: string; setupFeeMicros: string; creditUsedMicros: string }): bigint | null {
  const done = o.status === "done";
  // A Sui naira-in's fee is Bursr's once its USDC went on to the vault (it stays on Bursr's Stellar account).
  const taken = o.kind === "on" ? done : o.kind === SUI_NAIRA_IN ? ["swapping", "done"].includes(o.status) : o.kind === SUI_CASH_OUT ? ["paying", "done", "refunded"].includes(o.status) : o.status === "paying" || done;
  if (!taken) return null;
  // Practice naira in on Sui testnet keeps no fee anywhere (its naira is made up): counted as naira in, never as Bursr's fees.
  if (o.kind === SUI_NAIRA_IN && o.provider === "practice") return 0n;
  return BigInt(o.bursrFeeMicros) + BigInt(o.setupFeeMicros) - (o.kind === SUI_CASH_OUT ? BigInt(o.creditUsedMicros) : 0n);
}

/** An order's receipt for people: a Sui cash-out's bare digest, or "already paid"; never the raw reference. */
const receiptOf = (o: { kind: string; txHash: string | null }) => (o.kind === SUI_CASH_OUT ? cashOutReceipt(o.txHash) : o.txHash);

const PAID = ["sent", "delivered"];
/** Payments Bursr made: sent or delivered, but not one the owner paid outside Bursr (Sui, "I paid this another way"). */
const PAID_BY_BURSR = { payStatus: { in: PAID }, OR: [{ payCode: null }, { payCode: { not: SUI_OWNER_OUTSIDE } }] };

/** Monday 00:00 UTC of the week containing `d`. */
export function weekOf(d: Date): string {
  const t = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
  t.setUTCDate(t.getUTCDate() - ((t.getUTCDay() + 6) % 7));
  return t.toISOString().slice(0, 10);
}

function add(t: Totals, usd: bigint): Totals {
  return { count: t.count + 1, usdMicros: t.usdMicros + usd };
}

const zero = (): Totals => ({ count: 0, usdMicros: 0n });

export function txFrom(references: string): string | null {
  try {
    const refs = JSON.parse(references) as string[];
    return refs.find((r) => r.startsWith("tx:"))?.slice(3) ?? null;
  } catch {
    return null;
  }
}

export async function adminStats(db: PrismaClient, now = new Date()): Promise<AdminStats> {
  const [businesses, wallets, payees, invoices, items, orders] = await Promise.all([
    db.business.findMany({ select: { id: true, name: true, createdAt: true } }),
    db.agentAccount.count(),
    db.payee.findMany({ where: { removedAt: null }, select: { id: true } }),
    db.invoice.count(),
    db.planItem.findMany({ where: PAID_BY_BURSR, select: { businessId: true, payeeId: true, payeeName: true, forWhat: true, amountUsd: true, sentAt: true, references: true } }),
    db.rampOrder.findMany({ select: { businessId: true, kind: true, status: true, provider: true, usdMicros: true, ngnKobo: true, bursrFeeMicros: true, setupFeeMicros: true, creditUsedMicros: true, txHash: true, createdAt: true, updatedAt: true } }),
  ]);
  const name = new Map(businesses.map((b) => [b.id, b.name]));
  const since = (days: number) => now.getTime() - days * DAY;
  const active = new Set<string>();
  const weeks = new Map<string, WeekRow>();
  const week = (d: Date) => {
    const k = weekOf(d);
    let w = weeks.get(k);
    if (!w) weeks.set(k, (w = { week: k, signups: 0, payments: zero(), nairaIn: zero(), nairaOut: zero(), feesMicros: 0n }));
    return w;
  };
  for (const b of businesses) week(b.createdAt).signups++;

  const payments = { all: zero(), last7: zero(), last30: zero() };
  const paidPeople = new Set<string>();
  const recent: ActivityRow[] = [];
  for (const it of items) {
    const at = it.sentAt ?? now;
    const usd = BigInt(it.amountUsd);
    payments.all = add(payments.all, usd);
    if (at.getTime() >= since(7)) payments.last7 = add(payments.last7, usd);
    if (at.getTime() >= since(30)) {
      payments.last30 = add(payments.last30, usd);
      active.add(it.businessId);
    }
    paidPeople.add(it.payeeId);
    const w = week(at);
    w.payments = add(w.payments, usd);
    recent.push({ at, business: name.get(it.businessId) ?? it.businessId, what: `Paid ${it.payeeName}: ${it.forWhat}`, usdMicros: usd, txHash: txFrom(it.references) });
  }

  const nairaIn = { ...zero(), ngnKobo: 0n };
  const nairaOut = { ...zero(), ngnKobo: 0n };
  for (const o of orders) {
    const fees = feesTakenOn(o);
    const usd = BigInt(o.usdMicros);
    if (fees === null) continue;
    const w = week(o.updatedAt);
    w.feesMicros += fees;
    if (o.updatedAt.getTime() >= since(30)) active.add(o.businessId);
    if (o.kind === "on" || o.kind === SUI_NAIRA_IN) {
      Object.assign(nairaIn, add(nairaIn, usd), { ngnKobo: nairaIn.ngnKobo + BigInt(o.ngnKobo) });
      w.nairaIn = add(w.nairaIn, usd);
    } else {
      Object.assign(nairaOut, add(nairaOut, usd), { ngnKobo: nairaOut.ngnKobo + BigInt(o.ngnKobo) });
      w.nairaOut = add(w.nairaOut, usd);
    }
    recent.push({ at: o.updatedAt, business: name.get(o.businessId) ?? o.businessId, what: `${o.kind === "on" || o.kind === SUI_NAIRA_IN ? "Added money from naira" : "Cashed out to a bank"}${o.provider === "practice" ? " (practice)" : ""}`, usdMicros: usd, txHash: receiptOf(o) });
  }

  let feeAccount: AdminStats["feeAccount"] = null;
  try {
    const address = feeKeypair().publicKey();
    feeAccount = { address, xlmStroops: await xlmBalance(address) };
  } catch {
    /* no fee account on this deployment */
  }

  return {
    businesses: {
      total: businesses.length,
      withWallet: wallets,
      last7: businesses.filter((b) => b.createdAt.getTime() >= since(7)).length,
      last30: businesses.filter((b) => b.createdAt.getTime() >= since(30)).length,
      active30: active.size,
    },
    people: { payees: payees.length, paid: paidPeople.size },
    invoices,
    payments,
    nairaIn,
    nairaOut,
    weeks: [...weeks.values()].sort((a, b) => b.week.localeCompare(a.week)),
    recent: recent.sort((a, b) => b.at.getTime() - a.at.getTime()).slice(0, 50),
    feeAccount,
    feeCreditsOwedMicros: await suiFeeCreditsOwed(db),
    nairaInHeld: (await heldSuiNairaIns(db)).map((h) => ({ ...h, business: name.get(h.businessId) ?? h.businessId })),
    linqHeld: (await heldLinqPayments(db)).map((h) => ({ ...h, business: name.get(h.businessId) ?? h.businessId })),
  };
}

/** Rows for the CSV exports on /admin. */
export async function adminCsv(db: PrismaClient, table: "payments" | "naira" | "businesses"): Promise<string> {
  const rows: (string | number)[][] = [];
  const names = new Map((await db.business.findMany({ select: { id: true, name: true } })).map((b) => [b.id, b.name]));
  const usd = (m: string | bigint) => formatUnits(BigInt(m), 6);
  if (table === "businesses") {
    rows.push(["business_id", "name", "signed_up_at", "has_wallet"]);
    const wallets = new Set((await db.agentAccount.findMany({ select: { id: true } })).map((a) => a.id));
    for (const b of await db.business.findMany({ orderBy: { createdAt: "asc" } })) rows.push([b.id, b.name, b.createdAt.toISOString(), wallets.has(b.id) ? "yes" : "no"]);
  } else if (table === "payments") {
    rows.push(["sent_at", "business", "paid_to", "for", "usd", "status", "tx"]);
    for (const i of await db.planItem.findMany({ where: PAID_BY_BURSR, orderBy: { sentAt: "asc" } })) {
      rows.push([i.sentAt?.toISOString() ?? "", names.get(i.businessId) ?? i.businessId, i.payeeName, i.forWhat, usd(i.amountUsd), i.payStatus, txFrom(i.references) ?? ""]);
    }
  } else {
    rows.push(["created_at", "business", "kind", "provider", "status", "usd", "ngn", "bursr_fee_usd", "setup_fee_usd", "tx"]);
    for (const o of await db.rampOrder.findMany({ orderBy: { createdAt: "asc" } })) {
      rows.push([o.createdAt.toISOString(), names.get(o.businessId) ?? o.businessId, o.kind === "on" || o.kind === SUI_NAIRA_IN ? "naira_in" : "cash_out", o.provider, o.status, usd(o.usdMicros), formatUnits(BigInt(o.ngnKobo), 2),usd(o.bursrFeeMicros), usd(o.setupFeeMicros), receiptOf(o) ?? ""]);
    }
  }
  const cell = (v: string | number) => (/[",\n]/.test(String(v)) ? `"${String(v).replace(/"/g, '""')}"` : String(v));
  return rows.map((r) => r.map(cell).join(",")).join("\n") + "\n";
}
