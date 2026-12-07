import { isLiveBackend } from "./agent-account/types";
import { isDeepStrictEqual } from "node:util";
import { chainName } from "./chains";
import { normaliseAddress, PayoutSchema } from "./domain";
import type { PrismaClient } from "./generated/prisma/client";
import { formatUsd, parseUnits, rescale, USD_DECIMALS } from "./money";
import { ownerHome } from "./home";
import { NairaRateError } from "./naira-pay";
import { buildPolicy, destinationFor, homeDestination } from "./policy";
import { getAccountRecord, getBusiness, listPayees } from "./store";
import { isSuiBackend, maybeSignedSuiState, signedSuiState, suiHeldWords, suiStateChanges, suiStateNow } from "./sui-state";
import { BURSR_FEE_ADDRESS, suiEarningsAddress, withSuiFeeDestination } from "./sui-naira";

// Live mode: what the owner changed in Bursr that their wallet hasn't signed
// into the agent's wallet yet, in plain words. Removals and lower limits are
// already applied by Bursr itself (lib/pay.ts); additions and higher limits
// only take effect once the owner's wallet confirms.

export interface PendingChanges {
  lines: string[];
  /** Only removals or lower limits: nothing new becomes payable by confirming. */
  onlyTighter: boolean;
}

type Dest = { action: string; chain: string; address: string; memo: string | null };
const keyOf = (d: Dest) => `${d.chain}|${normaliseAddress(d.address)}|${d.memo ?? ""}`;
const short = (a: string) => (a.length > 16 ? `${a.slice(0, 6)}…${a.slice(-4)}` : a);

export async function pendingChanges(db: PrismaClient): Promise<PendingChanges | null> {
  const [business, record] = await Promise.all([getBusiness(db), getAccountRecord(db)]);
  if (!business || !record || !isLiveBackend(record.backend)) return null;
  const payees = await listPayees(db);
  const home = await ownerHome(business.rules, business.ownerAccountId);
  // The same list the owner signs (lib/owner-actions.ts desiredPolicy): Sui adds Bursr's fee address once someone is paid in naira.
  const want = withSuiFeeDestination(buildPolicy(business.rules, payees, home), business.rules, payees);
  const feeAddress = suiEarningsAddress();
  const have = record.policy;
  const removed = await db.payee.findMany({ where: { removedAt: { not: null } } });
  const all = [...payees, ...removed.map((r) => ({ id: r.id, name: r.name, payout: PayoutSchema.parse(JSON.parse(r.payout)) }))];
  const nameFor = (d: Dest) => {
    const named = all.find((p) => p.payout.token.chain === d.chain && normaliseAddress(p.payout.address) === normaliseAddress(d.address))?.name;
    if (named) return named;
    if (feeAddress && d.chain === "sui" && normaliseAddress(d.address) === normaliseAddress(feeAddress)) return BURSR_FEE_ADDRESS;
    return short(d.address);
  };
  // Sui edition: standing orders and the time zone live in the vault too, beside the policy.
  // Pay fixed in naira that has no signed ceiling yet is priced at today's rate. Without a proper rate, only those
  // people wait (on the order they have), with a line saying so; everyone else's changes are confirmed as usual.
  let rateProblem = "Bursr couldn't get today's naira rate. Try again in a moment.";
  const now = isSuiBackend(record.backend)
    ? await suiStateNow(db, business.rules, payees).catch((e) => {
        if (e instanceof NairaRateError) rateProblem = e.message;
        return null;
      })
    : null;
  const personName = (id: string) => all.find((p) => p.id === id)?.name ?? "someone you removed";
  const changes = !isSuiBackend(record.backend)
    ? null
    : !now
      ? { lines: [`Regular pay in naira: ${rateProblem}`], onlyTighter: false }
      : suiStateChanges(
        { policy: want, state: now.state },
        { policy: have, state: await signedSuiState(db) },
        await maybeSignedSuiState(db),
        {
          person: personName,
          address: (a) => all.find((p) => p.payout.token.chain === "sui" && normaliseAddress(p.payout.address) === a)?.name ?? (a === feeAddress ? BURSR_FEE_ADDRESS : short(a)),
        },
      );
  const sui = changes && { ...changes, lines: [...changes.lines, ...(now?.held ?? []).map((h) => suiHeldWords(personName(h.id), h))] };
  if (isDeepStrictEqual(want, have) && !sui?.lines.length) return null;

  const lines: string[] = [];
  let onlyTighter = true;
  // People: who's new on the list, who's gone.
  const wantDest = new Map((want.destinations.list as Dest[]).map((d) => [keyOf(d), d]));
  const haveDest = new Map(((have.destinations?.list ?? []) as Dest[]).map((d) => [keyOf(d), d]));
  for (const [k, d] of wantDest) {
    if (!haveDest.has(k)) {
      const isHome = home !== null && keyOf(homeDestination(home)) === k && !payees.some((p) => keyOf(destinationFor(p) as Dest) === k);
      const name = nameFor(d);
      lines.push(isHome ? "Let you move money back to your own wallet" : name === BURSR_FEE_ADDRESS ? `Add ${name}, for its naira fees` : `Add ${name} (paid on ${chainName(d.chain)})`);
      onlyTighter = false;
    }
  }
  for (const [k, d] of haveDest) if (!wantDest.has(k)) lines.push(`Remove ${nameFor(d)}`);

  const peopleLines = lines.length;
  // Limits.
  const weekly = (p: typeof want) => (p.budget?.weekly_usd ? parseUnits(p.budget.weekly_usd, USD_DECIMALS) : null);
  const [wNew, wOld] = [weekly(want), weekly(have)];
  if (wNew !== wOld) {
    lines.push(`Weekly limit ${wOld === null ? "none" : formatUsd(wOld)} → ${wNew === null ? "none" : formatUsd(wNew)}`);
    if (wOld !== null && (wNew === null || wNew > wOld)) onlyTighter = false;
  }
  const t = business.rules.treasury;
  const cap = (p: typeof want) => {
    const raw = p.limits?.per_transaction?.[t.assetId];
    return raw ? rescale(BigInt(raw), t.decimals, USD_DECIMALS) : null;
  };
  const [cNew, cOld] = [cap(want), cap(have)];
  if (cNew !== cOld) {
    lines.push(`Largest single payment ${cOld === null ? "none" : formatUsd(cOld)} → ${cNew === null ? "none" : formatUsd(cNew)}`);
    if (cOld !== null && (cNew === null || cNew > cOld)) onlyTighter = false;
  }
  const list = (x: typeof want.assets | undefined): string[] => (Array.isArray(x) ? [...x].sort() : x === "any" ? ["any"] : []);
  const peopleChanged = peopleLines > 0;
  // The wallet's currencies follow its people, so only mention them when they changed on their own.
  if (!isDeepStrictEqual(list(want.assets), list(have.assets)) && !peopleChanged) {
    lines.push("Which currencies people can be paid in");
    if (list(want.assets).some((a) => !list(have.assets).includes(a))) onlyTighter = false;
  }
  if (want.frozen !== have.frozen) lines.push(want.frozen ? "Pause all payments" : "Turn payments back on");
  if (sui) {
    lines.push(...sui.lines);
    if (!sui.onlyTighter) onlyTighter = false;
  }
  if (lines.length === 0) lines.push("Other settings");
  return { lines, onlyTighter };
}
