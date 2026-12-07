import type { Policy } from "@near-intents-agent-api/sdk";
import { normalizeSuiAddress } from "@mysten/sui/utils";
import type { Payee, Rules } from "./domain";
import type { PrismaClient } from "./generated/prisma/client";
import { formatUsd, rescale, USD_DECIMALS } from "./money";
import { checkNairaRate, formatNaira, nairaCeilingUnits, NairaRateError, rateWords, suiNairaRate } from "./naira-pay";
import { isNairaPayout } from "./naira-payee";
import { suiUsdcToken } from "./sui-network";
import { suiOrderMax, suiOwnerCode } from "./sui-route";
import { suiTzShifted } from "./sui-vault";

// What the Sui vault holds beyond a Policy (standing orders and the time zone),
// what the owner last signed into it, and what an unconfirmed change may have
// put there. No network and no owner-only code here: the pending-changes bar
// and the agent read it too (lib/pending-changes.ts).

/**
 * Standing orders by Bursr payee id (kind 0 weekly, 1 monthly; max in USDC units), and the shifted time zone. Pay
 * fixed in naira also keeps, in Bursr's record only, the naira (kobo) and the rate the owner signed the ceiling at
 * (kobo per $1): the max is ceil(ngn / koboPerUsd × 1.05) (lib/naira-pay.ts nairaCeilingUnits).
 */
export interface SuiChainState {
  tzShifted: number;
  orders: Record<string, SuiOrder>;
}
export interface SuiOrder {
  kind: 0 | 1;
  max: string;
  ngn?: string;
  koboPerUsd?: string;
}

/** Payees and orders a change the network never confirmed may have added: kept until a confirmed update covers them. */
export interface SuiMaybeSigned {
  payees: string[];
  orders: string[];
}

/** A setup sent but not confirmed: its digest and the last epoch it can run in. */
export interface SuiPendingSetup {
  digest: string;
  maxEpoch: string | null;
}

export const SUI_PENDING_BACKEND = "sui-pending";
// Setting keys (kept per business: lib/tenant.ts).
const SIGNED_KEY = "sui_signed";
const MAYBE_KEY = "sui_maybe_signed";
const PENDING_SETUP_KEY = "sui_pending_setup";

export function isSuiBackend(backend: string | null | undefined): boolean {
  return backend === "sui" || backend === SUI_PENDING_BACKEND;
}

/** The Sui addresses on a policy's list (people paid on Sui, Bursr's fee, the owner's own wallet), normalized. */
export function suiPayees(policy: Policy): string[] {
  const list = (policy.destinations?.list ?? []) as { chain?: string; address: string }[];
  return [...new Set(list.filter((d) => "chain" in d && d.chain === "sui").map((d) => normalizeSuiAddress(d.address)))];
}

/**
 * The standing orders the owner's people call for: everyone with weekly or
 * monthly pay, on any payout (the agent pays an order to whatever address the
 * payout needs). The cap is their pay in USDC units. Someone paid on another
 * chain gets 3% more (rounded up), since the vault pays 1Click their pay plus the
 * exchange fee; the agent still pays only what the quote needs (lib/pay.ts).
 * People with pay fixed in naira (lib/naira-pay.ts) get a dollar ceiling: the
 * naira at the rate the owner signs at, plus 5%. While their naira and schedule
 * stay as signed, the signed order (and its rate) stands, so the rate moving
 * never asks the owner to sign again by itself; a new naira amount is priced at
 * `koboPerUsd`, today's rate. Older records of people paid in naira with dollar
 * pay keep their dollar pay as the max.
 * With `held`, someone whose new naira order can't be priced (no rate, or a rate
 * outside the sane band) keeps the order the owner signed for them (none if
 * none) and is listed in `held` with why: it never stops anyone else's changes.
 * Without `held`, that throws.
 */
export function suiOrdersFor(payees: Payee[], opts: SuiOrderOpts = {}): SuiChainState["orders"] {
  const usdc = suiUsdcToken();
  const orders: SuiChainState["orders"] = {};
  for (const p of payees) {
    if (!p.recurring || p.oneTime) continue;
    const kind = p.recurring.every === "week" ? 0 : 1;
    const ngn = nairaPayOf(p);
    if (ngn !== null) {
      const old = opts.signed?.orders[p.id];
      if (old && old.kind === kind && old.ngn === ngn.toString() && old.koboPerUsd) {
        orders[p.id] = { kind, max: old.max, ngn: old.ngn, koboPerUsd: old.koboPerUsd };
        continue;
      }
      let problem: string | null = opts.koboPerUsd ? null : (opts.rateProblem ?? NEEDS_RATE);
      if (opts.koboPerUsd) {
        try {
          checkNairaRate(opts.koboPerUsd);
        } catch (e) {
          problem = e instanceof Error ? e.message : String(e);
        }
      }
      if (problem !== null) {
        if (!opts.held) throw new Error(problem);
        // Only this person waits for a proper rate, on the order they already have: everyone else's changes go ahead.
        opts.held.push({ id: p.id, reason: problem });
        if (old) orders[p.id] = { ...old };
        continue;
      }
      orders[p.id] = { kind, max: nairaCeilingUnits(ngn, opts.koboPerUsd!, usdc.decimals).toString(), ngn: ngn.toString(), koboPerUsd: opts.koboPerUsd!.toString() };
      continue;
    }
    const max = suiOrderMax(p.payout, BigInt(p.recurring.amountUsd), usdc.decimals);
    if (max <= 0n) continue;
    orders[p.id] = { kind, max: max.toString() };
  }
  return orders;
}

const NEEDS_RATE = "Pay set in naira needs today's naira rate.";

export interface SuiOrderOpts {
  signed?: SuiChainState | null;
  koboPerUsd?: bigint | null;
  /** Why there's no rate (shown for people held), when the rate couldn't be had. */
  rateProblem?: string;
  /** Collects the people whose naira order waits for a proper rate (see suiOrdersFor). */
  held?: SuiHeld[];
}

/** Someone whose naira pay waits for a proper rate: their signed order stays as it is. */
export interface SuiHeld {
  id: string;
  reason: string;
}

/** Their pay fixed in naira, in kobo, or null (someone paid in dollars, or an older dollar record). */
function nairaPayOf(p: Pick<Payee, "payout" | "recurring">): bigint | null {
  return isNairaPayout(p.payout) && p.recurring?.amountNgn ? BigInt(p.recurring.amountNgn) : null;
}

/** True when someone's naira pay has no signed ceiling that still fits it: their order needs today's rate. */
export function needsNairaRate(payees: Payee[], signed: SuiChainState | null): boolean {
  return payees.some((p) => {
    if (!p.recurring || p.oneTime) return false;
    const ngn = nairaPayOf(p);
    if (ngn === null) return false;
    const old = signed?.orders[p.id];
    return !(old && old.kind === (p.recurring.every === "week" ? 0 : 1) && old.ngn === ngn.toString() && old.koboPerUsd);
  });
}

export function suiStateFor(rules: Rules, payees: Payee[], now = new Date(), opts: SuiOrderOpts = {}): SuiChainState {
  return { tzShifted: suiTzShifted(rules.timeZone, now), orders: suiOrdersFor(payees, opts) };
}

/**
 * The vault state the owner's rules and people call for now, from what was last signed: today's naira rate is asked
 * (`rate`, lib/naira-pay.ts suiNairaRate) only when someone's naira pay has no signed ceiling that fits it. If it
 * can't be had, or isn't a sane rate, only those people wait (`held`, on the order they have); never anyone else.
 */
export async function suiStateNow(
  db: PrismaClient,
  rules: Rules,
  payees: Payee[],
  now = new Date(),
  rate: () => Promise<bigint> = () => suiNairaRate(db, now),
): Promise<{ state: SuiChainState; held: SuiHeld[] }> {
  const signed = await signedSuiState(db);
  let koboPerUsd: bigint | null = null;
  let rateProblem: string | undefined;
  if (needsNairaRate(payees, signed)) {
    try {
      koboPerUsd = await rate();
    } catch (e) {
      rateProblem = e instanceof NairaRateError ? e.message : "Bursr couldn't get today's naira rate. Try again in a moment.";
    }
  }
  const held: SuiHeld[] = [];
  return { state: suiStateFor(rules, payees, now, { signed, koboPerUsd, rateProblem, held }), held };
}

/** The line for someone whose naira pay waits for a proper rate: not part of what is confirmed now. */
export function suiHeldWords(name: string, h: SuiHeld): string {
  return `${name}'s pay in naira waits for a proper naira rate, so it isn't in this change. ${h.reason}`;
}

async function readSetting<T>(db: PrismaClient, key: string): Promise<T | null> {
  const row = await db.setting.findUnique({ where: { key } });
  return row ? (JSON.parse(row.value) as T) : null;
}

async function writeSetting(db: PrismaClient, key: string, data: unknown) {
  const value = JSON.stringify(data);
  await db.setting.upsert({ where: { key }, create: { key, value }, update: { value } });
}

/** The standing orders and time zone the owner last signed into the vault. */
export const signedSuiState = (db: PrismaClient) => readSetting<SuiChainState>(db, SIGNED_KEY);
export const saveSignedSuiState = (db: PrismaClient, state: SuiChainState) => writeSetting(db, SIGNED_KEY, state);

/**
 * Changes the record of what the owner signed without losing a change made meanwhile: `change` gets the record as it
 * is now and returns the new one (or null to leave it), written only if nobody wrote it since it was read (a
 * compare-and-set on the stored JSON); otherwise it is read again and `change` runs again. The record after.
 */
export async function updateSignedSuiState(db: PrismaClient, change: (now: SuiChainState | null) => SuiChainState | null, tries = 8): Promise<SuiChainState | null> {
  for (let i = 0; i < tries; i++) {
    const row = await db.setting.findUnique({ where: { key: SIGNED_KEY } });
    const now = row ? (JSON.parse(row.value) as SuiChainState) : null;
    const next = change(now);
    if (next === null) return now;
    const value = JSON.stringify(next);
    if (row) {
      const { count } = await db.setting.updateMany({ where: { key: SIGNED_KEY, value: row.value }, data: { value } });
      if (count === 1) return next;
    } else {
      try {
        await db.setting.create({ data: { key: SIGNED_KEY, value } });
        return next;
      } catch {
        /* written meanwhile: read it again */
      }
    }
  }
  throw new Error("Bursr couldn't record your wallet's change just now. Refresh in a moment.");
}

export async function maybeSignedSuiState(db: PrismaClient): Promise<SuiMaybeSigned> {
  return (await readSetting<SuiMaybeSigned>(db, MAYBE_KEY)) ?? { payees: [], orders: [] };
}

export async function addMaybeSigned(db: PrismaClient, add: SuiMaybeSigned) {
  const have = await maybeSignedSuiState(db);
  await writeSetting(db, MAYBE_KEY, { payees: [...new Set([...have.payees, ...add.payees])], orders: [...new Set([...have.orders, ...add.orders])] });
}

export async function clearMaybeSigned(db: PrismaClient) {
  await db.setting.deleteMany({ where: { key: MAYBE_KEY } });
}

/**
 * The owner confirmed their changes: payments that waited only for that ("Confirm your changes first, or pay it
 * yourself.") go back to the agent, which routes them again on its next run. Confirming in Bursr is choosing the
 * agent's way. Everything else handed to the owner stays with them (lib/sui-route.ts SuiOwnerKind).
 */
export async function releaseUnsignedWaits(db: PrismaClient) {
  await db.planItem.updateMany({
    where: { placement: "in", payStatus: "waiting", payCode: suiOwnerCode("unsigned") },
    data: { payStatus: "planned", payCode: null, payReason: null, retryAt: null },
  });
}

export const pendingSetup = (db: PrismaClient) => readSetting<SuiPendingSetup>(db, PENDING_SETUP_KEY);
export const savePendingSetup = (db: PrismaClient, setup: SuiPendingSetup) => writeSetting(db, PENDING_SETUP_KEY, setup);
export async function clearSuiSetup(db: PrismaClient, opts: { signed: boolean }) {
  await db.setting.deleteMany({ where: { key: PENDING_SETUP_KEY } });
  if (opts.signed) await db.setting.deleteMany({ where: { key: { in: [SIGNED_KEY, MAYBE_KEY] } } });
}

/** "Pay Ada up to $50.00 a week", or for naira pay "Pay Ada ₦80,000 a week: up to $52.50 (₦1,600 per $1, plus 5%)". */
export function suiOrderWords(name: string, o: SuiOrder): string {
  const usd = formatUsd(rescale(BigInt(o.max), suiUsdcToken().decimals, USD_DECIMALS));
  const every = o.kind === 0 ? "a week" : "a month";
  if (o.ngn && o.koboPerUsd) return `Pay ${name} ${formatNaira(BigInt(o.ngn))} ${every}: up to ${usd} (${rateWords(BigInt(o.koboPerUsd))}, plus 5%)`;
  return `Pay ${name} up to ${usd} ${every}`;
}

export interface SuiNames {
  person: (id: string) => string;
  address: (address: string) => string;
}

/**
 * What the owner's passkey still has to confirm beyond the policy (which the
 * caller compares itself): standing orders and the time zone against what was
 * last signed, plus anything an unconfirmed change may have added that the
 * owner no longer wants. `onlyTighter` when nothing becomes payable.
 */
export function suiStateChanges(
  want: { policy: Policy; state: SuiChainState },
  have: { policy: Policy; state: SuiChainState | null },
  maybe: SuiMaybeSigned,
  names: SuiNames,
): { lines: string[]; onlyTighter: boolean } {
  const lines: string[] = [];
  let onlyTighter = true;
  const before = have.state?.orders ?? {};
  for (const [id, o] of Object.entries(want.state.orders)) {
    const old = before[id];
    if (old && old.kind === o.kind && old.max === o.max && (old.ngn ?? null) === (o.ngn ?? null)) continue;
    lines.push(suiOrderWords(names.person(id), o));
    if (!old || old.kind !== o.kind || BigInt(o.max) > BigInt(old.max)) onlyTighter = false;
  }
  for (const id of new Set([...Object.keys(before), ...maybe.orders])) {
    if (!want.state.orders[id]) lines.push(`Stop regular pay for ${names.person(id)}`);
  }
  const wantPayees = new Set(suiPayees(want.policy));
  const signedPayees = new Set(suiPayees(have.policy));
  for (const a of maybe.payees) {
    // Removals from the signed list are already in the policy comparison.
    if (!wantPayees.has(a) && !signedPayees.has(a)) lines.push(`Remove ${names.address(a)}`);
  }
  if (have.state && have.state.tzShifted !== want.state.tzShifted) {
    lines.push("Use your business's time zone for paydays");
    onlyTighter = false;
  }
  return { lines, onlyTighter };
}
