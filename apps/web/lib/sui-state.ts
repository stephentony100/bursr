import type { Policy } from "@near-intents-agent-api/sdk";
import { normalizeSuiAddress } from "@mysten/sui/utils";
import type { Payee, Rules } from "./domain";
import type { PrismaClient } from "./generated/prisma/client";
import { formatUsd, rescale, USD_DECIMALS } from "./money";
import { isNairaPayout } from "./naira-payee";
import { suiUsdcToken } from "./sui-network";
import { suiOwnerCode } from "./sui-route";
import { suiTzShifted } from "./sui-vault";

// What the Sui vault holds beyond a Policy (standing orders and the time zone),
// what the owner last signed into it, and what an unconfirmed change may have
// put there. No network and no owner-only code here: the pending-changes bar
// and the agent read it too (lib/pending-changes.ts).

/** Standing orders by Bursr payee id (kind 0 weekly, 1 monthly; max in USDC units), and the shifted time zone. */
export interface SuiChainState {
  tzShifted: number;
  orders: Record<string, { kind: 0 | 1; max: string }>;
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

/** Headroom on the standing order of someone paid on another chain, for 1Click's fee (owner decision, M4 plan): 3%. */
export const SUI_OTHER_CHAIN_HEADROOM_PCT = 3n;

/**
 * The standing orders the owner's people call for: everyone with weekly or
 * monthly pay, on any payout (the agent pays an order to whatever address the
 * payout needs). The cap is their pay in USDC units. Someone paid on another
 * chain gets 3% more (rounded up), since the vault pays 1Click their pay plus the
 * exchange fee; the agent still pays only what the quote needs (lib/pay.ts).
 * People paid in naira have no separate dollar ceiling in Bursr, so theirs is
 * their dollar pay too.
 */
export function suiOrdersFor(payees: Payee[]): SuiChainState["orders"] {
  const usdc = suiUsdcToken();
  const orders: SuiChainState["orders"] = {};
  for (const p of payees) {
    if (!p.recurring || p.oneTime) continue;
    const pay = rescale(BigInt(p.recurring.amountUsd), USD_DECIMALS, usdc.decimals);
    const otherChain = p.payout.token.chain !== "sui" && !isNairaPayout(p.payout);
    const max = otherChain ? (pay * (100n + SUI_OTHER_CHAIN_HEADROOM_PCT) + 99n) / 100n : pay;
    if (max <= 0n) continue;
    orders[p.id] = { kind: p.recurring.every === "week" ? 0 : 1, max: max.toString() };
  }
  return orders;
}

export function suiStateFor(rules: Rules, payees: Payee[], now = new Date()): SuiChainState {
  return { tzShifted: suiTzShifted(rules.timeZone, now), orders: suiOrdersFor(payees) };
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
  const usd = (max: string) => formatUsd(rescale(BigInt(max), suiUsdcToken().decimals, USD_DECIMALS));
  const before = have.state?.orders ?? {};
  for (const [id, o] of Object.entries(want.state.orders)) {
    const old = before[id];
    if (old && old.kind === o.kind && old.max === o.max) continue;
    lines.push(`Pay ${names.person(id)} up to ${usd(o.max)} ${o.kind === 0 ? "a week" : "a month"}`);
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
